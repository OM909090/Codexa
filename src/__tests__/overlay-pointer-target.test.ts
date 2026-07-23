/**
 * The overlay glides its agent cursor to the target of each desktop pointer
 * tool call, read straight off the existing agent:event tool_call `input`.
 */
import { describe, it, expect } from 'vitest'
import { pointerTargetFromEvent } from '../renderer/overlay/pointerTarget'
import type { AgentEvent, WorkspaceId } from '@shared/types'

const toolCall = (name: string, input: Record<string, unknown>): AgentEvent =>
  ({ type: 'tool_call', taskId: 't1', workspace: 'assistant' as WorkspaceId, toolId: 'c1', name, input }) as AgentEvent

describe('pointerTargetFromEvent', () => {
  it('reads click / move coordinates', () => {
    expect(pointerTargetFromEvent(toolCall('desktop_click', { x: 0.5, y: 0.4 }))).toEqual({ x: 0.5, y: 0.4, kind: 'click' })
    expect(pointerTargetFromEvent(toolCall('desktop_move', { x: 0.1, y: 0.2 }))).toEqual({ x: 0.1, y: 0.2, kind: 'move' })
  })

  it('uses the DESTINATION for a drag', () => {
    expect(pointerTargetFromEvent(toolCall('desktop_drag', { fromX: 0.1, fromY: 0.1, toX: 0.8, toY: 0.9 }))).toEqual({
      x: 0.8,
      y: 0.9,
      kind: 'drag'
    })
  })

  it('uses the DESTINATION for a slide (glides + lands like a drag)', () => {
    expect(pointerTargetFromEvent(toolCall('desktop_slide', { toX: 0.3, toY: 0.7 }))).toEqual({
      x: 0.3,
      y: 0.7,
      kind: 'drag'
    })
  })

  it('reads scroll coordinates when present', () => {
    expect(pointerTargetFromEvent(toolCall('desktop_scroll', { x: 0.3, y: 0.7, amount: 3 }))).toEqual({
      x: 0.3,
      y: 0.7,
      kind: 'scroll'
    })
  })

  it('clamps out-of-range coordinates to [0,1]', () => {
    expect(pointerTargetFromEvent(toolCall('desktop_click', { x: 2, y: -1 }))).toEqual({ x: 1, y: 0, kind: 'click' })
  })

  it('returns null for non-pointer tools, missing coords, and non-tool events', () => {
    expect(pointerTargetFromEvent(toolCall('desktop_screenshot', {}))).toBeNull()
    expect(pointerTargetFromEvent(toolCall('desktop_click', { x: 0.5 }))).toBeNull()
    expect(pointerTargetFromEvent(toolCall('desktop_type', { text: 'hi' }))).toBeNull()
    expect(pointerTargetFromEvent({ type: 'text_delta', taskId: 't', workspace: 'assistant', text: 'x' } as unknown as AgentEvent)).toBeNull()
  })
})
