/**
 * Pure file-name / file-path reference detector and text splitter.
 *
 * Shared across every workspace (`code`, `assistant`, `whatsapp`, `telegram` +
 * `SubagentDrillIn`) so file references mentioned by agents render as clickable
 * links that open directly in Codexa's built-in file viewer/editor.
 *
 * Design priorities:
 *   - High precision: never misclassify URLs, emails, semver (`v1.2.3`),
 *     decimal numbers (`3.14`), or JS/Python member expressions (`console.log`,
 *     `el.scrollTop`, `Math.max`, `process.env`).
 *   - High recall for real files: supports relative paths (`src/App.tsx:42`),
 *     nested paths (`./docs/report.pdf`), absolute POSIX/Windows paths
 *     (`/Users/me/notes.md`, `C:\proj\index.ts`), bare filenames (`package.json`,
 *     `report.pdf`, `Dockerfile`, `Makefile`), and optional `:line(:col)` or
 *     `#Lline` suffixes.
 *   - Security: rejects `javascript:`, `data:`, `vbscript:`, and control chars.
 */

export interface ParsedFileRef {
  /** Normalized file path (without `:line` or `#Lline` suffix). */
  path: string
  /** Optional 1-based line number extracted from `:line` or `#Lline`. */
  line?: number
  /** Optional 1-based column number extracted from `:line:col`. */
  col?: number
  /** Display label (the original matched token). */
  label: string
}

export type FileTextSegment =
  | { type: 'text'; value: string }
  | { type: 'file'; ref: ParsedFileRef; raw: string }

/** Known file extensions that safely identify workspace/document/media files. */
const KNOWN_FILE_EXTS = new Set([
  // Code & scripts
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'py', 'pyi', 'ipynb', 'rb', 'php', 'go', 'rs', 'java', 'kt', 'kts',
  'swift', 'c', 'cc', 'cpp', 'cxx', 'h', 'hh', 'hpp', 'cs', 'fs',
  'scala', 'clj', 'cljs', 'ex', 'exs', 'erl', 'hs', 'ml', 'lua', 'r',
  'dart', 'zig', 'nim', 'v', 'sol', 'move', 'sh', 'bash', 'zsh', 'fish',
  'ps1', 'bat', 'cmd', 'sql', 'graphql', 'gql', 'proto', 'prisma',
  'tf', 'tfvars', 'hcl', 'cmake', 'gradle', 'groovy',
  // Web & templates
  'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less', 'styl',
  'vue', 'svelte', 'astro', 'ejs', 'hbs', 'pug', 'jinja', 'j2',
  // Config & data
  'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml',
  'ini', 'cfg', 'conf', 'properties', 'env', 'xml', 'plist', 'csv',
  'tsv', 'parquet', 'sqlite', 'db', 'lock', 'diff', 'patch',
  // Docs & text
  'md', 'mdx', 'markdown', 'rst', 'adoc', 'tex', 'txt', 'rtf', 'log',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods',
  'odp', 'epub', 'pages', 'numbers', 'key',
  // Images, audio, video
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'tiff',
  'tif', 'avif', 'heic', 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac',
  'mp4', 'mov', 'webm', 'mkv', 'avi',
  // Archives & binaries
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'wasm'
])

/** Exact extensionless filenames (case-sensitive or dotfiles) that are real files. */
const KNOWN_EXACT_FILENAMES = new Set([
  'Dockerfile',
  'Makefile',
  'GNUmakefile',
  'Procfile',
  'Gemfile',
  'Rakefile',
  'Brewfile',
  'Justfile',
  'Taskfile',
  'Vagrantfile',
  'Jenkinsfile',
  'LICENSE',
  'README',
  'CHANGELOG',
  'CONTRIBUTING',
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  '.dockerignore',
  '.npmignore',
  '.npmrc',
  '.nvmrc',
  '.editorconfig',
  '.env',
  '.env.local',
  '.env.example',
  '.env.development',
  '.env.production',
  '.eslintrc',
  '.prettierrc',
  '.babelrc',
  '.browserslistrc'
])

/**
 * Common JS/TS/Python object identifiers that look like `<name>.<ext>` when
 * bare (no path separator), e.g. `console.log`, `process.env`, `app.ts` is fine
 * whereas `console.log`, `logger.log`, `Math.py` etc. should not link.
 */
const BARE_IDENTIFIER_BLOCKLIST = new Set([
  'console.log',
  'logger.log',
  'debug.log',
  'process.env',
  'import.meta',
  'window.location',
  'document.cookie',
  'e.target',
  'this.state',
  'node.js',
  'next.js',
  'react.js',
  'vue.js',
  'nuxt.js',
  'express.js',
  'three.js',
  'd3.js',
  'chart.js',
  'socket.io',
  'fabric.js',
  'konva.js',
  'electron.js',
  'bun.sh',
  'deno.land'
])

const UNSAFE_OR_WEB_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/
const LINE_COL_SUFFIX_RE = /^(.*?):(\d+)(?::(\d+))?$/
const HASH_LINE_SUFFIX_RE = /^(.*?)#L(\d+)(?:-L?\d+)?$/i

/** Strip trailing `:line(:col)` or `#Lline` suffix from a candidate path. */
function splitLocationSuffix(raw: string): { path: string; line?: number; col?: number } {
  const hashMatch = HASH_LINE_SUFFIX_RE.exec(raw)
  if (hashMatch && hashMatch[1]) {
    const line = Number(hashMatch[2])
    return {
      path: hashMatch[1],
      ...(Number.isInteger(line) && line > 0 ? { line } : {})
    }
  }
  // Careful not to strip Windows drive letter (`C:\...`)
  const lineMatch = LINE_COL_SUFFIX_RE.exec(raw)
  if (lineMatch && lineMatch[1] && lineMatch[1].length > 1) {
    const line = Number(lineMatch[2])
    const col = lineMatch[3] ? Number(lineMatch[3]) : undefined
    return {
      path: lineMatch[1],
      ...(Number.isInteger(line) && line > 0 ? { line } : {}),
      ...(col !== undefined && Number.isInteger(col) && col > 0 ? { col } : {})
    }
  }
  return { path: raw }
}

function fileBasename(p: string): string {
  const norm = p.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = norm.lastIndexOf('/')
  return idx >= 0 ? norm.slice(idx + 1) : norm
}

function isValidFilePath(path: string, allowBareExact: boolean): boolean {
  if (!path || path.length > 260) return false
  // Control chars, whitespace, quotes, angle brackets
  if (/[\x00-\x1f\x7f\s<>|"*?`]/.test(path)) return false
  // Never match URLs or emails
  if (path.includes('://') || path.includes('@')) return false
  if (UNSAFE_OR_WEB_SCHEME_RE.test(path) && !WINDOWS_DRIVE_RE.test(path)) return false
  if (/^www\./i.test(path)) return false
  // Reject bare numeric/version strings like 1.2, v1.2.3
  if (/^v?\d+(?:\.\d+)+$/i.test(path)) return false
  // Reject directory-only paths ending with / or \
  if (/[\\/]$/.test(path)) return false
  // Reject ".." alone or "." alone
  if (path === '.' || path === '..') return false

  const base = fileBasename(path)
  if (!base) return false
  const hasSlash = path.includes('/') || path.includes('\\')

  if (KNOWN_EXACT_FILENAMES.has(base)) {
    return hasSlash || allowBareExact
  }

  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false

  const ext = base.slice(dotIdx + 1).toLowerCase()
  if (!KNOWN_FILE_EXTS.has(ext)) return false

  // When there's NO directory separator, filter out well-known JS/framework
  // tokens (`console.log`, `process.env`, `next.js`, etc.) and 1-char stems
  // like `a.md`? Actually `a.py` / `x.ts` can be real files, so only filter the
  // explicit identifier blocklist and overly generic 1-char `.log` / `.env` / `.r` / `.v` / `.c` / `.h`
  if (!hasSlash) {
    const lower = base.toLowerCase()
    if (BARE_IDENTIFIER_BLOCKLIST.has(lower)) return false
    const stem = base.slice(0, dotIdx)
    // Reject single-letter stems with ambiguous short extensions in prose (e.g. "e.g", "v.1", "a.c")
    if (stem.length === 1 && ext.length === 1) return false
    // Reject bare `.log` unless it looks like a real log file (contains - or _ or starts with a filename-ish word)
    if (ext === 'log' && /^(console|logger|debug|info|warn|error|trace|audit)$/i.test(stem)) {
      return false
    }
  }

  return true
}

/**
 * Parse a Markdown link `href` that points to a local/workspace file
 * (e.g. `src/App.tsx`, `./docs/spec.md#L12`, `file:///Users/me/app.ts:42`).
 * Returns `null` for web URLs (`https://...`), `mailto:`, `javascript:`, etc.
 */
export function parseMarkdownFileHref(href: string | undefined): ParsedFileRef | null {
  if (!href) return null
  let trimmed = href.trim()
  if (!trimmed) return null

  // Handle `file://` URIs cleanly (strip scheme & decode URI escapes)
  if (/^file:\/\//i.test(trimmed)) {
    let stripped = trimmed.replace(/^file:\/\//i, '')
    // Windows `file:///C:/foo` → `C:/foo`
    if (/^\/[a-zA-Z]:\//.test(stripped)) stripped = stripped.slice(1)
    try {
      stripped = decodeURIComponent(stripped)
    } catch {
      // keep raw if malformed percent-encoding
    }
    trimmed = stripped
  } else if (UNSAFE_OR_WEB_SCHEME_RE.test(trimmed) && !WINDOWS_DRIVE_RE.test(trimmed)) {
    // Reject http:, https:, mailto:, javascript:, data:, etc.
    return null
  }

  const { path, line, col } = splitLocationSuffix(trimmed)
  // Decode spaces in relative markdown file links like `my%20doc.pdf`
  let decoded = path
  try {
    decoded = decodeURIComponent(path)
  } catch {
    // keep as-is
  }

  if (!decoded || /[\x00-\x1f\x7f<>|"*?]/.test(decoded)) return null
  if (decoded.startsWith('#')) return null

  // For explicit markdown links `[label](target)`, allow spaces in filename if
  // the extension or exact filename is recognized.
  const base = fileBasename(decoded)
  const dotIdx = base.lastIndexOf('.')
  const ext = dotIdx > 0 ? base.slice(dotIdx + 1).toLowerCase() : ''
  const looksLikeFile =
    KNOWN_EXACT_FILENAMES.has(base) ||
    (ext.length > 0 && KNOWN_FILE_EXTS.has(ext))

  if (!looksLikeFile) return null
  return {
    path: decoded,
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
    label: trimmed
  }
}

/**
 * Parse a standalone inline code token or filename string (e.g. `` `src/App.tsx:42` ``
 * or `` `package.json` ``). Returns `null` if it's not a valid file reference.
 */
export function parseInlineFileRef(raw: string | undefined): ParsedFileRef | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 260) return null
  const { path, line, col } = splitLocationSuffix(trimmed)
  if (!isValidFilePath(path, true)) return null
  return {
    path,
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
    label: trimmed
  }
}

/**
 * Regex finding candidate file paths/names inside plain text prose.
 * Matches:
 *   - Windows paths (`C:\foo\bar.ts`)
 *   - POSIX/relative paths (`./src/App.tsx:42`, `/abs/path/file.md`, `dir/sub/file.py#L10`)
 *   - Bare filenames with extension (`package.json`, `report-2026.pdf`, `App.tsx:12`)
 *   - Known extensionless files (`Dockerfile`, `Makefile`, `.gitignore`, `.env.example`)
 */
const CANDIDATE_RE =
  /(?:[a-zA-Z]:[\\/][^\s()[\]{}<>"'`,;!?]+|(?:~\/|\.\.?\/|\/)?(?:[A-Za-z0-9_@.-]+[\\/])+[A-Za-z0-9_.-]+(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?|\b[A-Za-z0-9_][A-Za-z0-9_.-]*\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?|\b(?:Dockerfile|Makefile|GNUmakefile|Procfile|Gemfile|Rakefile|Brewfile|Justfile|Taskfile|Vagrantfile|Jenkinsfile)\b)/g

const TRAILING_PUNCT_RE = /[.,;:!?)'"}\]]+$/

/**
 * Split plain text into prose chunks and clickable file reference segments.
 * Preserves all non-file characters verbatim (never mutates punctuation).
 */
export function splitTextWithFileLinks(text: string): FileTextSegment[] {
  if (!text) return []
  const segments: FileTextSegment[] = []
  let lastIndex = 0
  CANDIDATE_RE.lastIndex = 0

  let match: RegExpExecArray | null
  while ((match = CANDIDATE_RE.exec(text)) !== null) {
    const rawMatch = match[0]
    const start = match.index

    // Skip if preceded by `://`, `@`, or an alphanumeric/slash/word char that
    // indicates we're in the middle of a URL or email (e.g. `https://example.com/a.js`
    // or `user@domain.com`).
    const beforeChar = start > 0 ? text[start - 1] : ''
    if (beforeChar === '@' || beforeChar === ':' || beforeChar === '/') {
      // Check if we're inside a URL like `https://...`
      const prefix = text.slice(Math.max(0, start - 16), start)
      if (/https?:\/\/\S*$/i.test(prefix) || /www\.\S*$/i.test(prefix) || /[\w.+-]+@$/.test(prefix)) {
        continue
      }
    }
    // Also check further back in the current whitespace-delimited token for `://` or `@`
    const tokenStart = text.lastIndexOf(' ', start) + 1
    const tokenPrefix = text.slice(tokenStart, start)
    if (tokenPrefix.includes('://') || tokenPrefix.includes('@') || /^www\./i.test(tokenPrefix)) {
      continue
    }

    // Trim trailing sentence punctuation (`report.pdf.` -> `report.pdf`)
    let candidate = rawMatch
    const punctMatch = TRAILING_PUNCT_RE.exec(candidate)
    if (punctMatch) {
      candidate = candidate.slice(0, candidate.length - punctMatch[0].length)
    }
    if (!candidate) continue

    const { path, line, col } = splitLocationSuffix(candidate)
    if (!isValidFilePath(path, true)) continue

    if (start > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, start) })
    }
    segments.push({
      type: 'file',
      raw: candidate,
      ref: {
        path,
        ...(line !== undefined ? { line } : {}),
        ...(col !== undefined ? { col } : {}),
        label: candidate
      }
    })
    lastIndex = start + candidate.length
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) })
  }
  return segments
}
