import { homedir } from 'node:os'
import { IPC, FilePathSchema } from '@shared/ipc'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

const PROJECT_ROOT = homedir()

export class FileHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  private checkFilePath(raw: string): string {
    const parsed = FilePathSchema.safeParse(raw)
    if (!parsed.success) throw new TypeError(`Invalid file path: ${parsed.error.message}`)
    const resolved = this.deps.pathValidator.resolve(PROJECT_ROOT, parsed.data)
    if (!resolved) throw new TypeError('file path rejected: under a protected directory or outside the project root')
    return resolved
  }

  register(): void {
    this.handle(IPC.fileRead, async (_e, path: string) => {
      const fp = this.checkFilePath(path)
      try {
        const data = await this.deps.fileService.readFile(fp)
        return { success: true, data }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    })

    this.handle(IPC.fileWrite, async (_e, path: string, content: string) => {
      const fp = this.checkFilePath(path)
      if (typeof content !== 'string') throw new TypeError('content must be a string')
      try {
        await this.deps.fileService.writeFile(fp, content)
        this.deps.broadcast(IPC.fileWatchEvent, { event: 'change', path: fp })
        return { success: true }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    }, { windowMs: 5000, maxCalls: 30 })

    this.handle(IPC.fileList, async (_e, path: string) => {
      const fp = this.checkFilePath(path)
      try {
        const data = await this.deps.fileService.listFiles(fp)
        return { success: true, data }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    })

    this.handle(IPC.fileCreate, async (_e, path: string, type: string) => {
      const fp = this.checkFilePath(path)
      if (type !== 'file' && type !== 'directory') throw new TypeError('type must be "file" or "directory"')
      try {
        await this.deps.fileService.createFile(fp, type as 'file' | 'directory')
        this.deps.broadcast(IPC.fileWatchEvent, { event: 'create', path: fp })
        return { success: true }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    })

    this.handle(IPC.fileDelete, async (_e, path: string) => {
      const fp = this.checkFilePath(path)
      try {
        await this.deps.fileService.deleteFile(fp)
        this.deps.broadcast(IPC.fileWatchEvent, { event: 'delete', path: fp })
        return { success: true }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    }, { windowMs: 5000, maxCalls: 10 })

    this.handle(IPC.fileRename, async (_e, oldPath: string, newPath: string) => {
      const oldFp = this.checkFilePath(oldPath)
      const nuFp = this.checkFilePath(newPath)
      try {
        await this.deps.fileService.renameFile(oldFp, nuFp)
        this.deps.broadcast(IPC.fileWatchEvent, { event: 'delete', path: oldFp })
        this.deps.broadcast(IPC.fileWatchEvent, { event: 'create', path: nuFp })
        return { success: true }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    })

    this.handle(IPC.projectOpen, async () => {
      // Project root state (grantRoot/revokeRoot, watch tree, activeProjectRoot)
      // is owned by FileWorkspaceService — FileHandler is just the IPC adapter.
      const result = await this.deps.fileWorkspaceService.openProject()
      if (!result.success || !result.data) return { success: false, error: result.error }
      try {
        await this.deps.fileService.watchTree(
          result.data.path,
          (data) => this.deps.broadcast(IPC.fileWatchEvent, data)
        )
        return result
      } catch (e) {
        // Roll back the granted root if the watcher fails to attach, so the
        // next openProject() starts from a clean slate.
        this.deps.fileWorkspaceService.closeProject()
        return { success: false, error: (e as Error).message }
      }
    })

    this.handle(IPC.projectClose, () => {
      this.deps.fileWorkspaceService.closeProject()
    })
  }
}
