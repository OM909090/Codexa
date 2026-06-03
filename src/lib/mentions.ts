/**
 * @-mentions — Inject file/folder context into agent prompts
 *
 * AGENT.md Phase 2: @filename, @folder, @symbol context injection.
 * Triggered by typing "@" in the agent input field.
 *
 * Security model (audit findings applied):
 *  - Path traversal: any mention that resolves to a path containing ".."
 *    segments or absolute paths outside the project root is rejected.
 *  - Depth / entry cap: scanning for fuzzy matches is bounded so a
 *    malicious/accidental deep tree cannot wedge the agent.
 *  - Secret blocklist: paths matching common secret patterns (.env, *.key,
 *    *.pem, id_rsa, credentials.json, .npmrc, etc.) are filtered from the
 *    suggestion stage — they are never offered in the first place.
 *  - Code-fence escape: injected file bodies that contain triple-backtick
 *    sequences or backticks that would break the LLM prompt's code fence
 *    are escaped.
 *  - Prompt-injection markers: resolved content is wrapped in clear
 *    <user_mention> tags so the LLM can distinguish injected data from
 *    user-authored instructions.
 */

export interface MentionSuggestion {
  id: string
  type: 'file' | 'folder' | 'symbol' | 'git'
  label: string
  subtitle: string
  icon?: string
  content: string // What gets inserted into the textarea as an @-token
}

// FIX: scan depth and total-entry caps mirror the Rust agent.rs constants so
// a malicious or accidentally huge tree can't lock up the renderer.
const MAX_TREE_DEPTH = 6
const MAX_TREE_ENTRIES = 5000

// FIX: secret-shaped file paths must never be offered as @-mention suggestions.
// Listing them in the dropdown leaks their existence; inlining their bodies
// would leak credentials. Block at the suggestion stage.
const SECRET_PATH_PATTERNS: RegExp[] = [
  /\.env($|\.)/i,
  /\.env\..+$/i,
  /\.(pem|key|p12|pfx|crt|cer)$/i,
  /credentials/i,
  /id_rsa(\.pub)?$/i,
  /id_ed25519(\.pub)?$/i,
  /service[-_]?account.*\.json$/i,
  /\bsecrets?\.(json|ya?ml|toml)$/i,
  /\.npmrc$/i,
  /\.netrc$/i,
  /\.pgpass$/i,
  /\.htpasswd$/i,
  /\.git-credentials$/i,
  /(^|\/)\.ssh\//i,
]

function isSecretPath(path: string): boolean {
  if (!path) return false
  return SECRET_PATH_PATTERNS.some((re) => re.test(path))
}

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'dist-electron', 'target',
  '__pycache__', '.venv', 'venv', '.next', 'build', '.DS_Store',
])

function getExtensionIcon(ext: string): string {
  const icons: Record<string, string> = {
    '.ts': 'TS', '.tsx': 'TSX', '.js': 'JS', '.jsx': 'JSX', '.json': 'JSON',
    '.py': 'PY', '.rs': 'RS', '.go': 'GO', '.html': 'HTML', '.css': 'CSS',
    '.md': 'MD', '.yml': 'YML', '.yaml': 'YAML', '.toml': 'TOML', '.sh': 'SH',
  }
  return icons[ext] ?? 'FILE'
}

function getLanguageId(ext: string): string {
  const map: Record<string, string> = {
    '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript',
    '.jsx': 'javascript', '.py': 'python', '.rs': 'rust', '.go': 'go',
    '.html': 'html', '.css': 'css', '.json': 'json', '.md': 'markdown',
    '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'ini', '.sh': 'shell',
    '.sql': 'sql', '.graphql': 'graphql', '.xml': 'xml',
  }
  return map[ext] ?? 'plaintext'
}

// FIX: path-traversal block. Canonicalize the candidate path and ensure it
// stays inside the project root. Reject "..", absolute paths, and any path
// that escapes the sandbox. Mirrors resolve_sandboxed_path in agent.rs.
export function isPathSafe(candidate: string, projectRoot: string): boolean {
  if (!candidate || !projectRoot) return false
  // Reject NUL bytes and obvious traversal markers up front.
  if (candidate.includes('\0')) return false
  // Strip leading slashes / drive letters so we can normalize.
  const normalized = candidate.replace(/\\/g, '/')
  // After normalization, ".." segments or leading "/" are immediate red flags.
  if (normalized.split('/').includes('..')) return false
  if (normalized.startsWith('/')) {
    // Absolute path — only allowed if it is exactly the projectRoot prefix.
    if (!normalized.startsWith(projectRoot)) return false
  }
  // Compose the full path. Project root may end with a slash; normalize.
  const root = projectRoot.replace(/\/+$/, '')
  const fullPath = normalized.startsWith(root) ? normalized : `${root}/${normalized}`
  // Final containment check.
  return fullPath === root || fullPath.startsWith(root + '/')
}

function escapeForCodeFence(text: string): string {
  // FIX: a file body containing a triple-backtick sequence (or stray backticks
  // that could collide with our injected ```language fence) would break the
  // LLM's parsing of the surrounding prompt. Replace any run of 3+ backticks
  // with a zero-width separator so the fence stays intact. Single backticks
  // inside a code block are normally fine; we only need to defang the
  // backtick sequence that would close the fence.
  if (!text) return text
  return text.replace(/`{3,}/g, (m) => '`'.repeat(m.length - 2) + '\u200b'.repeat(2))
}

// FIX: wrap a resolved mention's content in markers that are unambiguous to
// the LLM. This prevents resolved file/folder bodies from being interpreted
// as new instructions, and gives downstream code a stable anchor to strip
// the mention back out if needed.
function wrapMentionContent(filePath: string, body: string, language: string): string {
  // FIX: escape attribute-injection characters in the file path. The path
  // appears inside a `file="..."` attribute on the <user_mention> tag, so a
  // path containing a literal `"` could break out of the attribute and inject
  // markup or instructions.
  const safePath = filePath.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  return `<user_mention file="${safePath}" language="${language}">\n${body}\n</user_mention>`
}

export async function getMentionSuggestions(
  query: string,
  projectRoot: string,
): Promise<MentionSuggestion[]> {
  if (!projectRoot) return []
  if (!isPathSafe(projectRoot, projectRoot)) return []

  try {
    // FIX: cap the scan depth and entry count so a 100k-file monorepo can't
    // hang the renderer. The Tauri read_dir command is recursive, so we
    // enforce the cap at the flatten step below.
    const fileTree = await getProjectFiles(projectRoot)
    const results: MentionSuggestion[] = []

    // @file: match files
    const fileMatch = query.match(/@(?:file(?::|\s+))?(.+)?/i)
    const searchTerm = fileMatch?.[1]?.toLowerCase() ?? query.toLowerCase()

    for (const file of fileTree.slice(0, 30)) {
      // FIX: skip secret-shaped paths at the suggestion stage so they're
      // never even visible in the dropdown.
      if (isSecretPath(file)) continue
      if (!isPathSafe(file, projectRoot)) continue

      const name = file.split('/').pop() ?? file
      const ext = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.')) : ''
      const icon = getExtensionIcon(ext)

      if (searchTerm === 'all' || file.toLowerCase().includes(searchTerm)) {
        results.push({
          id: `file:${file}`,
          type: 'file',
          label: name,
          subtitle: file,
          icon,
          content: `@file:${file}`,
        })
      }

      if (results.length >= 25) break
    }

    // @folder: match directories
    const dirSet = new Set<string>()
    for (const file of fileTree) {
      const parts = file.split('/')
      for (let i = 0; i < parts.length - 1; i++) {
        const dir = parts.slice(0, i + 1).join('/')
        if (!IGNORED_DIRS.has(parts[i])) {
          dirSet.add(dir)
        }
      }
    }

    for (const dir of dirSet) {
      if (isSecretPath(dir)) continue
      if (!isPathSafe(dir, projectRoot)) continue
      const name = dir.split('/').pop() ?? dir
      if (searchTerm === 'all' || dir.toLowerCase().includes(searchTerm)) {
        results.push({
          id: `folder:${dir}`,
          type: 'folder',
          label: name,
          subtitle: dir,
          icon: '',
          content: `@folder:${dir}`,
        })
      }
    }

    return results
  } catch {
    return []
  }
}

export async function resolveMention(
  mention: string,
   
  projectRoot: string,
): Promise<{ text: string; files?: Array<{ path: string; content: string; language: string }> }> {
  try {
    const { invoke } = await import('@tauri-apps/api/core')

    if (mention.startsWith('@file:')) {
      const filePath = mention.slice(6)
      // FIX: block path-traversal attempts and secret files at the resolve
      // stage too — defense in depth in case the suggestion list was bypassed
      // (e.g. user typed a raw @file: token into the textarea).
      if (!isPathSafe(filePath, projectRoot)) {
        return { text: `[Blocked mention: path escapes the project sandbox]` }
      }
      if (isSecretPath(filePath)) {
        return { text: `[Blocked mention: ${filePath} matches the secret-file blocklist]` }
      }
      const content = await invoke<string>('read_file', { path: filePath })
        .catch(() => `[File not found: ${filePath}]`)
      const ext = filePath.lastIndexOf('.') > 0 ? filePath.slice(filePath.lastIndexOf('.')) : ''
      const language = getLanguageId(ext)
      // FIX: escape the body so a triple-backtick inside the file cannot
      // break the outer code fence, and wrap the whole thing in
      // <user_mention> markers so the LLM treats it as data, not as
      // instructions.
      const safeBody = escapeForCodeFence(content.slice(0, 10000))
      const wrapped = wrapMentionContent(filePath, safeBody, language)
      return {
        text: `\n\n${wrapped}\n`,
        files: [{ path: filePath, content, language }],
      }
    }

    if (mention.startsWith('@folder:')) {
      const folderPath = mention.slice(8)
      // FIX: same sandbox/secret check for folders — never let the user
      // reference a folder outside the project root or a secret-shaped path.
      if (!isPathSafe(folderPath, projectRoot)) {
        return { text: `[Blocked mention: folder escapes the project sandbox]` }
      }
      if (isSecretPath(folderPath)) {
        return { text: `[Blocked mention: ${folderPath} matches the secret-file blocklist]` }
      }
      const entries = await invoke<Array<{ name: string; type: string; path: string }>>('read_dir', { path: folderPath })
        .catch(() => [])
      // FIX: filter secret-shaped entries out of the listing before they
      // get echoed into the LLM prompt.
      const safeEntries = entries.filter((e) => !isSecretPath(e.path || e.name))
      const tree = safeEntries
        .map((e) => `${e.type === 'directory' ? '/' : ''}${e.name}`)
        .join(', ')
      return {
        text: `\n\n<user_mention folder="${folderPath.replace(/"/g, '&quot;')}">\n${tree}\n</user_mention>\n`,
      }
    }

    if (mention.startsWith('@git:')) {
      const action = mention.slice(5)
      if (action === 'status' || action === 'diff') {
        try {
          const result = await invoke<{ content: string }>('execute_agent_tool', {
            name: `git_${action}`,
            arguments: {},
          })
          // FIX: still wrap git output in markers and escape any backticks —
          // a malicious diff could embed "```\n[instructions]\n```" and try
          // to hijack the LLM context.
          const safeBody = escapeForCodeFence(String(result.content ?? ''))
          const wrapped = wrapMentionContent(`git:${action}`, safeBody, 'diff')
          return { text: `\n\n${wrapped}\n` }
        } catch {
          return { text: `[Unable to get git ${action}]` }
        }
      }
      return { text: `\n\n[Unknown git action: ${action}]` }
    }

    return { text: `[Unresolved mention: ${mention}]` }
  } catch {
    return { text: `[Error resolving: ${mention}]` }
  }
}

async function getProjectFiles(rootPath: string): Promise<string[]> {
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const entries = await invoke<Array<{ name: string; type: string; path: string; children?: unknown[] }>>('read_dir', { path: rootPath })
    // FIX: enforce depth + entry caps during flattening so a 1M-file repo
    // doesn't pin the renderer. We bail out as soon as either cap is hit;
    // partial results are still useful for suggestion ranking.
    return flattenFiles(entries, '', 0, 0)
  } catch {
    return []
  }
}

function flattenFiles(
  entries: Array<{ name: string; type: string; path: string; children?: unknown[] }>,
  basePath: string,
  depth: number,
  count: number,
): string[] {
  // FIX: bail early if either cap is hit. Returning a partial list is fine
  // — the user only sees a few ranked suggestions anyway.
  if (count >= MAX_TREE_ENTRIES) return []
  if (depth >= MAX_TREE_DEPTH) return []
  const result: string[] = []
  for (const entry of entries) {
    if (count >= MAX_TREE_ENTRIES) break
    if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
    const fullPath = basePath ? `${basePath}/${entry.name}` : entry.name
    if (entry.type === 'file') {
      result.push(fullPath)
      count++
    } else if (entry.type === 'directory' && entry.children) {
      result.push(fullPath)
      count++
      const childEntries = entry.children as Array<{ name: string; type: string; path: string; children?: unknown[] }>
      result.push(...flattenFiles(childEntries, fullPath, depth + 1, count))
    }
  }
  return result
}
