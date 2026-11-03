import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { createSwarmTools } from '../main/agent/tools/builtin/SwarmTools'
import type { ISwarmService } from '../main/contracts'
import type { Tool } from '../main/agent/types'

/**
 * `swarm_dispatch` must declare its danger from its INPUT, not statically.
 *
 * `destructive` drives the approval prompt under the `confirm-destructive`
 * policy. A swarm whose agents are all read-only changes nothing, but one agent
 * granted `write` will edit files across the project and one granted `shell` will
 * run its commands — so a blanket `destructive: false` would let the
 * highest-blast-radius tool in the catalog run unprompted while a single-file
 * `write_file` prompted. Marking it destructive outright would instead prompt for
 * harmless read-only audits. The honest answer is per-input, via `destructiveFor`.
 */

function registry(): ToolRegistry {
  const swarm = {
    map: async () => [],
    repoMap: () => 'map',
    dispatch: async () => 'report'
  } as unknown as ISwarmService
  const reg = new ToolRegistry()
  reg.registerAll(createSwarmTools(swarm))
  return reg
}

const readOnly = [{ role: 'Reader', task: 'read it', capabilities: ['read', 'search'] }]
const writing = [{ role: 'Reader', task: 'read it' }, { role: 'Fixer', task: 'fix it', capabilities: ['read', 'write'] }]
const shelling = [{ role: 'Tester', task: 'run tests', capabilities: ['read', 'shell'] }]

describe('swarm_dispatch destructiveness', () => {
  it('is NOT destructive when every agent is read-only', () => {
    const reg = registry()
    expect(reg.isDestructive('swarm_dispatch', { agents: readOnly })).toBe(false)
    expect(reg.isDestructive('swarm_dispatch', { agents: [{ role: 'R', task: 't' }] })).toBe(false)
  })

  it('IS destructive when any agent is granted write', () => {
    expect(registry().isDestructive('swarm_dispatch', { agents: writing })).toBe(true)
  })

  it('IS destructive when any agent is granted shell', () => {
    expect(registry().isDestructive('swarm_dispatch', { agents: shelling })).toBe(true)
  })

  it('explains the consequence in the approval prompt only when it mutates', () => {
    const reg = registry()
    expect(reg.approvalReason('swarm_dispatch', { agents: readOnly })).toBeUndefined()
    expect(reg.approvalReason('swarm_dispatch', { agents: writing })).toMatch(/EDIT files/)
  })

  it('falls back to the static flag when no input is supplied', () => {
    // Catalog-level checks call `isDestructive(name)` with no arguments; that must
    // keep working and report the safe default rather than throwing.
    expect(registry().isDestructive('swarm_dispatch')).toBe(false)
  })

  it('never marks the coordination tools destructive', () => {
    const reg = registry()
    for (const name of ['swarm_map', 'swarm_note', 'swarm_read_doc', 'swarm_handoff']) {
      expect(reg.isDestructive(name, { anything: true })).toBe(false)
    }
  })

  it('scopes the codebase-specific swarm MAP to the code workspace, but SUBAGENTS to every owner surface', () => {
    // `swarm_map` ranks a CODEBASE into directory scopes, so it only makes sense
    // where a project is open. Dispatch + coordination are workspace-agnostic:
    // launching subagents is how any master agent protects its own context, and
    // with no project the run is rooted in that workspace's agent data area.
    const reg = registry()
    const subagent = ['swarm_dispatch', 'swarm_note', 'swarm_read_doc', 'swarm_handoff']
    const names = ['swarm_map', ...subagent]
    const visibleIn = (ws: 'assistant' | 'code' | 'telegram' | 'whatsapp'): string[] =>
      reg.listFor(ws).map((d) => (d as { function: { name: string } }).function.name)

    // code keeps everything, including the map.
    for (const name of names) expect(visibleIn('code')).toContain(name)

    for (const ws of ['assistant', 'telegram'] as const) {
      const vis = visibleIn(ws)
      expect(vis, `swarm_map must stay code-only (${ws})`).not.toContain('swarm_map')
      for (const name of subagent) expect(vis, `${name} in ${ws}`).toContain(name)
    }

    // whatsapp is EXCLUDED by design, not by omission: SwarmTools declares
    // `workspaces: ['assistant', 'code', 'telegram']` ("`whatsapp` is excluded
    // on purpose — that agent serves an external contact, and a third party
    // must not be able to trigger agent fan-out") and ToolRegistry withholds
    // the whole 'swarm' group there. swarm_map stays code-only everywhere else.
    const wa = visibleIn('whatsapp')
    expect(wa, 'swarm_map must stay code-only (whatsapp)').not.toContain('swarm_map')
    for (const name of subagent) expect(wa, `${name} NOT in whatsapp`).not.toContain(name)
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
    expect(new ToolRegistry().isDestructive('nope', { agents: writing })).toBe(false)
  })
})
