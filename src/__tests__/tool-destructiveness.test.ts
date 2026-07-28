import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { createOrchestrationTools } from '../main/agent/tools/builtin/OrchestrationTools'
import type { IOrchestrationService } from '../main/contracts'
import type { Tool } from '../main/agent/types'

/**
 * Wave 3.5 — `run_swarm` under-declared its danger.
 *
 * `destructive` drives the approval prompt under the `confirm-destructive`
 * policy. `run_swarm` declared `destructive: false` while `fix:true` lets its
 * subagents EDIT files across the whole project and `commit:true` commits each
 * change to git. So the highest-blast-radius tool in the catalog ran with no
 * prompt, while a single-file `write_file` prompted — the gate was inverted
 * exactly where it mattered most.
 *
 * Marking it destructive outright would prompt for harmless read-only audits, so
 * destructiveness is answered from the concrete input via `destructiveFor`.
 */

function registryWithSwarm(): ToolRegistry {
  const orchestration = {
    orchestrate: async () => 'report'
  } as unknown as IOrchestrationService
  const reg = new ToolRegistry()
  reg.registerAll(createOrchestrationTools(orchestration))
  return reg
}

describe('run_swarm destructiveness (Wave 3.5)', () => {
  it('is NOT destructive for a read-only audit', () => {
    const reg = registryWithSwarm()
    expect(reg.isDestructive('run_swarm', { goal: 'audit the codebase' })).toBe(false)
    expect(reg.isDestructive('run_swarm', { goal: 'audit', deep: true })).toBe(false)
  })

  it('IS destructive when fix lets subagents edit code', () => {
    const reg = registryWithSwarm()
    expect(reg.isDestructive('run_swarm', { goal: 'fix everything', fix: true })).toBe(true)
  })

  it('IS destructive when commit writes to git', () => {
    const reg = registryWithSwarm()
    expect(reg.isDestructive('run_swarm', { goal: 'fix', commit: true })).toBe(true)
  })

  it('explains the consequence in the approval prompt, escalating for commit', () => {
    const reg = registryWithSwarm()
    expect(reg.approvalReason('run_swarm', { goal: 'g' })).toBeUndefined()
    expect(reg.approvalReason('run_swarm', { goal: 'g', fix: true })).toMatch(/EDIT files/)
    const committing = reg.approvalReason('run_swarm', { goal: 'g', commit: true })
    expect(committing).toMatch(/EDIT files/)
    expect(committing).toMatch(/COMMIT/)
  })

  it('falls back to the static flag when no input is supplied', () => {
    // Catalog-level checks call `isDestructive(name)` with no arguments; that must
    // keep working and report the safe default rather than throwing.
    const reg = registryWithSwarm()
    expect(reg.isDestructive('run_swarm')).toBe(false)
  })

  it('leaves tools without destructiveFor answering from their static flag', () => {
    const reg = new ToolRegistry()
    const always: Tool = {
      name: 'always_bad',
      description: 'd',
      inputSchema: { type: 'object', properties: {} },
      workspaces: 'all',
      destructive: true,
      run: async () => ({ text: '' })
    }
    reg.registerAll([always])
    // Present input must NOT be mistaken for "ask the tool" when the tool has no
    // opinion — a destructive tool stays destructive.
    expect(reg.isDestructive('always_bad', { anything: true })).toBe(true)
    expect(reg.isDestructive('always_bad')).toBe(true)
  })

  it('treats an unknown tool as non-destructive', () => {
    expect(new ToolRegistry().isDestructive('nope', { fix: true })).toBe(false)
  })
})
