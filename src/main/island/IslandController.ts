import type { IslandState, IslandMode } from '@shared/types'
import type { IEventBus, IIslandController } from '../contracts'

/**
 * Owns the dynamic-island state and broadcasts changes on the bus
 * (`island:state`), which RendererFanout forwards to the island window.
 */
export class IslandController implements IIslandController {
  private current: IslandState

  constructor(
    private readonly bus: IEventBus,
    mode: IslandMode,
    accent: string
  ) {
    this.current = { status: 'idle', mode, accent }
  }

  setMode(mode: IslandMode): void {
    this.setState({ mode })
  }

  setState(patch: Partial<IslandState>): void {
    this.current = { ...this.current, ...patch }
    this.bus.emit('island:state', this.current)
  }

  state(): IslandState {
    return { ...this.current }
  }
}
