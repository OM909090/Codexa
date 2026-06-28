import { safePath } from '@shared/path-secure'
import { realpathSync } from 'node:fs'
import { isUnderProtectedPath } from '@shared/path-utils'

export class PathValidator {
  private readonly grantedRoots = new Set<string>()

  grantRoot(p: string): void { this.grantedRoots.add(p) }
  revokeRoot(p: string): void { this.grantedRoots.delete(p) }
  isGranted(p: string): boolean {
    for (const root of this.grantedRoots) {
      if (p === root || p.startsWith(root + '/')) return true
    }
    return false
  }

  resolve(projectRoot: string, p: string): string | null {
    return safePath(projectRoot, p, this.grantedRoots)
  }

  /**
   * Verify a resolved path isn't a symlink to a protected path.
   * Returns the real path or null on failure.
   */
  verifyRealPath(filePath: string): string | null {
    try {
      const realPath = realpathSync(filePath)
      if (isUnderProtectedPath(realPath)) return null
      return realPath
    } catch {
      return null
    }
  }
}
