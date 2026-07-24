/**
 * A small, dependency-free Markdown → HTML converter used to render agent
 * content into a PDF (via Electron printToPDF) and to preview docs. It is
 * intentionally minimal (headings, paragraphs, bold/italic, inline + fenced
 * code, ordered/unordered lists, links, blockquote, hr) — enough for the kind
 * of prose/report an agent produces — and is pure so it is fully unit-testable.
 *
 * We deliberately avoid a Markdown npm lib: the popular ones (marked v18,
 * remark/micromark) are ESM-only with no `require` export and break the CJS
 * main bundle. This converter escapes HTML first, so injected markup in agent
 * content is rendered as text, never live HTML.
 */

/** Escape the five HTML-significant characters so content can't inject markup. */
export function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Only allow safe link schemes; anything else (javascript:, data:, …) renders
 *  as plain text so the generated HTML can't carry an active payload. */
function safeHref(url: string): string | null {
  const u = url.trim()
  if (/^(https?:|mailto:|#|\/|\.\/|\.\.\/)/i.test(u)) return u
  return null
}

/** Allow only inline image data URLs (which DocumentService pre-resolves local
 *  files/URLs into) and http(s) images as an <img> src — never javascript:/
 *  file: etc. A local path is NOT allowed here: it is resolved to a data: URL
 *  by the DocumentService image pass before this runs, so nothing on-disk is
 *  referenced by the rendered HTML. */
function safeImgSrc(url: string): string | null {
  const u = url.trim()
  if (/^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,/i.test(u)) return u
  if (/^https?:\/\//i.test(u)) return u
  return null
}

/** Inline formatting on ALREADY-HTML-ESCAPED text: code spans first (their
 *  contents are left literal), then links, bold, italic. */
export function inlineFormat(escaped: string): string {
  // Split out `code` spans so bold/italic/link rules don't touch code.
  const segments = escaped.split(/(`[^`]+`)/g)
  return segments
    .map((seg) => {
      if (seg.length >= 2 && seg.startsWith('`') && seg.endsWith('`')) {
        return `<code>${seg.slice(1, -1)}</code>`
      }
      let s = seg
      // images ![alt](src) — MUST run before the link rule (which would else
      // match the [alt](src) inside). Only data:image / http(s) srcs inline as
      // an <img>; a DocumentService pass pre-resolves local files → data: URLs.
      s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, rawSrc: string) => {
        const src = safeImgSrc(rawSrc.replace(/&amp;/g, '&'))
        return src ? `<img src="${escapeHtml(src)}" alt="${alt}" style="max-width:100%;height:auto;" />` : alt
      })
      // links [text](url) — url is already escaped; validate the scheme.
      s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, rawUrl: string) => {
        const href = safeHref(rawUrl.replace(/&amp;/g, '&'))
        return href ? `<a href="${escapeHtml(href)}">${text}</a>` : `${text} (${rawUrl})`
      })
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>')
      s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      s = s.replace(/(^|[^_])_([^_\s][^_]*)_/g, '$1<em>$2</em>')
      return s
    })
    .join('')
}

const HR = /^(-{3,}|\*{3,}|_{3,})$/
const HEADING = /^(#{1,6})\s+(.*)$/
const UL = /^\s*[-*+]\s+/
const OL = /^\s*\d+\.\s+/
const FENCE = /^```/

/** Convert a Markdown string into an HTML fragment (no <html>/<body> wrapper). */
export function markdownToHtml(md: string): string {
  const lines = String(md ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  const out: string[] = []
  let para: string[] = []
  const flushPara = (): void => {
    if (para.length) {
      out.push(`<p>${inlineFormat(escapeHtml(para.join(' ')))}</p>`)
      para = []
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()

    if (FENCE.test(trimmed)) {
      flushPara()
      const buf: string[] = []
      i++
      while (i < lines.length && !FENCE.test((lines[i] ?? '').trim())) {
        buf.push(lines[i] ?? '')
        i++
      }
      i++ // consume closing fence
      out.push(`<pre><code>${escapeHtml(buf.join('\n'))}</code></pre>`)
      continue
    }
    if (trimmed === '') {
      flushPara()
      i++
      continue
    }
    const h = HEADING.exec(line)
    if (h) {
      flushPara()
      const level = h[1]!.length
      out.push(`<h${level}>${inlineFormat(escapeHtml(h[2]!.trim()))}</h${level}>`)
      i++
      continue
    }
    if (HR.test(trimmed)) {
      flushPara()
      out.push('<hr>')
      i++
      continue
    }
    if (/^>\s?/.test(line)) {
      flushPara()
      const buf: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i] ?? '')) {
        buf.push((lines[i] ?? '').replace(/^>\s?/, ''))
        i++
      }
      out.push(`<blockquote>${inlineFormat(escapeHtml(buf.join(' ')))}</blockquote>`)
      continue
    }
    if (UL.test(line)) {
      flushPara()
      const items: string[] = []
      while (i < lines.length && UL.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(UL, ''))
        i++
      }
      out.push(`<ul>${items.map((it) => `<li>${inlineFormat(escapeHtml(it))}</li>`).join('')}</ul>`)
      continue
    }
    if (OL.test(line)) {
      flushPara()
      const items: string[] = []
      while (i < lines.length && OL.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(OL, ''))
        i++
      }
      out.push(`<ol>${items.map((it) => `<li>${inlineFormat(escapeHtml(it))}</li>`).join('')}</ol>`)
      continue
    }
    para.push(trimmed)
    i++
  }
  flushPara()
  return out.join('\n')
}

/** Clean, print-friendly stylesheet for the generated PDF/preview HTML. */
const DOC_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #1a1a1a; line-height: 1.6; margin: 48px; font-size: 12pt; }
  h1,h2,h3,h4,h5,h6 { line-height: 1.25; margin: 1.4em 0 0.5em; font-weight: 700; }
  h1 { font-size: 2em; border-bottom: 2px solid #e5e7eb; padding-bottom: 0.2em; }
  h2 { font-size: 1.5em; border-bottom: 1px solid #eee; padding-bottom: 0.15em; }
  h3 { font-size: 1.2em; }
  p, ul, ol, blockquote { margin: 0.6em 0; }
  ul, ol { padding-left: 1.6em; }
  li { margin: 0.2em 0; }
  code { font-family: "SF Mono", "JetBrains Mono", Consolas, monospace; background: #f3f4f6; padding: 0.12em 0.35em; border-radius: 4px; font-size: 0.9em; }
  pre { background: #0f172a; color: #e2e8f0; padding: 14px 16px; border-radius: 8px; overflow-x: auto; }
  pre code { background: none; color: inherit; padding: 0; }
  blockquote { border-left: 4px solid #cbd5e1; margin-left: 0; padding: 0.2em 0 0.2em 1em; color: #475569; }
  a { color: #2563eb; text-decoration: none; }
  hr { border: none; border-top: 1px solid #e5e7eb; margin: 1.5em 0; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #e5e7eb; padding: 6px 10px; text-align: left; }
`

/** Wrap an HTML fragment in a full, print-styled HTML document. */
export function htmlDocument(bodyHtml: string, title?: string): string {
  const t = escapeHtml(title ?? 'Document')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${t}</title><style>${DOC_CSS}</style></head><body>${bodyHtml}</body></html>`
}
