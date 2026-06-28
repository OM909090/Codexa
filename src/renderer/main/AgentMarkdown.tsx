/**
 * Tiny markdown renderer — just enough for the agent's structured response
 * format (sections, lists, code, tables, emojis, inline highlights). No
 * external dependency; the agent panel renders this on every text_delta.
 *
 * Supported:
 *   # / ## / ###       headings
 *   **bold**, *italic*  inline
 *   `inline code`        inline
 *   ```lang\n…\n```     code block (colored)
 *   - / *              bullet list
 *   1. 2. 3.           ordered list
 *   >                  blockquote
 *   | col | col |      tables (GFM-ish)
 *   🎯📋📊⚠️📎❌✅🔍💡🛠️  section icons get color highlights
 */

export type Block =
  | { type: 'heading'; level: 1 | 2 | 3; text: InlineRun[] }
  | { type: 'paragraph'; runs: InlineRun[] }
  | { type: 'list'; ordered: boolean; items: InlineRun[][] }
  | { type: 'code'; lang: string; text: string }
  | { type: 'quote'; runs: InlineRun[] }
  | { type: 'table'; head: InlineRun[][]; rows: InlineRun[][][] }
  | { type: 'rule' }

export interface InlineRun {
  text: string
  bold?: boolean
  italic?: boolean
  code?: boolean
  /** Hex color, for emoji-icon highlights. */
  color?: string
}

const EMOJI_COLORS: Record<string, string> = {
  '🎯': '#3b82f6',
  '📋': '#818cf8',
  '📊': '#22c55e',
  '⚠️': '#f59e0b',
  '📎': '#94a3b8',
  '❌': '#ef4444',
  '✅': '#22c55e',
  '🔍': '#06b6d4',
  '💡': '#eab308',
  '🛠️': '#a855f7',
  '⏳': '#f59e0b',
  '🚀': '#ec4899',
  '🎨': '#f97316',
  '🔒': '#64748b'
}

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    // Code block
    const fence = line.match(/^```(\w*)\s*$/)
    if (fence) {
      const lang = fence[1] ?? ''
      const buf: string[] = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i] ?? '')) {
        buf.push(lines[i] ?? '')
        i++
      }
      i++ // skip closing fence
      blocks.push({ type: 'code', lang, text: buf.join('\n') })
      continue
    }
    // Heading
    const h = line.match(/^(#{1,3})\s+(.+)$/)
    if (h) {
      const marks = h[1] ?? '#'
      blocks.push({ type: 'heading', level: marks.length as 1 | 2 | 3, text: parseInline(h[2] ?? '') })
      i++
      continue
    }
    // Horizontal rule
    if (/^-{3,}\s*$/.test(line)) {
      blocks.push({ type: 'rule' })
      i++
      continue
    }
    // Table (header + separator + ≥1 row)
    if (/^\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\|[\s\-:|]+\|\s*$/.test(lines[i + 1] ?? '')) {
      const head = splitTableRow(line)
      i += 2
      const rows: InlineRun[][][] = []
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i] ?? '')) {
        rows.push(splitTableRow(lines[i] ?? '').map(parseInline))
        i++
      }
      blocks.push({ type: 'table', head: head.map(parseInline), rows })
      continue
    }
    // Blockquote
    if (/^>\s?/.test(line)) {
      const buf: string[] = [line.replace(/^>\s?/, '')]
      i++
      while (i < lines.length && /^>\s?/.test(lines[i] ?? '')) {
        buf.push((lines[i] ?? '').replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ type: 'quote', runs: parseInline(buf.join(' ')) })
      continue
    }
    // Lists
    const ul = line.match(/^(\s*)[-*]\s+(.+)$/)
    const ol = line.match(/^(\s*)\d+\.\s+(.+)$/)
    if (ul || ol) {
      const ordered = !!ol
      const items: InlineRun[][] = []
      const re = ordered ? /^\s*\d+\.\s+(.+)$/ : /^\s*[-*]\s+(.+)$/
      while (i < lines.length) {
        const m = (lines[i] ?? '').match(re)
        if (!m) break
        items.push(parseInline(m[1] ?? ''))
        i++
      }
      blocks.push({ type: 'list', ordered, items })
      continue
    }
    // Empty line
    if (line.trim() === '') {
      i++
      continue
    }
    // Paragraph (consume contiguous non-blank lines)
    const buf: string[] = [line]
    i++
    while (i < lines.length && (lines[i] ?? '').trim() !== '' && !/^(#{1,3}\s|```|>\s?|[-*]\s|\d+\.\s|\|)/.test(lines[i] ?? '')) {
      buf.push(lines[i] ?? '')
      i++
    }
    blocks.push({ type: 'paragraph', runs: parseInline(buf.join(' ')) })
  }
  return blocks
}

function splitTableRow(line: string): string[] {
  // Drop leading/trailing pipe, split on |
  const trimmed = line.replace(/^\||\|$/g, '')
  return trimmed.split('|').map((c) => c.trim())
}

/**
 * Parse inline runs. Handles **bold**, *italic*, `code`, and colorizes
 * leading section-emoji icons.
 */
export function parseInline(src: string): InlineRun[] {
  const runs: InlineRun[] = []
  let i = 0
  let buf = ''
  const flush = (mods: { bold?: boolean; italic?: boolean; code?: boolean; color?: string }): void => {
    if (!buf) return
    runs.push({ text: buf, ...mods })
    buf = ''
  }
  while (i < src.length) {
    // bold **
    if (src.startsWith('**', i)) {
      const end = src.indexOf('**', i + 2)
      if (end > i) {
        flush({})
        const inner = src.slice(i + 2, end)
        for (const r of parseInline(inner)) runs.push({ ...r, bold: true })
        i = end + 2
        continue
      }
    }
    // italic *
    if (src[i] === '*' && src[i + 1] !== '*' && (i === 0 || src[i - 1] !== '*')) {
      const end = findUnescaped(src, '*', i + 1)
      if (end > i) {
        flush({})
        const inner = src.slice(i + 1, end)
        for (const r of parseInline(inner)) runs.push({ ...r, italic: true })
        i = end + 1
        continue
      }
    }
    // code `
    if (src[i] === '`') {
      const end = src.indexOf('`', i + 1)
      if (end > i) {
        flush({})
        runs.push({ text: src.slice(i + 1, end), code: true })
        i = end + 1
        continue
      }
    }
    buf += src[i]
    i++
  }
  // Colorize leading emoji icon (one or two emoji at start of paragraph)
  const firstRun = runs[0]
  if (firstRun?.text) {
    const m = firstRun.text.match(/^(\s*)([\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]+)\s*/u)
    if (m) {
      const lead = m[1] ?? ''
      const icon = m[2] ?? ''
      const rest = firstRun.text.slice((m[0] ?? '').length)
      const color = EMOJI_COLORS[icon] ?? EMOJI_COLORS[Object.keys(EMOJI_COLORS).find((k) => icon.includes(k)) ?? '']
      runs[0] = { text: lead + icon, color: color || undefined, bold: true }
      if (rest) runs.splice(1, 0, { text: rest })
    }
  }
  flush({})
  return runs
}

function findUnescaped(src: string, ch: string, from: number): number {
  let i = from
  while (i < src.length) {
    if (src[i] === ch && src[i - 1] !== '\\') return i
    i++
  }
  return -1
}
