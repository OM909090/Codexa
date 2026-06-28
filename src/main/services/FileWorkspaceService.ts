import { dialog } from 'electron'
import { basename } from 'node:path'
import { realpathSync } from 'node:fs'
import { isUnderProtectedPath } from '@shared/path-utils'
import type { FileService } from './FileService'
import type { PathValidator } from '../security/PathValidator'
import type { FileNode, FileContent } from '@shared/ipc'

export interface ProjectInfo {
  path: string
  name: string
  tree: FileNode[]
}

export class FileWorkspaceService {
  private activeProjectRoot: string | null = null

  constructor(
    private readonly fileService: FileService,
    private readonly pathValidator: PathValidator,
  ) {}

  get projectRoot(): string | null { return this.activeProjectRoot }

  async readFile(path: string): Promise<FileContent> {
    return this.fileService.readFile(path)
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.fileService.writeFile(path, content)
  }

  async listFiles(path: string): Promise<FileNode[]> {
    return this.fileService.listFiles(path)
  }

  async createFile(path: string, type: 'file' | 'directory'): Promise<void> {
    await this.fileService.createFile(path, type)
  }

  async deleteFile(path: string): Promise<void> {
    await this.fileService.deleteFile(path)
  }

  async renameFile(oldPath: string, newPath: string): Promise<void> {
    await this.fileService.renameFile(oldPath, newPath)
  }

  watchTree(dir: string, cb: (data: { event: string; path: string }) => void): Promise<void> {
    return this.fileService.watchTree(dir, cb)
  }

  disposeWatchers(): void {
    this.fileService.disposeWatchers()
  }

  resolvePath(projectRoot: string, p: string): string | null {
    return this.pathValidator.resolve(projectRoot, p)
  }

  grantRoot(p: string): void {
    this.pathValidator.grantRoot(p)
  }

  revokeRoot(p: string): void {
    this.pathValidator.revokeRoot(p)
  }

  isGranted(p: string): boolean {
    return this.pathValidator.isGranted(p)
  }

  async openProject(): Promise<{ success: boolean; data?: ProjectInfo; error?: string }> {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths.length) return { success: false }
    const filePath = result.filePaths[0]
    if (!filePath) return { success: false }

    let realPath: string
    try {
      realPath = realpathSync(filePath)
    } catch {
      return { success: false, error: 'Cannot resolve project path' }
    }
    if (isUnderProtectedPath(realPath)) {
      return { success: false, error: 'Cannot open project — resolved path is under a protected directory' }
    }

    if (this.activeProjectRoot && this.activeProjectRoot !== filePath) {
      this.pathValidator.revokeRoot(this.activeProjectRoot)
    }
    this.pathValidator.grantRoot(filePath)
    this.activeProjectRoot = filePath

    try {
      const tree = await this.fileService.listFiles(filePath)
      return { success: true, data: { path: filePath, name: basename(filePath), tree } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  }

  closeProject(): void {
    this.fileService.disposeWatchers()
    if (this.activeProjectRoot) {
      this.pathValidator.revokeRoot(this.activeProjectRoot)
      this.activeProjectRoot = null
    }
  }
}
