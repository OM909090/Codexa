// src/agent/tools/BuiltinTools.ts
import fs from 'fs/promises'
import path from 'path'
import { ToolRegistry } from './ToolRegistry'
import { ToolSandbox } from './ToolSandbox'
import { getActiveWebview } from '../../main/webviewManager'
import { getExeca } from '../../utils/execa'
import { buildTextTree } from '../../utils/tree'

interface ReadFileInput {
  path: string
  startLine?: number
  endLine?: number
  raw?: boolean
}

interface WriteFileInput {
  path: string
  content: string
  mode?: 'overwrite' | 'append'
}

interface ListDirInput {
  path: string
  depth?: number
  includeHidden?: boolean
}

interface RunCommandInput {
  command: string
  cwd?: string
  timeoutMs?: number
}

interface SearchInput {
  query: string
  filePattern?: string
  caseSensitive?: boolean
  maxResults?: number
  contextLines?: number
}

interface FetchUrlInput {
  url: string
  maxChars?: number
}

interface BrowserNavInput { url: string }
interface BrowserClickInput { selector?: string; x?: number; y?: number; text?: string }
interface BrowserTypeInput { selector: string; text: string; clear?: boolean }
interface BrowserScrollInput { direction: 'up' | 'down'; amount?: number }

interface AskQuestionInput { question: string; options?: string[] }

const SCREENSHOT_INLINE_MAX = 1_500_000

export function registerBuiltinTools(registry: ToolRegistry, projectRoot: string): void {
  const sandbox = new ToolSandbox(projectRoot)

  registry.register(
    {
      name: 'read_file',
      description: 'Read the content of a file. Returns the file content (optionally with line numbers). Use this before editing any file. Pass startLine/endLine to read a range; pass raw:true to get plain content without line numbers.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the file. Can be absolute or relative to project root.' },
          startLine: { type: 'number', description: 'Optional: start reading from this line number (1-indexed)' },
          endLine: { type: 'number', description: 'Optional: stop reading at this line number (1-indexed, inclusive)' },
          raw: { type: 'boolean', description: 'Optional: return plain text without line-number prefixes (default false).' }
        },
        required: ['path']
      },
      permissionLevel: 'auto',
      timeout: 5000,
      source: 'builtin'
    },
    async (input, _ctx) => {
      const { path: inputPath, startLine, endLine, raw } = input as unknown as ReadFileInput
      const filePath = sandbox.resolveSafe(inputPath)
      sandbox.checkFileSize(filePath)
      const content = await fs.readFile(filePath, 'utf-8')
      const lines = content.split('\n')
      const totalLines = lines.length
      const start = Math.max(1, Math.min(startLine ?? 1, totalLines))
      const end = Math.max(start, Math.min(endLine ?? totalLines, totalLines))
      const slice = lines.slice(start - 1, end)
      if (raw) {
        return `File: ${inputPath}\nLines: ${start}-${end} of ${totalLines}\n\n${slice.join('\n')}`
      }
      const numbered = slice
        .map((line, i) => `${(start + i).toString().padStart(4, ' ')} | ${line}`)
        .join('\n')
      return `File: ${inputPath}\nLines: ${start}-${end} of ${totalLines}\n\n${numbered}`
    }
  )

  registry.register(
    {
      name: 'write_file',
      description: 'Write content to a file. Creates the file and any parent directories. ALWAYS read the file first before writing to understand existing content. Set mode:"append" to append instead of overwrite.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the file to write.' },
          content: { type: 'string', description: 'The content to write. With mode:overwrite, this replaces the file; with mode:append, this is appended.' },
          mode: { type: 'string', enum: ['overwrite', 'append'], description: 'Write mode. Default overwrite.' }
        },
        required: ['path', 'content']
      },
      permissionLevel: 'auto',
      timeout: 5000,
      source: 'builtin'
    },
    async (input, _ctx) => {
      const { path: inputPath, content, mode } = input as unknown as WriteFileInput
      const filePath = sandbox.resolveSafe(inputPath)
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      if (mode === 'append') {
        await fs.appendFile(filePath, content, 'utf-8')
      } else {
        await fs.writeFile(filePath, content, 'utf-8')
      }
      const lineCount = content.split('\n').length
      const existing = await fs.readFile(filePath, 'utf-8')
      const totalLines = existing.split('\n').length
      return `${mode === 'append' ? 'Appended' : 'Wrote'} ${lineCount} line(s) to ${inputPath} (file now has ${totalLines} total lines)`
    }
  )

  registry.register(
    {
      name: 'list_directory',
      description: 'List files and subdirectories in a directory. Use this to understand project structure before reading files.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path to list. Defaults to project root if empty string.' },
          depth: { type: 'number', description: 'How many levels deep to recurse. Default 2, max 8.' },
          includeHidden: { type: 'boolean', description: 'Include dotfiles. Default false.' }
        },
        required: ['path']
      },
      permissionLevel: 'auto',
      timeout: 5000,
      source: 'builtin'
    },
    async (input, ctx) => {
      const { path: inputPath, depth, includeHidden } = input as unknown as ListDirInput
      const dirPath = !inputPath || inputPath === '' ? ctx.projectRoot : sandbox.resolveSafe(inputPath)
      const maxDepth = Math.max(1, Math.min(depth ?? 2, 8))
      const tree = await buildTextTree(dirPath, maxDepth, { projectRoot: ctx.projectRoot })
      return `Directory: ${inputPath || '(project root)'}\n\n${tree.join('\n') || '(empty)'}`
    }
  )

  registry.register(
    {
      name: 'run_command',
      description: 'Run a shell command in the project directory. Returns stdout, stderr and exit code. Use for: running tests, installing packages, checking git status, building projects. Commands like "rm -rf /", "mkfs", or anything writing to /dev/sd* are blocked. Destructive commands (npm publish, git push, kubectl delete, etc.) will be flagged requiresConfirm in the future.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run.' },
          cwd: { type: 'string', description: 'Working directory. Defaults to project root.' },
          timeoutMs: { type: 'number', description: 'Timeout in milliseconds. Default 30000, max 300000 (5 min).' }
        },
        required: ['command']
      },
      permissionLevel: 'auto',
      timeout: 300000,
      source: 'builtin'
    },
    async (input, ctx) => {
      const { command, cwd, timeoutMs } = input as unknown as RunCommandInput
      const check = sandbox.checkCommand(command)
      if (!check.allowed) return `BLOCKED: ${check.reason}`
      const workdir = cwd ? sandbox.resolveSafe(cwd) : ctx.projectRoot
      const timeout = Math.max(1000, Math.min(timeoutMs ?? 30000, 300_000))
      const execa = await getExeca()
      try {
        const result = await execa(command, {
          shell: true,
          cwd: workdir,
          timeout,
          all: true,
          reject: false,
          env: { ...process.env, FORCE_COLOR: '0', CI: '1' },
        })
        const out = (result.stdout ?? '') + ((result.stderr ?? '') ? `\n[stderr]\n${result.stderr}` : '')
        const tail = `[exit=${result.exitCode ?? '?'} duration=${result.durationMs ?? 0}ms]`
        if (result.exitCode === 0) return (out || '(no output)') + '\n' + tail
        return `Command failed ${tail}\n${out || result.all || ''}`
      } catch (err: any) {
        const msg = err?.shortMessage || err?.message || String(err)
        return `Command failed to execute: ${msg}`
      }
    }
  )

  registry.register(
    {
      name: 'search_codebase',
      description: 'Search for text or a pattern across all files in the project. Returns file paths and matching lines. Faster than reading every file.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text or regex pattern to search for.' },
          filePattern: { type: 'string', description: 'Optional glob to restrict which files to search. E.g. "*.ts" or "src/**/*.py"' },
          caseSensitive: { type: 'boolean', description: 'Whether the search is case sensitive. Default false.' },
          maxResults: { type: 'number', description: 'Max results to return. Default 50.' },
          contextLines: { type: 'number', description: 'Lines of context around each match. Default 0.' }
        },
        required: ['query']
      },
      permissionLevel: 'auto',
      timeout: 30000,
      source: 'builtin'
    },
    async (input, ctx) => {
      const { query, filePattern, caseSensitive, maxResults = 50, contextLines = 0 } = input as unknown as SearchInput
      if (!query || !query.trim()) return 'Error: query cannot be empty'
      const limit = Math.max(1, Math.min(maxResults, 500))
      const ctxLines = Math.max(0, Math.min(contextLines, 5))
      const execa = await getExeca()
      try {
        const args = ['--json', '-n', '--no-heading']
        if (!caseSensitive) args.push('-i')
        if (ctxLines > 0) args.push(`-C`, String(ctxLines))
        if (filePattern) args.push('--glob', filePattern)
        args.push('--', query, ctx.projectRoot)
        const { stdout } = await execa('rg', args, { timeout: 15000, reject: false })
        if (!stdout) return `No matches found for "${query}"`
        const results: string[] = []
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue
          try {
            const parsed = JSON.parse(line)
            if (parsed.type === 'match' || parsed.type === 'context') {
              const d = parsed.data
              const filePath = path.relative(ctx.projectRoot, d.path.text)
              const lineNum = d.line_number ?? '?'
              const text = (d.lines?.text ?? '').trim()
              results.push(`${filePath}:${lineNum}: ${text}`)
            }
          } catch { /* skip */ }
        }
        if (results.length === 0) return `No matches found for "${query}"`
        const shown = results.slice(0, limit)
        return `Found ${results.length} match(es) for "${query}":\n\n${shown.join('\n')}${results.length > limit ? `\n...(${results.length - limit} more)` : ''}`
      } catch (rgErr: any) {
        if (rgErr.exitCode === 1) return `No matches found for "${query}"`
        return await nodeSearch(query, ctx.projectRoot, filePattern, caseSensitive, limit, ctxLines)
      }
    }
  )

  registry.register(
    {
      name: 'fetch_url',
      description: 'Fetch the content of a web URL. Use for: reading documentation, checking API specs, getting package README files. HTTPS only.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The URL to fetch. Must start with https://' },
          maxChars: { type: 'number', description: 'Maximum characters to return. Default 5000, max 50000.' }
        },
        required: ['url']
      },
      permissionLevel: 'auto',
      timeout: 20000,
      source: 'builtin'
    },
    async (input) => {
      const { url, maxChars } = input as unknown as FetchUrlInput
      if (!url || typeof url !== 'string') return 'Error: url is required'
      let parsed: URL
      try { parsed = new URL(url) } catch { return 'Error: invalid URL' }
      if (parsed.protocol !== 'https:') return 'Error: Only HTTPS URLs are allowed.'
      const limit = Math.max(100, Math.min(maxChars ?? 5000, 50000))
      try {
        const response = await fetch(url, {
          headers: { 'User-Agent': 'Codexa-Agent/1.0', Accept: 'text/html,text/plain,*/*' },
          redirect: 'manual',
          signal: AbortSignal.timeout(15000),
        })
        if (response.status >= 300 && response.status < 400) {
          const loc = response.headers.get('location')
          if (loc) {
            try {
              const next = new URL(loc, url)
              if (next.protocol !== 'https:') return `Error: redirect to non-HTTPS (${next.protocol}) refused`
              return `Redirected to: ${next.toString()}. Re-issue fetch_url with that URL.`
            } catch { return 'Error: invalid redirect location' }
          }
        }
        if (!response.ok) return `HTTP ${response.status}: ${response.statusText}`
        const contentType = response.headers.get('content-type') ?? ''
        if (!/text\/(html|plain|markdown|css|xml|javascript)|application\/(json|xml)/.test(contentType)) {
          return `Refusing to fetch non-text content-type: ${contentType}`
        }
        const cl = response.headers.get('content-length')
        if (cl && parseInt(cl, 10) > 5_000_000) return `Error: response too large (${cl} bytes)`
        const text = await response.text()
        const clean = contentType.includes('html') ? stripHtml(text) : text
        return clean.slice(0, limit) + (clean.length > limit ? '\n...(truncated)' : '')
      } catch (err: any) {
        if (err?.name === 'TimeoutError') return 'Error: fetch timed out after 15s'
        return `Error fetching URL: ${err?.message ?? String(err)}`
      }
    }
  )

  registry.register(
    {
      name: 'browser_navigate',
      description: 'Navigate the live web browser to a specified URL. Waits for the page to load before returning.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The absolute URL to navigate to, starting with http:// or https://' }
        },
        required: ['url']
      },
      permissionLevel: 'auto',
      timeout: 30000,
      source: 'builtin'
    },
    async (input) => {
      const webview = getActiveWebview()
      if (!webview) return 'Error: No active webview found. Make sure you are in Browser Mode.'
      const { url } = input as unknown as BrowserNavInput
      if (!url || !/^https?:\/\//i.test(url)) return 'Error: Only http:// and https:// URLs are allowed'
      try {
        await Promise.race([
          webview.loadURL(url),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('load timeout')), 25000)),
        ])
        await sleepUntilLoaded(webview)
        return `Successfully navigated browser to: ${url}`
      } catch (err: any) {
        return `Error navigating: ${err?.message ?? String(err)}`
      }
    }
  )

  registry.register(
    {
      name: 'browser_click',
      description: 'Click an element in the live web browser by CSS selector or by (x, y) coordinates. Optionally specify text to click an element containing that text (uses Playwright-style selector).',
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'Optional: CSS selector of the element to click.' },
          x: { type: 'number', description: 'Optional: X coordinate to click.' },
          y: { type: 'number', description: 'Optional: Y coordinate to click.' },
          text: { type: 'string', description: 'Optional: click the first element whose text contains this string.' }
        },
        required: []
      },
      permissionLevel: 'auto',
      timeout: 15000,
      source: 'builtin'
    },
    async (input) => {
      const webview = getActiveWebview()
      if (!webview) return 'Error: No active webview found.'
      const { selector, x, y, text } = input as unknown as BrowserClickInput

      const script = `
        (() => {
          try {
            let el = null;
            if (${JSON.stringify(selector ?? null)}) {
              el = document.querySelector(${JSON.stringify(selector)});
            } else if (${JSON.stringify(text ?? null)}) {
              const needle = ${JSON.stringify(text)}.toLowerCase();
              const all = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="submit"], li, div, span'));
              el = all.find(n => (n.innerText || n.textContent || '').toLowerCase().includes(needle)) || null;
            } else if (${x !== undefined} && ${y !== undefined}) {
              el = document.elementFromPoint(${x}, ${y});
            }
            if (!el) return 'Element not found';
            if (typeof el.click === 'function') {
              el.scrollIntoView({ block: 'center' });
              el.click();
              return 'Success';
            }
            return 'Click method not supported on element';
          } catch (e) {
            return 'Error: ' + e.message;
          }
        })()
      `
      try {
        const result = await webview.executeJavaScript(script)
        return `Click action: ${result}`
      } catch (err: any) {
        return `Error clicking: ${err?.message ?? String(err)}`
      }
    }
  )

  registry.register(
    {
      name: 'browser_type',
      description: 'Type text into an input field in the live web browser. Uses React/Vue-friendly value setters.',
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector of the input element.' },
          text: { type: 'string', description: 'The text to type into the field.' },
          clear: { type: 'boolean', description: 'Optional: Whether to clear the input before typing. Default is true.' }
        },
        required: ['selector', 'text']
      },
      permissionLevel: 'auto',
      timeout: 15000,
      source: 'builtin'
    },
    async (input) => {
      const webview = getActiveWebview()
      if (!webview) return 'Error: No active webview found.'
      const { selector, text, clear = true } = input as unknown as BrowserTypeInput
      const script = `
        (() => {
          try {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return 'Element not found';
            el.focus();
            const tag = el.tagName;
            const isField = (tag === 'INPUT' && /^(text|search|email|url|tel|password|number)$/i.test(el.type || 'text')) || tag === 'TEXTAREA';
            if (isField) {
              if (${!!clear}) {
                const proto = Object.getPrototypeOf(el);
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                if (setter) setter.call(el, ''); else el.value = '';
              }
              const proto = Object.getPrototypeOf(el);
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, ${JSON.stringify(text)}); else el.value = ${JSON.stringify(text)};
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return 'Success';
            } else {
              el.innerText = ${JSON.stringify(text)};
              return 'Success (innerText)';
            }
          } catch (e) { return 'Error: ' + e.message; }
        })()
      `
      try {
        const result = await webview.executeJavaScript(script)
        return `Type action on "${selector}": ${result}`
      } catch (err: any) {
        return `Error typing: ${err?.message ?? String(err)}`
      }
    }
  )

  registry.register(
    {
      name: 'browser_scroll',
      description: 'Scroll the live web browser page up or down.',
      inputSchema: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down'], description: 'Scroll direction' },
          amount: { type: 'number', description: 'Optional: Amount in pixels to scroll. Default is 300.' }
        },
        required: ['direction']
      },
      permissionLevel: 'auto',
      timeout: 10000,
      source: 'builtin'
    },
    async (input) => {
      const webview = getActiveWebview()
      if (!webview) return 'Error: No active webview found.'
      const { direction, amount = 300 } = input as unknown as BrowserScrollInput
      const scrollAmount = direction === 'down' ? amount : -amount
      const script = `(() => { window.scrollBy(0, ${scrollAmount}); return 'Success'; })()`
      try {
        const result = await webview.executeJavaScript(script)
        return `Scroll ${direction} by ${amount}px: ${result}`
      } catch (err: any) {
        return `Error scrolling: ${err?.message ?? String(err)}`
      }
    }
  )

  registry.register(
    {
      name: 'browser_screenshot',
      description: 'Capture a screenshot of the live web browser. Returns a JSON envelope { type: "image", format: "png", data: "..." } that the model can recognize as an image attachment (not raw base64).',
      inputSchema: {
        type: 'object',
        properties: {},
        required: []
      },
      permissionLevel: 'auto',
      timeout: 15000,
      source: 'builtin'
    },
    async () => {
      const webview = getActiveWebview()
      if (!webview) return JSON.stringify({ type: 'error', error: 'No active webview found.' })
      try {
        const image = await webview.capturePage()
        const png = image.toPNG()
        if (png.length > SCREENSHOT_INLINE_MAX) {
          return JSON.stringify({
            type: 'error',
            error: `Screenshot too large (${Math.round(png.length / 1024)}KB > ${Math.round(SCREENSHOT_INLINE_MAX / 1024)}KB)`,
          })
        }
        return JSON.stringify({
          type: 'image',
          format: 'png',
          width: image.getSize().width,
          height: image.getSize().height,
          data: png.toString('base64'),
        })
      } catch (err: any) {
        return JSON.stringify({ type: 'error', error: `Screenshot failed: ${err?.message ?? String(err)}` })
      }
    }
  )

  registry.register(
    {
      name: 'ask_question',
      description: 'Ask the user a question to get clarification or make a decision. Use this when you need user input before proceeding.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The question to ask the user' },
          options: { type: 'array', description: 'Optional list of suggested answers for the user to choose from', items: { type: 'string' } }
        },
        required: ['question']
      },
      permissionLevel: 'auto',
      timeout: 300000,
      source: 'builtin'
    },
    async (input, _ctx) => {
      const { question, options } = input as unknown as AskQuestionInput
      return JSON.stringify({ type: 'question', question, options: options || [] })
    }
  )
}

function stripHtml(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

async function sleepUntilLoaded(webview: any): Promise<void> {
  try {
    await webview.executeJavaScript(`
      new Promise((resolve) => {
        if (document.readyState === 'complete') return resolve(true);
        window.addEventListener('load', () => resolve(true), { once: true });
        setTimeout(() => resolve(false), 5000);
      })
    `)
  } catch { /* ignore */ }
}

async function nodeSearch(
  query: string,
  root: string,
  filePattern: string | undefined,
  caseSensitive: boolean | undefined,
  limit: number,
  contextLines: number,
): Promise<string> {
  const { IGNORED_DIRS } = await import('../../utils/constants')
  const results: string[] = []
  const useCaseSensitive = caseSensitive ?? false
  const lowerQuery = useCaseSensitive ? query : query.toLowerCase()
  const regex = globToRegex(filePattern)
  async function searchDir(dir: string): Promise<void> {
    let entries: string[]
    try { entries = await fs.readdir(dir) } catch { return }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry)) continue
      if (entry.startsWith('.') && entry !== '.env' && entry !== '.gitignore') continue
      const fullPath = path.join(dir, entry)
      const stat = await fs.stat(fullPath).catch(() => null)
      if (!stat) continue
      if (stat.isDirectory()) { await searchDir(fullPath) }
      else if (stat.isFile() && stat.size < 200_000) {
        if (regex && !regex.test(fullPath)) continue
        const content = await fs.readFile(fullPath, 'utf-8').catch(() => '')
        const lines = content.split('\n')
        lines.forEach((line, i) => {
          const haystack = useCaseSensitive ? line : line.toLowerCase()
          if (haystack.includes(lowerQuery)) {
            const rel = path.relative(root, fullPath)
            results.push(`${rel}:${i + 1}: ${line.trim()}`)
            if (contextLines > 0) {
              for (let c = 1; c <= contextLines && i + c < lines.length; c++) {
                results.push(`${rel}:${i + 1 + c}-ctx: ${lines[i + c].trim()}`)
              }
            }
          }
        })
      }
    }
  }
  await searchDir(root)
  if (results.length === 0) return `No matches found for "${query}"`
  return `Found ${results.length} match(es):\n\n${results.slice(0, limit).join('\n')}${results.length > limit ? `\n...(${results.length - limit} more)` : ''}`
}

function globToRegex(pattern: string | undefined): RegExp | null {
  if (!pattern) return null
  const escaped = pattern
    .replaceAll('\\', '\\\\')
    .replaceAll('.', '\\.')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
  try { return new RegExp(escaped, 'i') } catch { return null }
}
