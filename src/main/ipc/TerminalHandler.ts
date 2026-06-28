import { IPC, TerminalIdSchema, TerminalColsSchema, TerminalRowsSchema, TerminalDataSchema, FilePathSchema } from '@shared/ipc'
import { safeCwd } from '@shared/path-secure'
import { homedir } from 'node:os'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

const PROJECT_ROOT = homedir()

export class TerminalHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.terminalCreate, (_e, id: string, cwd?: string) => {
      const parsed = TerminalIdSchema.safeParse(id)
      if (!parsed.success) throw new TypeError(`Invalid terminal id: ${parsed.error.message}`)
      if (cwd !== undefined) {
        const c = FilePathSchema.safeParse(cwd)
        if (!c.success) throw new TypeError(`Invalid terminal cwd: ${c.error.message}`)
        const safe = safeCwd(PROJECT_ROOT, c.data)
        if (!safe) throw new TypeError('terminal cwd rejected: under a protected directory or outside the project root')
        if (safe !== PROJECT_ROOT && !this.deps.pathValidator.isGranted(safe)) {
          throw new TypeError('terminal cwd rejected: open the project folder first to trust this directory')
        }
        return this.deps.terminalService.create(parsed.data, safe)
      }
      return this.deps.terminalService.create(parsed.data)
    })

    this.handle(IPC.terminalInput, (_e, id: string, data: string) => {
      const idParsed = TerminalIdSchema.safeParse(id)
      if (!idParsed.success) throw new TypeError(`Invalid terminal id: ${idParsed.error.message}`)
      const dataParsed = TerminalDataSchema.safeParse(data)
      if (!dataParsed.success) throw new TypeError(`Invalid terminal data: ${dataParsed.error.message}`)
      this.deps.terminalService.input(idParsed.data, dataParsed.data)
    })

    this.handle(IPC.terminalResize, (_e, id: string, cols: number, rows: number) => {
      const idParsed = TerminalIdSchema.safeParse(id)
      if (!idParsed.success) throw new TypeError(`Invalid terminal id: ${idParsed.error.message}`)
      const colsParsed = TerminalColsSchema.safeParse(cols)
      if (!colsParsed.success) throw new TypeError(`Invalid terminal cols: ${colsParsed.error.message}`)
      const rowsParsed = TerminalRowsSchema.safeParse(rows)
      if (!rowsParsed.success) throw new TypeError(`Invalid terminal rows: ${rowsParsed.error.message}`)
      this.deps.terminalService.resize(idParsed.data, colsParsed.data, rowsParsed.data)
    })

    this.handle(IPC.terminalKill, (_e, id: string) => {
      const parsed = TerminalIdSchema.safeParse(id)
      if (!parsed.success) throw new TypeError(`Invalid terminal id: ${parsed.error.message}`)
      this.deps.terminalService.kill(parsed.data)
    })

    this.handle(IPC.terminalStatus, () => this.deps.terminalService.getStatus())
  }
}
