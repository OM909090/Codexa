import { describe, expect, it } from 'vitest'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import { buildCapabilityManifest, mainAssistantPrompt, workerPrompt } from '../main/live/prompts'
import type { WorkspaceId } from '@shared/types'

/**
 * NO-ASSUMPTION / OBSERVE-THEN-REASON must be present for EVERY workspace agent.
 *
 * The owner's instruction: the model assumes too much — it must always use tools
 * to fetch the real environment data BEFORE reasoning, and never fill gaps with a
 * guess. This has to hold for every agent surface, so these tests assert the rule
 * lands in each typed workspace's stable prompt AND in the two spoken bases (voice
 * + island), which are composed separately from the typed stack.
 */

/** Every TYPED workspace carries the shared OPERATING doctrine. */
const TYPED_WORKSPACES: WorkspaceId[] = ['assistant', 'code', 'telegram', 'whatsapp']

describe('grounding rule — never assume, observe then reason', () => {
  it('is in the stable prompt of EVERY typed workspace', () => {
    for (const workspace of TYPED_WORKSPACES) {
      const { stable } = composeSystemPrompt({ workspace, voice: false, island: false, vision: 'yes' })
      expect(stable, `${workspace} must carry the grounding rule`).toContain('GROUND EVERYTHING IN REAL DATA')
      expect(stable, `${workspace} must say never assume`).toMatch(/NEVER ASSUME/i)
      // It must direct the model to fetch real data and reason from observation.
      expect(stable, `${workspace} must say observe then reason`).toMatch(/OBSERVE, then reason/i)
    }
  })

  it('is a STABLE-prefix rule (cache-friendly), not a per-turn volatile note', () => {
    const { stable, volatile } = composeSystemPrompt({ workspace: 'assistant', voice: false, island: false, vision: 'yes' })
    expect(stable).toContain('GROUND EVERYTHING IN REAL DATA')
    expect(volatile).not.toContain('GROUND EVERYTHING IN REAL DATA')
  })

  it('is in the live main-assistant prompt (every spoken turn)', () => {
    const base = mainAssistantPrompt(buildCapabilityManifest(['read_file', 'parallel_web_search'], ['read_file']))
    const { stable } = composeSystemPrompt({ workspace: 'assistant', voice: true, island: true, vision: 'yes', live: { role: 'main', base, volatile: '' } })
    expect(stable).toMatch(/NEVER ASSUME — CHECK FIRST/i)
    expect(stable).toMatch(/answer from what you\s+observed/i)
  })
  it('is in the background-task prompt', () => {
    const base = workerPrompt({ ordinal: 1, title: 't', grants: [], sandbox: { root: '/w', writeRoots: ['/w'], readRoots: [] }, hasBrowser: false, hasComputer: false })
    const { stable } = composeSystemPrompt({ workspace: 'assistant', voice: false, island: false, vision: 'yes', live: { role: 'worker', base, volatile: '' } })
    expect(stable).toMatch(/GROUND EVERYTHING/)
    expect(stable).toMatch(/never state as fact what you have not checked/i)
  })
  it('a spoken turn without the live runtime still carries its workspace rule', () => {
    const { stable } = composeSystemPrompt({ workspace: 'assistant', voice: true, island: true, vision: 'yes' })
    expect(stable).toMatch(/NEVER ASSUME/)
  })
})
