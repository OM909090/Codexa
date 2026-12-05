import { describe, expect, it } from 'vitest'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'

/**
 * FORWARD-BUDGET GUARD on the system prompt, plus presence checks for the
 * doctrine that must reach every typed surface.
 *
 * WHY A SIZE TEST AT ALL: the stable prompt is re-sent on EVERY ReAct step, and
 * `ContextAssembler` derives the volatile memory allowance by subtracting the
 * measured prompt cost from a window-scaled budget — so prompt growth silently
 * eats the agent's recall before it ever shows up as a bug. Growth is the default
 * failure mode of a prompt maintained by many hands; this makes it fail CI instead
 * of quietly degrading memory. (Pattern borrowed from grok-build, which guards its
 * own templates with a byte ceiling and calls it "a forward-budget guard against
 * runaway growth, not a tight target.")
 *
 * If a change legitimately needs more room, raise the ceiling DELIBERATELY and say
 * why — do not let it drift.
 */

/**
 * Bytes. A forward-budget GUARD, not a tight target — the ceiling exists to
 * catch runaway growth, and must be raised deliberately (with a reason here)
 * rather than drift.
 *
 * Raised 32_768 → 34_000 → 35_000 → 36_000 → 40_000. The browser guidance now carries the
 * snapshot → act → run loop and the "not connected → point at the fix, don't
 * fall back" rule, which are load-bearing for BrowserOS. whatsapp — which gets
 * the browser block INSTEAD of the whole device block — is the largest surface;
 * its COMPACT tier is roughly 10 KB smaller, so the cost is bounded and paid
 * only on the full tier. +~600 for the whatsapp voice-precedence ladder
 * (contact > owner-identity > static fallback), the NO_REPLY carve-out, and
 * the disclosure-over-mimicry line — the three collision resolutions that stop
 * the agent answering from the wrong voice or dropping group context.
 *
 * 36_000 → 40_000: the WhatsApp archive-lookup tools (`whatsapp_search_history`,
 * `whatsapp_message_context`) and the team/subagent launch guidance added
 * ~990 net bytes and pushed every workspace past the old ceiling — whatsapp to
 * 39_401 bytes. Both blocks are load-bearing: the archive tools are the only
 * way a WhatsApp agent can look anything up after a restart, and the launch
 * guidance is the decision half of the subagent contract ("when" ships every
 * step, the how-to ships with the tool). The old ceiling was caught by this
 * guard rather than drifting silently, which is the guard doing its job.
 *
 * The headroom left is deliberately small (~600 bytes on the largest surface):
 * the point of the ceiling is to make the NEXT growth visible, not to be
 * comfortable.
 *
 * 40_000 → 41_000 (Item 7, WhatsApp prompt + safety consistency): the
 * knowledge-evidence paragraph in WHATSAPP_MEMORY (~430 bytes), the corrected
 * approval line, and the media-limits block (~560 bytes) are load-bearing
 * honesty fixes — the prompt previously taught WhatsApp a shell it does not
 * have and claimed every call runs immediately. WhatsApp stays the largest
 * surface; the wa-master appendix does NOT count here (it is appended only
 * for owner-privileged turns, which this guard does not compose).
 */
const PROMPT_SIZE_CEILING_BYTES = 41_000

function stableFor(workspace: WorkspaceId, compact: boolean): string {
  return composeSystemPrompt({
    workspace,
    voice: false,
    island: false,
    cwd: '/project',
    vision: 'yes',
    compact,
    agentPrivateDir: '/agent/private',
    agentSharedDir: '/agent/shared'
  }).stable
}

describe('system prompt — forward budget', () => {
  it('keeps every workspace under the size ceiling', () => {
    for (const ws of WORKSPACE_IDS) {
      const bytes = stableFor(ws, false).length
      expect(bytes, `${ws} stable prompt is ${bytes} bytes`).toBeLessThanOrEqual(PROMPT_SIZE_CEILING_BYTES)
    }
  })

  it('the compact tier is genuinely smaller on every workspace that drops layers', () => {
    for (const ws of WORKSPACE_IDS) {
      const full = stableFor(ws, false).length
      const compact = stableFor(ws, true).length
      expect(compact, `${ws} compact tier`).toBeLessThanOrEqual(full)
    }
  })
})

describe('system prompt — doctrine reaches every typed surface', () => {
  // These are the rules whose ABSENCE produced real, reported failures, so each
  // one is pinned rather than trusted to survive future edits of a 1000-line file.
  const REQUIRED: ReadonlyArray<{ name: string; probe: RegExp }> = [
    // Scope/intent: answering a question is not permission to edit.
    { name: 'match the request (no unsolicited edits)', probe: /without making unsolicited edits/i },
    { name: 'blocked requirements are stated, not dropped', probe: /instead of quietly dropping it/i },
    { name: 'stay in scope', probe: /keep changes to what was asked/i },
    { name: 'comment doctrine', probe: /never let a comment or a lint-suppression stand in for actually fixing/i },
    // Communication: the highest-leverage output rules.
    { name: 'write for someone who did not see the tool calls', probe: /did not see your tool calls/i },
    { name: 'no self-coined labels', probe: /never coin an acronym/i },
    { name: 'state facts literally', probe: /no metaphors/i },
    { name: 'lead with the answer', probe: /answer the actual question first/i },
    // Tool preference: the shell is not a communication channel or a file editor.
    { name: 'prefer dedicated tools over the shell', probe: /prefer the dedicated tool over a shell command/i },
    { name: 'never echo to talk to the owner', probe: /to talk to the owner/i },
    { name: 'do not poll a long-running command', probe: /do not poll it in a loop/i }
  ]

  for (const ws of WORKSPACE_IDS) {
    it(`${ws} carries all required doctrine`, () => {
      const stable = stableFor(ws, false)
      for (const { name, probe } of REQUIRED) {
        expect(probe.test(stable), `${ws} is missing: ${name}`).toBe(true)
      }
    })
  }

  it('keeps the LOAD-BEARING doctrine on the COMPACT tier, condensed', () => {
    // A small local window cannot afford the full blocks (see the 8K-window budget
    // test), so the compact tier ships condensed versions. The rules whose absence
    // caused real failures must survive that condensation; the style polish need not.
    const stable = stableFor('code', true)
    expect(stable).toMatch(/ANSWER questions, reviews, and planning requests without\s+editing/i)
    expect(stable).toMatch(/Keep changes to what was asked/i)
    expect(stable).toMatch(/did not see your tool calls/i)
    expect(stable).toMatch(/prefer the dedicated tool over a shell command/i)
    expect(stable).toMatch(/to talk to the owner/i)
  })

  it('is in the STABLE prefix, not the per-turn volatile suffix (cache-friendly)', () => {
    const { volatile } = composeSystemPrompt({
      workspace: 'code',
      voice: false,
      island: false,
      cwd: '/project',
      vision: 'yes'
    })
    // The volatile suffix is rebuilt every turn; doctrine there would bust the
    // prompt cache on each step for no benefit.
    expect(volatile).not.toMatch(/did not see your tool calls/i)
    expect(volatile).not.toMatch(/never coin an acronym/i)
  })
})
