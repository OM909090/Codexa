/**
 * WHATSAPP FOLLOW-UP ITEM 5 — multi-frame video stills.
 *
 * Pins the Item 5 batch (NOT RUN — no node_modules in this extracted copy,
 * so these are source/behavioural guards for the owner's side to run with
 * `npm test`):
 *
 *   Duration is probed from the file itself with ffprobe at extraction time
 *   (`probeVideoDurationSeconds`, mediaPipeline) — no duration metadata
 *   exists in any message, store row or asset field, so the probe is the
 *   only honest source. ffprobe is the sibling binary of the ffmpeg install
 *   `extractStillFrame` already shells out to (no ffmpeg/ffprobe npm package
 *   in this repo; both are system binaries), so no new dependency.
 *
 *   `videoStillTimestamps` aims start / middle / end for clips up to 30 s
 *   and first / middle / last for longer ones (max 3, de-duplicated — a
 *   sub-second clip collapses to its midpoint). `extractStillFrames` /
 *   `getCachedStillFrames` extract those frames concurrently at the existing
 *   1024px width with the existing 20 s per-frame ffmpeg timeout, so the
 *   wall-clock cost stays ~one frame's worth; the cached variant reuses
 *   `<input>.still-N.png` files that are no older than the source (same
 *   mtime rule as `getCachedStillFrame`). When ffprobe is unavailable the
 *   timestamps cannot be aimed, so both fall back to the single first frame
 *   — never invented timestamps.
 *
 *   Wiring: `fetchMedia` returns `previews[]` (labelled `frame 1 of 3`, …)
 *   alongside the legacy single `preview` (= `previews[0]`), and
 *   `prepareInboundMedia` returns `attachments[]` — every frame as a vision
 *   attachment, named `video.mp4 (frame 1 of 3)` — with `attachment` kept as
 *   the first frame for single-image callers. Both DM (`process`) and group
 *   (`processGroup`) turns send `media.attachments` now. `collectRecentMedia`
 *   deliberately still uses the single `preview` (first frame only) — recent
 *   media is grounding, not the triggering attachment. GIFs/stickers stay
 *   single-frame; only video fans out.
 *
 *   Prompt: the WhatsApp MEDIA LIMITS block in `systemPrompt.ts` now says a
 *   video arrives as up to THREE still frames (start, middle, end — one frame
 *   when its length could not be read).
 *
 * HARNESS NOTES (assumptions a typecheck/test run still has to settle):
 *   • The ffmpeg/ffprobe tests below are FAILURE-PATH ONLY by design: they
 *     run the real binaries against a non-video file (this test file) and
 *     expect null/[] — deterministic whether or not the binaries are
 *     installed (absent ⇒ execFile errors ⇒ same null/[]). A POSITIVE
 *     extraction test needs a real video fixture + ffmpeg/ffprobe installed;
 *     the repo has no video fixture, so none is asserted here — do not fake
 *     one by stubbing the subprocess.
 *   • The bridge tests stub `fetchMedia` on the instance (the real one
 *     would need the Go runtime + ffmpeg); they pin the
 *     prepareInboundMedia → attachments wiring, not the extraction itself.
 *   • No inbound attachment-count cap in ChatService/`prepareChatAttachments`
 *     was verified from code (3 frames + up to 3 recent-media attachments
 *     = 6 images max on a video turn); a run should confirm the gateway
 *     accepts that many.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  probeVideoDurationSeconds,
  videoStillTimestamps,
  extractStillFrames,
  getCachedStillFrames,
  MAX_VIDEO_STILL_FRAMES,
  stillFramePath
} from '../main/services/whatsapp/mediaPipeline'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { EventBus } from '../main/core/EventBus'
import type { IChatService, IConfigService, WhatsAppPersistence } from '../main/contracts'
import type { WaRuntimeMessage } from '../main/services/whatsapp/waRuntime'

const DM_JID = '12125551212@s.whatsapp.net'
/** This test file itself — a text file ffprobe/ffmpeg both reject, so the failure paths are deterministic. */
const NOT_A_VIDEO = fileURLToPath(import.meta.url)

function makeConfig(): IConfigService {
  return {
    get: () => ({
      whatsapp: {
        enabled: true,
        autoReply: false,
        allowAll: false,
        allowedJids: [],
        thinkingIndicator: 'none'
      }
    }),
    save: () => {},
    redacted: () => ({})
  } as unknown as IConfigService
}

function makeChat(): IChatService {
  return {
    start: async () => ({ taskId: 't1' }),
    cancel: () => {}
  } as unknown as IChatService
}

function makeStore(): WhatsAppPersistence {
  return {
    insertMessage: () => true,
    listMessages: () => [],
    upsertContact: () => {},
    listContacts: () => [],
    replaceOutbound: () => {},
    listOutbound: () => [],
    insertDeadLetter: () => {},
    listDeadLetters: () => [],
    clearAll: () => {},
    historyAnchors: () => []
  } as unknown as WhatsAppPersistence
}

function makeBridge(): WhatsAppBridge {
  return new WhatsAppBridge(makeConfig(), makeChat(), new EventBus(), makeStore(), undefined, {})
}

function videoEvt(overrides: Partial<WaRuntimeMessage> = {}): WaRuntimeMessage {
  return {
    type: 'message',
    id: 'VID_1',
    chatJid: DM_JID,
    sender: DM_JID,
    senderUser: '12125551212',
    senderName: 'Amit',
    fromMe: false,
    isGroup: false,
    chatName: 'Amit',
    content: '',
    timestamp: 1_700_000_000_000,
    mediaType: 'video',
    filename: 'video.mp4',
    mentions: [],
    ...overrides
  } as WaRuntimeMessage
}

type Preview = { preview: string; previewMime: string; label: string }

function stubFetchMedia(
  bridge: WhatsAppBridge,
  got: {
    path: string
    name: string
    kind: string
    preview?: string
    previewMime?: string
    previews?: Preview[]
  }
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(bridge as any).fetchMedia = async () => ({
    relPath: `media/VID_1_${got.name}`,
    size: 1234,
    ...got
  })
}

// ── timestamps — pure, no subprocess ─────────────────────────────────────────

describe('videoStillTimestamps — start / middle / end, capped at 3', () => {
  it('aims 0.5s / middle / duration-0.5s for clips up to 30s', () => {
    expect(videoStillTimestamps(10)).toEqual([0.5, 5, 9.5])
    expect(videoStillTimestamps(30)).toEqual([0.5, 15, 29.5])
  })

  it('aims 1s / middle / duration-1s for longer clips', () => {
    expect(videoStillTimestamps(31)).toEqual([1, 15.5, 30])
    expect(videoStillTimestamps(120)).toEqual([1, 60, 119])
  })

  it('collapses a sub-second clip to its single midpoint', () => {
    expect(videoStillTimestamps(0.6)).toEqual([0.3])
  })

  it('de-duplicates when the three aims collapse (1s clip)', () => {
    expect(videoStillTimestamps(1)).toEqual([0.5])
  })

  it('returns [] for missing, zero, negative or non-finite durations', () => {
    expect(videoStillTimestamps(0)).toEqual([])
    expect(videoStillTimestamps(-5)).toEqual([])
    expect(videoStillTimestamps(NaN)).toEqual([])
    expect(videoStillTimestamps(Infinity)).toEqual([])
  })

  it('never returns more than 3 frames, always sorted and inside the clip', () => {
    for (const d of [2, 5, 29.9, 30.1, 90, 3600]) {
      const stamps = videoStillTimestamps(d)
      expect(stamps.length).toBeLessThanOrEqual(MAX_VIDEO_STILL_FRAMES)
      expect(stamps.length).toBeGreaterThan(0)
      expect([...stamps].sort((a, b) => a - b)).toEqual(stamps)
      for (const t of stamps) {
        expect(t).toBeGreaterThanOrEqual(0)
        expect(t).toBeLessThanOrEqual(d)
      }
    }
    expect(MAX_VIDEO_STILL_FRAMES).toBe(3)
  })

  it('names the per-frame cache files .still-1/2/3.png, distinct from the single .still.png', () => {
    expect(stillFramePath('/tmp/chat/media/v.mp4', 0)).toBe('/tmp/chat/media/v.mp4.still-1.png')
    expect(stillFramePath('/tmp/chat/media/v.mp4', 2)).toBe('/tmp/chat/media/v.mp4.still-3.png')
  })
})

// ── ffprobe / ffmpeg failure paths — deterministic with or without the binaries ──

describe('duration probe + extraction — no duration, no invented frames', () => {
  it('probeVideoDurationSeconds returns null for a missing file', async () => {
    await expect(probeVideoDurationSeconds('/definitely/not/here.mp4')).resolves.toBeNull()
  })

  it('probeVideoDurationSeconds returns null for a non-video file', async () => {
    await expect(probeVideoDurationSeconds(NOT_A_VIDEO)).resolves.toBeNull()
  })

  it('extractStillFrames returns [] (not a guessed frame) when ffprobe cannot read the file', async () => {
    await expect(extractStillFrames(NOT_A_VIDEO)).resolves.toEqual([])
  })

  it('getCachedStillFrames returns [] (not a guessed frame) when ffprobe cannot read the file', async () => {
    await expect(getCachedStillFrames(NOT_A_VIDEO)).resolves.toEqual([])
  })
})

// ── bridge wiring — stubbed fetchMedia, real prepareInboundMedia ────────────

describe('prepareInboundMedia — every extracted frame reaches the agent', () => {
  it('attaches all three frames of a video, labelled in order, first frame kept as `attachment`', async () => {
    const bridge = makeBridge()
    stubFetchMedia(bridge, {
      path: '/tmp/chat/media/VID_1_video.mp4',
      name: 'video.mp4',
      kind: 'video',
      preview: 'data:image/png;base64,AAA',
      previewMime: 'image/png',
      previews: [
        { preview: 'data:image/png;base64,AAA', previewMime: 'image/png', label: 'frame 1 of 3' },
        { preview: 'data:image/png;base64,BBB', previewMime: 'image/png', label: 'frame 2 of 3' },
        { preview: 'data:image/png;base64,CCC', previewMime: 'image/png', label: 'frame 3 of 3' }
      ]
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (bridge as any).prepareInboundMedia(videoEvt(), DM_JID)
    expect(res.attachments).toHaveLength(3)
    expect(res.attachments[0]).toEqual(res.attachment)
    expect(res.attachments.map((a: { name: string }) => a.name)).toEqual([
      'video.mp4 (frame 1 of 3)',
      'video.mp4 (frame 2 of 3)',
      'video.mp4 (frame 3 of 3)'
    ])
    for (const a of res.attachments) {
      expect(a.kind).toBe('image')
      expect(a.mime).toBe('image/png')
    }
    expect(res.attachments[0].dataUrl).toBe('data:image/png;base64,AAA')
    expect(res.attachments[2].dataUrl).toBe('data:image/png;base64,CCC')
    expect(res.note).toContain('3 still frames of the video are attached')
    expect(res.note).toContain('in order from the start to the end of the video')
  })

  it('falls back to one attachment when fetchMedia has only the single preview (ffprobe-less video)', async () => {
    const bridge = makeBridge()
    stubFetchMedia(bridge, {
      path: '/tmp/chat/media/VID_1_video.mp4',
      name: 'video.mp4',
      kind: 'video',
      preview: 'data:image/png;base64,AAA',
      previewMime: 'image/png'
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (bridge as any).prepareInboundMedia(videoEvt(), DM_JID)
    expect(res.attachments).toHaveLength(1)
    expect(res.attachments[0].name).toBe('video.mp4')
    expect(res.attachment).toEqual(res.attachments[0])
    expect(res.note).toContain('a still frame of the video is attached (full video saved alongside)')
  })

  it('keeps a photo as a single attachment with no frame suffix', async () => {
    const bridge = makeBridge()
    stubFetchMedia(bridge, {
      path: '/tmp/chat/media/IMG_1_photo.jpg',
      name: 'photo.jpg',
      kind: 'image',
      preview: 'data:image/jpeg;base64,AAA',
      previewMime: 'image/jpeg',
      previews: [{ preview: 'data:image/jpeg;base64,AAA', previewMime: 'image/jpeg', label: 'photo' }]
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (bridge as any).prepareInboundMedia(videoEvt({ mediaType: 'image', id: 'IMG_1', filename: 'photo.jpg' }), DM_JID)
    expect(res.attachments).toHaveLength(1)
    expect(res.attachments[0].name).toBe('photo.jpg')
    expect(res.note).toContain('it is attached')
  })

  it('returns no attachments for a message with no media', async () => {
    const bridge = makeBridge()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (bridge as any).prepareInboundMedia(videoEvt({ mediaType: '', id: '' }), DM_JID)
    expect(res.attachment).toBeNull()
    expect(res.attachments).toEqual([])
    expect(res.note).toBe('')
  })

  it('returns no attachments when the download fails (note still names the fetch hint)', async () => {
    const bridge = makeBridge()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(bridge as any).fetchMedia = async () => null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (bridge as any).prepareInboundMedia(videoEvt(), DM_JID)
    expect(res.attachments).toEqual([])
    expect(res.note).toContain('download failed')
  })
})

// ── source guards — the wiring a stubbed test cannot see ────────────────────

describe('source guards — multi-frame wiring present in the bridge + prompt', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const pipeline = readFileSync(join(here, '..', 'main', 'services', 'whatsapp', 'mediaPipeline.ts'), 'utf8')
  const bridgeSrc = readFileSync(join(here, '..', 'main', 'services', 'WhatsAppBridge.ts'), 'utf8')
  const promptSrc = readFileSync(join(here, '..', 'main', 'agent', 'context', 'systemPrompt.ts'), 'utf8')

  it('mediaPipeline probes duration with ffprobe and extracts up to 3 frames', () => {
    expect(pipeline).toContain('MAX_VIDEO_STILL_FRAMES = 3')
    expect(pipeline).toContain('export function probeVideoDurationSeconds')
    expect(pipeline).toContain("'ffprobe'")
    expect(pipeline).toContain('export function videoStillTimestamps')
    expect(pipeline).toContain('export async function extractStillFrames')
    expect(pipeline).toContain('export async function getCachedStillFrames')
    // The single-frame path is untouched: still 1024px, still its own function.
    expect(pipeline).toContain('export function extractStillFrame')
    expect(pipeline).toContain('export async function getCachedStillFrame')
    expect(pipeline).toContain('scale=min(1024')
  })

  it('the bridge builds plural previews and threads them through fetchMedia', () => {
    expect(bridgeSrc).toContain('private async buildPreviews(')
    expect(bridgeSrc).toContain('getCachedStillFrames(filePath)')
    expect(bridgeSrc).toContain('previews?: Array<{ preview: string; previewMime: string; label: string }>')
    expect(bridgeSrc).toContain('const previews = await this.buildPreviews(path, name, kind)')
  })

  it('both turn paths send every frame attachment (DM + group)', () => {
    expect(bridgeSrc).toContain('attachments: ChatAttachment[]; note: string }')
    expect(bridgeSrc).toContain('media.attachments.concat(recentMedia.attachments)')
    // The old single-attachment-only send is gone from both chat.start calls.
    expect(bridgeSrc).not.toContain('media.attachment ? [media.attachment] : []')
  })

  it('the WhatsApp prompt says video = up to three frames, not one', () => {
    expect(promptSrc).toContain('up to THREE still frames (start, middle and end')
    expect(promptSrc).toContain('a single frame when its length could not be read')
    expect(promptSrc).not.toContain('a video arrives as ONE still frame (the first frame)')
  })
})
