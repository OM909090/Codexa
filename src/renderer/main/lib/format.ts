/** Shared formatting helpers used across views. */

/** `12345` → `12.3K`, `0` → `0`. */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

/** Cost in USD with adaptive precision. */
export function formatCost(usd: number | undefined): string {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return '$0.00'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

/**
 * Format a cost that may be UNKNOWN rather than zero.
 *
 * Only OpenRouter reports per-token pricing through `/models`; for every other
 * provider (all local servers, most hosted APIs) the cost of a call cannot be
 * computed and is recorded as 0. Rendering that as `$0.00` states, falsely, that
 * the run was free.
 *
 * `tokens > 0 && usd === 0` is the discriminator: a call that consumed tokens has
 * a real price, so a zero there means "not priced", not "free". A genuinely free
 * local model reads `—` too, which is accurate — it has no per-token price.
 */
export function formatCostOrUnknown(usd: number | undefined, tokens: number): string {
  const cost = usd == null || !Number.isFinite(usd) ? 0 : usd
  if (cost <= 0 && tokens > 0) return '—'
  return formatCost(cost)
}

/** Relative time: `now`, `2m`, `1h`, `3d`, else short date. */
export function formatRelativeTime(createdAt: number): string {
  const diff = Date.now() - createdAt
  const minutes = Math.floor(diff / 60_000)
  const hours = Math.floor(diff / 3_600_000)
  const days = Math.floor(diff / 86_400_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (hours < 24) return `${hours}h`
  if (days < 30) return `${days}d`
  return new Date(createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/** Time-group bucket label for session lists. */
export function timeGroup(createdAt: number): 'Today' | 'Yesterday' | 'Last 7 days' | 'Older' {
  const now = new Date()
  const d = new Date(createdAt)
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfYesterday = startOfToday - 86_400_000
  const startOfWeek = startOfToday - 6 * 86_400_000
  if (createdAt >= startOfToday) return 'Today'
  if (createdAt >= startOfYesterday) return 'Yesterday'
  if (createdAt >= startOfWeek) return 'Last 7 days'
  void d
  return 'Older'
}

/**
 * Render an IPC error for a toast.
 *
 * Electron wraps a main-process throw as
 * `Error invoking remote method 'x': Error: <real message>`, so the useful part
 * is stripped out of that envelope. Falls back to `fallback` when there is no
 * message to show.
 */
export function errorText(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (!raw) return fallback
  const unwrapped = raw.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^Error:\s*/, '').trim()
  return unwrapped || fallback
}

/** Truncate a string to `max` chars with an ellipsis. */
export function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** Pretty-print a tool input object for previews. */
export function previewToolInput(input: Record<string, unknown> | undefined): string {
  if (!input) return ''
  try {
    const json = JSON.stringify(input, null, 2)
    return json.length > 600 ? `${json.slice(0, 600)}…` : json
  } catch {
    return String(input)
  }
}

/** Basename of a file path (handles both / and \ separators). */
export function basename(p: string): string {
  const parts = String(p).split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? String(p)
}

/** `1536` → `1.5 KB`. File size for the explorer's detail column. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`
}

/**
 * Map a tool call to a minimal, human "verb + target" label (Cursor-style):
 *   read_file → { verb: 'Read', target: 'MessageList.tsx' }
 *   write_file → { verb: 'Edited', target: 'App.css' }
 *   run_command → { verb: 'Ran', target: 'npm run build' }
 * Falls back to a humanized tool name so unknown/MCP tools still read cleanly.
 */
export function describeTool(
  name: string | undefined | null,
  input: Record<string, unknown> | undefined | null
): { verb: string; target: string } {
  const safeName = typeof name === 'string' ? name.trim() : ''
  const s = (v: unknown): string => (typeof v === 'string' ? v : '')
  const inp = input && typeof input === 'object' ? input : {}
  const path = s(inp.path) || s(inp.file) || s(inp.filename)
  const cmd = s(inp.command) || s(inp.cmd)
  const query = s(inp.query) || s(inp.q) || s(inp.pattern)
  const url = s(inp.url)
  const text = s(inp.text)

  const file = path ? basename(path) : ''

  if (!safeName) {
    return { verb: 'Ran', target: file || truncate(cmd || query || url, 52) || 'tool' }
  }

  // `read_file` is polymorphic: ONE file (optionally a 1-based offset/limit line
  // range) or MANY at once via `paths`. Surface which — a line range reads as
  // "file (lines a–b)"; a batch reads as "N files" (the names are listed in the
  // expanded card) — instead of a bare "Read".
  if (safeName === 'read_file') {
    const paths = Array.isArray(inp.paths) ? (inp.paths as unknown[]).filter((p): p is string => typeof p === 'string') : []
    if (paths.length > 1) return { verb: 'Read', target: `${paths.length} files` }
    const only = paths[0] ?? path
    const f = only ? basename(only) : 'file'
    const offset = typeof inp.offset === 'number' && inp.offset > 0 ? Math.floor(inp.offset) : 0
    const limit = typeof inp.limit === 'number' && inp.limit > 0 ? Math.floor(inp.limit) : 0
    if (offset || limit) {
      const start = offset || 1
      return { verb: 'Read', target: limit ? `${f} (lines ${start}–${start + limit - 1})` : `${f} (from line ${start})` }
    }
    return { verb: 'Read', target: f }
  }

  const map: Record<string, { verb: string; target: string }> = {
    write_file: { verb: 'Wrote', target: file },
    edit_file: { verb: 'Edited', target: file },
    // A batched `edit_many` reads as "N files" (the names are listed in the
    // expanded card), mirroring the `read_file` batch treatment above.
    edit_many: {
      verb: 'Edited',
      target: Array.isArray(inp.edits)
        ? (() => {
            const files = new Set(
              (inp.edits as unknown[])
                .map((e) => ((e as Record<string, unknown> | null)?.['path']))
                .filter((p): p is string => typeof p === 'string' && p.length > 0)
            )
            return files.size > 1 ? `${files.size} files` : files.size === 1 ? basename([...files][0]!) : 'files'
          })()
        : 'files'
    },
    create_file: { verb: 'Created', target: file },
    apply_patch: { verb: 'Patched', target: file },
    list_files: { verb: 'Listed', target: file || 'directory' },
    search_workspace: { verb: 'Searched', target: truncate(query, 52) },
    parallel_web_search: { verb: 'Searched', target: truncate(query, 52) || 'the web' },
    web_search: { verb: 'Searched', target: truncate(query, 52) || 'the web' },
    web_extract: { verb: 'Fetched', target: truncate(url, 52) || 'web pages' },
    web_fetch: { verb: 'Fetched', target: truncate(url, 52) || 'web page' },
    // `name`/`capability` come from the tool INPUT here, not the tool's own name.
    discover_mcp_servers: { verb: 'Searched', target: truncate(s(inp.capability), 44) || 'the MCP registry' },
    inspect_mcp_server: { verb: 'Inspected', target: truncate(s(inp.name), 44) || 'an MCP server' },
    install_mcp_server: { verb: 'Installed', target: truncate(s(inp.name), 44) || 'an MCP server' },
    write_todos: { verb: 'Updated', target: 'the plan' },
    load_tools: { verb: 'Loaded', target: 'more tools' },
    transcribe_audio: { verb: 'Transcribed', target: file || 'audio' },
    synthesize_speech: { verb: 'Spoke', target: truncate(text, 40) || 'a line' },
    report_issue: { verb: 'Reported', target: 'an issue' },
    ask_questions: { verb: 'Asked', target: 'you a question' },
    message_agent: { verb: 'Messaged', target: `the ${truncate(s(inp.to), 24) || 'agent'}` },
    send_file: { verb: 'Sent', target: truncate(s(inp.source) || s(inp.to), 40) || 'a file' },
    list_dir: { verb: 'Listed', target: file || 'directory' },
    run_command: { verb: 'Ran', target: truncate(cmd, 52) },
    search_files: { verb: 'Searched', target: truncate(query, 52) },
    browser_engine_start: { verb: 'Opened', target: 'browser' },
    browser_engine_stop: { verb: 'Closed', target: 'browser' },
    whatsapp_send_media: { verb: 'Sent', target: `${s(inp.type) || 'media'} on WhatsApp` },
    telegram_send_media: { verb: 'Sent', target: `${s(inp.type) || 'media'} on Telegram` },
    whatsapp_send_message: { verb: 'Messaged', target: `${truncate(s(inp.to), 40) || 'a contact'} on WhatsApp` },
    telegram_send_message: { verb: 'Messaged', target: `${truncate(s(inp.to), 40) || 'a chat'} on Telegram` },
    whatsapp_find_contact: { verb: 'Looked up', target: truncate(query, 40) || 'contact' }
  }
  const hit = map[safeName]
  if (hit) return hit
  // Fallback: split "some_tool_name" → verb "Some", target "tool name".
  const words = safeName.split(/[_\s]+/).filter(Boolean)
  const verb = words[0] ? words[0].charAt(0).toUpperCase() + words[0].slice(1) : 'Ran'
  return { verb, target: words.slice(1).join(' ') }
}


/** "45s", "2m 5s", "1h 3m" — spoken-length duration for run times and status lines. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}
