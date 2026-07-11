import type { IEventBus, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/** Max characters spoken in one `say` call — keeps voice lines short + snappy. */
const MAX_SAY_CHARS = 400

/**
 * `say` — the agent's VOICE output channel (voice turns only).
 *
 * In a voice turn the agent's raw text reply is NOT auto-synthesized. Instead
 * the agent decides WHAT to voice and WHEN by calling `say(text)`: a short
 * heads-up before it runs a tool ("Opening your browser…"), and a brief spoken
 * result at the end. This mirrors the natural "narrate, then act" cadence and
 * means the user hears a few deliberate lines rather than every token the model
 * generates — much faster and smoother than TTS-ing the whole output.
 *
 * The tool just routes text to the VoiceEngine (via `voice:say`) and returns
 * immediately, so the agent keeps working while the line is synthesized/played.
 */
export function createVoiceTools(bus: IEventBus): Tool[] {
  const say: Tool = {
    name: 'say',
    description:
      'Speak a short line OUT LOUD to the user. This is the ONLY way your words reach the user by ' +
      'voice — your normal reply text is not spoken. Use it like natural narration: right BEFORE each ' +
      'tool call, say one brief present-tense sentence about what you are about to do; and when you ' +
      'finish (or need to report/ask something), say a short spoken result. Keep every line to one or ' +
      'two spoken sentences, plain and conversational — no markdown, code, or URLs read out. Call it ' +
      'multiple times across a task rather than dumping everything at once.',
    // Voice output is ONLY meaningful in island mode. The `say` tool is hidden
    // from non-voice turns by the Orchestrator (voice=false → filtered out), but
    // restricting workspaces here as defense-in-depth ensures it never leaks
    // into typed-turn tool lists even if the filter is bypassed.
    workspaces: ['assistant'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'The spoken line (one or two natural sentences).'
        }
      },
      required: ['text']
    },
    async run(input): Promise<ToolResult> {
      const raw = typeof input.text === 'string' ? input.text.trim() : ''
      if (!raw) return { text: 'Provide `text` — the line to speak.', isError: true }
      const text = raw.length > MAX_SAY_CHARS ? `${raw.slice(0, MAX_SAY_CHARS - 1)}…` : raw
      bus.emit('voice:say', text)
      // Best-effort + fire-and-forget: we only emit the event and return at
      // once (the engine synthesizes/plays asynchronously). Say so rather than
      // asserting "Spoken." — if voice is disabled or the synth is unavailable
      // the line may never actually be heard, and the agent shouldn't assume it.
      return { text: 'Queued for speech (best-effort — plays asynchronously if voice output is available).' }
    }
  }

  return [say]
}
