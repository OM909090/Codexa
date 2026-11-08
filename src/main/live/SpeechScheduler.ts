/**
 * LIVE RUNTIME — what gets spoken, and when it stops.
 *
 * Two sources speak through one voice: the main assistant's streamed REPLY and
 * the narrator's between-turn UPDATES. The scheduler owns the single output
 * stream: it chunks streamed text into speakable pieces as early as possible,
 * remembers everything it says (so the mic's echo of it is never mistaken for
 * the owner), and stops everything at once on barge-in.
 *
 * Latency: the first piece of a stream is released at the first CLAUSE boundary
 * once it is long enough to sound natural, instead of waiting for a full
 * sentence — on a long opening sentence that is most of the time-to-first-audio.
 */

/** Where synthesized speech goes (the VoiceRuntime in the app). */
export interface SpeechSink {
  /** Queue one piece of text for synthesis and playback, in order. */
  speak(text: string): void
  /** Stop playback now and drop everything queued. */
  stop(): void
}

/** Records spoken text for the echo guard. */
export interface SpokenLog {
  remember(text: string, at: number): void
}

export type SpeechSource = 'reply' | 'narration'

/** First piece: released at a clause boundary once at least this long. */
const FIRST_CLAUSE_MIN = 24
/** Later pieces: a clause boundary is used once the buffer is this long. */
const LONG_CLAUSE = 160
/** Hard cut (at the last space) for text with no boundary at all. */
const HARD_CUT = 260

const SENTENCE = /[.!?…।॥](?=\s)|\n/g
const CLAUSE = /[,;:—–](?=\s)/g

function lastMatchEnd(re: RegExp, s: string, minIndex = 0): number {
  re.lastIndex = 0
  let end = -1
  let m: RegExpExecArray | null
  while ((m = re.exec(s)) !== null) if (m.index + 1 >= minIndex) end = m.index + 1
  return end
}

function firstMatchEnd(re: RegExp, s: string, minIndex: number): number {
  re.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(s)) !== null) if (m.index + 1 >= minIndex) return m.index + 1
  return -1
}

/**
 * Make model text safe to read aloud: markdown emphasis, code ticks, headings,
 * bullets and links are formatting, not words. A URL is replaced by "a link".
 */
export function speakable(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/`{1,3}/g, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|$|[.,!?])/g, '$1$2')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Streaming text → speakable pieces. */
export class SpeechChunker {
  private buf = ''
  private emitted = 0

  constructor(private readonly sink: (piece: string) => void) {}

  push(delta: string): void {
    if (!delta) return
    this.buf += delta
    for (;;) {
      const cut = this.nextCut()
      if (cut <= 0) return
      this.emit(this.buf.slice(0, cut))
      this.buf = this.buf.slice(cut)
    }
  }

  /** Speak whatever remains (the final clause). */
  flush(): void {
    const rest = this.buf
    this.buf = ''
    this.emit(rest)
  }

  reset(): void {
    this.buf = ''
    this.emitted = 0
  }

  /** Pieces handed to the sink so far. */
  get count(): number {
    return this.emitted
  }

  private nextCut(): number {
    const b = this.buf
    const sentence = lastMatchEnd(SENTENCE, b)
    if (this.emitted === 0) {
      // Opening piece: the earliest natural break that is long enough.
      const firstSentence = firstMatchEnd(SENTENCE, b, 1)
      const clause = b.length >= FIRST_CLAUSE_MIN ? firstMatchEnd(CLAUSE, b, FIRST_CLAUSE_MIN) : -1
      const candidates = [firstSentence, clause].filter((c) => c > 0)
      if (candidates.length) return Math.min(...candidates)
    } else if (sentence > 0) {
      return sentence
    }
    if (b.length >= LONG_CLAUSE) {
      const clause = lastMatchEnd(CLAUSE, b, FIRST_CLAUSE_MIN)
      if (clause > 0) return clause
    }
    if (b.length >= HARD_CUT) {
      const space = b.lastIndexOf(' ', HARD_CUT)
      return space > FIRST_CLAUSE_MIN ? space : HARD_CUT
    }
    return -1
  }

  private emit(raw: string): void {
    const piece = speakable(raw)
    if (!piece) return
    this.emitted++
    this.sink(piece)
  }
}

interface Stream {
  id: string
  source: SpeechSource
  chunker: SpeechChunker
  /** What has actually been handed to the voice. */
  text: string
  /** Pieces reached the sink (so cancelling this stream must stop playback). */
  spoke: number
  /** Kept instead of spoken (the owner is talking) — see {@link SpeechScheduler.hold}. */
  held: boolean
  buffer: string[]
  /** The stream's text is complete (its tail has been chunked). */
  closed: boolean
}

/**
 * The single speech output.
 *
 * One stream receives text at a time (a reply, or a narration). A stream can be
 * HELD: its pieces are kept instead of spoken — the main assistant's reply
 * starting to stream while the owner is still talking must not talk over them.
 * A held stream is either RELEASED (the owner's speech turned out to be nothing,
 * so the reply plays) or CANCELLED (they said something new, so the reply is
 * obsolete). Pieces are spoken in order; the runtime synthesizes ahead.
 */
export class SpeechScheduler {
  private readonly streams = new Map<string, Stream>()
  private current: string | null = null
  /** Upper bound on remembered spoken-text entries. */
  private static readonly SPOKEN_CAP = 32
  /** Recent spoken text per stream id, for the echo guard + interrupted-reply capture.
   *  Bounded: entries are evicted least-recently-set-first once SPOKEN_CAP is reached,
   *  because `forget()` is never called — keeping the map unbounded leaks every
   *  sentence of every spoken reply for the process lifetime. */
  private readonly spoken = new Map<string, string>()

  constructor(
    private readonly sink: SpeechSink,
    private readonly log?: SpokenLog,
    private readonly now: () => number = Date.now,
    /** A piece of `id` was handed to the voice (first audio of a reply, …). */
    private readonly onSpoke?: (id: string, piece: string) => void
  ) {}

  open(id: string, source: SpeechSource): void {
    if (this.current && this.current !== id) this.close(this.current)
    const stream: Stream = {
      id,
      source,
      text: '',
      spoke: 0,
      held: false,
      buffer: [],
      closed: false,
      chunker: new SpeechChunker((piece) => this.piece(stream, piece))
    }
    this.streams.set(id, stream)
    this.current = id
  }

  push(id: string, delta: string): void {
    const s = this.streams.get(id)
    if (s && !s.closed) s.chunker.push(delta)
  }

  /** The stream's text is complete: speak (or keep, if held) its tail. */
  close(id: string): void {
    const s = this.streams.get(id)
    if (!s || s.closed) return
    s.chunker.flush()
    s.closed = true
    if (this.current === id) this.current = null
    if (!s.held) this.streams.delete(id)
  }

  /** Keep this stream's pieces instead of speaking them. */
  hold(id: string): void {
    const s = this.streams.get(id)
    if (s && !s.closed) s.held = true
  }

  /** Speak what a held stream kept, and let it speak freely again. */
  release(id: string): void {
    const s = this.streams.get(id)
    if (!s || !s.held) return
    s.held = false
    const kept = s.buffer
    s.buffer = []
    for (const piece of kept) this.say(s, piece)
    if (s.closed) this.streams.delete(id)
  }

  isHeld(id: string): boolean {
    return this.streams.get(id)?.held === true
  }

  hasHeld(): boolean {
    for (const s of this.streams.values()) if (s.held) return true
    return false
  }

  /** Release every held stream (the owner's speech turned out to be nothing new). */
  releaseHeld(): void {
    for (const s of [...this.streams.values()]) if (s.held) this.release(s.id)
  }

  /** Drop every held stream (what the owner said made them obsolete). */
  cancelHeld(): void {
    for (const s of [...this.streams.values()]) if (s.held) this.cancel(s.id)
  }

  /** Abandon a stream. Playback stops only if this stream had reached the voice. */
  cancel(id: string): void {
    const s = this.streams.get(id)
    if (!s) return
    this.streams.delete(id)
    if (this.current === id) this.current = null
    s.chunker.reset()
    s.buffer = []
    s.held = false
    if (s.spoke > 0) this.sink.stop()
  }

  /** Barge-in: stop all speech and drop every stream. */
  interrupt(): void {
    for (const s of this.streams.values()) {
      s.chunker.reset()
      s.buffer = []
      s.held = false
    }
    this.streams.clear()
    this.current = null
    this.sink.stop()
  }

  /** Everything a stream has handed to the voice so far (what the owner heard, at most). */
  spokenText(id: string): string {
    return this.spoken.get(id) ?? ''
  }

  /** Forget a finished stream's record. */
  forget(id: string): void {
    this.spoken.delete(id)
  }

  get openStream(): { id: string; source: SpeechSource } | null {
    const s = this.current ? this.streams.get(this.current) : undefined
    return s ? { id: s.id, source: s.source } : null
  }

  private piece(s: Stream, piece: string): void {
    if (!this.streams.has(s.id)) return
    if (s.held) s.buffer.push(piece)
    else this.say(s, piece)
  }

  private say(s: Stream, piece: string): void {
    s.text = s.text ? `${s.text} ${piece}` : piece
    s.spoke++
    // Re-set (rather than set once) so Map insertion order reflects recency.
    this.spoken.delete(s.id)
    this.spoken.set(s.id, s.text)
    // Evict oldest beyond SPOKEN_CAP so a long-running voice session cannot leak.
    while (this.spoken.size > SpeechScheduler.SPOKEN_CAP) {
      const oldest = this.spoken.keys().next().value
      if (oldest === undefined) break
      this.spoken.delete(oldest)
    }
    this.log?.remember(piece, this.now())
    this.sink.speak(piece)
    this.onSpoke?.(s.id, piece)
  }
}
