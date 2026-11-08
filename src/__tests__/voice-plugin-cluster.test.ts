/**
 * Voice plugin cluster — pinning tests for the modules the audit flagged as
 * untested: echoGuard, previewText, Piper/Kokoro voice-id validation, and the
 * parent-watchdog shipped inside every Python voice worker.
 */
import { describe, it, expect } from 'vitest'
import type { VoiceOption } from '@shared/types'

// ── EchoGuard ───────────────────────────────────────────────────────────────
import { EchoGuard, normalizeForEcho, tokenOverlap } from '../main/voice/echoGuard'

describe('EchoGuard — the audition loop cannot be fooled by its own voice', () => {
  it('records and matches an utterance inside the window', () => {
    const g = new EchoGuard(5_000)
    const t = 100_000
    g.remember('Hello there, how are you?', t)
    expect(g.matches('Hello there, how are you?', t + 500)).toBe(true)
  })

  it('does not match after the window expires', () => {
    const g = new EchoGuard(5_000)
    const t = 100_000
    g.remember('completely unrelated line', t)
    expect(g.matches('completely unrelated line', t + 6_000)).toBe(false)
  })

  it('does not match the same words far beyond the window', () => {
    const g = new EchoGuard(5_000)
    const t = 100_000
    g.remember('turn off the music', t)
    expect(g.matches('turn off the music', t + 10_000)).toBe(false)
  })

  it('matches a fragment of the loud half of a clipped utterance', () => {
    const g = new EchoGuard(5_000)
    const t = 100_000
    g.remember('the quick brown fox jumps over the lazy dog', t)
    expect(g.matches('jumps over the lazy dog', t + 400)).toBe(true)
  })

  it('rejects weak token overlap', () => {
    const g = new EchoGuard(5_000)
    const t = 100_000
    g.remember('what time is it in Delhi right now', t)
    expect(g.matches('what is the weather', t + 100)).toBe(false)
  })

  it('clear() empties the memory', () => {
    const g = new EchoGuard(5_000)
    const t = 100_000
    g.remember('one two three', t)
    g.clear()
    expect(g.matches('one two three', t + 100)).toBe(false)
  })

  it('ignores empty text', () => {
    const g = new EchoGuard(5_000)
    const t = 100_000
    g.remember('   ', t)
    expect(g.matches('anything at all', t + 100)).toBe(false)
    expect(g.matches('', t + 100)).toBe(false)
  })

  it('keeps separate utterances distinct', () => {
    const g = new EchoGuard(5_000)
    const t = 100_000
    g.remember('first line spoken', t)
    g.remember('second line spoken', t + 1000)
    expect(g.matches('first line spoken', t + 100)).toBe(true)
    expect(g.matches('second line spoken', t + 100)).toBe(true)
  })

  // The Hindi half of the guard — the reason this module exists.
  it('normalizes Devanagari content', () => {
    const hi = 'नमस्ते, मैं आपका असिस्टेंट हूँ'
    const norm = normalizeForEcho(hi)
    expect(norm.length).toBeGreaterThan(0)
    expect(norm).toContain('नमस्ते')
    // The virama and matras survive: stripping combining marks collapses काम onto कम.
    expect(normalizeForEcho('काम')).toBe('काम')
    expect(normalizeForEcho('कम')).toBe('कम')
    expect(normalizeForEcho('काम')).not.toBe(normalizeForEcho('कम'))
  })

  it('matches a remembered Hindi line against the same Hindi line', () => {
    const g = new EchoGuard(5_000)
    const t = 100_000
    const line = 'नमस्ते, मैं आपका असिस्टेंट हूँ'
    g.remember(line, t)
    expect(g.matches(line, t + 200)).toBe(true)
  })

  it('tokenOverlap is at least the threshold for matching fragments', () => {
    const overlap = tokenOverlap('alpha beta gamma delta epsilon', 'gamma delta epsilon')
    expect(overlap).toBeGreaterThanOrEqual(0.6)
  })
})

// ── previewLine ─────────────────────────────────────────────────────────────
import { previewLine } from '../main/voice/runtime/previewText'

describe('previewLine — the audition matches the voice it auditions', () => {
  const voices: readonly VoiceOption[] = [
    { id: 'en_US-amy-medium', label: 'Amy (US)', gender: 'female', lang: 'American English' },
    { id: 'hf_alpha', label: 'Alpha (Hindi)', gender: 'female', lang: 'Hindi' },
    { id: 'hm_psi', label: 'Psi (Hindi)', gender: 'male', lang: 'Hindi' }
  ]

  it('speaks Hindi for a Hindi voice', () => {
    expect(previewLine('hf_alpha', voices)).toContain('नमस्ते')
  })

  it('speaks English for an English voice', () => {
    expect(previewLine('en_US-amy-medium', voices)).toBe('Hi, this is how I sound as your assistant.')
  })

  it('falls back to English when the voice is unknown', () => {
    expect(previewLine('no_such_voice', voices)).toBe('Hi, this is how I sound as your assistant.')
  })

  it('falls back to English when the voice has no declared language', () => {
    expect(previewLine('x', [{ id: 'x', label: 'x', gender: 'female' }])).toBe('Hi, this is how I sound as your assistant.')
  })

  it('handles an empty list', () => {
    expect(previewLine('any', [])).toBe('Hi, this is how I sound as your assistant.')
  })
})

// ── safePiperVoice ──────────────────────────────────────────────────────────
import { safePiperVoice, DEFAULT_PIPER_VOICE, PIPER_VOICES_DIR, listPiperVoices } from '../main/voice/plugins/PiperPlugin'

describe('safePiperVoice — the filesystem allow-list', () => {
  it('allows ordinary voice ids unchanged', () => {
    expect(safePiperVoice('en_US-lessac-medium')).toBe('en_US-lessac-medium')
    expect(safePiperVoice('hi_IN-pratham-medium')).toBe('hi_IN-pratham-medium')
  })

  it('trims whitespace before checking', () => {
    expect(safePiperVoice('  en_US-amy-medium  ')).toBe('en_US-amy-medium')
  })

  it('falls back on empty/undefined', () => {
    expect(safePiperVoice('')).toBe(DEFAULT_PIPER_VOICE)
    expect(safePiperVoice(undefined)).toBe(DEFAULT_PIPER_VOICE)
    expect(safePiperVoice('   ')).toBe(DEFAULT_PIPER_VOICE)
  })

  it('refuses traversal payloads', () => {
    expect(safePiperVoice('../../etc/shadow')).toBe(DEFAULT_PIPER_VOICE)
    expect(safePiperVoice('../../../../root')).toBe(DEFAULT_PIPER_VOICE)
    expect(safePiperVoice('..')).toBe(DEFAULT_PIPER_VOICE)
    expect(safePiperVoice('/etc/passwd')).toBe(DEFAULT_PIPER_VOICE)
  })

  it('refuses NUL truncation', () => {
    expect(safePiperVoice('en_US-amy-medium\0evil')).toBe(DEFAULT_PIPER_VOICE)
  })

  it('refuses paths with separators', () => {
    expect(safePiperVoice('a/b')).toBe(DEFAULT_PIPER_VOICE)
    expect(safePiperVoice('a\\b')).toBe(DEFAULT_PIPER_VOICE)
  })

  it('refuses overlong ids', () => {
    expect(safePiperVoice('x'.repeat(65))).toBe(DEFAULT_PIPER_VOICE)
  })

  it('allows the exact maximum length', () => {
    const v = 'a'.repeat(64)
    expect(safePiperVoice(v)).toBe(v)
  })

  it('directory path is rooted in app data', () => {
    expect(PIPER_VOICES_DIR.endsWith('piper-voices')).toBe(true)
  })

  it('listPiperVoices returns the curated set without throwing', () => {
    const list = listPiperVoices()
    expect(Array.isArray(list)).toBe(true)
    expect(list.length).toBeGreaterThan(0)
  })
})

// ── Kokoro voice id validation ─────────────────────────────────────────────
import { isValidKokoroVoice, kokoroSegments, kokoroLangCode } from '../main/voice/plugins/KokoroPlugin'

describe('Kokoro voice id validation — agent input cannot steer the worker', () => {
  it('allows well-formed ids', () => {
    expect(isValidKokoroVoice('af_heart')).toBe(true)
    expect(isValidKokoroVoice('hf_alpha')).toBe(true)
    expect(isValidKokoroVoice('hm_psi')).toBe(true)
    expect(isValidKokoroVoice('am_michael')).toBe(true)
  })

  it('trims before checking', () => {
    expect(isValidKokoroVoice('  af_heart  ')).toBe(true)
  })

  it('refuses empty and whitespace', () => {
    expect(isValidKokoroVoice('')).toBe(false)
    expect(isValidKokoroVoice('   ')).toBe(false)
  })

  it('refuses traversal sequences', () => {
    expect(isValidKokoroVoice('../af_heart')).toBe(false)
    expect(isValidKokoroVoice('af_heart/..')).toBe(false)
  })

  it('refuses dots and slashes anywhere', () => {
    expect(isValidKokoroVoice('a.f_heart')).toBe(false)
    expect(isValidKokoroVoice('af/heart')).toBe(false)
    expect(isValidKokoroVoice('af\\heart')).toBe(false)
  })

  it('refuses ids not matching the <lang><gender>_<name> shape', () => {
    expect(isValidKokoroVoice('_heart')).toBe(false)
    expect(isValidKokoroVoice('afheart')).toBe(false)
    expect(isValidKokoroVoice('heart')).toBe(false)
  })

  it('refuses too-long ids', () => {
    expect(isValidKokoroVoice('a' + 'b'.repeat(64))).toBe(false)
  })

  it('splits Devanagari and keeps Latin on the default language', () => {
    const segs = kokoroSegments('नमस्ते world', 'af_heart')
    const dev = segs.find((s) => s.lang === 'h')
    expect(dev).toBeDefined()
    expect(dev?.text).toContain('नमस्ते')
  })

  it('keeps Latin on the voice’s own Latin language', () => {
    expect(kokoroLangCode('af_heart', 'latin')).toBe('a')
  })

  it('sends Devanagari to the Hindi frontend regardless of the voice', () => {
    expect(kokoroLangCode('af_heart', 'devanagari')).toBe('h')
    expect(kokoroLangCode('hm_psi', 'devanagari')).toBe('h')
  })
})

// ── workerPrelude — the parent-death watchdog every worker ships ───────────
import { PARENT_WATCHDOG } from '../main/voice/plugins/workerPrelude'

describe('PARENT_WATCHDOG — workers can never outlive the app', () => {
  it('defines a parent-death watchdog', () => {
    expect(PARENT_WATCHDOG).toContain('_codexa_watch_parent')
    expect(PARENT_WATCHDOG).toContain('_ppid0')
  })

  it('decides platform at runtime via os.name', () => {
    expect(PARENT_WATCHDOG).toContain("_os.name == 'nt'")
  })

  it('references the posix and win32 watchdogs', () => {
    expect(PARENT_WATCHDOG).toContain('_codexa_watch_parent_posix')
    expect(PARENT_WATCHDOG).toContain('_codexa_watch_parent_win')
  })

  it('starts the watchdog thread immediately', () => {
    expect(PARENT_WATCHDOG).toMatch(/daemon=True\)\.start\(\)/)
  })

  it('uses a getppid-based posix poll (the only signal guaranteed after reparenting)', () => {
    expect(PARENT_WATCHDOG).toContain('_os.getppid()')
  })

  it('references the Windows SYNCHRONIZE wait', () => {
    expect(PARENT_WATCHDOG).toContain('_SYNCHRONIZE')
    expect(PARENT_WATCHDOG).toContain('WaitForSingleObject')
  })

  it('calls os._exit on death detection', () => {
    expect(PARENT_WATCHDOG).toContain('_os._exit(0)')
  })
})
