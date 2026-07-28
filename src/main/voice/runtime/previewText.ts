import type { VoiceOption } from '@shared/types'

/**
 * The line a voice speaks when the user auditions it in Settings.
 *
 * ── Why this isn't one constant ──────────────────────────────────────────────
 * It used to be, and the constant was English. That made the preview button
 * structurally incapable of demonstrating the thing it exists to demonstrate:
 * selecting a Hindi voice and pressing play produced ENGLISH audio, because the
 * engine derives its language from the SCRIPT of the text it is handed, and the
 * text was always Latin. The voice was working exactly as designed — a Kokoro
 * voice pack is a speaker identity (a style vector), not a language — but the
 * only way to hear that was to have already known it, which defeats an audition.
 *
 * So the demo line follows the voice's own declared language. For a bilingual
 * voice it is deliberately CODE-SWITCHED: one sentence that crosses scripts
 * mid-way, which is the only sample that shows all three things a user is
 * actually judging — that Hindi is pronounced, that English is pronounced, and
 * that the speaker does not change identity at the seam.
 */

/** Default audition line for English (and any Latin-script) voice. */
const ENGLISH_PREVIEW = 'Hi, this is how I sound as your assistant.'

/**
 * Audition lines keyed by {@link VoiceOption.lang} — the voice's own declaration,
 * so this stays engine-neutral: any engine that reports a non-English voice gets
 * a matching preview without knowing this module exists.
 *
 * Each is one sentence that starts in the voice's language and finishes in
 * English, because that transition is the interesting part.
 */
const PREVIEW_BY_LANG: Record<string, string> = {
  Hindi: 'नमस्ते, मैं आपका असिस्टेंट हूँ — and this is how I sound in English.',
  'American English': ENGLISH_PREVIEW,
  'British English': ENGLISH_PREVIEW
}

/**
 * The line `voice` should speak to audition it, given the engine's voice list.
 *
 * Falls back to English when the voice is unknown or its language has no line of
 * its own — a wrong-language demo is a bad audition, but a missing one is worse.
 */
export function previewLine(voice: string, voices: readonly VoiceOption[]): string {
  const lang = voices.find((v) => v.id === voice)?.lang
  if (!lang) return ENGLISH_PREVIEW
  return PREVIEW_BY_LANG[lang] ?? ENGLISH_PREVIEW
}
