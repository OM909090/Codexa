import { describe, expect, it, vi } from 'vitest'
import { DictationService } from '../main/voice/DictationService'
import { completeOnce } from '../main/provider/complete'
import { joinDictated } from '../renderer/main/lib/dictationText'
import {
  captureErrorMessage,
  captureFailureMessage,
  classifyCaptureError
} from '../renderer/main/audio/captureError'
import type { IConfigService, IProviderService, ProviderStreamEvent } from '../main/contracts'

/**
 * COMPOSER DICTATION — speech into the input box, not into an agent turn.
 *
 * The composer mic used to be push-to-talk that shipped the clip straight to
 * `VoiceEngine.ingestAudio`, which ALWAYS ends in `chat.start()` plus a spoken
 * reply — the words never reached the textarea, so there was no way to review or
 * edit what was heard before it was acted on.
 *
 * The two pieces with real decisions in them are tested here: the refinement
 * guard (which must never let a model's ANSWER replace the user's message) and
 * the text splice (which must never destroy text the user already typed).
 * The capture/VAD loop and IPC plumbing need a real microphone and are not
 * unit-testable in this environment.
 */

function cfg(over: Record<string, unknown> = {}): IConfigService {
  return {
    get: () => ({
      voice: {
        sttModel: 'base',
        sttTimeoutMs: 60_000,
        sttSource: 'local',
        cloud: { endpoint: '', token: '' },
        refineDictation: true,
        ...over
      }
    })
  } as unknown as IConfigService
}

/** Provider whose single turn emits `events`. */
function providerOf(events: ProviderStreamEvent[]): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      for (const e of events) yield e
    }
  } as unknown as IProviderService
}

const textOf = (s: string): ProviderStreamEvent[] => [{ type: 'text', text: s }, { type: 'stop' }]

describe('completeOnce — the one-shot drain that was missing', () => {
  it('accumulates text deltas into a string', async () => {
    const res = await completeOnce(providerOf([
      { type: 'text', text: 'Open ' },
      { type: 'text', text: 'the file.' },
      { type: 'stop' }
    ]), [])
    expect(res.text).toBe('Open the file.')
    expect(res.error).toBeUndefined()
  })

  it('reports a mid-stream error instead of returning partial text as complete', async () => {
    const res = await completeOnce(providerOf([
      { type: 'text', text: 'half' },
      { type: 'error', message: 'upstream died' }
    ]), [])
    expect(res.error).toBe('upstream died')
  })

  it('never throws — a provider that blows up comes back as an error result', async () => {
    const bad = {
      stream: () => {
        throw new Error('kaboom')
      }
    } as unknown as IProviderService
    const res = await completeOnce(bad, [])
    expect(res.error).toContain('kaboom')
    expect(res.text).toBe('')
  })

  it('returns immediately when the caller already aborted', async () => {
    const ctl = new AbortController()
    ctl.abort()
    const res = await completeOnce(providerOf(textOf('x')), [], { signal: ctl.signal })
    expect(res.error).toBe('aborted')
  })

  it('passes NO tools — a utility call must not be able to touch the machine', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'stop' } as ProviderStreamEvent
    })
    await completeOnce({ stream } as unknown as IProviderService, [])
    expect(stream.mock.calls[0]?.at(1)).toEqual([])
  })
})

describe('DictationService.refine — accepts a cleanup, rejects an answer', () => {
  const raw = 'um open the the config file and uh change the port'

  it('accepts a plausible cleanup', async () => {
    const svc = new DictationService(cfg(), providerOf(textOf('Open the config file and change the port.')))
    expect(await svc.refine(raw)).toBe('Open the config file and change the port.')
  })

  it('strips a wrapping quote pair the model added', async () => {
    const svc = new DictationService(cfg(), providerOf(textOf('"Open the config file and change the port."')))
    expect(await svc.refine(raw)).toBe('Open the config file and change the port.')
  })

  it('strips a "Here is the corrected text:" preamble', async () => {
    const svc = new DictationService(cfg(), providerOf(textOf('Here is the corrected text: Open the config file and change the port.')))
    expect(await svc.refine(raw)).toBe('Open the config file and change the port.')
  })

  it('REJECTS an answer to the request, keeping the raw text', async () => {
    // The failure that matters: the refiner answering instead of cleaning would
    // silently replace the user's message with the assistant's reply.
    const answer =
      'Sure! To change the port, open config.json, locate the "port" key, set it to your desired ' +
      'value, then restart the server. You may also need to update your firewall rules and any ' +
      'reverse proxy configuration that forwards to the old port.'
    const svc = new DictationService(cfg(), providerOf(textOf(answer)))
    expect(await svc.refine(raw)).toBe(raw)
  })

  it('REJECTS a refusal', async () => {
    const svc = new DictationService(cfg(), providerOf(textOf("I can't help with that request.")))
    expect(await svc.refine(raw)).toBe(raw)
  })

  it('REJECTS a summary that collapses the message', async () => {
    const svc = new DictationService(cfg(), providerOf(textOf('Port.')))
    expect(await svc.refine(raw)).toBe(raw)
  })

  it('REJECTS multi-paragraph output from single-paragraph input', async () => {
    const svc = new DictationService(cfg(), providerOf(textOf('Open the config file.\n\nThen change the port.')))
    expect(await svc.refine(raw)).toBe(raw)
  })

  it('falls back to the raw text when the provider errors', async () => {
    const svc = new DictationService(cfg(), providerOf([{ type: 'error', message: 'no key' }]))
    expect(await svc.refine(raw)).toBe(raw)
  })

  it('falls back when there is no provider at all', async () => {
    const svc = new DictationService(cfg(), null)
    expect(await svc.refine(raw)).toBe(raw)
  })

  it('does not call the model when refinement is switched off', async () => {
    const stream = vi.fn()
    const svc = new DictationService(cfg({ refineDictation: false }), { stream } as unknown as IProviderService)
    expect(await svc.refine(raw)).toBe(raw)
    expect(stream).not.toHaveBeenCalled()
  })

  it('normalizes whitespace but PRESERVES case and punctuation', async () => {
    // Guards against reusing `transcriptGuards.normalizeTranscript`, which is a
    // lowercase comparison key — using it here would hand back "open the file"
    // for "Open the file." and delete every dictated comma.
    const svc = new DictationService(cfg({ refineDictation: false }), null)
    expect(await svc.refine('Open   the file,\n please.')).toBe('Open the file, please.')
  })

  it('returns empty for empty input rather than calling the model', async () => {
    const stream = vi.fn()
    const svc = new DictationService(cfg(), { stream } as unknown as IProviderService)
    expect(await svc.refine('   ')).toBe('')
    expect(stream).not.toHaveBeenCalled()
  })
})

describe('DictationService.transcribeClip — noise never reaches the input box', () => {
  it('drops a Whisper silence hallucination', async () => {
    // Whisper emits these confidently on silence/room noise; letting them through
    // is precisely how the box fills with junk while the user is thinking.
    const svc = new DictationService(cfg(), null)
    // @ts-expect-error — exercising the private cleanup via its public shape
    expect(svc.clean('Thanks for watching!')).toBe('')
    // @ts-expect-error — same
    expect(svc.clean('you')).toBe('')
  })

  it('keeps real speech with its punctuation intact', async () => {
    const svc = new DictationService(cfg(), null)
    // @ts-expect-error — same
    expect(svc.clean('  Open the config file, then change the port.  ')).toBe(
      'Open the config file, then change the port.'
    )
  })

  it('returns empty for an empty clip without touching STT', async () => {
    const svc = new DictationService(cfg(), null)
    expect(await svc.transcribeClip('', true)).toBe('')
  })
})

describe('joinDictated — dictation appends, never clobbers', () => {
  it('appends to text the user already typed', () => {
    // Starting the mic must not destroy a half-written message.
    expect(joinDictated('Fix the bug in', 'the parser please')).toBe('Fix the bug in the parser please')
  })

  it('uses the dictated text alone when the box was empty', () => {
    expect(joinDictated('', 'open the file')).toBe('open the file')
    expect(joinDictated('   ', 'open the file')).toBe('open the file')
  })

  it('keeps the typed text when nothing was dictated yet', () => {
    expect(joinDictated('Fix the bug', '')).toBe('Fix the bug')
  })

  it('does not double the separator when the typed text already ends in space', () => {
    expect(joinDictated('Fix the bug ', 'in the parser')).toBe('Fix the bug in the parser')
    expect(joinDictated('Fix the bug\n', 'in the parser')).toBe('Fix the bug in the parser')
  })

  it('is empty only when both sides are empty', () => {
    expect(joinDictated('', '')).toBe('')
  })
})

describe('DictationService.refine — length guards', () => {
  const svc = (out: string): DictationService => new DictationService(cfg(), providerOf(textOf(out)))

  it('accepts a cleanup that trims filler (a normal, large shrink)', async () => {
    // "um … uh …" removal legitimately cuts a third; that must not read as a summary.
    const raw = 'um so i think we should uh probably rename the the handler to onFileWrite'
    const out = 'I think we should rename the handler to onFileWrite.'
    expect(await svc(out).refine(raw)).toBe(out)
  })

  it('REJECTS a collapse below the keep-ratio on a long input', async () => {
    // The bug this pins: the floor used to be `Math.min(8, len) * 0.4` ≈ 3 chars,
    // so ANY one-word summary of a full sentence passed the check.
    const raw = 'open the config file and change the port then restart the server'
    expect(await svc('Restart it.').refine(raw)).toBe(raw)
  })

  it('does NOT apply the ratio test to very short input', async () => {
    // "um yes" -> "Yes." is a 33% cut and entirely correct.
    expect(await svc('Yes.').refine('um yes')).toBe('Yes.')
  })

  it('REJECTS an expansion (the model elaborated instead of cleaning)', async () => {
    const raw = 'rename the handler'
    const out = 'Rename the handler. To do this, open the file, find the function declaration, and update every call site accordingly.'
    expect(await svc(out).refine(raw)).toBe(raw)
  })
})

describe('joinDictated — used for both the live tail and the refined commit', () => {
  it('produces the same shape for a partial and its final', () => {
    // The live tail is REPLACED, never appended, so a corrected final must not
    // leave the earlier guess behind.
    const base = 'Fix'
    expect(joinDictated(base, 'the parsr')).toBe('Fix the parsr')
    expect(joinDictated(base, 'the parser')).toBe('Fix the parser')
  })

  it('collapses internal whitespace in the dictated part', () => {
    expect(joinDictated('Fix', '  the   parser  ')).toBe('Fix the parser')
  })
})

describe('joinDictated — the typed side is never reformatted', () => {
  it('preserves the internal spacing of text the USER typed', () => {
    // Their indentation / deliberate spacing is theirs. Only the dictated side is
    // machine output that may be normalized.
    expect(joinDictated('Fix   this:\n  - item', 'and the parser')).toBe('Fix   this:\n  - item and the parser')
  })

  it('still collapses only the trailing whitespace of the typed side', () => {
    expect(joinDictated('Fix this:  \n\n', 'the parser')).toBe('Fix this: the parser')
  })
})

/**
 * CAPTURE FAILURE ATTRIBUTION.
 *
 * These exist because of a real misdiagnosis, not for coverage. The composer
 * reported "Microphone access denied" while the app's own log recorded
 * `NotFoundError: Requested device not found` — the sound server was publishing
 * zero audio sources due to a driver fault. The user went hunting for a
 * permission setting that could not have fixed anything.
 *
 * The rule under test: never name a cause the browser did not report.
 */
describe('capture failure attribution', () => {
  /** Build a rejection shaped like the DOMException getUserMedia throws. */
  const domError = (name: string): Error => Object.assign(new Error(name), { name })

  it('reports a missing device as a missing device, NOT as denied permission', () => {
    // The exact regression: this must not mention permission or access.
    expect(classifyCaptureError(domError('NotFoundError'))).toBe('no-device')
    const msg = captureErrorMessage(domError('NotFoundError'))
    expect(msg).toMatch(/no microphone detected/i)
    expect(msg).not.toMatch(/denied|permission|access/i)
  })

  it('reports a real permission refusal as denied, and says where to fix it', () => {
    expect(classifyCaptureError(domError('NotAllowedError'))).toBe('denied')
    expect(captureErrorMessage(domError('NotAllowedError'))).toMatch(/denied.*system settings/i)
  })

  it('separates a busy device from an absent one', () => {
    expect(classifyCaptureError(domError('NotReadableError'))).toBe('in-use')
    expect(captureErrorMessage(domError('NotReadableError'))).toMatch(/busy/i)
  })

  it('classifies unsatisfiable constraints without blaming the user', () => {
    expect(classifyCaptureError(domError('OverconstrainedError'))).toBe('unsupported')
    expect(captureErrorMessage(domError('OverconstrainedError'))).not.toMatch(/denied|permission/i)
  })

  it('recognises the pre-standard aliases an older engine may raise', () => {
    // Without these an older Chromium falls through to 'unknown', losing a cause
    // we could have named exactly.
    expect(classifyCaptureError(domError('PermissionDeniedError'))).toBe('denied')
    expect(classifyCaptureError(domError('DevicesNotFoundError'))).toBe('no-device')
    expect(classifyCaptureError(domError('TrackStartError'))).toBe('in-use')
    expect(classifyCaptureError(domError('ConstraintNotSatisfiedError'))).toBe('unsupported')
  })

  it('treats an insecure context as denied — the mic is withheld either way', () => {
    expect(classifyCaptureError(domError('SecurityError'))).toBe('denied')
  })

  it('carries the error name through when the cause is unrecognised', () => {
    // A bare "unavailable" is the dead end that hid NotFoundError. An unknown
    // rejection must still leave something to act on.
    expect(classifyCaptureError(domError('WeirdNewError'))).toBe('unknown')
    expect(captureErrorMessage(domError('WeirdNewError'))).toContain('WeirdNewError')
  })

  it('does not invent a cause for a non-error rejection', () => {
    for (const value of [undefined, null, 'boom', 42, {}]) {
      expect(classifyCaptureError(value)).toBe('unknown')
      // No name to report, so no parenthetical to mislead with.
      expect(captureErrorMessage(value)).toBe('Microphone unavailable')
    }
  })

  it('gives every failure kind a distinct sentence', () => {
    const kinds = ['denied', 'no-device', 'in-use', 'unsupported', 'unknown'] as const
    const messages = kinds.map(captureFailureMessage)
    expect(new Set(messages).size).toBe(kinds.length)
    // A blank message would render as an empty error line — a silent failure.
    for (const m of messages) expect(m.trim().length).toBeGreaterThan(0)
  })
})
