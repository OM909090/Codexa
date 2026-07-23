import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import { workspaceRootDirs, resolveWorkspaceRoot } from '../main/agent/tools/workspaceRoots'
import { WORKSPACE_IDS } from '@shared/types'

/**
 * Coverage for per-workspace data-root resolution: each workspace gets its own
 * folder so agents never collide, EXCEPT the code workspace, which follows an
 * explicitly-opened project. Pure functions — no filesystem needed.
 */
describe('workspaceRootDirs', () => {
  it('returns a distinct dir per workspace under ~/.codexa/workspaces (never ~/.config/codexa)', () => {
    const dirs = workspaceRootDirs('/home/u')
    for (const w of WORKSPACE_IDS) {
      expect(dirs[w]).toBe(join('/home/u', '.codexa', 'workspaces', w))
      // Must NOT be under the PathValidator-blocked config dir.
      expect(dirs[w]).not.toContain(join('.config', 'codexa'))
    }
    // All distinct.
    expect(new Set(Object.values(dirs)).size).toBe(WORKSPACE_IDS.length)
  })
})

describe('resolveWorkspaceRoot', () => {
  const home = '/home/u'
  const dirs = workspaceRootDirs(home)
  const project = '/home/u/projects/app'

  it('non-code workspaces always use their own folder (even with a project open)', () => {
    for (const w of ['assistant', 'telegram', 'whatsapp'] as const) {
      expect(resolveWorkspaceRoot(w, project, home, dirs)).toBe(dirs[w])
      expect(resolveWorkspaceRoot(w, home, home, dirs)).toBe(dirs[w])
    }
  })

  it('code uses the opened project when one is loaded, else its own folder', () => {
    expect(resolveWorkspaceRoot('code', project, home, dirs)).toBe(project) // project open
    expect(resolveWorkspaceRoot('code', home, home, dirs)).toBe(dirs.code) // no project → own folder
  })

  it('an unscoped call follows the project when open, else the assistant folder', () => {
    expect(resolveWorkspaceRoot(undefined, project, home, dirs)).toBe(project)
    expect(resolveWorkspaceRoot(undefined, home, home, dirs)).toBe(dirs.assistant)
  })
})
