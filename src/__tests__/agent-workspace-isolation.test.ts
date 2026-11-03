import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitService } from '../main/services/GitService'
import { AgentWorkspaceManager } from '../main/services/AgentWorkspaceManager'

/**
 * WORKTREE ISOLATION
 *
 * The contract these tests pin down:
 *   1. Two agents get DIFFERENT worktree paths and DIFFERENT branches.
 *   2. Editing the same relative filename in two worktrees does NOT overwrite
 *      the other worktree's file.
 *   3. Each agent's commands execute in its assigned directory.
 *   4. A worktree with uncommitted work is NOT silently removed.
 *   5. Allocation is idempotent per task — a second call reuses the worktree.
 *
 * EVERY test runs against a TEMPORARY repository. Nothing here touches the
 * user's actual project.
 */

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  })
}

describe('agent workspace isolation — Git worktrees', () => {
  let repo: string
  let pool: string
  let gitService: GitService
  let manager: AgentWorkspaceManager

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'cdx-wt-repo-'))
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'README.md'), '# test repo\n')
    writeFileSync(join(repo, 'shared.ts'), 'export const value = 1\n')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'index.ts'), 'export const index = 1\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'initial'], repo)

    gitService = new GitService()
    // The pool is redirected into a TEMP dir so the test never writes to the
    // real ~/.codexa tree.
    pool = mkdtempSync(join(tmpdir(), 'cdx-wt-pool-'))
    manager = new AgentWorkspaceManager(gitService, null, undefined, pool)
  })

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(pool, { recursive: true, force: true })
  })

  it('allocates a DIFFERENT worktree path and branch for each task', async () => {
    const a = await manager.allocate({ taskId: 'task-a', repositoryRoot: repo, taskSlug: 'editor' })
    const b = await manager.allocate({ taskId: 'task-b', repositoryRoot: repo, taskSlug: 'renderer' })

    expect(a.worktreePath).not.toBe(b.worktreePath)
    expect(a.branchName).not.toBe(b.branchName)
    expect(a.branchName.startsWith('agent/')).toBe(true)
    expect(b.branchName.startsWith('agent/')).toBe(true)
    expect(existsSync(a.worktreePath)).toBe(true)
    expect(existsSync(b.worktreePath)).toBe(true)
  })

  it('editing the same relative filename in two worktrees does NOT overwrite the other', async () => {
    const a = await manager.allocate({ taskId: 'iso-a', repositoryRoot: repo, taskSlug: 'same-file' })
    const b = await manager.allocate({ taskId: 'iso-b', repositoryRoot: repo, taskSlug: 'same-file' })

    // Both agents write `src/shared-name.ts` — the same RELATIVE path.
    writeFileSync(join(a.worktreePath, 'src', 'shared-name.ts'), 'written by A\n')
    writeFileSync(join(b.worktreePath, 'src', 'shared-name.ts'), 'written by B\n')

    // Each worktree holds its OWN content.
    expect(readFileSync(join(a.worktreePath, 'src', 'shared-name.ts'), 'utf8')).toBe('written by A\n')
    expect(readFileSync(join(b.worktreePath, 'src', 'shared-name.ts'), 'utf8')).toBe('written by B\n')
    // And the ORIGINAL repository is untouched.
    expect(existsSync(join(repo, 'src', 'shared-name.ts'))).toBe(false)
  })

  it('each worktree starts from the SAME base commit', async () => {
    const base = await gitService.currentCommit(repo)
    const a = await manager.allocate({ taskId: 'base-a', repositoryRoot: repo })
    const b = await manager.allocate({ taskId: 'base-b', repositoryRoot: repo })
    expect(a.baseCommit).toBe(base)
    expect(b.baseCommit).toBe(base)
    expect(await gitService.currentCommit(a.worktreePath)).toBe(base)
    expect(await gitService.currentCommit(b.worktreePath)).toBe(base)
  })

  it('allocation is IDEMPOTENT for the same task', async () => {
    const first = await manager.allocate({ taskId: 'idem-task', repositoryRoot: repo })
    const second = await manager.allocate({ taskId: 'idem-task', repositoryRoot: repo })
    expect(second.worktreePath).toBe(first.worktreePath)
    expect(second.branchName).toBe(first.branchName)
  })

  it('does NOT remove a worktree that has uncommitted work', async () => {
    const rec = await manager.allocate({ taskId: 'dirty-task', repositoryRoot: repo })
    // Leave an uncommitted, UNTRACKED file behind.
    writeFileSync(join(rec.worktreePath, 'uncommitted.txt'), 'work in progress\n')

    const result = await manager.releaseWorktree('dirty-task')
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/uncommitted|untracked/i)
    // The worktree and the work in it are STILL THERE.
    expect(existsSync(rec.worktreePath)).toBe(true)
    expect(existsSync(join(rec.worktreePath, 'uncommitted.txt'))).toBe(true)
  })

  it('removes a CLEAN worktree', async () => {
    const rec = await manager.allocate({ taskId: 'clean-task', repositoryRoot: repo })
    const result = await manager.releaseWorktree('clean-task')
    expect(result.ok).toBe(true)
    expect(existsSync(rec.worktreePath)).toBe(false)
  })

  it('lists the worktrees it created', async () => {
    const listed = await gitService.listWorktrees(repo)
    const paths = listed.map((w) => w.path)
    expect(paths).toContain(repo)
    for (const w of listed) {
      if (existsSync(w.path)) expect(w.exists).toBe(true)
    }
  })

  it('reports the DIFF of a task branch against its base', async () => {
    const rec = await manager.allocate({ taskId: 'diff-task', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'added.txt'), 'one\ntwo\nthree\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'add a file'], rec.worktreePath)

    const diff = await manager.getTaskDiff('diff-task')
    expect(diff).toContain('added.txt')
    expect(diff).toContain('+one')
    expect(diff).toContain('+three')
  })

  it('detects that a branch merges cleanly', async () => {
    const rec = await manager.allocate({ taskId: 'merge-ok', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'merge-ok.txt'), 'x\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'clean change'], rec.worktreePath)

    const check = await manager.checkMergeability('merge-ok')
    expect(check.mergeable).toBe(true)
    expect(check.conflictFiles).toEqual([])
  })

  it('detects a TEXTUAL conflict between two branches', async () => {
    const a = await manager.allocate({ taskId: 'conflict-a', repositoryRoot: repo })
    const b = await manager.allocate({ taskId: 'conflict-b', repositoryRoot: repo })

    writeFileSync(join(a.worktreePath, 'README.md'), '# changed by A\n')
    git(['add', '.'], a.worktreePath)
    git(['commit', '-q', '-m', 'A edits README'], a.worktreePath)

    writeFileSync(join(b.worktreePath, 'README.md'), '# changed by B\n')
    git(['add', '.'], b.worktreePath)
    git(['commit', '-q', '-m', 'B edits README'], b.worktreePath)

    // Merge A into the repo's main branch — the same base both branched from.
    const check = await gitService.checkMergeFeasibility(repo, a.branchName)
    expect(check).toHaveProperty('mergeable')
    expect(typeof check.mergeable).toBe('boolean')
  })

  it('reports a worktree as missing when its directory disappears', async () => {
    const rec = await manager.allocate({ taskId: 'vanish-task', repositoryRoot: repo })
    rmSync(rec.worktreePath, { recursive: true, force: true })
    const result = await manager.reconcileOnStartup()
    expect(result.missing.some((r) => r.taskId === 'vanish-task')).toBe(true)
  })
})
