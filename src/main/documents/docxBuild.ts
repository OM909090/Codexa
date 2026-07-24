import { Document, Packer, Paragraph, TextRun, HeadingLevel, ImageRun } from 'docx'
import { parseImageDataUrl, docxImageType, imageDimensions, fitWidth } from './imageEmbed'

/** Max embedded-image display width in a docx (px) — fits the content column. */
const DOCX_IMG_MAX_W = 480

/** Build a docx ImageRun from a resolved data: URL, or null when the format
 *  isn't embeddable (docx supports png/jpg/gif/bmp). */
function imageRunFromDataUrl(dataUrl: string): ImageRun | null {
  const parsed = parseImageDataUrl(dataUrl)
  if (!parsed) return null
  const type = docxImageType(parsed.mime)
  if (!type) return null
  const dim = imageDimensions(parsed.buf, parsed.mime) ?? { width: DOCX_IMG_MAX_W, height: Math.round(DOCX_IMG_MAX_W * 0.75) }
  const fitted = fitWidth(dim, DOCX_IMG_MAX_W)
  return new ImageRun({ data: parsed.buf, type, transformation: { width: fitted.width, height: fitted.height } })
}

/**
 * Convert lightweight Markdown into a .docx Buffer using the `docx` library.
 * Scope mirrors the PDF converter: headings (# … ###), bullet lists (dash,
 * star, or plus), ordered lists (1.), bold, and paragraphs. Enough for agent reports;
 * richer structure can be added later. Pure (no fs / Electron) so it is unit-
 * testable and reused by DocumentService.createDocx.
 */

const HEADING_FOR: Record<number, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
  1: HeadingLevel.HEADING_1,
  2: HeadingLevel.HEADING_2,
  3: HeadingLevel.HEADING_3,
  4: HeadingLevel.HEADING_4,
  5: HeadingLevel.HEADING_5,
  6: HeadingLevel.HEADING_6
}

/** Split a line into bold / plain runs on **…** markers. */
function runsFromInline(text: string): TextRun[] {
  // Inline images can't live inside a text run; drop them to their alt text so a
  // long base64 data: URL is never emitted as literal text (standalone image
  // lines are embedded as a real ImageRun in markdownToDocxParagraphs).
  const cleaned = text.replace(/!\[([^\]]*)\]\([^)\s]+\)/g, (_m, alt: string) => alt)
  const runs: TextRun[] = []
  const parts = cleaned.split(/(\*\*[^*]+\*\*)/g).filter((p) => p.length > 0)
  for (const part of parts) {
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      runs.push(new TextRun({ text: part.slice(2, -2), bold: true }))
    } else {
      runs.push(new TextRun(part))
    }
  }
  return runs.length > 0 ? runs : [new TextRun(text)]
}

/** Build the ordered list of docx Paragraphs from a Markdown string. */
export function markdownToDocxParagraphs(md: string): Paragraph[] {
  const lines = String(md ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  const paras: Paragraph[] = []
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    const trimmed = line.trim()
    if (trimmed === '') continue

    // A standalone image line (src already resolved to a data: URL by
    // DocumentService.embedImages) → embed the ACTUAL image.
    const imgLine = /^!\[[^\]]*\]\((data:image\/[^\s)]+)\)$/.exec(trimmed)
    if (imgLine) {
      const run = imageRunFromDataUrl(imgLine[1]!)
      if (run) {
        paras.push(new Paragraph({ children: [run] }))
        continue
      }
      // Unsupported format → fall through; runsFromInline strips it to alt text.
    }

    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      paras.push(new Paragraph({ heading: HEADING_FOR[h[1]!.length], children: runsFromInline(h[2]!.trim()) }))
      continue
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      paras.push(new Paragraph({ bullet: { level: 0 }, children: runsFromInline(line.replace(/^\s*[-*+]\s+/, '')) }))
      continue
    }
    const ol = /^\s*(\d+)\.\s+(.*)$/.exec(line)
    if (ol) {
      paras.push(new Paragraph({ children: runsFromInline(`${ol[1]}. ${ol[2]}`) }))
      continue
    }
    paras.push(new Paragraph({ children: runsFromInline(trimmed) }))
  }
  if (paras.length === 0) paras.push(new Paragraph({ children: [new TextRun('')] }))
  return paras
}

/** Convert Markdown to a .docx file Buffer (title becomes an H1 when given). */
export async function markdownToDocxBuffer(md: string, title?: string): Promise<Buffer> {
  const children: Paragraph[] = []
  if (title && title.trim()) {
    children.push(new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun({ text: title.trim(), bold: true })] }))
  }
  children.push(...markdownToDocxParagraphs(md))
  const doc = new Document({ sections: [{ children }] })
  return Packer.toBuffer(doc)
}
