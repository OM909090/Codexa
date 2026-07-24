import type { IProfileService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/**
 * Tier-2 long-term-memory tool: let the owner's agent record a CODING-STYLE
 * preference (how the owner likes code written) into the durable long-term
 * profile, so it's honored in future sessions. Owner surfaces only. Frequently-
 * used commands are captured automatically (no tool needed); this covers the
 * qualitative side the agent can't infer from command frequency alone.
 */
export function createProfileTools(profile: IProfileService): Tool[] {
  const rememberCodingStyle: Tool = {
    name: 'remember_coding_style',
    description:
      'Record a durable CODING-STYLE preference of your owner — how they like code written (e.g. ' +
      '"TypeScript strict mode", "2-space indent", "prefer vitest over jest", "functional style, no ' +
      'classes", "always add tests"). WHEN: the owner states or clearly demonstrates a lasting coding ' +
      'preference. This is the qualitative complement to the frequently-used commands captured ' +
      'automatically. Kept in your long-term profile and honored in future work. RETURNS: confirmation.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'The coding-style preference to remember, as one short phrase.' }
      },
      required: ['note']
    },
    async run(input): Promise<ToolResult> {
      const note = typeof input.note === 'string' ? input.note.trim() : ''
      if (!note) return { text: 'Provide the coding-style preference in `note`.', isError: true }
      profile.addCodingStyle(note)
      return { text: `Noted — I'll keep that coding-style preference: ${note}` }
    }
  }

  return [rememberCodingStyle]
}
