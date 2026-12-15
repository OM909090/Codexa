/**
 * Regression: the IPC attachment "firewall" must (a) never silently DROP a
 * valid image just because it exceeds a too-small cap, (b) carry `kind:'file'`
 * attachments (PDF / audio / binary) through to the AttachmentGateway instead
 * of discarding them before they are ever validated, and (c) preserve MULTIPLE
 * images in one turn.
 *
 * The coercer is extracted into a pure module so it is unit-testable without a
 * live Electron IPC surface.
 */
import { describe, it, expect } from 'vitest'
import { sanitizeAttachments, type AttachmentSanitizer } from '../main/backend/attachmentFirewall'

/** A no-op sanitizer standing in for the runtime security helper. */
const passthrough: AttachmentSanitizer = {
  sanitize: (v) => v,
  clamp: (s, n) => (s.length > n ? s.slice(0, n) : s)
}

const PNG_1x1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const pdfDataUrl = (): string => {
  const bytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')
  return `data:application/pdf;base64,${bytes.toString('base64')}`
}

describe('sanitizeAttachments — IPC attachment firewall', () => {
  it('returns [] for non-array input', () => {
    expect(sanitizeAttachments(undefined, passthrough)).toEqual([])
    expect(sanitizeAttachments('nope', passthrough)).toEqual([])
  })

  it('passes MULTIPLE valid images through intact (multi-image support)', () => {
    const out = sanitizeAttachments(
      [
        { name: 'a.png', mime: 'image/png', kind: 'image', dataUrl: PNG_1x1 },
        { name: 'b.png', mime: 'image/png', kind: 'image', dataUrl: PNG_1x1 }
      ],
      passthrough
    )
    expect(out).toHaveLength(2)
    expect(out.every((a) => a.kind === 'image')).toBe(true)
  })

  it('carries a kind:"file" PDF through to the gateway (does not silently drop it)', () => {
    const out = sanitizeAttachments(
      [{ name: 'doc.pdf', mime: 'application/pdf', kind: 'file', dataUrl: pdfDataUrl() }],
      passthrough
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.kind).toBe('file')
    expect(out[0]!.mime).toBe('application/pdf')
    expect(out[0]!.dataUrl).toContain('data:application/pdf;base64,')
  })

  it('carries a kind:"file" audio attachment through (validation/flagging happens in the gateway)', () => {
    const audio = `data:audio/mpeg;base64,${Buffer.from('ID3fakeaudio').toString('base64')}`
    const out = sanitizeAttachments([{ name: 'clip.mp3', mime: 'audio/mpeg', kind: 'file', dataUrl: audio }], passthrough)
    expect(out).toHaveLength(1)
    expect(out[0]!.kind).toBe('file')
  })

  it('keeps a valid image even when another attachment in the batch is malformed', () => {
    const out = sanitizeAttachments(
      [
        { name: 'bad.png', mime: 'image/png', kind: 'image', dataUrl: 'not-a-data-url' },
        { name: 'good.png', mime: 'image/png', kind: 'image', dataUrl: PNG_1x1 }
      ],
      passthrough
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.name).toBe('good.png')
  })

  it('bounds the attachment count', () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      name: `img${i}.png`,
      mime: 'image/png',
      kind: 'image' as const,
      dataUrl: PNG_1x1
    }))
    const out = sanitizeAttachments(many, passthrough)
    expect(out.length).toBeLessThanOrEqual(12)
    expect(out.length).toBeGreaterThan(1)
  })

  it('does not truncate a multi-MB image data URL (runtime sanitizer caps strings at 1 MiB)', () => {
    // A double that mimics InputSanitizer's real behavior (slice strings at
    // 1 MiB) — the passthrough double above hid this bug: deep-sanitizing the
    // entry cut any image over ~768 KB in half mid-base64, so valid photos
    // reached the provider/send path corrupt. The firewall must read the
    // dataUrl without deep-sanitizing it (its own 16 MiB cap is the bound).
    const truncating: AttachmentSanitizer = {
      sanitize: (v) => {
        const walk = (x: unknown): unknown =>
          typeof x === 'string'
            ? x.slice(0, 1_048_576)
            : Array.isArray(x)
              ? x.map(walk)
              : x && typeof x === 'object'
                ? Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, val]) => [k, walk(val)]))
                : x
        return walk(v)
      },
      clamp: passthrough.clamp
    }
    const big = `data:image/jpeg;base64,${Buffer.alloc(900_000, 7).toString('base64')}` // ~1.2 MB data URL
    const out = sanitizeAttachments([{ name: 'big.jpg', mime: 'image/jpeg', kind: 'image', dataUrl: big }], truncating)
    expect(out).toHaveLength(1)
    expect(out[0]!.dataUrl).toBe(big)
  })
})
