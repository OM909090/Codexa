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

/**
 * Map a tool call to a minimal, human "verb + target" label (Cursor-style):
 *   read_file → { verb: 'Read', target: 'MessageList.tsx' }
 *   write_file → { verb: 'Edited', target: 'App.css' }
 *   run_command → { verb: 'Ran', target: 'npm run build' }
 * Falls back to a humanized tool name so unknown/MCP tools still read cleanly.
 */
export function describeTool(
  name: string,
  input: Record<string, unknown> | undefined
): { verb: string; target: string } {
  const s = (v: unknown): string => (typeof v === 'string' ? v : '')
  const inp = input ?? {}
  const path = s(inp.path) || s(inp.file) || s(inp.filename)
  const cmd = s(inp.command) || s(inp.cmd)
  const query = s(inp.query) || s(inp.q) || s(inp.pattern)
  const url = s(inp.url)
  const text = s(inp.text)

  const file = path ? basename(path) : ''
  const map: Record<string, { verb: string; target: string }> = {
    read_file: { verb: 'Read', target: file },
    write_file: { verb: 'Edited', target: file },
    list_dir: { verb: 'Listed', target: file || 'directory' },
    run_command: { verb: 'Ran', target: truncate(cmd, 52) },
    search_files: { verb: 'Searched', target: truncate(query, 52) },
    browser_navigate: { verb: 'Opened', target: shortUrl(url) },
    browser_extract_text: { verb: 'Read', target: 'page text' },
    browser_snapshot: { verb: 'Mapped', target: 'page' },
    browser_screenshot: { verb: 'Captured', target: 'screenshot' },
    browser_click_ref: { verb: 'Clicked', target: `#${s(inp.ref) || String((inp as { ref?: unknown }).ref ?? '')}` },
    browser_click: { verb: 'Clicked', target: 'page' },
    browser_fill: { verb: 'Filled', target: truncate(text, 40) || 'input' },
    browser_type: { verb: 'Typed', target: truncate(text, 40) },
    browser_key: { verb: 'Pressed', target: s(inp.combo) || s(inp.key) || 'key' },
    browser_scroll: { verb: 'Scrolled', target: 'page' },
    browser_back: { verb: 'Went', target: 'back' },
    browser_close: { verb: 'Closed', target: 'browser' },
    desktop_screenshot: { verb: 'Captured', target: 'screen' },
    desktop_click: { verb: 'Clicked', target: 'screen' },
    desktop_type: { verb: 'Typed', target: truncate(text, 40) },
    desktop_key: { verb: 'Pressed', target: s(inp.combo) || s(inp.key) || 'key' },
    desktop_list_windows: { verb: 'Listed', target: 'windows' },
    desktop_focus_window: { verb: 'Focused', target: truncate(s(inp.query), 40) || 'window' },
    desktop_active_window: { verb: 'Checked', target: 'active window' },
    remember: { verb: 'Remembered', target: truncate(text, 48) },
    remember_owner: { verb: 'Remembered', target: 'owner detail' },
    remember_contact: { verb: 'Remembered', target: 'contact detail' },
    forget: { verb: 'Forgot', target: 'a memory' },
    whatsapp_send_media: { verb: 'Sent', target: `${s(inp.type) || 'media'} on WhatsApp` },
    telegram_send_media: { verb: 'Sent', target: `${s(inp.type) || 'media'} on Telegram` },
    whatsapp_send_message: { verb: 'Messaged', target: `${truncate(s(inp.to), 40) || 'a contact'} on WhatsApp` },
    telegram_send_message: { verb: 'Messaged', target: `${truncate(s(inp.to), 40) || 'a chat'} on Telegram` },
    whatsapp_find_contact: { verb: 'Looked up', target: truncate(query, 40) || 'contact' }
  }
  const hit = map[name]
  if (hit) return hit
  // Fallback: split "some_tool_name" → verb "Some", target "tool name".
  const words = name.split(/[_\s]+/).filter(Boolean)
  const verb = words[0] ? words[0].charAt(0).toUpperCase() + words[0].slice(1) : 'Ran'
  return { verb, target: words.slice(1).join(' ') }
}

function shortUrl(url: string): string {
  if (!url) return ''
  try {
    const u = new URL(url)
    return truncate(u.hostname + (u.pathname !== '/' ? u.pathname : ''), 46)
  } catch {
    return truncate(url, 46)
  }
}
