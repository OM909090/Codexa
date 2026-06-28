import { screen } from 'electron'
import { IPC, WindowActionSchema, IslandModeSchema, IslandSnapCornerSchema } from '@shared/ipc'
import type { IslandMode } from '@shared/types'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

export class WindowHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.windowControl, (_e, action: string) => {
      const parsed = WindowActionSchema.safeParse(action)
      if (!parsed.success) throw new TypeError(`Invalid window action: ${parsed.error.message}`)
      const validAction = parsed.data

      const main = this.deps.getMainWindow()
      const isle = this.deps.getIslandWindow()
      switch (validAction) {
        case 'minimize':
          main?.minimize()
          break
        case 'maximize':
          if (main?.isMaximized()) main.unmaximize()
          else main?.maximize()
          break
        case 'close':
          main?.close()
          break
        case 'to-island':
          main?.hide()
          isle?.show()
          isle?.focus()
          this.deps.island.setStatus('idle', 'Click mic or type')
          break
        case 'restore':
          isle?.hide()
          main?.show()
          main?.focus()
          this.deps.island.setStatus('idle', 'Ready')
          break
      }
    })

    this.handle(IPC.islandSetMode, (_e, mode: IslandMode) => {
      const parsed = IslandModeSchema.safeParse(mode)
      if (!parsed.success) throw new TypeError(`Invalid island mode: ${parsed.error.message}`)
      this.deps.config.save({ island: { mode: parsed.data } })
      this.deps.island.setMode(parsed.data)
      return this.deps.island.state
    })

    this.handle(IPC.islandSetClickthrough, (_e, ignore: boolean) => {
      if (typeof ignore !== 'boolean') throw new TypeError('clickthrough arg must be boolean')
      const isle = this.deps.getIslandWindow()
      isle?.setIgnoreMouseEvents(ignore, { forward: true })
    })

    this.handle(IPC.islandSnap, (_e, corner: string) => {
      const parsed = IslandSnapCornerSchema.safeParse(corner)
      if (!parsed.success) throw new TypeError(`Invalid snap corner: ${parsed.error.message}`)
      const validCorner = parsed.data

      const isle = this.deps.getIslandWindow()
      if (!isle) return
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      const { width, height } = display.workAreaSize
      const [isleWidth = 0, isleHeight = 0] = isle.getSize()
      const margin = 20
      let x = margin
      let y = margin
      if (validCorner === 'top-right' || validCorner === 'bottom-right') x = width - isleWidth - margin
      if (validCorner === 'bottom-left' || validCorner === 'bottom-right') y = height - isleHeight - margin
      isle.setPosition(x + display.workArea.x, y + display.workArea.y)
      this.deps.config.save({ island: { x, y } })
    })
  }
}
