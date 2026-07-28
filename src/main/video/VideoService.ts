import { promises as fs, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type {
  AddClipInput,
  ClipStyleInput,
  IEventBus,
  IVideoService,
  OverlayImageInput,
  OverlayPatch,
  OverlayTextInput
} from '../contracts'
import {
  ASPECT_DIMENSIONS,
  timelineDuration,
  type AspectRatio,
  type AudioClip,
  type EditingFingerprint,
  type Overlay,
  type OverlayAnchor,
  type OverlayAnimation,
  type RenderFormat,
  type StudioAsset,
  type StudioAssetKind,
  type StudioAssetOrigin,
  type RenderResult,
  type Timeline,
  type TimelineSummary,
  type TransitionKind,
  type VideoClip
} from '@shared/video'
import { OP_BY_ID, resolveOpParams, type OpInstance } from '@shared/studio/ops'
import { compileOps } from './ops/compile'
import {
  detectScenes,
  detectSilence,
  ensureFfmpeg,
  extractFrame,
  ffmpegCommandString,
  measureLoudness,
  probeDurationSec,
  probeMedia,
  runFfmpeg,
  type MediaInfo
} from './ffmpeg'

const log = createLogger('video')

const DEFAULT_ASPECT: AspectRatio = '9:16'
const DEFAULT_FPS = 30
const MAX_TIMELINES = 200
/** Bound on a single project's asset ledger (oldest entries roll off). */
const MAX_ASSETS_PER_PROJECT = 500

/** Cap for inlining a render into a data-URL preview (~short-form sized). Larger
 *  renders return null and the UI shows the file path instead of a heavy inline blob. */
const MAX_PREVIEW_BYTES = 160 * 1024 * 1024
/** MIME per render container, for the inline preview data URL. */
const PREVIEW_MIME: Record<RenderFormat, string> = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' }

/** Container → (video codec, audio codec) for the render. */
const CODECS: Record<RenderFormat, { v: string[]; a: string[] }> = {
  mp4: { v: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'], a: ['-c:a', 'aac', '-b:a', '192k'] },
  mov: { v: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'], a: ['-c:a', 'aac', '-b:a', '192k'] },
  webm: { v: ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-pix_fmt', 'yuv420p'], a: ['-c:a', 'libopus'] }
}

/**
 * The Content Studio engine. Owns TIMELINES (the single source of truth,
 * persisted as one `timeline.json` per project under the studio root) and turns
 * them into rendered video via ffmpeg. The agent drives every edit through the
 * video_* tools — it never touches pixels.
 *
 * Persistence is best-effort: if the studio directory can't be created the
 * service still works in-memory (edits apply, renders can run to a temp path),
 * it just won't survive a restart. All disk writes are jailed to `root`.
 */
export class VideoService implements IVideoService {
  private readonly cache = new Map<string, Timeline>()
  /** Per-project asset ledger, lazily hydrated from `<project>/assets.json`. */
  private readonly assets = new Map<string, StudioAsset[]>()

  constructor(
    /** Root directory for all Content Studio projects (under the agent home). */
    private readonly root: string,
    private readonly bus: IEventBus,
    /** Resolve the user's CONFIGURED TTS voice (settings.voice.voices[engine]) so
     *  a studio voiceover uses the SAME speaker the user picked for the assistant
     *  — e.g. a Hindi voice like `hm_omega` — instead of a hardcoded English one.
     *  Optional so the service still runs standalone (tests) with the engine default. */
    private readonly resolveDefaultVoice?: () => string | undefined,
    /** Archive a project's folder into the content gateway BEFORE it is deleted,
     *  so a delete never loses the reel's gathered/produced data — the master
     *  keeps it (tagged by the project) and can serve or purge it later.
     *  Optional so the service still runs standalone (tests). */
    private readonly archiveOnDelete?: (input: { label: string; dir: string }) => Promise<unknown>
  ) {
    // Synchronous boot load so get()/list() are correct immediately (both are
    // sync on IVideoService). Best-effort: a missing/unreadable root just yields
    // an empty studio rather than blocking startup.
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      this.loadFromDisk()
    } catch (err) {
      log.warn('could not initialize content-studio root; running in-memory only:', err)
    }
  }

  // ── persistence ─────────────────────────────────────────────────────────
  private projectDir(id: string): string {
    return path.join(this.root, id)
  }

  /** Hydrate the cache from every `<root>/<id>/timeline.json` at boot. */
  private loadFromDisk(): void {
    let entries: string[] = []
    try {
      entries = readdirSync(this.root)
    } catch (err) {
      swallow(err, 'video.root_read_failed', {})
      return
    }
    for (const name of entries) {
      try {
        const raw = readFileSync(path.join(this.root, name, 'timeline.json'), 'utf8')
        const t = JSON.parse(raw) as Timeline
        if (t && typeof t.id === 'string') this.cache.set(t.id, normalizeTimeline(t))
      } catch (err) {
        swallow(err, 'video.timeline_load_failed', { name })
      }
    }
    if (this.cache.size > 0) log.info(`loaded ${this.cache.size} timeline(s)`)
  }

  private persist(t: Timeline): void {
    const dir = this.projectDir(t.id)
    void fs
      .mkdir(dir, { recursive: true, mode: 0o700 })
      .then(() => fs.writeFile(path.join(dir, 'timeline.json'), JSON.stringify(t, null, 2), 'utf8'))
      .catch((err) => log.warn('persist failed', t.id, err))
  }

  /** Bump updatedAt, persist, and notify listeners (the UI refreshes). */
  private touch(t: Timeline): Timeline {
    t.updatedAt = Date.now()
    this.persist(t)
    this.bus.emit('studio:changed', { id: t.id })
    return t
  }

  /** Fetch a timeline from cache or throw a clear "not found". */
  private require(id: string): Timeline {
    const t = this.cache.get(id)
    if (!t) throw new Error(`No timeline "${id}". Create one with video_create_timeline, or list with video_list.`)
    return t
  }

  // ── CRUD ────────────────────────────────────────────────────────────────
  create(input: { title?: string; aspect?: AspectRatio; fps?: number }): Timeline {
    if (this.cache.size >= MAX_TIMELINES) {
      throw new Error(`Timeline limit (${MAX_TIMELINES}) reached — delete an old one first.`)
    }
    const now = Date.now()
    const t: Timeline = {
      id: `tl_${randomUUID().slice(0, 8)}`,
      title: (input.title || 'Untitled video').trim().slice(0, 120),
      aspect: input.aspect && ASPECT_DIMENSIONS[input.aspect] ? input.aspect : DEFAULT_ASPECT,
      fps: clampFps(input.fps),
      video: [],
      audio: [],
      subtitles: [],
      createdAt: now,
      updatedAt: now
    }
    this.cache.set(t.id, t)
    this.touch(t)
    log.info('created timeline', t.id, t.aspect)
    return t
  }

  get(id: string): Timeline | null {
    return this.cache.get(id) ?? null
  }

  list(): TimelineSummary[] {
    return [...this.cache.values()]
      .map((t) => ({
        id: t.id,
        title: t.title,
        aspect: t.aspect,
        durationSec: timelineDuration(t),
        clipCount: t.video.length + t.audio.length,
        updatedAt: t.updatedAt,
        ...(t.lastRender ? { lastRenderPath: t.lastRender.path } : {})
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  delete(id: string): boolean {
    const existing = this.cache.get(id)
    if (!existing) return false
    this.cache.delete(id)
    this.assets.delete(id)
    const dir = this.projectDir(id)
    const label = `${existing.title || 'project'}-${id}`
    // Transfer the project's folder to the content gateway FIRST (so nothing is
    // lost on delete), THEN remove it. Best-effort insurance, not a hard gate.
    void this.archiveThenRemove(id, label, dir).catch((err) => swallow(err, 'video.delete_cleanup', { id }))
    this.bus.emit('studio:changed', { id })
    return true
  }

  /** Archive a deleted project's folder into the content gateway, THEN remove
   *  it. archiveFolder MOVES the folder on success, so the trailing rm is
   *  usually a no-op (force tolerates a missing dir); it still runs when
   *  archiving was skipped or failed so the project is always removed. */
  private async archiveThenRemove(id: string, label: string, dir: string): Promise<void> {
    try {
      if (this.archiveOnDelete) await this.archiveOnDelete({ label, dir })
    } catch (err) {
      log.warn('archive-on-delete failed; removing anyway', id, err)
    }
    await fs.rm(dir, { recursive: true, force: true }).catch((err) => log.warn('delete failed', id, err))
  }

  // ── asset ledger (what this reel is MADE OF, and where it came from) ────────
  /** Path of a project's asset ledger. */
  private assetsFile(id: string): string {
    return path.join(this.projectDir(id), 'assets.json')
  }

  /** Read (and cache) a project's ledger. A missing/corrupt file reads as empty. */
  private async loadAssets(id: string): Promise<StudioAsset[]> {
    const cached = this.assets.get(id)
    if (cached) return cached
    let list: StudioAsset[] = []
    try {
      const parsed = JSON.parse(await fs.readFile(this.assetsFile(id), 'utf8')) as unknown
      if (Array.isArray(parsed)) {
        list = parsed.filter((a): a is StudioAsset => Boolean(a) && typeof (a as StudioAsset).path === 'string')
      }
    } catch (err) {
      swallow(err, 'video.assets_load', { id })
    }
    this.assets.set(id, list)
    return list
  }

  /** Every file gathered/produced for a project, newest first. */
  async listAssets(id: string): Promise<StudioAsset[]> {
    const list = await this.loadAssets(id)
    return [...list].sort((a, b) => b.at - a.at)
  }

  /**
   * Record one gathered/produced file in the project's ledger and push it to the
   * UI. Idempotent per path (a re-record UPDATES the entry rather than
   * duplicating it), bounded, and never throws — bookkeeping must not be able to
   * fail the creative operation that produced the file.
   */
  private async recordAsset(
    timelineId: string,
    input: {
      kind: StudioAssetKind
      origin: StudioAssetOrigin
      path: string
      sourceUrl?: string
      durationSec?: number
      note?: string
    }
  ): Promise<void> {
    const file = (input.path || '').trim()
    if (!timelineId || !file) return
    try {
      const list = await this.loadAssets(timelineId)
      let bytes: number | undefined
      try {
        bytes = (await fs.stat(file)).size
      } catch (err) {
        swallow(err, 'video.asset_stat', { file })
      }
      const asset: StudioAsset = {
        id: `a_${randomUUID().slice(0, 8)}`,
        timelineId,
        kind: input.kind,
        origin: input.origin,
        path: file,
        name: safeBasename(file),
        ...(input.sourceUrl ? { sourceUrl: input.sourceUrl.slice(0, 500) } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
        ...(typeof input.durationSec === 'number' ? { durationSec: round2(input.durationSec) } : {}),
        ...(input.note ? { note: input.note.slice(0, 300) } : {}),
        at: Date.now()
      }
      const existing = list.findIndex((a) => a.path === file)
      if (existing >= 0) {
        // Keep the original id so the UI's list identity is stable across re-records.
        const prevId = list[existing]?.id
        list[existing] = { ...asset, ...(prevId ? { id: prevId } : {}) }
      } else {
        list.push(asset)
        if (list.length > MAX_ASSETS_PER_PROJECT) list.splice(0, list.length - MAX_ASSETS_PER_PROJECT)
      }
      this.assets.set(timelineId, list)
      const dir = this.projectDir(timelineId)
      await fs.mkdir(dir, { recursive: true, mode: 0o700 })
      await fs.writeFile(this.assetsFile(timelineId), JSON.stringify(list, null, 2), 'utf8')
      this.bus.emit('studio:asset', { timelineId, asset: list[existing >= 0 ? existing : list.length - 1] ?? asset })
    } catch (err) {
      log.warn('recordAsset failed', timelineId, input.path, err)
    }
  }

  /** Announce in-flight gathering work so the UI shows it before the file lands. */
  private gathering(timelineId: string, label: string, state: 'start' | 'done' | 'error', detail?: string): void {
    if (!timelineId) return
    this.bus.emit('studio:gathering', { timelineId, label, state, ...(detail ? { detail: detail.slice(0, 300) } : {}) })
  }

  /**
   * Read ONE recorded asset as a data URL so the File dock can preview it inline.
   * Jailed to the studio root (an asset path can only ever be inside a project or
   * the studio's own folders) and size-capped. Null when missing/too large.
   */
  async previewAssetDataUrl(id: string, file: string): Promise<{ dataUrl: string; kind: string } | null> {
    const target = path.resolve((file || '').trim())
    const root = path.resolve(this.root)
    if (!target.startsWith(root + path.sep)) {
      log.warn('previewAssetDataUrl refused a path outside the studio root', target)
      return null
    }
    // The path must be one this project actually recorded — not an arbitrary
    // in-root file chosen by the caller.
    const known = (await this.loadAssets(id)).some((a) => path.resolve(a.path) === target)
    if (!known) return null
    const mime = mimeForFile(target)
    if (!mime) return null
    const dataUrl = await fileToDataUrl(target, mime, MAX_PREVIEW_BYTES)
    if (!dataUrl) return null
    return { dataUrl, kind: mime.split('/')[0] ?? 'other' }
  }

  // ── clip operations ───────────────────────────────────────────────────────
  async addClip(id: string, input: AddClipInput): Promise<Timeline> {
    const t = this.require(id)
    const source = (input.source || '').trim()
    if (!source) throw new Error('addClip needs a `source` (a media file path or http(s) URL).')
    const kind = input.kind === 'image' ? 'image' : 'video'
    // Resolve duration: explicit wins; else probe a video; else a sensible image default.
    let duration = typeof input.durationSec === 'number' && input.durationSec > 0 ? input.durationSec : 0
    if (duration <= 0) {
      if (kind === 'video') {
        const probed = await probeDurationSec(source)
        duration = probed ?? 5
      } else {
        duration = 4 // a held image defaults to 4s
      }
    }
    const layer = Number.isFinite(input.layer) ? Math.max(0, Math.floor(input.layer as number)) : 0
    // Append after the last clip on this layer (contiguous by default).
    const start = this.layerEnd(t, layer)
    const clip: VideoClip = {
      id: `c_${randomUUID().slice(0, 8)}`,
      source,
      kind,
      layer,
      start,
      duration: round3(duration),
      ...(typeof input.inPoint === 'number' ? { inPoint: Math.max(0, input.inPoint) } : {}),
      ...(typeof input.outPoint === 'number' ? { outPoint: Math.max(0, input.outPoint) } : {}),
      ...(input.label ? { label: input.label.slice(0, 200) } : {}),
      ...(input.transition && input.transition.durationSec > 0
        ? { transition: { kind: input.transition.kind, duration: round3(input.transition.durationSec) } }
        : {})
    }
    t.video.push(clip)
    return this.touch(t)
  }

  /** End (seconds) of the last clip on a layer — the append point. */
  private layerEnd(t: Timeline, layer: number): number {
    let end = 0
    for (const c of t.video) if (c.layer === layer) end = Math.max(end, c.start + c.duration)
    return round3(end)
  }

  trimClip(id: string, clipId: string, input: { inPoint?: number; outPoint?: number; durationSec?: number }): Timeline {
    const t = this.require(id)
    const c = t.video.find((v) => v.id === clipId)
    if (!c) throw new Error(`No clip "${clipId}" in timeline "${id}".`)
    if (typeof input.inPoint === 'number') c.inPoint = Math.max(0, input.inPoint)
    if (typeof input.outPoint === 'number') c.outPoint = Math.max(0, input.outPoint)
    if (typeof input.durationSec === 'number' && input.durationSec > 0) c.duration = round3(input.durationSec)
    else if (typeof c.inPoint === 'number' && typeof c.outPoint === 'number' && c.outPoint > c.inPoint) {
      c.duration = round3(c.outPoint - c.inPoint)
    }
    this.reflow(t, c.layer)
    return this.touch(t)
  }

  splitClip(id: string, clipId: string, atSec: number): Timeline {
    const t = this.require(id)
    const idx = t.video.findIndex((v) => v.id === clipId)
    const c = idx >= 0 ? t.video[idx] : undefined
    if (!c) throw new Error(`No clip "${clipId}" in timeline "${id}".`)
    const at = round3(atSec)
    if (at <= 0 || at >= c.duration) throw new Error(`Split point ${at}s must be between 0 and the clip duration (${c.duration}s).`)
    const firstDur = at
    const secondDur = round3(c.duration - at)
    // Source offset of the split point. A clip with no explicit inPoint starts
    // at source 0, so its second half must begin at `at` (scaled by speed) INTO
    // the source. Previously a no-inPoint clip got no inPoint on the second half,
    // so at render it replayed the source from 0 — duplicating the clip head
    // instead of continuing past the cut. Treating a missing inPoint as 0 fixes
    // that and always carries the correct offset onto the second clip.
    const speed = c.speed && c.speed > 0 ? c.speed : 1
    const srcSplit = round3((typeof c.inPoint === 'number' ? c.inPoint : 0) + at * speed)
    const second: VideoClip = {
      ...c,
      id: `c_${randomUUID().slice(0, 8)}`,
      start: round3(c.start + firstDur),
      duration: secondDur,
      inPoint: srcSplit,
      // The transition belongs to the head of the original clip only.
      transition: undefined
    }
    c.duration = firstDur
    if (typeof c.outPoint === 'number') c.outPoint = srcSplit
    t.video.splice(idx + 1, 0, second)
    return this.touch(t)
  }

  setTransition(id: string, clipId: string, kind: TransitionKind, durationSec: number): Timeline {
    const t = this.require(id)
    const c = t.video.find((v) => v.id === clipId)
    if (!c) throw new Error(`No clip "${clipId}" in timeline "${id}".`)
    if (kind === 'cut' || durationSec <= 0) delete c.transition
    else c.transition = { kind, duration: round3(durationSec) }
    return this.touch(t)
  }

  /** Set a clip's playback speed (0.1–10; 1 = normal). Keeps its timeline slot:
   *  a 2x clip reads twice as much source into the same duration (timelapse);
   *  0.5x reads half as much (slow-mo). Speed 1 clears the override. */
  setSpeed(id: string, clipId: string, speed: number): Timeline {
    const t = this.require(id)
    const c = t.video.find((v) => v.id === clipId)
    if (!c) throw new Error(`No clip "${clipId}" in timeline "${id}".`)
    const s = clampRange(speed, 0.1, 10)
    if (Math.abs(s - 1) < 1e-3) delete c.speed
    else c.speed = round3(s)
    return this.touch(t)
  }

  /** Play a clip backwards (video only). Reverse buffers the whole clip in ffmpeg,
   *  so it's best on short clips. `false` clears it. */
  setReverse(id: string, clipId: string, reverse: boolean): Timeline {
    const t = this.require(id)
    const c = t.video.find((v) => v.id === clipId)
    if (!c) throw new Error(`No clip "${clipId}" in timeline "${id}".`)
    if (c.kind === 'image') throw new Error('Cannot reverse a still image — reverse applies to video clips.')
    if (reverse) c.reverse = true
    else delete c.reverse
    return this.touch(t)
  }

  addSubtitle(id: string, input: { text: string; startSec: number; endSec: number; style?: 'caption' | 'title' | 'lower-third' }): Timeline {
    const t = this.require(id)
    const text = this.saneCaption(input.text || '')
    if (!text) throw new Error('addSubtitle needs `text`.')
    if (!(input.endSec > input.startSec)) throw new Error('Subtitle endSec must be greater than startSec.')
    t.subtitles.push({
      id: `s_${randomUUID().slice(0, 8)}`,
      text: text.slice(0, 500),
      start: round3(Math.max(0, input.startSec)),
      end: round3(input.endSec),
      ...(input.style ? { style: input.style } : {})
    })
    t.subtitles.sort((a, b) => a.start - b.start)
    return this.touch(t)
  }

  /** Remove ONE caption cue by id. Throws when the id is unknown so a wrong id is surfaced, not silently ignored. */
  removeSubtitle(id: string, cueId: string): Timeline {
    const t = this.require(id)
    const before = t.subtitles.length
    t.subtitles = t.subtitles.filter((s) => s.id !== cueId)
    if (t.subtitles.length === before) throw new Error(`No caption "${cueId}" on this timeline — call video_timeline to see caption ids.`)
    return this.touch(t)
  }

  /** Remove EVERY caption cue (start captions over). */
  clearSubtitles(id: string): Timeline {
    const t = this.require(id)
    t.subtitles = []
    return this.touch(t)
  }

  /** Edit one caption cue in place (text / timing / style) — fix a caption WITHOUT stacking a new one on top. */
  updateSubtitle(
    id: string,
    cueId: string,
    patch: { text?: string; startSec?: number; endSec?: number; style?: 'caption' | 'title' | 'lower-third' }
  ): Timeline {
    const t = this.require(id)
    const cue = t.subtitles.find((s) => s.id === cueId)
    if (!cue) throw new Error(`No caption "${cueId}" on this timeline — call video_timeline to see caption ids.`)
    if (typeof patch.text === 'string') {
      const text = this.saneCaption(patch.text)
      if (!text) throw new Error('Caption text cannot be empty.')
      cue.text = text.slice(0, 500)
    }
    if (typeof patch.startSec === 'number') cue.start = round3(Math.max(0, patch.startSec))
    if (typeof patch.endSec === 'number') cue.end = round3(patch.endSec)
    if (patch.style) cue.style = patch.style
    if (!(cue.end > cue.start)) throw new Error('Caption end must be greater than start.')
    t.subtitles.sort((a, b) => a.start - b.start)
    return this.touch(t)
  }

  /**
   * Strip glyphs the burned-caption font can't draw — emoji / pictographs / regional
   * flags / variation selectors — so a caption never renders as a "tofu" box. Free and
   * deterministic; collapses the whitespace an removed emoji leaves behind.
   */
  private saneCaption(text: string): string {
    return (text || '')
      .replace(
        /[\u{1F000}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2190}-\u{21FF}\u{2300}-\u{23FF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu,
        ''
      )
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
  }

  // ── Overlays (Tier 1): place text / images ANYWHERE on top of the video ─────
  addTextOverlay(id: string, input: OverlayTextInput): Timeline {
    const t = this.require(id)
    const text = this.saneCaption(input.text || '')
    if (!text) throw new Error('addTextOverlay needs `text`.')
    if (!(input.endSec > input.startSec)) throw new Error('Overlay endSec must be greater than startSec.')
    const o: Overlay = {
      id: `o_${randomUUID().slice(0, 8)}`,
      kind: 'text',
      text: text.slice(0, 500),
      start: round3(Math.max(0, input.startSec)),
      end: round3(input.endSec),
      x: clamp01(input.x ?? 0.5),
      y: clamp01(input.y ?? 0.5),
      ...(input.anchor ? { anchor: input.anchor } : {}),
      ...(typeof input.fontSize === 'number' ? { fontSize: Math.max(8, Math.round(input.fontSize)) } : {}),
      ...(input.color ? { color: input.color } : {}),
      ...(input.bg ? { bg: input.bg } : {}),
      ...(typeof input.bgOpacity === 'number' ? { bgOpacity: clamp01(input.bgOpacity) } : {}),
      ...(typeof input.opacity === 'number' ? { opacity: clamp01(input.opacity) } : {}),
      ...(input.animation ? { animation: input.animation } : {}),
      ...(typeof input.animationDurationSec === 'number' ? { animationDuration: Math.max(0, input.animationDurationSec) } : {}),
      ...(input.fontFile ? { fontFile: input.fontFile } : {})
    }
    if (!Array.isArray(t.overlays)) t.overlays = []
    t.overlays.push(o)
    t.overlays.sort((a, b) => a.start - b.start)
    return this.touch(t)
  }

  addImageOverlay(id: string, input: OverlayImageInput): Timeline {
    const t = this.require(id)
    const source = (input.source || '').trim()
    if (!source) throw new Error('addImageOverlay needs an image `source`.')
    if (!(input.endSec > input.startSec)) throw new Error('Overlay endSec must be greater than startSec.')
    const o: Overlay = {
      id: `o_${randomUUID().slice(0, 8)}`,
      kind: 'image',
      source,
      start: round3(Math.max(0, input.startSec)),
      end: round3(input.endSec),
      x: clamp01(input.x ?? 0.5),
      y: clamp01(input.y ?? 0.5),
      ...(input.anchor ? { anchor: input.anchor } : {}),
      ...(typeof input.scale === 'number' ? { scale: clamp01(input.scale) } : {}),
      ...(typeof input.opacity === 'number' ? { opacity: clamp01(input.opacity) } : {}),
      ...(typeof input.rotate === 'number' ? { rotate: Math.round(input.rotate) } : {}),
      ...(input.animation ? { animation: input.animation } : {}),
      ...(typeof input.animationDurationSec === 'number' ? { animationDuration: Math.max(0, input.animationDurationSec) } : {})
    }
    if (!Array.isArray(t.overlays)) t.overlays = []
    t.overlays.push(o)
    t.overlays.sort((a, b) => a.start - b.start)
    return this.touch(t)
  }

  updateOverlay(id: string, overlayId: string, patch: OverlayPatch): Timeline {
    const t = this.require(id)
    const o = (t.overlays ?? []).find((v) => v.id === overlayId)
    if (!o) throw new Error(`No overlay "${overlayId}" on this timeline — call video_timeline to see overlay ids.`)
    if (typeof patch.text === 'string' && o.kind === 'text') {
      const text = this.saneCaption(patch.text)
      if (!text) throw new Error('Overlay text cannot be empty.')
      o.text = text.slice(0, 500)
    }
    if (typeof patch.source === 'string' && patch.source.trim() && o.kind === 'image') o.source = patch.source.trim()
    if (typeof patch.startSec === 'number') o.start = round3(Math.max(0, patch.startSec))
    if (typeof patch.endSec === 'number') o.end = round3(patch.endSec)
    if (typeof patch.x === 'number') o.x = clamp01(patch.x)
    if (typeof patch.y === 'number') o.y = clamp01(patch.y)
    if (patch.anchor) o.anchor = patch.anchor
    if (typeof patch.fontSize === 'number') o.fontSize = Math.max(8, Math.round(patch.fontSize))
    if (typeof patch.color === 'string') o.color = patch.color
    if (typeof patch.bg === 'string') o.bg = patch.bg
    if (typeof patch.bgOpacity === 'number') o.bgOpacity = clamp01(patch.bgOpacity)
    if (typeof patch.opacity === 'number') o.opacity = clamp01(patch.opacity)
    if (typeof patch.scale === 'number') o.scale = clamp01(patch.scale)
    if (typeof patch.rotate === 'number') o.rotate = Math.round(patch.rotate)
    if (patch.animation) o.animation = patch.animation
    if (typeof patch.animationDurationSec === 'number') o.animationDuration = Math.max(0, patch.animationDurationSec)
    if (!(o.end > o.start)) throw new Error('Overlay end must be greater than start.')
    if (t.overlays) t.overlays.sort((a, b) => a.start - b.start)
    return this.touch(t)
  }

  removeOverlay(id: string, overlayId: string): Timeline {
    const t = this.require(id)
    const before = (t.overlays ?? []).length
    t.overlays = (t.overlays ?? []).filter((o) => o.id !== overlayId)
    if (t.overlays.length === before) throw new Error(`No overlay "${overlayId}" on this timeline — call video_timeline to see overlay ids.`)
    return this.touch(t)
  }

  clearOverlays(id: string): Timeline {
    const t = this.require(id)
    t.overlays = []
    return this.touch(t)
  }

  // ── effect stacks: the op catalog applied to a clip ─────────────────────────
  /** Locate a clip by id across both streams, with the stream it belongs to. */
  private findOpTarget(t: Timeline, clipId: string): { kind: 'video' | 'audio'; clip: VideoClip | AudioClip } | null {
    const v = t.video.find((c) => c.id === clipId)
    if (v) return { kind: 'video', clip: v }
    const a = t.audio.find((c) => c.id === clipId)
    if (a) return { kind: 'audio', clip: a }
    return null
  }

  /**
   * Append one catalogued operation to a clip's effect stack. Params are resolved
   * against the spec (defaults filled, ranges clamped, enums validated) so a
   * one-argument call is always valid and a hostile value can never reach ffmpeg.
   */
  applyOp(id: string, clipId: string, op: string, params?: Record<string, unknown>): { opId: string; label: string; summary: string } {
    const t = this.require(id)
    const spec = OP_BY_ID[op]
    if (!spec) throw new Error(`Unknown operation "${op}". Call video_list_ops to see the catalog.`)
    const target = this.findOpTarget(t, clipId)
    if (!target) throw new Error(`No clip "${clipId}" on this timeline — call video_timeline for clip ids.`)
    if (target.kind !== spec.target) {
      throw new Error(`"${op}" is a ${spec.target} operation, but ${clipId} is a ${target.kind} clip.`)
    }
    const inst: OpInstance = { id: `fx_${randomUUID().slice(0, 8)}`, op, params: resolveOpParams(spec, params) }
    if (!Array.isArray(target.clip.effects)) target.clip.effects = []
    target.clip.effects.push(inst)
    this.touch(t)
    return { opId: inst.id, label: spec.label, summary: spec.summary }
  }

  /** Retune or bypass an already-applied op (non-destructive A/B). */
  updateOp(id: string, clipId: string, opId: string, patch: { params?: Record<string, unknown>; enabled?: boolean }): void {
    const t = this.require(id)
    const target = this.findOpTarget(t, clipId)
    if (!target) throw new Error(`No clip "${clipId}" on this timeline.`)
    const inst = (target.clip.effects ?? []).find((f) => f.id === opId)
    if (!inst) throw new Error(`No effect "${opId}" on clip ${clipId} — call video_timeline to list its stack.`)
    const spec = OP_BY_ID[inst.op]
    if (spec && patch.params) inst.params = resolveOpParams(spec, { ...inst.params, ...patch.params })
    if (typeof patch.enabled === 'boolean') inst.enabled = patch.enabled
    this.touch(t)
  }

  /** Remove ONE effect from a clip, or the clip's whole stack when opId is omitted. */
  removeOp(id: string, clipId: string, opId?: string): { remaining: number } {
    const t = this.require(id)
    const target = this.findOpTarget(t, clipId)
    if (!target) throw new Error(`No clip "${clipId}" on this timeline.`)
    const list = target.clip.effects ?? []
    if (!opId) {
      target.clip.effects = []
      this.touch(t)
      return { remaining: 0 }
    }
    const next = list.filter((f) => f.id !== opId)
    if (next.length === list.length) throw new Error(`No effect "${opId}" on clip ${clipId}.`)
    target.clip.effects = next
    this.touch(t)
    return { remaining: next.length }
  }

  addVoiceover(id: string, input: { source: string; startSec?: number; gainDb?: number }): Timeline {
    return this.addAudio(id, {
      source: input.source,
      role: 'voice',
      start: input.startSec,
      gainDb: input.gainDb ?? 0
    })
  }

  addMusic(id: string, input: { source: string; startSec?: number; gainDb?: number; fadeIn?: number; fadeOut?: number }): Timeline {
    return this.addAudio(id, {
      source: input.source,
      role: 'music',
      start: input.startSec,
      // A music bed defaults quieter so it sits under narration.
      gainDb: input.gainDb ?? -12,
      fadeIn: input.fadeIn ?? 0.5,
      fadeOut: input.fadeOut ?? 1
    })
  }

  private addAudio(
    id: string,
    input: { source: string; role: AudioClip['role']; start?: number; gainDb?: number; fadeIn?: number; fadeOut?: number }
  ): Timeline {
    const t = this.require(id)
    const source = (input.source || '').trim()
    if (!source) throw new Error('audio needs a `source` (an audio file path or http(s) URL).')
    const clip: AudioClip = {
      id: `a_${randomUUID().slice(0, 8)}`,
      source,
      role: input.role,
      start: round3(Math.max(0, input.start ?? 0)),
      ...(typeof input.gainDb === 'number' ? { gainDb: input.gainDb } : {}),
      ...(input.fadeIn ? { fadeIn: input.fadeIn } : {}),
      ...(input.fadeOut ? { fadeOut: input.fadeOut } : {})
    }
    t.audio.push(clip)
    return this.touch(t)
  }

  moveClip(id: string, clipId: string, startSec: number): Timeline {
    const t = this.require(id)
    const v = t.video.find((c) => c.id === clipId)
    if (v) {
      v.start = round3(Math.max(0, startSec))
      return this.touch(t)
    }
    const a = t.audio.find((c) => c.id === clipId)
    if (a) {
      a.start = round3(Math.max(0, startSec))
      return this.touch(t)
    }
    throw new Error(`No clip "${clipId}" in timeline "${id}".`)
  }

  removeClip(id: string, clipId: string): Timeline {
    const t = this.require(id)
    const video = t.video.find((c) => c.id === clipId)
    const audio = t.audio.find((c) => c.id === clipId)
    if (!video && !audio) throw new Error(`No clip "${clipId}" in timeline "${id}".`)
    t.video = t.video.filter((c) => c.id !== clipId)
    t.audio = t.audio.filter((c) => c.id !== clipId)
    if (video) this.reflow(t, video.layer)
    return this.touch(t)
  }

  /** Close gaps: re-pack clips on a layer back-to-back in start order. */
  private reflow(t: Timeline, layer: number): void {
    const onLayer = t.video.filter((c) => c.layer === layer).sort((a, b) => a.start - b.start)
    let cursor = 0
    for (const c of onLayer) {
      c.start = round3(cursor)
      cursor += c.duration
    }
  }

  // ── Tier-0 free adjustments (ffmpeg) ──────────────────────────────────────
  /** Apply visual adjustments to a video clip (all render-time free ffmpeg filters). */
  styleClip(id: string, clipId: string, style: ClipStyleInput): Timeline {
    const t = this.require(id)
    const c = t.video.find((v) => v.id === clipId)
    if (!c) throw new Error(`No clip "${clipId}" in timeline "${id}".`)
    if (style.crop) {
      c.crop = {
        x: clamp01(style.crop.x),
        y: clamp01(style.crop.y),
        w: clamp01(style.crop.w) || 1,
        h: clamp01(style.crop.h) || 1
      }
    }
    if (style.rotate !== undefined) {
      if (style.rotate === 90 || style.rotate === 180 || style.rotate === 270) c.rotate = style.rotate
      else delete c.rotate
    }
    if (style.flipH !== undefined) c.flipH = style.flipH || undefined
    if (style.flipV !== undefined) c.flipV = style.flipV || undefined
    if (style.color) {
      const next = { ...(c.color ?? {}), ...style.color }
      // Drop empty grade objects so a plain clip stays plain.
      c.color = Object.values(next).some((v) => v !== undefined) ? next : undefined
    }
    if (style.blur !== undefined) c.blur = style.blur > 0 ? style.blur : undefined
    if (style.vignette !== undefined) c.vignette = style.vignette || undefined
    if (style.grain !== undefined) c.grain = style.grain > 0 ? style.grain : undefined
    if (style.kenBurns) c.kenBurns = style.kenBurns.zoom > 1 ? { zoom: style.kenBurns.zoom } : undefined
    return this.touch(t)
  }

  /** Toggle loudness-normalize / denoise on audio clips, and music ducking. */
  cleanupAudio(id: string, input: { clipId?: string; normalize?: boolean; denoise?: boolean; duckMusic?: boolean }): Timeline {
    const t = this.require(id)
    if (input.duckMusic !== undefined) t.duckMusicUnderVoice = input.duckMusic || undefined
    const targets = input.clipId ? t.audio.filter((a) => a.id === input.clipId) : t.audio
    if (input.clipId && targets.length === 0) throw new Error(`No audio clip "${input.clipId}" in timeline "${id}".`)
    for (const a of targets) {
      if (input.normalize !== undefined) a.normalize = input.normalize || undefined
      if (input.denoise !== undefined) a.denoise = input.denoise || undefined
    }
    return this.touch(t)
  }

  /** Detect silent ranges in a media file (free `silencedetect`) so the agent can trim gaps. */
  async findSilence(input: { source: string; thresholdDb?: number; minSilenceSec?: number }): Promise<{ source: string; ranges: Array<{ start: number; end: number }>; message: string }> {
    const source = (input.source || '').trim()
    if (!source) throw new Error('findSilence needs a `source` media path.')
    try {
      await ensureFfmpeg()
    } catch (err) {
      return { source, ranges: [], message: err instanceof Error ? err.message : String(err) }
    }
    const ranges = await detectSilence(source, input.thresholdDb ?? -30, input.minSilenceSec ?? 0.5)
    const total = ranges.reduce((s, r) => s + (r.end - r.start), 0)
    return {
      source,
      ranges,
      message: ranges.length
        ? `Found ${ranges.length} silent range(s), ${round3(total)}s total dead space.`
        : 'No silence detected at the given threshold.'
    }
  }

  /** Detect scene-cut timestamps in a media file (free ffmpeg scene detection). */
  async detectScenes(input: { source: string; threshold?: number }): Promise<{ source: string; cuts: number[]; message: string }> {
    const source = (input.source || '').trim()
    if (!source) throw new Error('detectScenes needs a `source` media path.')
    try {
      await ensureFfmpeg()
    } catch (err) {
      return { source, cuts: [], message: err instanceof Error ? err.message : String(err) }
    }
    const cuts = await detectScenes(source, input.threshold ?? 0.4)
    return {
      source,
      cuts,
      message: cuts.length ? `Found ${cuts.length} scene cut(s).` : 'No scene cuts detected at this threshold (try a lower one, e.g. 0.3).'
    }
  }

  /** Grab a still frame from a media source into the project's assets/ (free ffmpeg).
   *  Also returns the frame as a data URL so a vision agent can actually SEE it. */
  async extractThumbnail(id: string, input: { source: string; atSec?: number; width?: number }): Promise<{ path: string; dataUrl?: string; message: string }> {
    const t = this.require(id)
    const source = (input.source || '').trim()
    if (!source) throw new Error('extractThumbnail needs a `source` media path.')
    await ensureFfmpeg()
    const assetsDir = path.join(this.projectDir(t.id), 'assets')
    await fs.mkdir(assetsDir, { recursive: true, mode: 0o700 })
    const dest = path.join(assetsDir, `thumb-${Date.now()}.jpg`)
    await extractFrame(source, Math.max(0, input.atSec ?? 0), dest, input.width && input.width > 0 ? input.width : undefined)
    const dataUrl = await fileToDataUrl(dest, 'image/jpeg')
    await this.recordAsset(t.id, {
      kind: 'image',
      origin: 'capture',
      path: dest,
      note: `frame @${round2(Math.max(0, input.atSec ?? 0))}s of ${safeBasename(source)}`
    })
    return { path: dest, ...(dataUrl ? { dataUrl } : {}), message: `Saved thumbnail to ${dest}` }
  }

  /**
   * Sample several evenly-spaced frames from a media source and return them as
   * data URLs — so a VISION agent can actually LOOK at what a clip / render /
   * image contains (to write a fitting caption, pick music, judge the hook, etc.).
   * Frames are written to a temp dir, read as JPEGs, and cleaned up. Free ffmpeg.
   */
  async sampleFrames(input: { source: string; count?: number; width?: number }): Promise<{
    source: string
    frames: Array<{ atSec: number; dataUrl: string }>
    message: string
  }> {
    const source = (input.source || '').trim()
    if (!source) throw new Error('sampleFrames needs a `source` media path.')
    await ensureFfmpeg()
    const info = await probeMedia(source)
    const dur = info?.durationSec && info.durationSec > 0 ? info.durationSec : 0
    const count = Math.max(1, Math.min(Math.floor(input.count ?? 4), 8))
    const width = input.width && input.width > 0 ? Math.min(Math.round(input.width), 720) : 480
    // Evenly-spaced sample points (bucket mid-points); a still / unknown duration → one frame at 0s.
    const times = dur > 0 ? Array.from({ length: count }, (_, i) => round2(((i + 0.5) / count) * dur)) : [0]
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'cdx-frames-'))
    const frames: Array<{ atSec: number; dataUrl: string }> = []
    let lastErr = ''
    try {
      for (const atSec of times) {
        const dest = path.join(dir, `f-${Math.round(atSec * 1000)}.jpg`)
        try {
          await extractFrame(source, atSec, dest, width)
          const dataUrl = await fileToDataUrl(dest, 'image/jpeg')
          if (dataUrl) frames.push({ atSec, dataUrl })
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err)
          log.warn('sampleFrames frame failed', atSec, err)
        }
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch((e) => swallow(e, 'video.frames_tmp_cleanup_failed', {}))
    }
    return {
      source,
      frames,
      message: frames.length
        ? `Captured ${frames.length} frame(s)${dur ? ` across ${round1(dur)}s` : ''}.`
        : `Could not capture any frames from "${source}"${lastErr ? ` — ${lastErr}` : ''}.`
    }
  }

  /** Inspect a media file's structure (duration/dimensions/fps/codecs/audio) via ffprobe. */
  async probe(input: { source: string }): Promise<{ source: string; info: MediaInfo | null; message: string }> {
    const source = (input.source || '').trim()
    if (!source) throw new Error('probe needs a `source` media path.')
    const info = await probeMedia(source)
    if (!info) return { source, info: null, message: 'Could not probe the media (ffprobe missing or unreadable file).' }
    const parts = [
      info.durationSec !== undefined ? `${info.durationSec}s` : null,
      info.width && info.height ? `${info.width}x${info.height}` : null,
      info.fps ? `${info.fps}fps` : null,
      info.videoCodec ?? null,
      info.hasAudio ? `audio(${info.audioCodec ?? 'yes'})` : 'no audio',
      info.sizeBytes ? `${Math.round(info.sizeBytes / 1024)}KB` : null
    ].filter(Boolean)
    return { source, info, message: parts.join(' · ') }
  }

  // ── media import (user upload) ────────────────────────────────────────────
  /**
   * Import local media the user picked (absolute paths from the native file
   * dialog) into a timeline. Each file is COPIED into the project's own
   * `assets/` folder (so the project is self-contained and survives the source
   * moving/deleting), then added: video/image as a visual clip, audio as a
   * music bed. http(s) URLs are added by reference (not copied). Unknown types
   * are skipped. Returns the updated timeline.
   */
  async importAsset(id: string, sources: string[]): Promise<Timeline> {
    const t = this.require(id)
    if (!Array.isArray(sources) || sources.length === 0) return t
    const assetsDir = path.join(this.projectDir(id), 'assets')
    await fs.mkdir(assetsDir, { recursive: true, mode: 0o700 })
    for (const raw of sources) {
      const clean = (raw || '').trim()
      if (!clean) continue
      const kind = classifyMedia(clean)
      if (!kind) {
        log.warn('import skipped (unsupported media type):', clean)
        continue
      }
      let source = clean
      // Copy local files in; leave remote URLs by reference.
      if (!/^https?:\/\//i.test(clean)) {
        const dest = path.join(assetsDir, `${Date.now()}-${safeBasename(clean)}`)
        try {
          await fs.copyFile(clean, dest)
          source = dest
        } catch (err) {
          log.warn('import copy failed', clean, err)
          continue
        }
      }
      try {
        if (kind === 'audio') this.addMusic(id, { source })
        else await this.addClip(id, { source, kind })
        await this.recordAsset(id, {
          kind,
          origin: 'import',
          path: source,
          ...(/^https?:\/\//i.test(source) ? { sourceUrl: source } : {}),
          note: 'user upload'
        })
      } catch (err) {
        log.warn('import add failed', source, err)
      }
    }
    return this.require(id)
  }

  // ── Tier-1 free auto-captions (local Whisper) ─────────────────────────────
  /**
   * Transcribe a media source with the LOCAL, free Whisper engine and add the
   * resulting speech as timed caption cues (segment-level timings). Degrades
   * gracefully: when the speech-to-text engine is unavailable (no local
   * faster-whisper) it returns a clear, actionable message and adds nothing, so
   * the agent can fall back to manual `video_subtitle`.
   */
  async autoCaption(
    id: string,
    input: { source: string; offsetSec?: number; maxCues?: number; style?: Timeline['subtitles'][number]['style']; model?: string }
  ): Promise<{ timeline: Timeline; added: number; message: string }> {
    const t = this.require(id)
    const source = (input.source || '').trim()
    if (!source) throw new Error('autoCaption needs a `source` media path (the clip to transcribe).')
    // Lazy-load the STT module so the studio never pulls in the voice worker
    // unless captions are actually requested.
    let segments: Array<{ start: number; end: number; text: string }> | null = null
    try {
      const { transcribeSegments } = await import('../voice/stt/SpeechToText')
      segments = await transcribeSegments(source, input.model ?? '', 5 * 60_000)
    } catch (err) {
      log.warn('autoCaption transcribe failed', err)
      return { timeline: t, added: 0, message: `Transcription failed: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (segments === null) {
      return {
        timeline: t,
        added: 0,
        message:
          'Speech-to-text is unavailable (the local faster-whisper engine is not installed). ' +
          'Run scripts/setup-voice.sh to enable free captions, or add cues manually with video_subtitle.'
      }
    }
    if (segments.length === 0) return { timeline: t, added: 0, message: 'No speech detected in the source.' }
    const offset = Math.max(0, input.offsetSec ?? 0)
    const style = input.style ?? 'caption'
    const max = input.maxCues && input.maxCues > 0 ? Math.min(Math.floor(input.maxCues), 1000) : 1000
    let added = 0
    for (const s of segments.slice(0, max)) {
      const text = (s.text || '').trim()
      if (!text) continue
      const start = round3(offset + Math.max(0, s.start))
      const end = round3(offset + Math.max(s.end, s.start + 0.4))
      if (!(end > start)) continue
      t.subtitles.push({ id: `s_${randomUUID().slice(0, 8)}`, text: text.slice(0, 500), start, end, ...(style ? { style } : {}) })
      added++
    }
    t.subtitles.sort((a, b) => a.start - b.start)
    this.touch(t)
    return { timeline: t, added, message: added ? `Added ${added} caption cue(s) from speech.` : 'No usable speech segments found.' }
  }

  // ── render / export ─────────────────────────────────────────────────────
  async render(id: string, input?: { format?: RenderFormat }): Promise<RenderResult> {
    const t = this.require(id)
    const format = input?.format && CODECS[input.format] ? input.format : 'mp4'
    const durationSec = timelineDuration(t)
    if (t.video.length === 0) {
      return { timelineId: id, ok: false, format, durationSec, message: 'Timeline has no video clips — add clips with video_add_clip first.' }
    }
    try {
      await ensureFfmpeg()
    } catch (err) {
      return { timelineId: id, ok: false, format, durationSec, message: err instanceof Error ? err.message : String(err) }
    }
    const rendersDir = path.join(this.projectDir(id), 'renders')
    await fs.mkdir(rendersDir, { recursive: true, mode: 0o700 })
    const outPath = path.join(rendersDir, `render-${Date.now()}.${format}`)

    let srtPath: string | null = null
    if (t.subtitles.length > 0) {
      srtPath = path.join(rendersDir, 'subs.srt')
      try {
        await fs.writeFile(srtPath, buildSrt(t.subtitles), 'utf8')
      } catch (err) {
        swallow(err, 'video.srt_write_failed', { id })
        srtPath = null
      }
    }

    // Overlays (Tier 1): write each TEXT overlay to its own file so ffmpeg's
    // drawtext can read it via `textfile=`+`expansion=none` — no fragile inline
    // escaping of the user's copy — and resolve a system font once. Image
    // overlays need no prep (they become extra ffmpeg inputs at render).
    const overlaysForRender = Array.isArray(t.overlays) ? t.overlays : []
    const overlayTextFiles: Record<string, string> = {}
    for (const o of overlaysForRender) {
      if (o.kind !== 'text') continue
      const text = (o.text ?? '').trim()
      if (!text) continue
      const tp = path.join(rendersDir, `ov-${o.id}.txt`)
      try {
        await fs.writeFile(tp, text, 'utf8')
        overlayTextFiles[o.id] = tp
      } catch (err) {
        swallow(err, 'video.overlay_text_write_failed', { id, overlay: o.id })
      }
    }
    const overlayFont = overlaysForRender.some((o) => o.kind === 'text') ? await resolveOverlayFont() : null

    const args = buildRenderArgs(t, format, outPath, srtPath, { fontFile: overlayFont, textFiles: overlayTextFiles })
    const command = ffmpegCommandString(args)
    try {
      await runFfmpeg(args)
    } catch (err) {
      return { timelineId: id, ok: false, format, durationSec, command, message: err instanceof Error ? err.message : String(err) }
    }
    t.lastRender = { path: outPath, format, at: Date.now(), durationSec }
    this.touch(t)
    await this.recordAsset(id, { kind: 'render', origin: 'render', path: outPath, durationSec, note: `${format} render` })
    log.info('rendered', id, outPath)
    return { timelineId: id, ok: true, path: outPath, format, durationSec, command, message: `Rendered ${durationSec}s to ${outPath}` }
  }

  async export(id: string, input?: { format?: RenderFormat; destPath?: string }): Promise<RenderResult> {
    const result = await this.render(id, input ? { ...(input.format ? { format: input.format } : {}) } : undefined)
    if (!result.ok || !result.path) return result
    const dest = input?.destPath?.trim()
    if (!dest) return result
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.copyFile(result.path, dest)
      return { ...result, path: dest, message: `Exported ${result.durationSec}s to ${dest}` }
    } catch (err) {
      return { ...result, ok: false, message: `Rendered, but copy to ${dest} failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  // ── free voiceover (local Kokoro TTS) ─────────────────────────────────────
  /**
   * Generate a narration track from TEXT with the local, FREE Kokoro TTS engine
   * (the same one that powers the assistant's voice), save it into the project's
   * assets, and add it as a voiceover clip. Throws a clear, actionable error when
   * TTS isn't installed so the caller can attach an existing audio file instead.
   */
  async synthesizeVoiceover(
    id: string,
    input: { text: string; voice?: string; speed?: number; startSec?: number; gainDb?: number }
  ): Promise<{ timeline: Timeline; path: string; message: string }> {
    const t = this.require(id)
    const text = (input.text || '').trim()
    if (!text) throw new Error('synthesizeVoiceover needs `text` to speak.')
    const assetsDir = path.join(this.projectDir(t.id), 'assets')
    await fs.mkdir(assetsDir, { recursive: true, mode: 0o700 })
    const out = path.join(assetsDir, `vo-${Date.now()}.wav`)
    // Voice precedence: an explicit `voice` wins; otherwise fall back to the
    // user's CONFIGURED voice profile (e.g. the Hindi `hm_omega` they selected),
    // and only then to the engine default. Language itself is derived from the
    // SCRIPT of `text` (Devanagari → Hindi, Latin → English), so a Hindi script
    // spoken by the configured Hindi voice is the default without extra flags.
    const chosenVoice = (input.voice && input.voice.trim()) || this.resolveDefaultVoice?.()?.trim() || undefined
    this.gathering(id, 'Generating voiceover', 'start')
    const { synthesizeToFile } = await import('../voice/synthToFile')
    const res = await synthesizeToFile(text, out, {
      ...(chosenVoice ? { voice: chosenVoice } : {}),
      ...(typeof input.speed === 'number' ? { speed: input.speed } : {})
    })
    if (!res.ok) {
      this.gathering(id, 'Generating voiceover', 'error', res.reason)
      throw new Error(res.reason || 'Voiceover synthesis failed.')
    }
    await this.recordAsset(id, { kind: 'audio', origin: 'generated', path: out, note: `voiceover: ${text}` })
    this.gathering(id, 'Generating voiceover', 'done')
    this.addVoiceover(id, {
      source: out,
      ...(typeof input.startSec === 'number' ? { startSec: input.startSec } : {}),
      ...(typeof input.gainDb === 'number' ? { gainDb: input.gainDb } : {})
    })
    const voiceNote = chosenVoice ? `, voice ${chosenVoice}` : ''
    return { timeline: this.require(id), path: out, message: `Generated voiceover (${res.engine}${voiceNote}) and added at ${input.startSec ?? 0}s: ${out}` }
  }

  // ── image generation (diffusers — free/local, optional) ───────────────────
  /**
   * Generate an image from a text prompt with a local, FREE diffusers model and
   * save it into the project's assets so it can be used as a clip or an overlay.
   * Degrades with a clear install hint when diffusers/torch aren't present (no
   * GPU required — it runs on CPU, just slower). Also returns a data URL so the
   * agent can SEE what it made.
   */
  async generateImage(
    id: string,
    input: { prompt: string; negativePrompt?: string; width?: number; height?: number; steps?: number; seed?: number; model?: string }
  ): Promise<{ path?: string; dataUrl?: string; message: string }> {
    const t = this.require(id)
    const prompt = (input.prompt || '').trim()
    if (!prompt) throw new Error('generateImage needs a `prompt`.')
    const assetsDir = path.join(this.projectDir(t.id), 'assets')
    await fs.mkdir(assetsDir, { recursive: true, mode: 0o700 })
    const out = path.join(assetsDir, `img-${Date.now()}.png`)
    this.gathering(t.id, 'Generating image', 'start')
    const { generateImage } = await import('./imagegen')
    const res = await generateImage({
      prompt,
      out,
      ...(input.negativePrompt ? { negativePrompt: input.negativePrompt } : {}),
      ...(typeof input.width === 'number' ? { width: input.width } : {}),
      ...(typeof input.height === 'number' ? { height: input.height } : {}),
      ...(typeof input.steps === 'number' ? { steps: input.steps } : {}),
      ...(typeof input.seed === 'number' ? { seed: input.seed } : {}),
      ...(input.model ? { model: input.model } : {})
    })
    if (!res.ok) {
      const hint = res.unavailable
        ? ' Local image generation needs the free `diffusers` package in the voice env: `~/.config/codexa/venv/bin/pip install diffusers accelerate`. It downloads a small model (stabilityai/sd-turbo) on first use and runs on CPU.'
        : ''
      this.gathering(t.id, 'Generating image', 'error', res.reason)
      return {
        message:
          `Local image generation is unavailable (${res.reason ?? 'unknown error'}). Prefer a REAL image anyway: ` +
          `video_download an authorised photo, or make one in the browser with ChatGPT/Gemini and video_download / video_import it.${hint}`
      }
    }
    await this.recordAsset(t.id, { kind: 'image', origin: 'generated', path: out, note: `prompt: ${prompt}` })
    this.gathering(t.id, 'Generating image', 'done')
    const dataUrl = await fileToDataUrl(out, 'image/png')
    return {
      path: out,
      ...(dataUrl ? { dataUrl } : {}),
      message:
        `Generated a LOW-QUALITY local image (CPU sd-turbo) → ${out}. video_view it first; if it looks soft/warped, ` +
        `or you needed a real scene/person/place, use a real photo (video_download) or a browser ChatGPT/Gemini image instead. ` +
        `Otherwise use it via video_add_clip (kind:image) or video_add_image_overlay.`
    }
  }

  // ── SVG scene rendering (headless Chromium / cairosvg — free/local) ────────
  /**
   * Rasterize agent-authored SVG markup into a PNG scene inside the project —
   * the FREE, local, HIGH-QUALITY way to make crisp motion-graphics scenes
   * (diagrams, titled layouts, icon compositions, summary cards) instead of the
   * soft/warped diffusion model. Renders via headless Chromium (falling back to
   * cairosvg), saves into the project's assets, records it in the ledger, and
   * returns a data URL so the agent can SEE the result. Use the returned path
   * via video_add_clip (kind:image) for a full scene, or video_add_image_overlay
   * for a logo/badge/PiP element.
   */
  async generateSvg(
    id: string,
    input: { svg: string; width?: number; height?: number }
  ): Promise<{ path?: string; dataUrl?: string; message: string }> {
    const t = this.require(id)
    const svg = (input.svg || '').trim()
    if (!svg) throw new Error('generateSvg needs `svg` markup.')
    const width = typeof input.width === 'number' && input.width > 0 ? Math.round(input.width) : 1080
    const height = typeof input.height === 'number' && input.height > 0 ? Math.round(input.height) : 1920
    const assetsDir = path.join(this.projectDir(t.id), 'assets')
    await fs.mkdir(assetsDir, { recursive: true, mode: 0o700 })
    const ts = Date.now()
    const svgPath = path.join(assetsDir, `svg-${ts}.svg`)
    const out = path.join(assetsDir, `svg-${ts}.png`)
    this.gathering(t.id, 'Rendering SVG scene', 'start')
    const { rasterizeSvg, ensureSvgSize } = await import('./svg')
    await fs.writeFile(svgPath, ensureSvgSize(svg, width, height), 'utf8')
    const res = await rasterizeSvg(svgPath, out, width, height)
    if (!res.ok) {
      this.gathering(t.id, 'Rendering SVG scene', 'error', res.reason)
      return {
        message:
          `Could not rasterize the SVG (${res.reason}). The markup was saved at ${svgPath}. Install a rasterizer ` +
          `and retry, or open the .svg in the browser and video_import a screenshot of it.`
      }
    }
    await this.recordAsset(t.id, { kind: 'image', origin: 'generated', path: out, note: 'svg scene' })
    this.gathering(t.id, 'Rendering SVG scene', 'done')
    const dataUrl = await fileToDataUrl(out, 'image/png')
    return {
      path: out,
      ...(dataUrl ? { dataUrl } : {}),
      message:
        `Rendered SVG → ${out} (${width}x${height}, via ${res.via}). video_view it; tweak the markup and regenerate ` +
        `to iterate. Use it via video_add_clip (kind:image) for a full scene, or video_add_image_overlay for a ` +
        `logo/badge/PiP element.`
    }
  }

  // ── beat detection (librosa — free, optional) ─────────────────────────────
  /** Detect tempo + beat grid so cuts can land on the beat. Free; needs librosa. */
  async detectBeats(input: { source: string }): Promise<{ source: string; bpm?: number; beats: number[]; message: string }> {
    const source = (input.source || '').trim()
    if (!source) throw new Error('detectBeats needs a `source` audio/video path.')
    const { detectBeats } = await import('./beats')
    const r = await detectBeats(source)
    if (!r) {
      return { source, beats: [], message: 'Beat detection is unavailable (needs librosa in the voice env: pip install librosa).' }
    }
    const bpm = r.bpm > 0 ? round1(r.bpm) : undefined
    return {
      source,
      ...(bpm !== undefined ? { bpm } : {}),
      beats: r.beats,
      message: `${bpm ? `~${bpm} BPM, ` : ''}${r.beats.length} beat(s) detected.`
    }
  }

  // ── media ingestion (yt-dlp — free, optional) ─────────────────────────────
  /** Download a media file by URL into the studio's downloads/ folder. Free; needs yt-dlp. */
  async downloadMedia(input: { url: string; timelineId?: string }): Promise<{ path?: string; message: string }> {
    const url = (input.url || '').trim()
    if (!/^https?:\/\//i.test(url)) throw new Error('downloadMedia needs an http(s) URL.')
    // PER-SESSION storage when a project is given: everything a reel used then
    // lives under that project's own folder, so the run is auditable and is
    // deleted with the project. Un-scoped fetches keep the studio-global folder.
    const tid = (input.timelineId || '').trim()
    const scoped = Boolean(tid) && this.cache.has(tid)
    const dir = scoped ? path.join(this.projectDir(tid), 'downloads') : path.join(this.root, 'downloads')
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    this.gathering(tid, `Downloading ${url.slice(0, 60)}`, 'start')
    const { downloadMedia } = await import('./download')
    const r = await downloadMedia(url, dir)
    if (!r.ok) {
      this.gathering(tid, 'Download', 'error', r.reason)
      return { message: r.reason ?? 'Download failed.' }
    }
    if (scoped && r.path) {
      await this.recordAsset(tid, { kind: assetKindOf(r.path), origin: 'download', path: r.path, sourceUrl: url })
    }
    this.gathering(tid, 'Download', 'done')
    return { ...(r.path ? { path: r.path } : {}), message: r.path ? `Downloaded to ${r.path}` : 'Download completed.' }
  }

  // ── Station 1: reference analysis (the "editing fingerprint") ─────────────
  /**
   * Compute an {@link EditingFingerprint} for a media file — all FREE, local
   * analysis: ffprobe (dimensions/fps/codec/duration/audio), ffmpeg scene
   * detection (cut rhythm), ffmpeg ebur128 (loudness), and optional local-Whisper
   * speech stats. No persistence here so QC can reuse it on our own render.
   */
  private async computeFingerprint(source: string, opts: { sceneThreshold?: number; transcribe?: boolean }): Promise<EditingFingerprint> {
    const fp: EditingFingerprint = { source, hasAudio: false, cuts: 0, createdAt: Date.now() }
    const info = await probeMedia(source)
    if (info) {
      if (info.durationSec !== undefined) fp.durationSec = info.durationSec
      if (info.width) fp.width = info.width
      if (info.height) fp.height = info.height
      if (info.fps) fp.fps = info.fps
      if (info.videoCodec) fp.videoCodec = info.videoCodec
      fp.hasAudio = info.hasAudio
      if (info.width && info.height) fp.aspect = aspectLabel(info.width, info.height)
    }
    try {
      await ensureFfmpeg()
      const cuts = await detectScenes(source, opts.sceneThreshold ?? 0.4)
      fp.cuts = cuts.length
      if (fp.durationSec && fp.durationSec > 0) {
        fp.avgShotSec = round2(fp.durationSec / (cuts.length + 1))
        fp.cutsPerMin = round1((cuts.length / fp.durationSec) * 60)
      }
    } catch (err) {
      log.warn('fingerprint scene detect failed', err)
    }
    if (fp.hasAudio) {
      const loud = await measureLoudness(source)
      if (loud) fp.loudness = loud
    }
    if (opts.transcribe && fp.hasAudio) {
      try {
        const { transcribeSegments } = await import('../voice/stt/SpeechToText')
        const segs = await transcribeSegments(source, '', 5 * 60_000)
        if (segs && segs.length > 0) {
          const words = segs.reduce((n, s) => n + (s.text.trim().split(/\s+/).filter(Boolean).length), 0)
          const speech: { wordCount: number; wpm?: number; hook?: string } = { wordCount: words }
          if (fp.durationSec && fp.durationSec > 0) speech.wpm = Math.round((words / fp.durationSec) * 60)
          const hook = (segs[0]?.text ?? '').trim()
          if (hook) speech.hook = hook.slice(0, 160)
          fp.speech = speech
        }
      } catch (err) {
        log.warn('fingerprint transcribe failed', err)
      }
    }
    return fp
  }

  /**
   * Analyse a reference video and return + persist its editing fingerprint (the
   * pattern store lives at `<root>/fingerprints/<hash>.json`, so a learned style
   * can be looked up and reused later). `transcribe` adds speech pacing (slower).
   */
  async analyzeReference(input: {
    source: string
    sceneThreshold?: number
    transcribe?: boolean
  }): Promise<{ source: string; fingerprint: EditingFingerprint; savedTo?: string; message: string }> {
    const source = (input.source || '').trim()
    if (!source) throw new Error('analyzeReference needs a `source` media path or URL.')
    const fingerprint = await this.computeFingerprint(source, {
      ...(typeof input.sceneThreshold === 'number' ? { sceneThreshold: input.sceneThreshold } : {}),
      ...(input.transcribe ? { transcribe: true } : {})
    })
    let savedTo: string | undefined
    try {
      const dir = path.join(this.root, 'fingerprints')
      await fs.mkdir(dir, { recursive: true, mode: 0o700 })
      const file = path.join(dir, `${fingerprintId(source)}.json`)
      await fs.writeFile(file, JSON.stringify(fingerprint, null, 2), 'utf8')
      savedTo = file
    } catch (err) {
      log.warn('analyzeReference persist failed', err)
    }
    return { source, fingerprint, ...(savedTo ? { savedTo } : {}), message: summarizeFingerprint(fingerprint) }
  }

  // ── Tier 2: pattern library (recall the fingerprints analyze_reference saved) ─
  /** List the saved editing fingerprints — the reusable "style" patterns. */
  async listPatterns(): Promise<Array<{ id: string; source?: string; aspect?: string; durationSec?: number; cutsPerMin?: number; avgShotSec?: number; loudnessLufs?: number; wpm?: number; hook?: string }>> {
    const dir = path.join(this.root, 'fingerprints')
    let files: string[]
    try {
      files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'))
    } catch (err) {
      swallow(err, 'video.list_patterns_no_dir', {})
      return []
    }
    const out: Array<{ id: string; source?: string; aspect?: string; durationSec?: number; cutsPerMin?: number; avgShotSec?: number; loudnessLufs?: number; wpm?: number; hook?: string }> = []
    for (const f of files.slice(0, 200)) {
      try {
        const fp = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')) as EditingFingerprint
        out.push({
          id: f.replace(/\.json$/, ''),
          ...(fp.source ? { source: fp.source } : {}),
          ...(fp.aspect ? { aspect: fp.aspect } : {}),
          ...(typeof fp.durationSec === 'number' ? { durationSec: fp.durationSec } : {}),
          ...(typeof fp.cutsPerMin === 'number' ? { cutsPerMin: fp.cutsPerMin } : {}),
          ...(typeof fp.avgShotSec === 'number' ? { avgShotSec: fp.avgShotSec } : {}),
          ...(typeof fp.loudness?.integratedLufs === 'number' ? { loudnessLufs: fp.loudness.integratedLufs } : {}),
          ...(typeof fp.speech?.wpm === 'number' ? { wpm: fp.speech.wpm } : {}),
          ...(fp.speech?.hook ? { hook: fp.speech.hook } : {})
        })
      } catch (err) {
        swallow(err, 'video.list_patterns_skip', { file: f })
      }
    }
    return out
  }

  /** Recall one saved fingerprint by its id (filename stem) or by its source path/URL. */
  async recallPattern(idOrSource: string): Promise<{ id: string; fingerprint: EditingFingerprint } | null> {
    const key = (idOrSource || '').trim()
    if (!key) return null
    const dir = path.join(this.root, 'fingerprints')
    const tryRead = async (stem: string): Promise<{ id: string; fingerprint: EditingFingerprint } | null> => {
      try {
        const fp = JSON.parse(await fs.readFile(path.join(dir, `${stem}.json`), 'utf8')) as EditingFingerprint
        return { id: stem, fingerprint: fp }
      } catch (err) {
        swallow(err, 'video.recall_pattern_read', { stem })
        return null
      }
    }
    const byId = await tryRead(key.replace(/\.json$/, ''))
    if (byId) return byId
    const bySource = await tryRead(fingerprintId(key))
    if (bySource) return bySource
    try {
      const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'))
      for (const f of files) {
        try {
          const fp = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')) as EditingFingerprint
          if (fp.source && fp.source.includes(key)) return { id: f.replace(/\.json$/, ''), fingerprint: fp }
        } catch (err) {
          swallow(err, 'video.recall_pattern_scan', { file: f })
        }
      }
    } catch (err) {
      swallow(err, 'video.recall_pattern_no_dir', {})
    }
    return null
  }

  // ── Tier 3: autonomy (cut-to-beat + one-call auto-produce) ──────────────────
  /**
   * Re-time the video clips so their boundaries land on the music BEAT — the
   * thing that makes edits feel professional. Beats come from `input.beats`,
   * else detected from `input.source`, else from the timeline's first music
   * clip. Clips are distributed evenly across the beat grid. Free.
   */
  async syncCutsToBeats(
    id: string,
    input?: { source?: string; beats?: number[] }
  ): Promise<{ timeline: Timeline; adjusted: number; bpm?: number; message: string }> {
    const t = this.require(id)
    const clips = [...t.video].sort((a, b) => a.start - b.start)
    if (clips.length === 0) throw new Error('Add video clips first — there is nothing to cut to the beat.')
    let beats = Array.isArray(input?.beats) ? input.beats.filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b) : []
    let bpm: number | undefined
    if (beats.length < 2) {
      const src = (input?.source || '').trim() || t.audio.find((a) => a.role === 'music')?.source || t.audio[0]?.source || ''
      if (!src) throw new Error('No beats given and no music track to detect them from — add music or pass a source.')
      const r = await this.detectBeats({ source: src })
      beats = r.beats
      bpm = r.bpm
    }
    if (beats.length < 2) {
      return { timeline: t, adjusted: 0, ...(bpm !== undefined ? { bpm } : {}), message: 'Could not get a usable beat grid (needs librosa; see video_detect_beats).' }
    }
    const bpc = Math.max(1, Math.round((beats.length - 1) / clips.length))
    let adjusted = 0
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i]
      if (!c) continue
      const s = beats[Math.min(i * bpc, beats.length - 1)] ?? 0
      const e = beats[Math.min((i + 1) * bpc, beats.length - 1)] ?? s + 0.5
      c.start = round3(Math.max(0, s))
      c.duration = round3(Math.max(0.1, (e > s ? e : s + 0.5) - s))
      adjusted++
    }
    this.touch(t)
    return { timeline: t, adjusted, ...(bpm !== undefined ? { bpm } : {}), message: `Snapped ${adjusted} clip(s) to the beat${bpm ? ` (~${round1(bpm)} BPM)` : ''}. Re-render to feel it.` }
  }

  /**
   * One-call assembly line: build a timeline from ordered asset sources, add an
   * optional voiceover (free local TTS) + captions + a music bed, optionally cut
   * the visuals to the beat, polish the audio, then render and QC. Each step is
   * an existing free/local capability — this orchestrates them so a reel is
   * produced in one shot. Best-effort per step so one failure doesn't abort.
   */
  async autoProduce(input: {
    title?: string
    aspect?: AspectRatio
    sources: string[]
    perClipSec?: number
    voiceoverText?: string
    captions?: Array<{ text: string; startSec?: number; endSec?: number }>
    musicSource?: string
    syncToBeats?: boolean
    normalizeAudio?: boolean
    render?: boolean
  }): Promise<{ timelineId: string; timeline: Timeline; render?: RenderResult; qc?: { ok: boolean; summary: string }; message: string }> {
    const sources = (input.sources || []).map((s) => (s || '').trim()).filter(Boolean)
    if (sources.length === 0) throw new Error('autoProduce needs at least one `sources` entry (image/video path or URL).')
    const created = this.create({
      ...(input.title ? { title: input.title } : {}),
      ...(input.aspect ? { aspect: input.aspect } : {})
    })
    const id = created.id
    const perClip = typeof input.perClipSec === 'number' && input.perClipSec > 0 ? input.perClipSec : 3
    for (const source of sources) {
      const kind = classifyMedia(source)
      try {
        await this.addClip(id, { source, ...(kind === 'image' ? { kind: 'image' as const, durationSec: perClip } : {}) })
      } catch (err) {
        log.warn('autoProduce addClip failed', source, err)
      }
    }
    if (input.voiceoverText && input.voiceoverText.trim()) {
      try {
        await this.synthesizeVoiceover(id, { text: input.voiceoverText.trim() })
      } catch (err) {
        log.warn('autoProduce voiceover failed', err)
      }
    }
    for (const c of input.captions ?? []) {
      const text = (c.text || '').trim()
      if (!text) continue
      const startSec = typeof c.startSec === 'number' ? c.startSec : 0
      const endSec = typeof c.endSec === 'number' ? c.endSec : startSec + 3
      try {
        this.addSubtitle(id, { text, startSec, endSec })
      } catch (err) {
        log.warn('autoProduce caption failed', err)
      }
    }
    if (input.musicSource && input.musicSource.trim()) {
      try {
        this.addMusic(id, { source: input.musicSource.trim() })
        if (input.syncToBeats) await this.syncCutsToBeats(id, { source: input.musicSource.trim() })
      } catch (err) {
        log.warn('autoProduce music/beat-sync failed', err)
      }
    }
    if (input.normalizeAudio !== false && this.require(id).audio.length > 0) {
      const audio = this.require(id).audio
      const duck = audio.some((a) => a.role === 'voice') && audio.some((a) => a.role === 'music')
      try {
        this.cleanupAudio(id, { normalize: true, ...(duck ? { duckMusic: true } : {}) })
      } catch (err) {
        log.warn('autoProduce audio cleanup failed', err)
      }
    }
    let render: RenderResult | undefined
    let qc: { ok: boolean; summary: string } | undefined
    if (input.render !== false) {
      render = await this.render(id)
      if (render.ok) {
        try {
          const r = await this.qcCheck(id)
          qc = { ok: r.ok, summary: r.summary }
        } catch (err) {
          log.warn('autoProduce qc failed', err)
        }
      }
    }
    const timeline = this.require(id)
    const parts = [
      `Auto-produced "${timeline.title}" (${timeline.aspect}, ${timelineDuration(timeline)}s): ${timeline.video.length} clip(s)`,
      timeline.audio.length ? `, ${timeline.audio.length} audio` : '',
      timeline.subtitles.length ? `, ${timeline.subtitles.length} caption(s)` : '',
      '.',
      render ? (render.ok ? ` Rendered → ${render.path}.` : ` Render FAILED: ${render.message}`) : ' (not rendered)',
      qc ? ` QC: ${qc.summary}` : ''
    ]
    return { timelineId: id, timeline, ...(render ? { render } : {}), ...(qc ? { qc } : {}), message: parts.join('') }
  }

  // ── Station 4: QC & reference match-check ─────────────────────────────────
  /**
   * Judge the timeline's last render against Instagram/short-form specs (9:16,
   * ≤90s, has captions/audio, H.264, ~ -14 LUFS, true peak ≤ -1 dBFS). When a
   * `referenceSource` is given, also diffs cut rhythm / loudness / duration
   * against that reference's fingerprint (advisory "match:" checks). All free.
   */
  async qcCheck(
    id: string,
    input?: { referenceSource?: string; targetLufs?: number }
  ): Promise<{ ok: boolean; checks: Array<{ name: string; pass: boolean; detail: string }>; summary: string }> {
    const t = this.require(id)
    const render = t.lastRender
    if (!render?.path) {
      return { ok: false, checks: [{ name: 'render', pass: false, detail: 'No render yet — run video_render first.' }], summary: 'QC needs a render.' }
    }
    const checks: Array<{ name: string; pass: boolean; detail: string }> = []
    const info = await probeMedia(render.path)
    const loud = await measureLoudness(render.path)
    const targetLufs = input?.targetLufs ?? -14

    if (info?.width && info?.height) {
      const label = aspectLabel(info.width, info.height)
      checks.push({ name: 'aspect', pass: label === t.aspect, detail: `${info.width}x${info.height} (${label}); timeline is ${t.aspect}` })
    } else {
      checks.push({ name: 'aspect', pass: false, detail: 'Could not probe dimensions.' })
    }
    const dur = info?.durationSec ?? timelineDuration(t)
    checks.push({ name: 'duration', pass: dur <= 90.5, detail: `${round1(dur)}s (Reels max ~90s)` })
    checks.push({ name: 'audio', pass: Boolean(info?.hasAudio), detail: info?.hasAudio ? 'has audio track' : 'no audio track' })
    checks.push({ name: 'captions', pass: t.subtitles.length > 0, detail: t.subtitles.length > 0 ? `${t.subtitles.length} caption cue(s)` : 'no captions (≈85% watch muted)' })
    const codec = info?.videoCodec ?? ''
    checks.push({ name: 'codec', pass: /h264|avc/i.test(codec), detail: codec || 'unknown codec' })
    if (loud?.integratedLufs !== undefined) {
      checks.push({ name: 'loudness', pass: Math.abs(loud.integratedLufs - targetLufs) <= 2, detail: `${loud.integratedLufs} LUFS (target ${targetLufs}±2)` })
      if (loud.truePeakDb !== undefined) {
        checks.push({ name: 'true-peak', pass: loud.truePeakDb <= -1, detail: `${loud.truePeakDb} dBFS (want ≤ -1)` })
      }
    } else {
      checks.push({ name: 'loudness', pass: false, detail: 'Could not measure loudness (no audio?).' })
    }

    // Optional: match our render against a reference fingerprint (advisory).
    const refSource = (input?.referenceSource || '').trim()
    if (refSource) {
      try {
        const [mine, theirs] = await Promise.all([
          this.computeFingerprint(render.path, {}),
          this.computeFingerprint(refSource, {})
        ])
        const cmp = (name: string, a: number | undefined, b: number | undefined, tol: number, unit: string): void => {
          if (a === undefined || b === undefined) return
          checks.push({ name: `match:${name}`, pass: Math.abs(a - b) <= tol, detail: `you ${a}${unit} vs ref ${b}${unit} (±${tol})` })
        }
        cmp('cuts-per-min', mine.cutsPerMin, theirs.cutsPerMin, 8, '/min')
        cmp('avg-shot', mine.avgShotSec, theirs.avgShotSec, 0.6, 's')
        cmp('loudness', mine.loudness?.integratedLufs, theirs.loudness?.integratedLufs, 2, ' LUFS')
        cmp('duration', mine.durationSec, theirs.durationSec, 5, 's')
      } catch (err) {
        log.warn('qc reference match failed', err)
      }
    }

    // Spec checks are pass/fail; "match:" checks are advisory and don't gate.
    const critical = checks.filter((c) => !c.name.startsWith('match:'))
    const passed = critical.filter((c) => c.pass).length
    const ok = passed === critical.length
    return { ok, checks, summary: `${passed}/${critical.length} spec checks passed${ok ? '' : ' — see failures'}.` }
  }

  // ── preview ───────────────────────────────────────────────────────────────
  /**
   * Read the timeline's most recent render as a data URL so the studio's inline
   * player can show it (there is no custom media protocol; the codebase serves
   * previewable media as data URLs — see DocumentService/screenshots). Renders
   * live in the studio's OWN project dir (outside any workspace jail), so the
   * service reads its own output directly. Size-capped to keep the payload sane
   * — a short-form clip is well within the cap; anything larger returns null and
   * the UI points the user at the file path instead.
   */
  async previewDataUrl(id: string): Promise<{ dataUrl: string; format: RenderFormat; path: string } | null> {
    const t = this.cache.get(id)
    const render = t?.lastRender
    if (!render?.path) return null
    try {
      const stat = await fs.stat(render.path)
      if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES) return null
      const data = await fs.readFile(render.path)
      return { dataUrl: `data:${PREVIEW_MIME[render.format]};base64,${data.toString('base64')}`, format: render.format, path: render.path }
    } catch (err) {
      log.warn('previewDataUrl failed', id, err)
      return null
    }
  }
}

// ── pure helpers ────────────────────────────────────────────────────────────

function clampFps(fps: number | undefined): number {
  const n = typeof fps === 'number' && Number.isFinite(fps) ? Math.round(fps) : DEFAULT_FPS
  return Math.max(12, Math.min(60, n))
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0))
}

/** Content type for previewing a recorded asset inline (null = not previewable). */
function mimeForFile(p: string): string | null {
  const ext = (p.split(/[?#]/)[0] ?? p).split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac'
  }
  return map[ext] ?? null
}

/** Map a media classification to the ledger's asset kind. */
function assetKindOf(p: string): StudioAssetKind {
  const k = classifyMedia(p)
  return k === 'video' || k === 'image' || k === 'audio' ? k : 'other'
}

/** Classify a media path/URL by extension for import (null = unsupported). */
function classifyMedia(p: string): 'video' | 'image' | 'audio' | null {
  const ext = (p.split(/[?#]/)[0] ?? p).split('.').pop()?.toLowerCase() ?? ''
  if (['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi'].includes(ext)) return 'video'
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) return 'image'
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'].includes(ext)) return 'audio'
  return null
}

/** Last path segment, stripped of anything that isn't filename-safe. */
function safeBasename(p: string): string {
  const clean = (p.split(/[?#]/)[0] ?? p).split(/[\\/]/).pop() || 'asset'
  return clean.replace(/[^\w.\-]+/g, '_').slice(0, 120) || 'asset'
}

/** Read a small media file as a `data:` URL for vision (null when missing or too
 *  large to inline — frames are downscaled JPEGs, so the cap is generous). */
async function fileToDataUrl(file: string, mime: string, maxBytes = 8 * 1024 * 1024): Promise<string | null> {
  try {
    const stat = await fs.stat(file)
    if (!stat.isFile() || stat.size > maxBytes) return null
    const data = await fs.readFile(file)
    return `data:${mime};base64,${data.toString('base64')}`
  } catch (err) {
    swallow(err, 'video.file_dataurl_failed', {})
    return null
  }
}

/** Round to 1 / 2 decimal places (fingerprint + QC readouts). */
function round1(n: number): number {
  return Math.round(n * 10) / 10
}
function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** A friendly aspect label for common ratios, else "WxH". */
function aspectLabel(w: number, h: number): string {
  if (!w || !h) return `${w}x${h}`
  const r = w / h
  const near = (target: number): boolean => Math.abs(r - target) <= 0.04
  if (near(9 / 16)) return '9:16'
  if (near(16 / 9)) return '16:9'
  if (near(1)) return '1:1'
  if (near(4 / 5)) return '4:5'
  if (near(3 / 4)) return '3:4'
  if (near(4 / 3)) return '4:3'
  return `${w}x${h}`
}

/** Stable id for a fingerprint file, keyed by the source path/URL. */
function fingerprintId(source: string): string {
  return createHash('sha1').update(source).digest('hex').slice(0, 16)
}

/** One-line human summary of a fingerprint for tool output. */
function summarizeFingerprint(fp: EditingFingerprint): string {
  const parts: string[] = []
  if (fp.aspect) parts.push(fp.aspect)
  if (fp.durationSec !== undefined) parts.push(`${round1(fp.durationSec)}s`)
  if (fp.fps) parts.push(`${fp.fps}fps`)
  parts.push(`${fp.cuts} cut${fp.cuts === 1 ? '' : 's'}${fp.avgShotSec ? ` (~${fp.avgShotSec}s/shot, ${fp.cutsPerMin}/min)` : ''}`)
  if (fp.loudness?.integratedLufs !== undefined) parts.push(`${fp.loudness.integratedLufs} LUFS`)
  if (fp.speech) parts.push(`${fp.speech.wordCount} words${fp.speech.wpm ? `, ${fp.speech.wpm} wpm` : ''}`)
  return parts.join(' · ')
}

function clampRange(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Number.isFinite(n) ? n : lo))
}

/** Fill in any fields a hand-edited/older timeline.json might be missing. */
function normalizeTimeline(t: Timeline): Timeline {
  return {
    ...t,
    video: Array.isArray(t.video) ? t.video : [],
    audio: Array.isArray(t.audio) ? t.audio : [],
    subtitles: Array.isArray(t.subtitles) ? t.subtitles : [],
    overlays: Array.isArray(t.overlays) ? t.overlays : [],
    fps: clampFps(t.fps),
    aspect: ASPECT_DIMENSIONS[t.aspect] ? t.aspect : DEFAULT_ASPECT
  }
}

/** SRT timestamp `HH:MM:SS,mmm`. */
function srtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000))
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const millis = ms % 1000
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(millis, 3)}`
}

/** Build an SRT document from caption cues. */
function buildSrt(cues: Timeline['subtitles']): string {
  return cues
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`)
    .join('\n')
}

/** Escape a filesystem path for use inside an ffmpeg filter argument. */
function escapeFilterPath(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:')
}

/** Sanitize a colour for an ffmpeg filter: `#rrggbb`/`rrggbb` → `0xrrggbb`, a
 *  bare colour name passes through, anything else falls back. Prevents a
 *  user/agent-supplied colour from injecting filter syntax. */
function ffColor(input: string | undefined, fallback: string): string {
  const s = (input ?? '').trim()
  const hex = /^#?([0-9a-fA-F]{6})$/.exec(s)
  if (hex) return `0x${hex[1]!.toLowerCase()}`
  if (/^[a-zA-Z]{2,20}$/.test(s)) return s.toLowerCase()
  return fallback
}

/** Escape text for a drawtext `text=` value (only the fallback when no textfile). */
function escapeDrawtext(s: string): string {
  return (s || '')
    .slice(0, 500)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
}

/** Split an overlay anchor into its horizontal + vertical components. */
function anchorParts(a: OverlayAnchor): ['left' | 'center' | 'right', 'top' | 'center' | 'bottom'] {
  const h = a.includes('left') ? 'left' : a.includes('right') ? 'right' : 'center'
  const v = a.includes('top') ? 'top' : a.includes('bottom') ? 'bottom' : 'center'
  return [h, v]
}

/**
 * Build the ffmpeg x/y position EXPRESSIONS for an overlay. `text` uses drawtext
 * vars (w/h = frame, tw/th = text); `image` uses overlay vars (W/H = frame, w/h =
 * element). Anchors the element's chosen point at the normalized (x,y); for a
 * slide-* animation the entering axis interpolates from off-screen to the base
 * over the animation duration. Values are meant to be wrapped in single quotes.
 */
function overlayPos(
  kind: 'text' | 'image',
  o: Overlay,
  st: number,
  ad: number,
  anim: OverlayAnimation
): { x: string; y: string } {
  const nx = round3(clamp01(o.x))
  const ny = round3(clamp01(o.y))
  const [h, v] = anchorParts(o.anchor ?? 'center')
  const MW = kind === 'text' ? 'w' : 'W'
  const MH = kind === 'text' ? 'h' : 'H'
  const EW = kind === 'text' ? 'tw' : 'w'
  const EH = kind === 'text' ? 'th' : 'h'
  const baseX = h === 'left' ? `${MW}*${nx}` : h === 'right' ? `${MW}*${nx}-${EW}` : `${MW}*${nx}-${EW}/2`
  const baseY = v === 'top' ? `${MH}*${ny}` : v === 'bottom' ? `${MH}*${ny}-${EH}` : `${MH}*${ny}-${EH}/2`
  if (ad > 0 && (anim === 'slide-left' || anim === 'slide-right' || anim === 'slide-up' || anim === 'slide-down')) {
    const P = `min(1,max(0,(t-${st})/${ad}))`
    if (anim === 'slide-left') return { x: `(-${EW})+((${baseX})-(-${EW}))*${P}`, y: baseY }
    if (anim === 'slide-right') return { x: `(${MW})+((${baseX})-(${MW}))*${P}`, y: baseY }
    if (anim === 'slide-up') return { x: baseX, y: `(${MH})+((${baseY})-(${MH}))*${P}` }
    return { x: baseX, y: `(-${EH})+((${baseY})-(-${EH}))*${P}` } // slide-down
  }
  return { x: baseX, y: baseY }
}

/** drawtext alpha expression: constant opacity, or a fade-in+out ramp. */
function overlayAlpha(st: number, en: number, ad: number, anim: OverlayAnimation, opacity: number): string {
  const o = round3(opacity)
  if (anim === 'fade' && ad > 0) return `${o}*min(1,(t-${st})/${ad})*min(1,(${en}-t)/${ad})`
  return `${o}`
}

/** Candidate system fonts for burned text overlays (first that exists wins). */
const OVERLAY_FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  '/usr/share/fonts/truetype/freefont/FreeSans.ttf',
  '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
  '/usr/share/fonts/TTF/DejaVuSans.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  'C:\\Windows\\Fonts\\arial.ttf'
]
let cachedOverlayFont: string | null | undefined
/** Resolve a concrete font file for drawtext (cached). Null → fall back to fontconfig `font=Sans`. */
async function resolveOverlayFont(): Promise<string | null> {
  if (cachedOverlayFont !== undefined) return cachedOverlayFont
  for (const f of OVERLAY_FONT_CANDIDATES) {
    try {
      await fs.access(f)
      cachedOverlayFont = f
      return f
    } catch (err) {
      swallow(err, 'video.font_probe_miss', { font: f })
    }
  }
  cachedOverlayFont = null
  return null
}

/**
 * Build the ffmpeg argument array that renders a timeline. v1 model:
 *   • all video/image clips are concatenated in start order, each scaled+padded
 *     to the target aspect at the target fps (a fade/dissolve transition becomes
 *     a fade-in on that clip);
 *   • captions are burned from a generated SRT (when present);
 *   • audio clips (music/voice/…) are delayed to their start, gained/faded, and
 *     mixed; a timeline with no audio clips renders silent.
 * Embedded source audio and true multi-layer overlay are intentionally out of
 * scope for v1 (documented) — the studio models audio as explicit clips.
 */
export function buildRenderArgs(
  t: Timeline,
  format: RenderFormat,
  outPath: string,
  srtPath: string | null,
  overlayCtx?: { fontFile: string | null; textFiles: Record<string, string> }
): string[] {
  const { width: W, height: H } = ASPECT_DIMENSIONS[t.aspect]
  const fps = t.fps
  const clips = [...t.video].sort((a, b) => a.start - b.start || a.layer - b.layer)

  const inputArgs: string[] = []
  const filters: string[] = []
  const vLabels: string[] = []
  let idx = 0

  for (const c of clips) {
    if (c.kind === 'image') {
      inputArgs.push('-loop', '1', '-t', String(c.duration), '-i', c.source)
    } else {
      if (typeof c.inPoint === 'number' && c.inPoint > 0) inputArgs.push('-ss', String(c.inPoint))
      const consume = round3(c.duration * (c.speed && c.speed > 0 ? c.speed : 1))
      inputArgs.push('-t', String(consume), '-i', c.source)
    }
    const chain: string[] = []
    if (c.kind !== 'image' && c.speed && c.speed !== 1) chain.push(`setpts=${round3(1 / c.speed)}*PTS`)
    else chain.push('setpts=PTS-STARTPTS')
    // Crop to a normalized region of the source (reframe / zoom-in).
    if (c.crop) {
      chain.push(`crop=iw*${round3(c.crop.w)}:ih*${round3(c.crop.h)}:iw*${round3(c.crop.x)}:ih*${round3(c.crop.y)}`)
    }
    // Rotate / flip.
    if (c.rotate === 90) chain.push('transpose=1')
    else if (c.rotate === 270) chain.push('transpose=2')
    else if (c.rotate === 180) chain.push('hflip', 'vflip')
    if (c.flipH) chain.push('hflip')
    if (c.flipV) chain.push('vflip')
    // Reverse (video only; images have nothing to reverse). Buffers the clip.
    if (c.reverse && c.kind !== 'image') chain.push('reverse')
    // Sizing: a Ken Burns still uses zoompan (outputs W×H); otherwise fit + pad.
    if (c.kind === 'image' && c.kenBurns && c.kenBurns.zoom > 1) {
      const frames = Math.max(1, Math.round(c.duration * fps))
      const z = round3(c.kenBurns.zoom)
      const denom = Math.max(1, frames - 1)
      chain.push(`scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase`, `crop=${W * 2}:${H * 2}`)
      // `d=1` + NO inner `fps=` is load-bearing, and both halves were bugs.
      //
      // A still is fed as `-loop 1 -t duration`, so zoompan receives duration*fps
      // INPUT frames. zoompan emits `d` frames PER INPUT FRAME — so the old
      // `d=frames` turned a 3s clip into 3s*fps*3s of video (~270s). Every later
      // clip was then cut off by the render's trailing `-t <timeline duration>`,
      // which is why a multi-image timeline rendered as clip 1 held for the whole
      // reel. `d=1` emits exactly one output frame per input frame, so the clip
      // keeps its real length while `on` still drives the zoom ramp.
      //
      // zoompan's own `fps=` option ALSO resamples its output; combined with the
      // looped input it shortened each clip (a 3s clip became 2.5s). The chain's
      // own `fps=` (pushed just below) is the only frame-rate normalization needed.
      //
      // Verified against real ffmpeg with 4 distinct stills: old form → 1 of 4
      // clips visible; this form → 4 of 4 visible at exactly the right duration.
      chain.push(
        `zoompan=z='min(1+(${z}-1)*on/${denom}\\,${z})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}`
      )
    } else {
      chain.push(`scale=${W}:${H}:force_original_aspect_ratio=decrease`)
      chain.push(`pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`)
    }
    chain.push(`fps=${fps}`)
    // Colour grade (eq + optional LUT).
    if (c.color) {
      const eq: string[] = []
      if (typeof c.color.brightness === 'number') eq.push(`brightness=${round3(clampRange(c.color.brightness, -1, 1))}`)
      if (typeof c.color.contrast === 'number') eq.push(`contrast=${round3(clampRange(c.color.contrast, 0, 3))}`)
      if (typeof c.color.saturation === 'number') eq.push(`saturation=${round3(clampRange(c.color.saturation, 0, 3))}`)
      if (typeof c.color.gamma === 'number') eq.push(`gamma=${round3(clampRange(c.color.gamma, 0.1, 10))}`)
      if (eq.length) chain.push(`eq=${eq.join(':')}`)
      if (c.color.lut) chain.push(`lut3d='${escapeFilterPath(c.color.lut)}'`)
    }
    // Effects.
    if (c.blur && c.blur > 0) chain.push(`gblur=sigma=${round3(c.blur)}`)
    if (c.vignette) chain.push('vignette')
    if (c.grain && c.grain > 0) chain.push(`noise=alls=${Math.round(c.grain)}:allf=t+u`)
    // The clip's EFFECT STACK (op catalog → ffmpeg). Spliced here, after the frame
    // has been sized to the canvas, so ops that reframe or rescale (punch-in,
    // perspective) operate at the real output dimensions — and before the final
    // pixel-format normalization, which must stay last.
    chain.push(...compileOps(c.effects, 'video', { width: W, height: H, fps, durationSec: c.duration }))
    chain.push('format=yuv420p', 'setsar=1')
    if (c.transition && (c.transition.kind === 'fade' || c.transition.kind === 'dissolve') && c.transition.duration > 0) {
      chain.push(`fade=t=in:st=0:d=${c.transition.duration}`)
    }
    filters.push(`[${idx}:v]${chain.join(',')}[v${idx}]`)
    vLabels.push(`[v${idx}]`)
    idx++
  }

  let lastV = 'v0'
  if (vLabels.length > 1) {
    filters.push(`${vLabels.join('')}concat=n=${vLabels.length}:v=1:a=0[vcat]`)
    lastV = 'vcat'
  }
  if (srtPath) {
    filters.push(`[${lastV}]subtitles='${escapeFilterPath(srtPath)}'[vsub]`)
    lastV = 'vsub'
  }

  const built: Array<{ label: string; role: string }> = []
  for (const a of t.audio) {
    if (typeof a.inPoint === 'number' && a.inPoint > 0) inputArgs.push('-ss', String(a.inPoint))
    inputArgs.push('-i', a.source)
    const chain: string[] = []
    if (a.duration && a.duration > 0) chain.push(`atrim=0:${a.duration}`)
    chain.push('asetpts=PTS-STARTPTS')
    // Free cleanup: denoise first, then EBU R128 loudness-normalize.
    if (a.denoise) chain.push('afftdn=nr=12')
    if (a.normalize) chain.push('loudnorm=I=-16:TP=-1.5:LRA=11')
    const delayMs = Math.max(0, Math.round(a.start * 1000))
    if (delayMs > 0) chain.push(`adelay=${delayMs}|${delayMs}`)
    if (typeof a.gainDb === 'number' && a.gainDb !== 0) chain.push(`volume=${a.gainDb}dB`)
    if (a.fadeIn && a.fadeIn > 0) chain.push(`afade=t=in:st=0:d=${a.fadeIn}`)
    if (a.fadeOut && a.fadeOut > 0 && a.duration && a.duration > a.fadeOut) {
      chain.push(`afade=t=out:st=${round3(a.duration - a.fadeOut)}:d=${a.fadeOut}`)
    }
    // The audio clip's EFFECT STACK (EQ, compressor, repair, colour of sound…),
    // applied last so level-setting ops like loudness sit at the end of the chain.
    chain.push(
      ...compileOps(a.effects, 'audio', {
        width: W,
        height: H,
        fps,
        durationSec: a.duration && a.duration > 0 ? a.duration : Math.max(0, timelineDuration(t) - a.start)
      })
    )
    filters.push(`[${idx}:a]${chain.join(',')}[a${idx}]`)
    built.push({ label: `a${idx}`, role: a.role })
    idx++
  }

  let lastA: string | null = null
  const voices = built.filter((b) => b.role === 'voice')
  const musics = built.filter((b) => b.role === 'music')
  if (t.duckMusicUnderVoice === true && voices.length > 0 && musics.length > 0) {
    // Duck the music under the voice: combine voice → key, sidechain-compress
    // each music by it, then mix ducked music + the voice + any other audio.
    let voiceAll: string
    if (voices.length === 1) voiceAll = voices[0]!.label
    else {
      filters.push(`${voices.map((v) => `[${v.label}]`).join('')}amix=inputs=${voices.length}:normalize=0[vall]`)
      voiceAll = 'vall'
    }
    const keys = musics.map((_, j) => `vk${j}`)
    filters.push(`[${voiceAll}]asplit=${musics.length + 1}${keys.map((k) => `[${k}]`).join('')}[vfin]`)
    const ducked = musics.map((m, j) => {
      const out = `md${j}`
      filters.push(`[${m.label}][${keys[j]}]sidechaincompress=threshold=0.05:ratio=8:attack=20:release=300[${out}]`)
      return out
    })
    const others = built.filter((b) => b.role !== 'voice' && b.role !== 'music').map((b) => b.label)
    const mix = [...ducked, 'vfin', ...others]
    if (mix.length === 1) lastA = mix[0]!
    else {
      filters.push(`${mix.map((l) => `[${l}]`).join('')}amix=inputs=${mix.length}:normalize=0[aout]`)
      lastA = 'aout'
    }
  } else if (built.length === 1) {
    lastA = built[0]!.label
  } else if (built.length > 1) {
    filters.push(`${built.map((b) => `[${b.label}]`).join('')}amix=inputs=${built.length}:normalize=0[aout]`)
    lastA = 'aout'
  }

  // ── Overlays (Tier 1): text (drawtext) and image (overlay) elements composited
  //    ON TOP of the base video, each within its [start,end] window and placed by
  //    a normalized anchor point, with scale/opacity/rotation + entrance/exit
  //    animation. Applied AFTER concat+subtitles so they sit on top. Image
  //    overlays add their own inputs, continuing the input index past the audio. ──
  const overlays = Array.isArray(t.overlays) ? t.overlays : []
  if (overlays.length > 0) {
    const totalDur = timelineDuration(t)
    let ovIdx = 0
    for (const o of overlays) {
      const st = round3(Math.max(0, o.start))
      const en = round3(totalDur > 0 ? Math.min(o.end, totalDur) : o.end)
      if (!(en > st)) continue
      const anim: OverlayAnimation = o.animation ?? 'none'
      const ad = Math.max(0, round3(o.animationDuration ?? 0.4))
      const opacity = clamp01(o.opacity ?? 1)
      const enable = `enable='between(t,${st},${en})'`
      if (o.kind === 'text') {
        const tf = overlayCtx?.textFiles?.[o.id]
        const font = (o.fontFile || overlayCtx?.fontFile || '').trim()
        const fontSize = Math.max(8, Math.round(o.fontSize ?? 64))
        const parts: string[] = []
        parts.push(font ? `fontfile='${escapeFilterPath(font)}'` : 'font=Sans')
        parts.push(tf ? `textfile='${escapeFilterPath(tf)}':expansion=none` : `text='${escapeDrawtext(o.text ?? '')}'`)
        parts.push(`fontcolor=${ffColor(o.color, 'white')}`, `fontsize=${fontSize}`)
        if (o.bg) {
          parts.push('box=1', `boxcolor=${ffColor(o.bg, 'black')}@${round3(clamp01(o.bgOpacity ?? 0.5))}`, `boxborderw=${Math.max(1, Math.round(fontSize * 0.25))}`)
        }
        const pos = overlayPos('text', o, st, ad, anim)
        parts.push(`x='${pos.x}'`, `y='${pos.y}'`, `alpha='${overlayAlpha(st, en, ad, anim, opacity)}'`, enable)
        filters.push(`[${lastV}]drawtext=${parts.join(':')}[ov${ovIdx}]`)
        lastV = `ov${ovIdx}`
        ovIdx++
      } else {
        const src = (o.source ?? '').trim()
        if (!src) continue
        // Loop the still into a CONTINUOUS stream for the overlay's window so the
        // fade filter animates over time — a single-frame input can't fade
        // (verified: without -loop the alpha ramp is a no-op). `enable` still
        // bounds visibility; `-t en` bounds the looped input.
        inputArgs.push('-loop', '1', '-t', String(en), '-i', src)
        const inIdx = idx
        idx++
        const scale = Math.max(0.01, clamp01(o.scale ?? 0.3))
        const chain: string[] = [`scale=iw*${round3(scale)}:-1`, 'format=rgba']
        const rot = (((o.rotate ?? 0) % 360) + 360) % 360
        if (rot !== 0) {
          const rad = round3((rot * Math.PI) / 180)
          chain.push(`rotate=${rad}:c=none:ow=rotw(${rad}):oh=roth(${rad})`)
        }
        if (opacity < 1) chain.push(`colorchannelmixer=aa=${round3(opacity)}`)
        if (anim === 'fade' && ad > 0) {
          chain.push(`fade=t=in:st=${st}:d=${ad}:alpha=1`, `fade=t=out:st=${round3(Math.max(st, en - ad))}:d=${ad}:alpha=1`)
        }
        filters.push(`[${inIdx}:v]${chain.join(',')}[oi${ovIdx}]`)
        const pos = overlayPos('image', o, st, ad, anim)
        filters.push(`[${lastV}][oi${ovIdx}]overlay=x='${pos.x}':y='${pos.y}':${enable}[ov${ovIdx}]`)
        lastV = `ov${ovIdx}`
        ovIdx++
      }
    }
  }

  const codec = CODECS[format]
  const args: string[] = [
    ...inputArgs,
    '-filter_complex',
    filters.join(';'),
    '-map',
    `[${lastV}]`
  ]
  if (lastA) args.push('-map', `[${lastA}]`)
  args.push(...codec.v)
  if (lastA) args.push(...codec.a)
  args.push('-r', String(fps))
  const dur = timelineDuration(t)
  if (dur > 0) args.push('-t', String(dur))
  if (format !== 'webm') args.push('-movflags', '+faststart')
  args.push(outPath)
  return args
}
