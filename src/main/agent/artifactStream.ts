import type { ArtifactKind } from '@shared/types'

/** The tool whose streaming input drives the live artifact pane. */
export const ARTIFACT_TOOL = 'render_document'

const KINDS: readonly ArtifactKind[] = ['markdown', 'html', 'svg', 'mermaid', 'code']

export function isArtifactKind(v: unknown): v is ArtifactKind {
  return typeof v === 'string' && (KINDS as readonly string[]).includes(v)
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
  const open = new RegExp(`"${escapeRegExp(key)}"\\s*:\\s*"`).exec(json)
  if (!open) return undefined
  let i = open.index + open[0].length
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
      return out // unescaped closing quote → value complete
    } else {
      out += c
      i += 1
    }
  }
  return out // buffer ended before the closing quote → partial value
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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
  const { kind, title, content } = readStreamingArtifact(json)
  const steps: ArtifactStreamStep[] = []
  if (!state.opened) {
    if (content.length === 0) return steps // nothing to show yet
    state.opened = true
    steps.push({ kind: 'open', artifactKind: kind, title })
  }
  if (content.length > state.emitted) {
    steps.push({ kind: 'delta', text: content.slice(state.emitted) })
    state.emitted = content.length
  }
  return steps
}
