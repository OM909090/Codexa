import { describe, it, expect } from 'vitest'
import { createDesktopTools } from '../main/agent/tools/builtin/DesktopTools'
import { parseTesseractTsv, type OcrEngine, type OcrWord } from '../main/system/ocr/tesseract'
import type { IDesktopController, ToolResult } from '../main/contracts'

/**
 * P3 on-screen OCR (system tesseract, low-CPU, precise, graceful degrade):
 *   • parseTesseractTsv — pure TSV → word-box parsing (level/confidence/box
 *     filtering), unit-tested directly.
 *   • desktop_read_text — read all text, or LOCATE a query and return a
 *     full-screen click point; exercised through a fake OcrEngine (the real
 *     binary + Electron nativeImage are absent under vitest, so a region crop
 *     degrades to the full frame — the coordinate mapping still holds).
 */
const SIGNAL = new AbortController().signal

/** A screen capture whose base64 decodes to >8 bytes so dataUrlToBytes accepts
 *  it (the fake OcrEngine ignores the bytes; only decodability matters here). */
const SHOT_DATA_URL = 'data:image/png;base64,' + 'A'.repeat(64)

function controller(width = 1920, height = 1080): IDesktopController {
  return {
    screenshot: async () => ({ dataUrl: SHOT_DATA_URL, width, height }),
    screenshotTarget: async () => null,
    click: async () => undefined,
    move: async () => undefined,
    drag: async () => undefined,
    mouseDown: async () => undefined,
    mouseUp: async () => undefined,
    cursorPosition: async () => ({ x: 0, y: 0 }),
    type: async () => undefined,
    key: async () => undefined,
    scroll: async () => undefined,
    wait: async () => undefined,
    listWindows: async () => '(none)',
    focusWindow: async () => false,
    activeWindow: async () => '(unknown)',
    elementSourceAvailable: () => false,
    elementTree: async () => ({ available: false, elements: [] })
  } as unknown as IDesktopController
}

const tool = (tools: ReturnType<typeof createDesktopTools>, name: string) => {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return (input: Record<string, unknown>): Promise<ToolResult> => t.run(input, SIGNAL)
}

const fakeOcr = (words: OcrWord[], available = true): OcrEngine => ({
  available: async () => available,
  run: async () => words
})

const W = (text: string, left: number, top: number, width: number, height: number, conf = 90): OcrWord => ({
  text,
  conf,
  left,
  top,
  width,
  height
})

describe('parseTesseractTsv', () => {
  const row = (cols: Array<string | number>): string => cols.join('\t')
  const HEADER = row(['level', 'page', 'block', 'par', 'line', 'word', 'left', 'top', 'width', 'height', 'conf', 'text'])

  it('keeps level-5 words, skips the header, drops low-confidence, non-word, and degenerate rows', () => {
    const tsv = [
      HEADER,
      row([5, 1, 1, 1, 1, 1, 10, 20, 30, 15, 95, 'Hello']), // kept
      row([5, 1, 1, 1, 1, 2, 50, 20, 40, 15, 20, 'Low']), //   conf 20 < 30 → dropped
      row([5, 1, 1, 1, 1, 3, 100, 20, 40, 15, 88, 'World']), // kept
      row([4, 1, 1, 1, 1, 0, 0, 0, 200, 15, -1, '']), //        level 4 (not a word) → skipped
      row([5, 1, 1, 1, 1, 4, 200, 20, 0, 15, 90, 'Zero']), //   width 0 → dropped
      row([5, 1, 1, 1, 1, 5, 260, 20, 35, 15, -1, 'Unknown']) // conf -1 (unknown) → kept
    ].join('\n')
    const words = parseTesseractTsv(tsv)
    expect(words.map((w) => w.text)).toEqual(['Hello', 'World', 'Unknown'])
  })

  it('parses the pixel box and confidence of a word', () => {
    const tsv = [HEADER, row([5, 1, 1, 1, 1, 1, 10, 20, 30, 15, 95, 'Hello'])].join('\n')
    const [w] = parseTesseractTsv(tsv)
    expect(w).toEqual({ text: 'Hello', conf: 95, left: 10, top: 20, width: 30, height: 15 })
  })

  it('returns nothing for a header-only or empty input', () => {
    expect(parseTesseractTsv(HEADER)).toEqual([])
    expect(parseTesseractTsv('')).toEqual([])
  })
})

describe('desktop_read_text', () => {
  it('reads all visible text when no query is given', async () => {
    const tools = createDesktopTools(controller(), {
      ocr: fakeOcr([W('Export', 172, 93, 40, 30), W('File', 400, 93, 30, 30)])
    })
    const res = await tool(tools, 'desktop_read_text')({})
    expect(res.isError).toBeUndefined()
    expect(res.text.startsWith('On-screen text')).toBe(true)
    expect(res.text).toContain('Export')
    expect(res.text).toContain('File')
  })

  it('locates a query and returns a full-screen normalized click point', async () => {
    // "Export" center = (172+20, 93+15) = (192, 108) px on a 1920x1080 screen
    // → normalized (0.100, 0.100).
    const tools = createDesktopTools(controller(), {
      ocr: fakeOcr([W('File', 400, 93, 30, 30), W('Export', 172, 93, 40, 30)])
    })
    const res = await tool(tools, 'desktop_read_text')({ query: 'export' })
    expect(res.isError).toBeUndefined()
    expect(res.text).toContain('Found "Export"')
    expect(res.text).toContain('desktop_click(0.100, 0.100)')
  })

  it('reports (not found) with what it did read when the query is absent from the text', async () => {
    const tools = createDesktopTools(controller(), { ocr: fakeOcr([W('Cancel', 10, 10, 40, 20)]) })
    const res = await tool(tools, 'desktop_read_text')({ query: 'Export' })
    expect(res.isError).toBeUndefined()
    expect(res.text).toContain('Did not find')
    expect(res.text).toContain('Cancel')
  })

  it('degrades gracefully (not an error) when tesseract is unavailable', async () => {
    const tools = createDesktopTools(controller(), { ocr: fakeOcr([], false) })
    const res = await tool(tools, 'desktop_read_text')({ query: 'anything' })
    expect(res.isError).toBeUndefined()
    expect(res.text.toLowerCase()).toContain('unavailable')
    expect(res.text.toLowerCase()).toContain('tesseract')
  })

  it('is NOT vision-gated — a no-vision model can still read/locate text', async () => {
    const tools = createDesktopTools(controller(), {
      ocr: fakeOcr([W('Submit', 172, 93, 40, 30)]),
      modelVision: () => 'no'
    })
    const res = await tool(tools, 'desktop_read_text')({ query: 'submit' })
    expect(res.code).not.toBe('requires_vision')
    expect(res.text).toContain('Found "Submit"')
  })
})
