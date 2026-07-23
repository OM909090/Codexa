import { describe, it, expect, beforeEach } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { AgentControlCoordinator } from '../main/agent/AgentControlCoordinator'
import type { AgentControl, AgentEvent } from '@shared/types'
import type { IBrowserController, IIslandController, IVoiceEngine } from '../main/contracts'

/**
 * Coverage for the whiteboard surface routing. When the agent uses a builtin
 * `whiteboard_*` tool, the coordinator must reveal the whiteboard render surface
 * via a single `agent:control` signal — mirroring the browser reveal, but
 * WITHOUT any window takeover (unlike desktop control). Drawing is builtin only
 * (no tldraw MCP server), so the match is on the `whiteboard_` prefix.
 */
function makeCoordinator(bus: EventBus): AgentControlCoordinator {
  const browser = { show: () => undefined } as unknown as IBrowserController
  const island = { state: () => ({ mode: 'compact' }), setMode: () => undefined } as unknown as IIslandController
  const voice = { stop: () => undefined } as unknown as IVoiceEngine
  return new AgentControlCoordinator({
    bus,
    browser,
    island,
    getMainWindow: () => null,
    getIslandWindow: () => null,
    getVoice: () => voice
  })
}

const started = (taskId: string): AgentEvent =>
  ({ type: 'started', taskId, workspace: 'code', title: 'draw a diagram' }) as AgentEvent
const toolCall = (taskId: string, name: string): AgentEvent =>
  ({ type: 'tool_call', taskId, workspace: 'code', toolId: `${name}-1`, name, input: {} }) as AgentEvent

describe('AgentControlCoordinator — whiteboard surface', () => {
  let bus: EventBus
  let controls: AgentControl[]
  beforeEach(() => {
    bus = new EventBus()
    controls = []
    bus.on('agent:control', (c) => controls.push(c as AgentControl))
    makeCoordinator(bus)
  })

  it('reveals the whiteboard when the builtin whiteboard_draw tool runs', () => {
    bus.emit('agent:event', started('t1'))
    bus.emit('agent:event', toolCall('t1', 'whiteboard_draw'))
    const wb = controls.filter((c) => c.surface === 'whiteboard')
    expect(wb).toHaveLength(1)
    expect(wb[0]).toMatchObject({ surface: 'whiteboard', active: true, workspace: 'code', taskId: 't1' })
  })

  it('reveals the whiteboard for a builtin whiteboard_* tool and is idempotent', () => {
    bus.emit('agent:event', started('t2'))
    bus.emit('agent:event', toolCall('t2', 'whiteboard_read'))
    bus.emit('agent:event', toolCall('t2', 'whiteboard_draw')) // second whiteboard tool
    expect(controls.filter((c) => c.surface === 'whiteboard')).toHaveLength(1) // revealed once
  })

  it('routes a subagent whiteboard tool through the same reveal path', () => {
    bus.emit('agent:event', started('t3'))
    bus.emit('agent:event', {
      type: 'subagent',
      taskId: 't3',
      workspace: 'code',
      subAgentId: 's1',
      role: 'worker',
      title: 'draw',
      status: 'working',
      toolName: 'whiteboard_draw'
    } as AgentEvent)
    expect(controls.filter((c) => c.surface === 'whiteboard')).toHaveLength(1)
  })

  it('does NOT reveal the whiteboard for unrelated tools', () => {
    bus.emit('agent:event', started('t4'))
    bus.emit('agent:event', toolCall('t4', 'read_file'))
    bus.emit('agent:event', toolCall('t4', 'write_file'))
    expect(controls.filter((c) => c.surface === 'whiteboard')).toHaveLength(0)
  })

  it('stays open when the task ends (no forced close), like the browser', () => {
    bus.emit('agent:event', started('t5'))
    bus.emit('agent:event', toolCall('t5', 'whiteboard_draw'))
    bus.emit('agent:event', { type: 'done', taskId: 't5', workspace: 'code', reason: 'end_turn' } as AgentEvent)
    // The only whiteboard signal is the reveal; no active:false is emitted on done.
    const wb = controls.filter((c) => c.surface === 'whiteboard')
    expect(wb).toHaveLength(1)
    expect(wb[0]?.active).toBe(true)
  })
})
