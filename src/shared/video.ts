/**
 * Content Studio — the timeline data model (the single source of truth).
 *
 * The AI never edits pixels or opens an editor by hand: it composes a
 * platform-independent TIMELINE through the Video Service tools, and the
 * renderer turns that timeline into an MP4/MOV/WebM. This module is PURE shared
 * types (no I/O), imported by both the main-process VideoService and the
 * renderer's Content Studio view, so the wire contract is identical on both sides.
 */

import type { OpInstance } from './studio/ops'

/** Output aspect ratios, one per major platform surface. */
export type AspectRatio = '9:16' | '16:9' | '1:1' | '4:5'

/** Container/codec target for a render. */
export type RenderFormat = 'mp4' | 'mov' | 'webm'

/** Transition applied at the head of a clip (cross-fade in from the prior clip). */
export type TransitionKind = 'cut' | 'fade' | 'dissolve' | 'slide' | 'zoom'

/** Role of an audio clip — drives default gain and ducking. */
export type AudioRole = 'music' | 'voice' | 'sfx' | 'ambient'

/** Colour grade applied to a clip (all free ffmpeg `eq`/`lut3d` params). */
export interface ColorGrade {
  /** -1..1 (0 = none). */
  brightness?: number
  /** 0..2 (1 = none). */
  contrast?: number
  /** 0..3 (1 = none). */
  saturation?: number
  /** 0.1..10 (1 = none). */
  gamma?: number
  /** Absolute path to a `.cube` LUT for film-emulation / creative grade. */
  lut?: string
}

/** Normalized crop region (fractions of the source, 0..1). */
export interface CropRegion {
  x: number
  y: number
  w: number
  h: number
}

/** A Ken Burns move on a still (virtual zoom/pan) — free ffmpeg `zoompan`. */
export interface KenBurns {
  /** Target zoom factor (e.g. 1.2 = zoom to 120% over the clip). */
  zoom: number
}

/** A visual clip: a video segment or a still image held for a duration. */
export interface VideoClip {
  id: string
  /** Absolute path or http(s) URL of the source media. */
  source: string
  kind: 'video' | 'image'
  /** Compositing layer (0 = base; higher layers overlay on top). */
  layer: number
  /** Start position on the timeline, in seconds. */
  start: number
  /** Duration occupied on the timeline, in seconds. */
  duration: number
  /** In/out trim WITHIN the source media, in seconds (video only). */
  inPoint?: number
  outPoint?: number
  /** Playback speed multiplier (1 = normal; 2 = 2x faster, 0.5 = slow-mo). */
  speed?: number
  /** Play this clip backwards (free ffmpeg `reverse`; buffers the clip, so keep it short). */
  reverse?: boolean
  /** Transition INTO this clip from the previous one on the same layer. */
  transition?: { kind: TransitionKind; duration: number }
  /** Optional on-screen label/caption burned over this clip. */
  label?: string
  // ── Tier-0 visual adjustments (all applied at render via free ffmpeg filters) ──
  /** Crop to a normalized region of the source (zoom-in / reframe). */
  crop?: CropRegion
  /** Rotate the clip clockwise by this many degrees. */
  rotate?: 0 | 90 | 180 | 270
  /** Mirror horizontally / vertically. */
  flipH?: boolean
  flipV?: boolean
  /** Colour grade (`eq` + optional `.cube` LUT). */
  color?: ColorGrade
  /** Gaussian blur sigma (0 = none). */
  blur?: number
  /** Darkened-edge vignette. */
  vignette?: boolean
  /** Film-grain strength (0 = none, ~10–40 typical). */
  grain?: number
  /** Ken Burns virtual zoom on a still image. */
  kenBurns?: KenBurns
  /**
   * The clip's EFFECT STACK — ordered operations from the studio op catalog
   * (see `@shared/studio/ops`). This is the extensible half of the visual model:
   * the fields above are the fixed fast-path, while anything else the agent can
   * do to a clip lives here as data and is compiled to ffmpeg at render time.
   * Order matters (blur→sharpen ≠ sharpen→blur).
   */
  effects?: OpInstance[]
}

/** An audio clip: music bed, voiceover, sfx, or ambient. */
export interface AudioClip {
  id: string
  source: string
  role: AudioRole
  /** Start position on the timeline, in seconds. */
  start: number
  /** Duration on the timeline, in seconds (0/omitted = play the full source). */
  duration?: number
  /** In-point within the source, in seconds. */
  inPoint?: number
  /** Gain in decibels (a music bed under a voiceover is typically ~-12). */
  gainDb?: number
  fadeIn?: number
  fadeOut?: number
  /** EBU R128 loudness-normalize this clip on render (free ffmpeg `loudnorm`). */
  normalize?: boolean
  /** Denoise this clip on render (free ffmpeg `afftdn`). */
  denoise?: boolean
  /** The clip's audio EFFECT STACK (op catalog, applied in order). */
  effects?: OpInstance[]
}

/** A timed caption/subtitle cue burned into the render. */
export interface SubtitleCue {
  id: string
  text: string
  /** Start/end on the timeline, in seconds. */
  start: number
  end: number
  /** Layout hint: 'caption' (centered lower), 'title', or 'lower-third'. */
  style?: 'caption' | 'title' | 'lower-third'
}

/** Where an overlay's (x,y) anchor sits on the element itself. */
export type OverlayAnchor =
  | 'top-left' | 'top' | 'top-right'
  | 'left' | 'center' | 'right'
  | 'bottom-left' | 'bottom' | 'bottom-right'

/** Entrance/exit motion for an overlay (all free ffmpeg expressions). */
export type OverlayAnimation = 'none' | 'fade' | 'slide-left' | 'slide-right' | 'slide-up' | 'slide-down'

/**
 * A free-floating element composited ON TOP of the base video for a time window
 * — a text hook/title/CTA (ffmpeg `drawtext`) or an image logo/sticker/still
 * (ffmpeg `overlay`) — positioned ANYWHERE on the frame by a normalized anchor
 * point, with optional scale/opacity/rotation and an entrance/exit animation.
 * This is what lets the studio "place anything anywhere", unlike base
 * {@link VideoClip}s which are concatenated full-frame in sequence.
 */
export interface Overlay {
  id: string
  kind: 'text' | 'image'
  /** Window it is visible on the timeline, in seconds. */
  start: number
  end: number
  /** Normalized anchor position on the frame (0..1; x from left, y from top). */
  x: number
  y: number
  /** Which point of the element sits at (x,y). Default 'center'. */
  anchor?: OverlayAnchor
  /** Opacity 0..1 (default 1). */
  opacity?: number
  /** Entrance/exit animation (default 'none'). */
  animation?: OverlayAnimation
  /** Animation length in seconds (default 0.4). */
  animationDuration?: number
  /** Clockwise rotation in degrees (image overlays). */
  rotate?: number
  // ── text overlay ──
  /** The text to burn (required for kind:'text'). */
  text?: string
  /** Font size in px at the target frame height (default ~64). */
  fontSize?: number
  /** Text colour — hex like '#ffffff' or an ffmpeg colour name. Default white. */
  color?: string
  /** Optional background box colour; when set, a box is drawn behind the text. */
  bg?: string
  /** Background box opacity 0..1 (default 0.5). */
  bgOpacity?: number
  /** Absolute path to a .ttf/.otf font (defaults to a system sans). */
  fontFile?: string
  // ── image overlay ──
  /** Image source path/URL (required for kind:'image'). */
  source?: string
  /** Width as a fraction of the frame width, 0..1 (height auto). Default 0.3. */
  scale?: number
}

/** The complete, renderable project. */
export interface Timeline {
  id: string
  title: string
  aspect: AspectRatio
  /** Frames per second for the render. */
  fps: number
  /** Visual clips (ordered by start within each layer). */
  video: VideoClip[]
  /** Audio clips (music/voice/sfx/ambient). */
  audio: AudioClip[]
  /** Burned caption cues. */
  subtitles: SubtitleCue[]
  /** Free-floating text/image overlays composited on top of the base video. */
  overlays?: Overlay[]
  createdAt: number
  updatedAt: number
  /** Duck the music bed under any voiceover on render (free ffmpeg `sidechaincompress`). */
  duckMusicUnderVoice?: boolean
  /** The most recent render output, when one exists. */
  lastRender?: { path: string; format: RenderFormat; at: number; durationSec: number }
}

/** What KIND of media an asset is (drives the icon + how it can be used). */
export type StudioAssetKind = 'video' | 'image' | 'audio' | 'render' | 'other'

/** WHERE an asset came from — the provenance the UI shows and the agent cites. */
export type StudioAssetOrigin =
  /** The user picked it from their disk. */
  | 'import'
  /** Fetched from the web (yt-dlp / a direct URL). */
  | 'download'
  /** Made locally by a model (image gen, TTS voiceover). */
  | 'generated'
  /** A frame/still captured out of another asset. */
  | 'capture'
  /** Produced by an ffmpeg render of the timeline. */
  | 'render'
  /** Pulled in purely to be ANALYSED (a style reference), not republished. */
  | 'reference'

/**
 * One file the studio gathered or produced for a reel, recorded in the project's
 * own ledger (`<project>/assets.json`).
 *
 * WHY A LEDGER: the agent's gathering work (downloading a reference clip,
 * generating an image, synthesizing a voiceover, rendering a cut) previously left
 * no trace except a path inside a tool-result string. Nothing could answer "what
 * went into this reel, and where did it come from?" — not the UI, and not the
 * agent on a later turn. Recording each file per project makes the whole run
 * auditable, lets the File dock show it live, and lets the agent REUSE what it
 * already has instead of re-fetching.
 */
export interface StudioAsset {
  id: string
  /** The project/session this asset belongs to. */
  timelineId: string
  kind: StudioAssetKind
  origin: StudioAssetOrigin
  /** Absolute path on disk. */
  path: string
  /** Display name (basename). */
  name: string
  /** The URL it came from, when it was fetched from the web. */
  sourceUrl?: string
  bytes?: number
  durationSec?: number
  /** Short human note — e.g. the TTS text, the image prompt, the render format. */
  note?: string
  /** Unix ms it was recorded. */
  at: number
}

/**
 * A live "I am fetching/making something" signal for the UI, so the user sees
 * work in flight instead of a frozen panel until the file lands.
 */
export interface StudioGathering {
  timelineId: string
  /** What is happening, e.g. "Downloading reference clip". */
  label: string
  state: 'start' | 'done' | 'error'
  /** Failure reason when state is 'error'. */
  detail?: string
}

/** Lightweight timeline view for listing (no clip arrays). */
export interface TimelineSummary {
  id: string
  title: string
  aspect: AspectRatio
  durationSec: number
  clipCount: number
  updatedAt: number
  lastRenderPath?: string
}

/** Result of a render/export operation surfaced to the agent and UI. */
export interface RenderResult {
  timelineId: string
  ok: boolean
  /** Output file path when ok. */
  path?: string
  format: RenderFormat
  durationSec: number
  /** Human-readable message (error cause when !ok, or a success note). */
  message: string
  /** The exact ffmpeg command used (for transparency / manual re-run). */
  command?: string
}

/** Pixel dimensions for each aspect ratio at a 1080-class short-form target. */
export const ASPECT_DIMENSIONS: Record<AspectRatio, { width: number; height: number }> = {
  '9:16': { width: 1080, height: 1920 },
  '16:9': { width: 1920, height: 1080 },
  '1:1': { width: 1080, height: 1080 },
  '4:5': { width: 1080, height: 1350 }
}

/** The platforms each aspect ratio best serves (for UI hints). */
export const ASPECT_PLATFORMS: Record<AspectRatio, string> = {
  '9:16': 'Reels · Shorts · TikTok',
  '16:9': 'YouTube · landscape',
  '1:1': 'Feed square',
  '4:5': 'Feed portrait'
}

/** All aspect ratios, for UI pickers. */
export const ASPECT_RATIOS: readonly AspectRatio[] = ['9:16', '16:9', '1:1', '4:5']

/** True end of the timeline (seconds) — the max end across every clip/cue. */
export function timelineDuration(t: Timeline): number {
  let end = 0
  for (const c of t.video) end = Math.max(end, c.start + c.duration)
  for (const a of t.audio) end = Math.max(end, a.start + (a.duration ?? 0))
  for (const s of t.subtitles) end = Math.max(end, s.end)
  return Math.round(end * 1000) / 1000
}

/**
 * The "editing fingerprint" of a reference (or of our own render): the structured
 * profile Station 1 extracts and Station 4 matches against. Built entirely from
 * FREE local analysis (ffprobe dimensions/fps/codec, ffmpeg scene detection for
 * cut rhythm, ffmpeg ebur128 for loudness, and optional local-Whisper speech
 * stats). Persisted as JSON in the studio's `fingerprints/` pattern store so a
 * learned style can be looked up and reused.
 */
export interface EditingFingerprint {
  /** The analysed media path or URL. */
  source?: string
  durationSec?: number
  width?: number
  height?: number
  /** A friendly aspect label (e.g. "9:16", "16:9", "1:1") or "WxH" when uncommon. */
  aspect?: string
  fps?: number
  hasAudio: boolean
  videoCodec?: string
  /** Number of detected scene cuts. */
  cuts: number
  /** Average shot length in seconds (duration ÷ (cuts+1)). */
  avgShotSec?: number
  /** Cuts per minute — the pacing signal. */
  cutsPerMin?: number
  /** Loudness profile (ebur128): integrated LUFS, true peak, loudness range. */
  loudness?: { integratedLufs?: number; truePeakDb?: number; lra?: number }
  /** Speech stats when transcription was requested (local Whisper). */
  speech?: { wordCount: number; wpm?: number; hook?: string }
  /** Unix ms the fingerprint was computed. */
  createdAt?: number
}
