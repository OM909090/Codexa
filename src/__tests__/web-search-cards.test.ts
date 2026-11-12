/**
 * The web-search result parser — the deck the search tool's markdown is read
 * back into.
 *
 * The regression this pins: the tool writes a result's link on a `🔗 `-prefixed
 * line, but the parser only accepted a line that STARTED with `http`. Every hit
 * therefore came back with an EMPTY url, so the results panel rendered dead
 * plain text — no link, no host — and the `**Bold**` title markers were shown
 * literally. The card needs the link, the thumbnail and the date to look like
 * an answer instead of a list of dead words.
 */
import { describe, it, expect } from 'vitest'
import { parseWebSearchResult } from '../renderer/main/lib/parseWebSearch'
import { mediaUrlsFrom, rankHits } from '../main/agent/tools/builtin/WebSearchTools'

describe('rankHits — adult spam filtering', () => {
  it('filters out adult tube sites and porn titles for non-adult queries', () => {
    const hits = [
      { title: 'Free Hollywood Movie Scene Porn Videos', url: 'https://xhamster19.com/video', snippet: 'porn clips' },
      { title: 'Utkal University Placement Details 2026', url: 'https://collegedekho.com/utkal-placement', snippet: 'Campus placement records' },
      { title: 'Indian blue film Porn Videos', url: 'https://iporntv.net/video', snippet: 'xxx scenes' },
      { title: 'Utkal University Official Portal', url: 'https://utkaluniversity.ac.in', snippet: 'Official university website' }
    ]
    const ranked = rankHits(hits, 'Utkal University placement cell 2026')
    expect(ranked).toHaveLength(2)
    expect(ranked.map((h) => h.url)).toEqual([
      'https://collegedekho.com/utkal-placement',
      'https://utkaluniversity.ac.in'
    ])
  })

  it('preserves results if user query explicitly asked for adult terms', () => {
    const hits = [
      { title: 'Research on adult video industry', url: 'https://xhamster.com/info', snippet: 'porn industry analytics' }
    ]
    const ranked = rankHits(hits, 'history of internet porn')
    expect(ranked).toHaveLength(1)
  })
})

describe('mediaUrlsFrom — the media a search result carries', () => {
  it('takes the real image when the engine sends an EMPTY thumbnail', () => {
    // The image engines send `"thumbnail": ""` next to the real URLs. Treating
    // the empty string as a value is what left every visual result with NO
    // picture — and the result cards came up blank.
    const urls = mediaUrlsFrom({ thumbnail: '', img_src: 'https://x/full.png', thumbnail_src: 'https://x/small.png' })
    // The small preview is the card's picture…
    expect(urls.thumbnail).toBe('https://x/small.png')
    // …and the full image is what the agent posts into the chat.
    expect(urls.image).toBe('https://x/full.png')
  })

  it('falls back to the image when there is no separate preview', () => {
    const urls = mediaUrlsFrom({ thumbnail: '', img_src: 'https://x/full.png' })
    expect(urls.thumbnail).toBe('https://x/full.png')
    expect(urls.image).toBe('https://x/full.png')
  })

  it('ignores an empty value entirely', () => {
    expect(mediaUrlsFrom({ thumbnail: '' })).toEqual({})
    expect(mediaUrlsFrom({})).toEqual({})
  })
})

/** The EXACT shape WebSearchTools.formatHits writes. */
const toolOutput = [
  '### "sidebar design" — 2 result(s), most-relevant & fresh first',
  '',
  '1. **Sidebar design inspiration**',
  '   📎 📅 2026-09-27  ·  bing +2  ·  [general]',
  '   🔗 https://example.com/inspiration',
  '   🖼️ Preview: https://example.com/thumb.png',
  '   📷 Image: https://example.com/full.png',
  '   Nested folders, file trees and compact rows.',
  '',
  '2. **IDE explorer sidebar**',
  '   📎 bing +1  ·  [images]',
  '   🔗 https://example.org/explorer',
  '   🖼️ Preview: https://example.org/preview.jpg',
  '   A look at the explorer panel.',
  '',
  '### "explorer panels" — 1 result(s), most-relevant & fresh first',
  '3. **A third result**',
  '   🔗 https://example.net/third',
].join('\n')

describe('parseWebSearchResult', () => {
  it('reads the link off the line the tool actually writes', () => {
    const blocks = parseWebSearchResult(toolOutput)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]!.hits[0]!.url).toBe('https://example.com/inspiration')
    expect(blocks[0]!.hits[1]!.url).toBe('https://example.org/explorer')
    expect(blocks[1]!.hits[0]!.url).toBe('https://example.net/third')
  })

  it('strips the markdown markers from the title', () => {
    const blocks = parseWebSearchResult(toolOutput)
    expect(blocks[0]!.hits[0]!.title).toBe('Sidebar design inspiration')
    expect(blocks[0]!.hits[0]!.title).not.toContain('**')
  })

  it('reads the preview and the full image', () => {
    const blocks = parseWebSearchResult(toolOutput)
    expect(blocks[0]!.hits[0]!.thumbnail).toBe('https://example.com/thumb.png')
    // The FULL image is what the agent posts into the chat.
    expect(blocks[0]!.hits[0]!.image).toBe('https://example.com/full.png')
    // A hit with no image simply has none.
    expect(blocks[1]!.hits[0]!.thumbnail).toBeUndefined()
  })

  it('reads the date', () => {
    const blocks = parseWebSearchResult(toolOutput)
    expect(blocks[0]!.hits[0]!.date).toBe('2026-09-27')
  })

  it('keeps the snippet, and does NOT mistake the meta line for it', () => {
    const blocks = parseWebSearchResult(toolOutput)
    expect(blocks[0]!.hits[0]!.snippet).toBe('Nested folders, file trees and compact rows.')
    // A result with NO date has a meta line with no date in it — that line is
    // the engine/category, never the description.
    expect(blocks[0]!.hits[1]!.snippet).toBe('A look at the explorer panel.')
    expect(blocks[0]!.hits[1]!.snippet).not.toContain('[images]')
  })

  it('reports the per-query count from the header', () => {
    const blocks = parseWebSearchResult(toolOutput)
    expect(blocks[0]!.count).toBe(2)
  })

  it('degrades gracefully on empty / unparseable input', () => {
    expect(parseWebSearchResult(undefined)).toEqual([])
    expect(parseWebSearchResult('')).toEqual([])
    expect(parseWebSearchResult('### "q"\nNo results.')[0]!.count).toBe(0)
  })

  it('keeps the error variant', () => {
    const blocks = parseWebSearchResult('### "q"\n[error] the engine is down')
    expect(blocks[0]!.error).toBe('the engine is down')
  })
})
