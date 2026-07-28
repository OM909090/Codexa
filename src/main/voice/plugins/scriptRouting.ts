/**
 * Script detection and splitting — how ONE voice speaks two languages.
 *
 * Every local TTS engine here needs to be told which language a piece of text is
 * in, because that choice selects the grapheme-to-phoneme frontend. Get it wrong
 * and the failure is total rather than subtle: Devanagari sent through an English
 * phonemizer produces spelled-out nonsense or silence.
 *
 * Detection is by SCRIPT rather than by a statistical language detector.
 * Devanagari is unambiguous, needs no dependency, costs one regex, and cannot be
 * wrong the way a guess can.
 *
 * This lives apart from any one plugin because it is engine-neutral: the runtime
 * hands a sentence to whichever engine is selected, and each engine maps these
 * script runs onto its own language identifiers (Kokoro's single-letter
 * `lang_code`, another engine's ISO code). The splitting rules are the same
 * either way.
 */

/** Devanagari — the script Hindi is written in. */
const DEVANAGARI = /[\u0900-\u097F]/

/** Which writing system a run of text is in. */
export type TextScript = 'devanagari' | 'latin'

/** One contiguous piece of a line, tagged with the script it is written in. */
export interface ScriptRun {
  text: string
  script: TextScript
}

/** True when the text contains any Devanagari at all. */
export function hasDevanagari(text: string): boolean {
  return DEVANAGARI.test(text)
}

/**
 * The script a whole chunk should be treated as.
 *
 * ANY Devanagari present ⇒ `devanagari`. The asymmetry is deliberate: Devanagari
 * read by a Latin phonemizer is unintelligible, whereas Latin read by the Hindi
 * phonemizer is merely accented. When the two rules disagree, take the error
 * that is still listenable.
 *
 * Romanised Hindi ("kya haal hai") is therefore treated as Latin. It is
 * indistinguishable from English by script, and the English frontend handles it
 * better than the Hindi one handles Latin input anyway.
 */
export function detectScript(text: string): TextScript {
  return hasDevanagari(text) ? 'devanagari' : 'latin'
}

/**
 * Split a mixed-script line so each part can be synthesized in its own language.
 *
 * Hindi speakers code-switch constantly ("मैं office जा रहा हूँ"), and the
 * runtime's sentence splitter hands such a sentence to the engine as ONE chunk.
 * A single language for the whole chunk mispronounces whichever half loses.
 *
 * Three rules keep the output stable and speech-like:
 *  - Neutral characters (spaces, punctuation, digits) never start a run. They
 *    extend whatever run they land in, so "हूँ, office" doesn't fragment on the
 *    comma.
 *  - Runs shorter than `minRunChars` are absorbed into their neighbour. A lone
 *    "office" inside a Hindi sentence is not worth its own synthesis pass, and
 *    splitting it out would break the prosodic contour that makes speech sound
 *    joined-up rather than assembled.
 *  - Each surviving segment is RE-labelled from its own final text, so an
 *    absorbed fragment can never leave a segment tagged with a script its
 *    content contradicts. Without this, a line opening with punctuation would
 *    label the Devanagari that follows as Latin.
 */
export function splitByScript(text: string, minRunChars = 12): ScriptRun[] {
  const clean = text.trim()
  if (!clean) return []

  // 1. Group consecutive characters into same-script runs.
  const runs: ScriptRun[] = []
  let current: ScriptRun | null = null
  for (const ch of clean) {
    const neutral = !/\p{L}/u.test(ch)
    const script: TextScript = DEVANAGARI.test(ch) ? 'devanagari' : 'latin'
    if (current && (neutral || current.script === script)) {
      current.text += ch
      continue
    }
    if (current) runs.push(current)
    current = { text: ch, script }
  }
  if (current) runs.push(current)

  // 2. Absorb runs too short to deserve their own synthesis pass.
  const merged: string[] = []
  for (const run of runs) {
    const lastIdx = merged.length - 1
    const prev = merged[lastIdx]
    const runTooShort = run.text.trim().length < minRunChars
    const prevTooShort = prev !== undefined && prev.trim().length < minRunChars
    if (prev !== undefined && (runTooShort || prevTooShort)) {
      merged[lastIdx] = prev + run.text
      continue
    }
    merged.push(run.text)
  }

  // 3. Label each final segment from its own content.
  return merged.filter((t) => t.trim().length > 0).map((t) => ({ text: t, script: detectScript(t) }))
}
