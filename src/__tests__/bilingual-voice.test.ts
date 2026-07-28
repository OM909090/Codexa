import { describe, it, expect } from 'vitest'
import { detectScript, splitByScript, hasDevanagari } from '../main/voice/plugins/scriptRouting'
import { kokoroLangCode, kokoroSegments, listKokoroVoices } from '../main/voice/plugins/KokoroPlugin'
import { PluginRegistry } from '../main/voice/plugins/PluginRegistry'

/**
 * Hindi + English in ONE voice.
 *
 * Kokoro is a single model with per-language phonemizer frontends selected by
 * `lang_code`, and a voice is just a style vector — so the same voice can be
 * driven through the Hindi frontend for Devanagari and the English frontend for
 * Latin. This routing decides whether Hindi is pronounced or read out as
 * gibberish, so it is pure code and pinned here rather than discovered by ear.
 */
describe('script detection', () => {
  it('detects Devanagari and Latin', () => {
    expect(detectScript('नमस्ते, आप कैसे हैं?')).toBe('devanagari')
    expect(detectScript('Good morning, the build passed.')).toBe('latin')
    expect(hasDevanagari('मैं')).toBe(true)
    expect(hasDevanagari('main')).toBe(false)
  })

  it('treats romanised Hindi as Latin, because script cannot tell them apart', () => {
    // "kya haal hai" is indistinguishable from English by script, and the English
    // frontend handles it better than the Hindi one handles Latin input.
    expect(detectScript('kya haal hai')).toBe('latin')
  })

  it('treats any Devanagari in a mixed chunk as Devanagari', () => {
    // Deliberate asymmetry: Devanagari through a Latin phonemizer is
    // unintelligible; Latin through the Hindi one is merely accented.
    expect(detectScript('मैं office जा रहा हूँ')).toBe('devanagari')
  })

  it('is unaffected by digits and punctuation alone', () => {
    expect(detectScript('42 — 3.14 (ok)')).toBe('latin')
  })
})

describe('code-switch splitting', () => {
  it('returns nothing for blank input', () => {
    expect(splitByScript('   ')).toEqual([])
    expect(splitByScript('')).toEqual([])
  })

  it('keeps a single-language line as one segment', () => {
    const en = splitByScript('The deployment finished without any errors.')
    expect(en).toHaveLength(1)
    expect(en[0]?.script).toBe('latin')

    const hi = splitByScript('आपका काम पूरा हो गया है और सब कुछ ठीक है।')
    expect(hi).toHaveLength(1)
    expect(hi[0]?.script).toBe('devanagari')
  })

  it('splits a genuinely bilingual line so each half gets its own frontend', () => {
    const parts = splitByScript('मैं आज बहुत व्यस्त हूँ but I will finish the deployment tonight.')
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.map((p) => p.script)).toContain('devanagari')
    expect(parts.map((p) => p.script)).toContain('latin')
  })

  it('never loses or reorders text', () => {
    const line = 'मैं आज बहुत व्यस्त हूँ but I will finish the deployment tonight.'
    expect(splitByScript(line).map((p) => p.text).join('')).toBe(line.trim())
  })

  it('absorbs a short foreign word instead of paying a separate synthesis pass', () => {
    // One English word inside a Hindi sentence is not worth its own pass, and
    // splitting it out would break the prosodic contour.
    const parts = splitByScript('मैं office जा रहा हूँ और वापस आऊंगा')
    expect(parts).toHaveLength(1)
    expect(parts[0]?.script).toBe('devanagari')
  })

  it('labels a segment from its own final text, not the run that started it', () => {
    // Leading punctuation forms a neutral run that would otherwise be tagged
    // latin and then absorb the Devanagari after it — labelling Hindi as Latin.
    const parts = splitByScript('— नमस्ते, आपका स्वागत है यहाँ पर')
    expect(parts.every((p) => (hasDevanagari(p.text) ? p.script === 'devanagari' : true))).toBe(true)
  })
})

describe('Kokoro bilingual language routing', () => {
  it('sends Devanagari to the Hindi frontend whatever the voice', () => {
    expect(kokoroLangCode('hm_psi', 'devanagari')).toBe('h')
    expect(kokoroLangCode('af_heart', 'devanagari')).toBe('h')
  })

  it('sends Latin to the voice own language, falling back to English', () => {
    expect(kokoroLangCode('af_heart', 'latin')).toBe('a') // American English voice
    expect(kokoroLangCode('bf_emma', 'latin')).toBe('b') // British English voice
    expect(kokoroLangCode('ff_siwis', 'latin')).toBe('f') // French voice
    // A Hindi voice has no Latin frontend of its own, so English reads it.
    expect(kokoroLangCode('hm_psi', 'latin')).toBe('a')
    // Same for non-Latin-script languages.
    expect(kokoroLangCode('jf_alpha', 'latin')).toBe('a')
  })

  it('produces one bilingual request for a code-switched line, in one voice', () => {
    const segments = kokoroSegments('मैं आज बहुत व्यस्त हूँ but I will finish the deployment tonight.', 'hm_psi')
    expect(segments.length).toBeGreaterThan(1)
    expect(segments.map((s) => s.lang)).toContain('h')
    expect(segments.map((s) => s.lang)).toContain('a')
    // The voice never changes — only the frontend does. That is what keeps the
    // assistant sounding like one person across both languages.
    expect(new Set(segments.map((s) => s.lang)).size).toBeGreaterThan(1)
  })

  it('produces a single segment for a monolingual line', () => {
    expect(kokoroSegments('All tests passed.', 'af_heart')).toEqual([{ text: 'All tests passed.', lang: 'a' }])
    const hi = kokoroSegments('आपका काम पूरा हो गया है।', 'hm_psi')
    expect(hi).toHaveLength(1)
    expect(hi[0]?.lang).toBe('h')
  })

  it('offers Hindi voices in the catalogue', () => {
    const hindi = listKokoroVoices().filter((v) => v.lang === 'Hindi')
    // hf_alpha, hf_beta, hm_omega, hm_psi ship with Kokoro-82M.
    expect(hindi.length).toBeGreaterThan(0)
  })
})

describe('voice engine registry', () => {
  it('does not offer an xtts engine (too slow for live speech on CPU)', () => {
    const registry = new PluginRegistry()
    // Measured at ~40 s per sentence here, versus ~2.8 s for Kokoro.
    expect(registry.knows('xtts')).toBe(false)
    expect(registry.engineIds).toEqual(['kokoro', 'piper', 'kitten'])
  })

  it('returns null for an unknown engine instead of substituting another voice', () => {
    const registry = new PluginRegistry()
    // The old behaviour silently handed back KittenTTS, so a mistyped or removed
    // engine answered in a different voice with nothing reporting the swap.
    expect(registry.get('nope')).toBeNull()
    expect(registry.listVoices('nope')).toEqual([])
    expect(registry.defaultVoiceForEngine('nope')).toBe('')
  })
})
