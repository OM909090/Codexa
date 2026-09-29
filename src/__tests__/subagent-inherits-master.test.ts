import { describe, it, expect } from 'vitest'
import { selectSubAgentModel } from '../main/swarm/modelSelect'
import { ProviderSettings } from '@shared/settings'
import type { ModelInfo } from '@shared/ipc'

/**
 * SUBAGENTS INHERIT THE MASTER AGENT'S RUNTIME
 * ────────────────────────────────────────────
 * A subagent is the same assistant doing a delegated piece of the same task, so
 * it must run on the master's model and reasoning effort — not in its own
 * environment. Previously the wiring auto-selected a model TIER from the provider
 * registry whenever `subAgentModel` was empty (cheapest model for read/summarize
 * roles, strongest for build roles). A subagent therefore silently ran on a
 * different brain from the master that launched it: different capabilities,
 * different vision support, different context window — and nothing in the UI
 * explained why its answers disagreed. `subAgentReasoningEffort` defaulted to
 * 'low' for the same reason.
 *
 * Now both INHERIT by default, with two explicit owner opt-outs preserved
 * (`subAgentModel` to pin one, `subAgentModelAuto` to restore the heuristic).
 *
 * These tests pin the SCHEMA DEFAULTS (which decide inheritance) and the
 * resolution rules the composition root applies, plus the fact that the tier
 * heuristic still works when deliberately switched back on.
 */

const MODELS: ModelInfo[] = [
  { id: 'tiny', contextLength: 8_192, vision: false } as ModelInfo,
  { id: 'huge', contextLength: 1_000_000, vision: true } as ModelInfo
]

/** The effort resolution the composition root performs (mirrors createBackend). */
function resolveEffort(prov: { subAgentReasoningEffort?: string; reasoningEffort: string }): string {
  const sub = prov.subAgentReasoningEffort
  return sub && sub.trim().length > 0 ? sub : prov.reasoningEffort
}

/** The model resolution the composition root performs (mirrors createBackend). */
function resolveModel(
  prov: { subAgentModel?: string; subAgentModelAuto?: boolean },
  agent: { role: string; task: string }
): string | undefined {
  return prov.subAgentModel?.trim() || prov.subAgentModelAuto
    ? selectSubAgentModel({
        override: prov.subAgentModel,
        role: agent.role,
        task: agent.task,
        models: MODELS
      })
    : undefined
}

describe('provider schema defaults drive inheritance', () => {
  const defaults = ProviderSettings.parse({})

  it('subAgentModel defaults to empty (⇒ inherit the master model)', () => {
    expect(defaults.subAgentModel).toBe('')
  })

  it('the model-tier heuristic is OFF by default', () => {
    expect(defaults.subAgentModelAuto).toBe(false)
  })

  it('subAgentReasoningEffort defaults to empty (⇒ inherit the master effort)', () => {
    // Previously 'low', which made every subagent think less than its master.
    expect(defaults.subAgentReasoningEffort).toBe('')
  })
})

describe('model inheritance', () => {
  const agent = { role: 'Analyzer', task: 'summarize the findings' }

  it('uses the MASTER model when nothing is overridden (no auto-tiering)', () => {
    // undefined ⇒ the runner falls back to the main model.
    expect(resolveModel({ subAgentModel: '', subAgentModelAuto: false }, agent)).toBeUndefined()
  })

  it('does NOT downgrade a read/summarize role to the cheapest model by default', () => {
    // This is the exact regression: 'Analyzer' matched the READ hints and got
    // pinned to the smallest-context model in the registry.
    expect(resolveModel({ subAgentModel: '', subAgentModelAuto: false }, agent)).not.toBe('tiny')
  })

  it('honours an explicit subAgentModel pin', () => {
    expect(resolveModel({ subAgentModel: 'huge' }, agent)).toBe('huge')
  })

  it('restores the tier heuristic when subAgentModelAuto is switched on', () => {
    expect(resolveModel({ subAgentModel: '', subAgentModelAuto: true }, agent)).toBe('tiny')
    expect(
      resolveModel({ subAgentModel: '', subAgentModelAuto: true }, { role: 'Engineer', task: 'implement it' })
    ).toBe('huge')
  })
})

describe('reasoning-effort inheritance', () => {
  it('inherits the master effort when the subagent value is empty', () => {
    expect(resolveEffort({ subAgentReasoningEffort: '', reasoningEffort: 'high' })).toBe('high')
    expect(resolveEffort({ reasoningEffort: 'max' })).toBe('max')
  })

  it('respects an explicit subagent effort override', () => {
    expect(resolveEffort({ subAgentReasoningEffort: 'low', reasoningEffort: 'high' })).toBe('low')
  })

  it('treats whitespace as empty (still inherits)', () => {
    expect(resolveEffort({ subAgentReasoningEffort: '   ', reasoningEffort: 'high' })).toBe('high')
  })
})
