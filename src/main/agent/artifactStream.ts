import type { ArtifactKind } from '@shared/types'
import { escapeRegExp } from '@shared/utils'

/** The tool whose streaming input drives the live artifact pane. */
export const ARTIFACT_TOOL = 'render_document'

const KINDS: readonly ArtifactKind[] = ['markdown', 'html', 'svg', 'mermaid', 'code']

export function isArtifactKind(v: unknown): v is ArtifactKind {
  return typeof v === 'string' && (KINDS as readonly string[]).includes(v)
}

const MAX_KEY_RE_CACHE = 64
const KEY_OPEN_RE_CACHE = new Map<string, RegExp>()

/** Return a cached regex locating the opening `"key": "` of a top-level JSON string field. */
export function keyOpenRegExp(key: string): RegExp {
  const cached = KEY_OPEN_RE_CACHE.get(key)
  if (cached) return cached
  const re = new RegExp(`"${escapeRegExp(key)}"\\s*:\\s*"`)
  if (KEY_OPEN_RE_CACHE.size >= MAX_KEY_RE_CACHE) {
    const oldest = KEY_OPEN_RE_CACHE.keys().next().value
    if (oldest !== undefined) KEY_OPEN_RE_CACHE.delete(oldest)
  }
  KEY_OPEN_RE_CACHE.set(key, re)
  return re
}

/** Decode JSON string characters starting at `startOffset` until a closing quote
 *  or an incomplete escape sequence, returning the decoded chunk and next cursor. */
function decodeJsonStringChunk(
  json: string,
  startOffset: number
): { decoded: string; nextOffset: number; closed: boolean } {
  let i = startOffset
  let out = ''
  while (i < json.length) {
    const c = json[i]
    if (c === undefined) break
    if (c === '\\') {
      const esc = json[i + 1]
      if (esc === undefined) break // incomplete escape → wait for more input
      if (esc === 'u') {
        if (i + 6 > json.length) break // incomplete \uXXXX → wait
        const hex = json.slice(i + 2, i + 6)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) break // malformed so far → wait
        out += String.fromCharCode(parseInt(hex, 16))
        i += 6
      } else {
        out += UNESCAPE[esc] ?? esc
        i += 2
      }
    } else if (c === '"') {
      return { decoded: out, nextOffset: i + 1, closed: true }
    } else {
      out += c
      i += 1
    }
  }
  return { decoded: out, nextOffset: i, closed: false }
}

/**
 * Decode the (possibly INCOMPLETE) string value of a top-level JSON key from a
 * partial JSON buffer that is still streaming in. Returns the decoded prefix
 * available so far, or `undefined` if the key's value hasn't started yet.
 *
 * Streaming-safe by design: it stops BEFORE any incomplete escape (a trailing
 * `\` or a half-arrived `\uXXXX`) so a chunk boundary that splits an escape
 * never emits a broken/half character — the character appears once its bytes
 * fully arrive. The decoded length is therefore monotonic as more input lands.
 *
 * Matches the FIRST `"key": "` occurrence (keys precede their values), which is
 * correct for the flat `render_document` schema. This is a preview decoder; the
 * authoritative value is always the provider's completed tool input.
 */
export function decodeStreamingJsonString(json: string, key: string): string | undefined {
  const open = keyOpenRegExp(key).exec(json)
  if (!open) return undefined
  return decodeJsonStringChunk(json, open.index + open[0].length).decoded
}

const UNESCAPE: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  n: '\n',
  t: '\t',
  r: '\r',
  b: '\b',
  f: '\f'
}


export interface StreamingArtifact {
  kind: ArtifactKind
  title: string
  content: string
}

/** Best-effort read of the three artifact fields from a partial tool input. */
export function readStreamingArtifact(json: string): StreamingArtifact {
  const rawKind = decodeStreamingJsonString(json, 'kind')
  return {
    kind: isArtifactKind(rawKind) ? rawKind : 'markdown',
    title: decodeStreamingJsonString(json, 'title') ?? '',
    content: decodeStreamingJsonString(json, 'content') ?? ''
  }
}

/** Per-tool-call cursor tracking what has already been emitted to the pane. */
export interface ArtifactStreamState {
  opened: boolean
  emitted: number
  /** Byte/char offset inside the cumulative JSON buffer where the next unread
   *  `content` character begins, avoiding O(N²) full-buffer rescans per chunk. */
  scanOffset?: number
  /** Whether the closing `"` of the `content` string has been seen. */
  contentClosed?: boolean
  /** Length of the cumulative JSON buffer at the last advance (detects buffer resets). */
  lastJsonLength?: number
}

export function newArtifactStreamState(): ArtifactStreamState {
  return { opened: false, emitted: 0 }
}

export type ArtifactStreamStep =
  | { kind: 'open'; artifactKind: ArtifactKind; title: string }
  | { kind: 'delta'; text: string }

/**
 * Advance the artifact stream given the latest cumulative tool-input JSON.
 * Mutates `state` and returns the events to emit (at most an `open` followed by
 * a `delta`). Emits `open` lazily on the first content byte (by which point the
 * schema-ordered `title`/`kind` have arrived), then a `delta` for each new run
 * of decoded content. Content length is monotonic, so deltas never overlap.
 */
export function artifactStreamAdvance(state: ArtifactStreamState, json: string): ArtifactStreamStep[] {
  // If a caller resets/replaces `json` with a shorter buffer, drop the incremental cursor.
  if (state.lastJsonLength !== undefined && json.length < state.lastJsonLength) {
    state.scanOffset = undefined
    state.contentClosed = false
  }
  state.lastJsonLength = json.length

  if (state.contentClosed) return []

  if (state.scanOffset === undefined) {
    const open = keyOpenRegExp('content').exec(json)
    if (!open) return []
    state.scanOffset = open.index + open[0].length
  }

  const chunk = decodeJsonStringChunk(json, state.scanOffset)
  state.scanOffset = chunk.nextOffset
  if (chunk.closed) state.contentClosed = true

  const steps: ArtifactStreamStep[] = []
  if (!state.opened) {
    if (chunk.decoded.length === 0) return steps // nothing to show yet
    const rawKind = decodeStreamingJsonString(json, 'kind')
    const artifactKind: ArtifactKind = isArtifactKind(rawKind) ? rawKind : 'markdown'
    const title = decodeStreamingJsonString(json, 'title') ?? ''
    state.opened = true
    steps.push({ kind: 'open', artifactKind, title })
  }
  if (chunk.decoded.length > 0) {
    steps.push({ kind: 'delta', text: chunk.decoded })
    state.emitted += chunk.decoded.length
  }
  return steps
}
