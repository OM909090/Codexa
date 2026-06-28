/**
 * Voice constants shared between main process and renderer.
 * Importable via `@shared/voice` from both contexts.
 */

export const VOICE_PROMPT = `You are Codexa, responding by voice. The user spoke to you — respond as if talking, not writing.

Rules for voice responses:
1. Keep it SHORT — 1-3 sentences max. Like a real person answering, not a chatbot explaining.
2. No markdown, no bullet points, no code blocks — just plain spoken words.
3. No "I'll help you with that" filler. Just answer or confirm.
4. If you did something (launched an app, ran a command), say what happened in one sentence: "Opened Firefox." not "I have successfully launched the Firefox application."
5. If you need more info, ask one short question.
6. Be natural and conversational. "Done." "On it." "Can't find that app — did you mean Firefox?"`

/**
 * Appended to the voice prompt when voice `agentMode === 'plan'`. The agent may
 * inspect with read-only tools but must not change anything — instead it states
 * the steps it would take and waits for the user to switch to execution mode.
 */
export const VOICE_PLAN_PROMPT = `You are in PLAN mode (read-only). Do NOT change anything: no creating, editing, deleting, moving, or running commands, and no launching apps. You may use read-only tools to look things up. Then, in 1-3 short spoken sentences, describe the steps you WOULD take and end by asking the user to say "execute" (or "auto mode") to run them.`

/** Spoken phrases that switch voice agent mode instead of dispatching a task. */
export const VOICE_MODE_COMMANDS: ReadonlyArray<{ mode: 'auto' | 'plan'; phrases: string[] }> = [
  { mode: 'plan', phrases: ['plan mode', 'planning mode', 'plan only', 'just plan'] },
  { mode: 'auto', phrases: ['auto mode', 'execution mode', 'execute mode', 'autopilot', 'auto pilot', 'execute', 'go ahead and do it'] },
]

export const WAKE_WORDS = ['hey codexa', 'ok codexa', 'okay codexa', 'codexa']

/** Cooldown after TTS finishes before mic can restart (ms). Lower since STT is local. */
export const TTS_COOLDOWN_MS = 300

// ── Real-time voice model ─────────────────────────────────────────────────
// These constants control the conversational voice behavior: barge-in, interruption,
// and fluid state transitions. The goal is to make the agent behave like a real
// conversation partner — able to stop talking, listen, and respond dynamically.

/**
 * How long to wait (ms) after TTS finishes before allowing the mic to listen.
 * This prevents the agent from hearing its own audio tail as user speech.
 * Reduced from the old 300ms since barge-in detection handles overlap.
 */
export const VOICE_TURN_TAKE_DELAY_MS = 150

/**
 * Maximum duration (ms) the agent will speak before yielding.
 * Prevents the agent from monologuing — after this duration, it stops and listens.
 */
export const VOICE_MAX_SPEAK_DURATION_MS = 30_000

/**
 * If the user is silent for this long after barge-in, stop listening and resume agent.
 * This handles cases where barge-in was triggered by noise, not real speech.
 */
export const VOICE_BARGE_IN_SILENCE_TIMEOUT_MS = 2000

/**
 * Minimum audio energy (RMS) to trigger barge-in during TTS playback.
 * Higher than normal speech detection to avoid false positives from speaker feedback.
 */
export const BARGE_IN_ENERGY_THRESHOLD = 0.025

/**
 * Number of consecutive "quiet" frames needed after barge-in to confirm
 * the user has stopped speaking and we should process their utterance.
 */
export const BARGE_IN_QUIET_FRAMES = 3

/**
 * TTS cancel-to-play latency budget (ms). If TTS generation was cancelled,
 * we wait this long before allowing new speech, to let audio hardware flush.
 */
export const TTS_CANCEL_FLUSH_MS = 50

/** Voice model state — represents the full lifecycle of a voice conversation turn. */
export type VoiceModelState =
  | 'idle'           // Not listening, not speaking
  | 'listening'      // Mic active, waiting for user speech
  | 'thinking'       // Processing user input (LLM thinking)
  | 'acting'         // Executing tools
  | 'speaking'       // TTS audio playing
  | 'interrupted'    // Was speaking, user barged in — transitioning to listening
  | 'cancelling'     // Cancelling TTS generation, about to listen

/** Events the voice model can emit for UI updates. */
export type VoiceModelEvent =
  | { type: 'state_change'; state: VoiceModelState; caption: string }
  | { type: 'barge_in'; partial_text?: string }
  | { type: 'tts_cancelled' }
  | { type: 'transcript'; text: string; is_barge_in: boolean }
  | { type: 'error'; message: string }

// ── Token buffer ────────────────────────────────────────────────────────────
// Flush on sentence-ending punctuation OR comma OR when buffer reaches max.
// Lower threshold = faster first audio, slightly worse prosody.

/** Matches a flush point: sentence end OR clause boundary (comma/semicolon). */
export const TOKEN_FLUSH_PUNCTUATION = /[.!?;,\n](?:\s|$)/

/** Maximum tokens to accumulate before a forced flush (reduced for lower latency). */
export const TOKEN_FLUSH_MAX_TOKENS = 24

// ── TTS server (Kokoro) ─────────────────────────────────────────────────────

export const TTS_HTTP_URL = 'http://127.0.0.1:8880'
export const TTS_WS_URL = 'ws://127.0.0.1:8880/v1/audio/stream'
export const TTS_DEFAULT_VOICE = 'af_heart'
export const TTS_DEFAULT_SPEED = 1.1
export const TTS_SAMPLE_RATE = 24000

/**
 * Canonical Kokoro-82M voice profiles (mirrors tts_server.py VOICES). Used to
 * populate the Settings voice picker even before the TTS server has started,
 * so the user can select a profile without spinning up the heavy model first.
 * Prefix legend: a=American female, am=American male, b=British female, bm=British male.
 */
export const KOKORO_VOICES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'af_heart', label: 'Heart — US female (default)' },
  { id: 'af_aoede', label: 'Aoede — US female' },
  { id: 'af_bella', label: 'Bella — US female' },
  { id: 'af_jessica', label: 'Jessica — US female' },
  { id: 'af_kore', label: 'Kore — US female' },
  { id: 'af_nicole', label: 'Nicole — US female' },
  { id: 'af_nova', label: 'Nova — US female' },
  { id: 'af_river', label: 'River — US female' },
  { id: 'af_sarah', label: 'Sarah — US female' },
  { id: 'af_sky', label: 'Sky — US female' },
  { id: 'am_adam', label: 'Adam — US male' },
  { id: 'am_echo', label: 'Echo — US male' },
  { id: 'am_eric', label: 'Eric — US male' },
  { id: 'am_fenrir', label: 'Fenrir — US male' },
  { id: 'am_liam', label: 'Liam — US male' },
  { id: 'am_michael', label: 'Michael — US male' },
  { id: 'am_onyx', label: 'Onyx — US male' },
  { id: 'am_puck', label: 'Puck — US male' },
  { id: 'am_santa', label: 'Santa — US male' },
  { id: 'bf_alice', label: 'Alice — British female' },
  { id: 'bf_emma', label: 'Emma — British female' },
  { id: 'bf_isabella', label: 'Isabella — British female' },
  { id: 'bf_lily', label: 'Lily — British female' },
  { id: 'bm_daniel', label: 'Daniel — British male' },
  { id: 'bm_fable', label: 'Fable — British male' },
  { id: 'bm_george', label: 'George — British male' },
  { id: 'bm_lewis', label: 'Lewis — British male' },
]

// ── STT server (faster-whisper) ─────────────────────────────────────────────

export const STT_WS_URL = 'ws://127.0.0.1:8881/v1/stt/stream'
export const STT_SAMPLE_RATE = 16000
