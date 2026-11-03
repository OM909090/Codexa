import { swallow } from '@shared/swallow'
import type { ChatMessage } from '@shared/types'
import type { IConfigService, IProviderService } from '../contracts'
import { completeOnce } from '../provider/complete'
import { DEFAULT_STT_MODEL, transcribe, transcribeWithSource } from './stt/SpeechToText'
import { isNoiseTranscript } from './transcriptGuards'

/**
 * Whitespace-normalize for DISPLAY, preserving case and punctuation.
 *
 * Deliberately NOT `transcriptGuards.normalizeTranscript`, which lowercases and
 * strips every non-letter — that is a COMPARISON KEY for the noise/echo sets, and
 * using it here would hand the user back "open the file" for "Open the file." and
 * delete every comma they dictated. `isNoiseTranscript` applies that
 * normalization internally for its own lookup, which is the only place it belongs.
 */
function displayText(raw: string): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim()
}

/** Cap on one dictation session's text handed to the refiner. Beyond this the
 *  deterministic cleanup is used alone — a refine prompt that large is slow and
 *  the model starts summarizing instead of transcribing. */
const MAX_REFINE_CHARS = 6_000
/** A refine call must never make the user wait long for their own words. */
const REFINE_TIMEOUT_MS = 12_000
/** Shortest input for which a length-ratio check is meaningful. */
const RATIO_FLOOR_CHARS = 24
/** Minimum fraction of the original a refined result must retain. Filler removal
 *  and de-stuttering trim maybe a third; losing more than half means whole
 *  instructions went missing. */
const MIN_KEEP_RATIO = 0.45

/**
 * DICTATION — speech to TEXT IN THE COMPOSER, with no agent turn.
 *
 * This is deliberately a SEPARATE path from {@link VoiceEngine}, which is a
 * conversation engine: every clip it ingests ends in `chat.start()` and its reply
 * is spoken aloud. Dictation must do none of that — the words belong in the input
 * box, the user edits them, and they decide when to send. Routing dictation
 * through VoiceEngine would have meant either firing a turn per utterance or
 * bolting a "don't actually do anything" mode onto the turn machinery.
 *
 * It also means dictation skips the pieces that only make sense for a
 * conversation: no echo guard (there is no assistant voice to echo), no barge-in,
 * no aggregation window, no TTS.
 */
export class DictationService {
  constructor(
    private readonly config: IConfigService,
    private readonly provider: IProviderService | null
  ) {}

  /**
   * Transcribe one clip and return the text for the caller to place in the input.
   *
   * Unlike the voice path this RETURNS the transcript to its caller rather than
   * broadcasting `voice:transcript` to every window. A broadcast string carries no
   * request id and no workspace, so a composer could not tell its own dictation
   * from an Island caption; an invoke result is unambiguous by construction.
   *
   * `final` distinguishes a committed utterance from a live partial. Both are
   * filtered, but only finals are worth the cloud round-trip: a partial is
   * re-transcribed every ~900 ms as the clip grows, and this app's cloud STT
   * measures 4–31 s per call, so routing partials there would make the live tail
   * arrive minutes late and queue a burst of GPU work per sentence. Partials
   * therefore stay LOCAL by design — they are a preview, and the local worker is
   * the only thing fast enough to be one. The COMMITTED text always honours
   * Settings › Voice › STT source, and that is what lands in the box.
   *
   * So "the composer is using local" is only ever true of the live preview: the
   * text you actually keep is the one that went through the configured source.
   */
  async transcribeClip(audioBase64: string, final: boolean): Promise<string> {
    if (!audioBase64) return ''
    const v = this.config.get().voice
    let raw: string
    try {
      raw = final
        ? await this.finalTranscribe(audioBase64)
        : await transcribeWithSource(v.sttSource || 'local', audioBase64, {
            model: v.sttModel || DEFAULT_STT_MODEL,
            timeoutMs: v.sttTimeoutMs,
            cloud: v.cloud?.endpoint ? { endpoint: v.cloud.endpoint, token: v.cloud.token } : undefined
          }).catch(() => transcribe(audioBase64, v.sttModel || DEFAULT_STT_MODEL, v.sttTimeoutMs))
    } catch (err) {
      // Report upward as empty rather than throwing: a single failed chunk must
      // not tear down a dictation session the user is mid-sentence in. The
      // renderer surfaces "couldn't hear that" from the empty result.
      swallow(err, 'voice.dictation_transcribe_failed', { final }, 'warn')
      return ''
    }
    return this.clean(raw)
  }

  /** Final clips honour the user's STT source (cloud for accuracy, etc.) with a
   *  guaranteed local fallback — the shared dispatch used by `VoiceEngine` too,
   *  so dictation and conversation transcribe through exactly the same path. */
  private finalTranscribe(audioBase64: string): Promise<string> {
    const v = this.config.get().voice
    return transcribeWithSource(v.sttSource, audioBase64, {
      model: v.sttModel || DEFAULT_STT_MODEL,
      timeoutMs: v.sttTimeoutMs,
      cloud: { endpoint: v.cloud?.endpoint ?? '', token: v.cloud?.token ?? '' }
    })
  }

  /**
   * DETERMINISTIC cleanup — the guard that keeps obvious garbage out of the box.
   *
   * Whisper hallucinates confidently on silence and room noise, always with the
   * same stock phrases ("Thank you.", "you", "Thanks for watching!"). Those are
   * exactly what `isNoiseTranscript` enumerates, and they are the difference
   * between an input box that fills with junk while you think and one that stays
   * clean. Runs on EVERY chunk, partial included, and needs no model.
   */
  private clean(raw: string): string {
    const text = displayText(raw)
    if (!text) return ''
    if (isNoiseTranscript(text)) return ''
    return text
  }

  /**
   * Refine a finished dictation into clean prose, once, when the user stops.
   *
   * Scoped tightly on purpose. This is a TRANSCRIPT CLEANER, not an editor: it
   * fixes punctuation, capitalization, filler words and obvious mis-hearings, and
   * is forbidden from answering, summarizing, or adding anything. A refiner that
   * "improves" the request would silently change what the user asked for, which
   * is worse than leaving the raw text.
   *
   * Runs ONCE at stop rather than per chunk: refining every partial would cost a
   * model call per second and make the live text jitter as the model re-decided
   * wording mid-sentence.
   *
   * ALWAYS returns usable text. No provider, an empty answer, a timeout, or a
   * suspicious result all fall back to the deterministic cleanup — the user's
   * words are never lost to a failed enhancement.
   */
  async refine(rawText: string): Promise<string> {
    const text = displayText(rawText)
    if (!text) return ''
    if (!this.provider || text.length > MAX_REFINE_CHARS) return text
    if (!this.config.get().voice.refineDictation) return text

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'You clean up raw speech-to-text output. The text is a message the user DICTATED and is about to send.\n' +
          'Fix ONLY transcription artifacts:\n' +
          '- add sentence punctuation and capitalization\n' +
          '- remove filler ("um", "uh", "you know") and false starts / stutters\n' +
          '- collapse self-corrections to what the user settled on ("open the, no, close the file" -> "close the file")\n' +
          '- fix words the recognizer clearly misheard, using the surrounding technical context\n' +
          'ABSOLUTE RULES:\n' +
          '- NEVER answer, explain, comment on, or carry out the request. You are not the assistant.\n' +
          '- NEVER add information, greetings, sign-offs, or formatting that was not spoken.\n' +
          '- NEVER summarize or shorten meaning. Keep every instruction the user gave.\n' +
          '- Preserve their wording and tone; this must still read as their message.\n' +
          '- If the input is already clean, return it unchanged.\n' +
          'Reply with the corrected text and NOTHING else — no quotes, no preamble, no notes.'
      },
      { role: 'user', content: text }
    ]
    const res = await completeOnce(this.provider, messages, { timeoutMs: REFINE_TIMEOUT_MS })
    if (res.error || !res.text) return text
    const refined = this.sanitizeRefined(res.text, text)
    return refined ?? text
  }

  /**
   * Accept the refined text only if it still plausibly IS the user's message.
   *
   * A model asked to clean a transcript sometimes answers it instead, wraps it in
   * quotes, or prefixes "Here is the corrected text:". Silently sending any of
   * those as the user's own words is worse than shipping the raw transcript, so
   * anything that fails these checks is rejected in favour of the original.
   * Returns null to mean "don't trust this".
   */
  private sanitizeRefined(candidate: string, original: string): string | null {
    let out = candidate.trim()
    // Strip a wrapping quote pair the model added around the whole thing.
    if (out.length > 1 && /^["'`]/.test(out) && out.endsWith(out[0] as string)) out = out.slice(1, -1).trim()
    // A leading "Here is …:" / "Corrected:" style preamble.
    out = out.replace(/^(?:here(?:'s| is)[^:\n]{0,40}:|corrected(?: text)?:|cleaned(?: up)?(?: text)?:)\s*/i, '').trim()
    if (!out) return null
    // Length sanity: cleanup removes filler, so shrinking is expected — but a
    // large expansion means it answered or elaborated, and a collapse means it
    // summarized and dropped instructions. Both are rejections, not improvements.
    if (out.length > original.length * 2 + 40) return null
    // The ratio test only applies once the input is long enough for a ratio to
    // mean anything: "um yes" -> "Yes." is a legitimate 33% cut. Below the floor,
    // trust the other checks. (An earlier `Math.min(8, original.length) * 0.4`
    // capped the floor at 8 characters, so for any real sentence the threshold was
    // ~3 chars and a one-word summary passed straight through.)
    if (original.length >= RATIO_FLOOR_CHARS && out.length < original.length * MIN_KEEP_RATIO) return null
    // A refusal or meta-commentary is never the user's message.
    if (/^(?:i (?:can(?:'|no)t|won't|am unable)|as an ai|sorry[,!]? )/i.test(out)) return null
    // Multi-paragraph output from single-paragraph input is an answer, not a fix.
    if (!/\n\n/.test(original) && /\n\n/.test(out)) return null
    return out
  }
}
