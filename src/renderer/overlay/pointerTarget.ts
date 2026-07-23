import type { AgentEvent } from '@shared/types'

export interface PointerTarget {
  /** Normalized [0,1] screen coordinate the agent is acting on. */
  x: number
  y: number
  kind: 'click' | 'move' | 'drag' | 'scroll'
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/**
 * Extract the normalized [0,1] target of a desktop pointer tool call so the
 * overlay can glide its agent cursor there. Reads coords straight off the
 * existing `agent:event` tool_call `input` (click/move → x,y; drag → toX,toY;
 * scroll → x,y). Returns null for any non-pointer event.
 */
export function pointerTargetFromEvent(ev: AgentEvent): PointerTarget | null {
  if (ev.type !== 'tool_call') return null
  const input = ev.input ?? {}
  const at = (kind: PointerTarget['kind'], xv: unknown, yv: unknown): PointerTarget | null => {
    const x = num(xv)
    const y = num(yv)
    return x !== null && y !== null ? { x: clamp01(x), y: clamp01(y), kind } : null
  }
  switch (ev.name) {
    case 'desktop_click':
      return at('click', input.x, input.y)
    case 'desktop_move':
      return at('move', input.x, input.y)
    case 'desktop_drag':
      return at('drag', input.toX, input.toY)
    case 'desktop_slide':
      // Slide glides to (and lands at) its DESTINATION, like a drag.
      return at('drag', input.toX, input.toY)
    case 'desktop_scroll':
      return at('scroll', input.x, input.y)
    default:
      return null
  }
}
