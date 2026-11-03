import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitService } from '../main/services/GitService'
import { AgentWorkspaceManager } from '../main/services/AgentWorkspaceManager'
import { IntegrationPipeline, parseDiffFiles } from '../main/services/IntegrationPipeline'
import { ConflictLoopDetector, MAX_IDENTICAL_ATTEMPTS } from '../main/services/ConflictLoopDetector'
import { checkOwnership, matchesPattern, normalizeOwnershipPath } from '../shared/fileOwnership'
import { checkRevision, MISSING_REVISION } from '../shared/fileRevision'

/**
 * REGRESSION TESTS FOR THE AUDITED DEFECTS
 *
 * Each test here corresponds to a defect that was found by reading the code
 * AND reproduced. They are written so that reverting the fix makes them fail
 * — a test that would still pass with the bug present is worthless.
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

describe('D1 — parseDiffFiles returns EVERY file, not just the last', () => {
  it('reports all three files of a multi-file diff', () => {
    const diff = [
      'diff --git a/added.txt b/added.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/added.txt',
      '@@ -0,0 +1,2 @@',
      '+one',
      '+two',
      'diff --git a/del.txt b/del.txt',
      'deleted file mode 100644',
      '--- a/del.txt',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-gone',
      '-also gone',
      'diff --git a/mod.txt b/mod.txt',
      '--- a/mod.txt',
      '+++ b/mod.txt',
      '@@ -1,2 +1,3 @@',
      ' keep',
      '-old',
      '+new',
      '+extra'
    ].join('\n')

    const files = parseDiffFiles(diff)
    // THREE files, not one.
    expect(files.map((f) => f.path).sort()).toEqual(['added.txt', 'del.txt', 'mod.txt'])
    const added = files.find((f) => f.path === 'added.txt')!
    expect(added.status).toBe('added')
    expect(added.added).toBe(2)
    const del = files.find((f) => f.path === 'del.txt')!
    expect(del.status).toBe('deleted')
    expect(del.removed).toBe(2)
    const mod = files.find((f) => f.path === 'mod.txt')!
    expect(mod.added).toBe(2)
    expect(mod.removed).toBe(1)
  })

  it('a pure DELETION is not reported as "no changes"', () => {
    const diff = [
      'diff --git a/del.txt b/del.txt',
      'deleted file mode 100644',
      '--- a/del.txt',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-gone'
    ].join('\n')
    const files = parseDiffFiles(diff)
    expect(files).toHaveLength(1)
    expect(files[0]!.path).toBe('del.txt')
    expect(files[0]!.status).toBe('deleted')
  })
})

describe('D2/D3 — the merge check reports the real conflicts', () => {
  let repo: string
  let gitService: GitService

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'cdx-mt-'))
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'init'], repo)
    git(['checkout', '-qb', 'feature'], repo)
    writeFileSync(join(repo, 'a.txt'), 'two\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'feature'], repo)
    git(['checkout', '-q', 'main'], repo)
    writeFileSync(join(repo, 'a.txt'), 'three\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'main change'], repo)
    gitService = new GitService()
  })

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('names the CONFLICTING file (the list was always empty)', async () => {
    const result = await gitService.checkMergeFeasibility(repo, 'feature', 'main')
    expect(result.mergeable).toBe(false)
    expect(result.conflictFiles).toContain('a.txt')
  })

  it('reports a CLEAN merge as mergeable', async () => {
    git(['checkout', '-qb', 'clean-branch'], repo)
    writeFileSync(join(repo, 'b.txt'), 'new\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'add b'], repo)
    git(['checkout', '-q', 'main'], repo)
    const result = await gitService.checkMergeFeasibility(repo, 'clean-branch', 'main')
    expect(result.mergeable).toBe(true)
    expect(result.conflictFiles).toEqual([])
  })

  it('does NOT report a non-conflict failure as a conflict', async () => {
    const result = await gitService.checkMergeFeasibility(repo, 'no-such-branch', 'main')
    expect(result.mergeable).toBe(false)
    expect(result.conflictFiles).toEqual([])
    expect(result.reason).toBeTruthy()
  })
})

describe('D4 — the diff includes UNCOMMITTED work, and the candidate is at the LIVE head', () => {
  let repo: string
  let pool: string
  let gitService: GitService
  let manager: AgentWorkspaceManager

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'cdx-d4-'))
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'f.txt'), 'base\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'init'], repo)
    pool = mkdtempSync(join(tmpdir(), 'cdx-d4pool-'))
    gitService = new GitService()
    manager = new AgentWorkspaceManager(gitService, null, undefined, pool)
  })

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(pool, { recursive: true, force: true })
  })

  it('sees a change the agent made but did NOT commit', async () => {
    const rec = await manager.allocate({ taskId: 'uncommitted', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'f.txt'), 'base\nagent work\n')
    // The two-dot commit range saw NOTHING (that was the bug: the review
    // compared COMMITS, so an uncommitted edit was invisible).
    const twoDot = execFileSync('git', ['diff', `${rec.baseCommit}..${rec.branchName}`], {
      cwd: rec.repositoryRoot,
      encoding: 'utf8'
    })
    expect(twoDot).toBe('')
    // The working-tree diff sees it.
    const diff = await manager.getTaskDiff('uncommitted')
    expect(diff).toContain('agent work')
  })

  it('sees a file the agent CREATED and never added', async () => {
    const rec = await manager.allocate({ taskId: 'untracked', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'brand-new.txt'), 'fresh\n')
    const diff = await manager.getTaskDiff('untracked')
    expect(diff).toContain('brand-new.txt')
    expect(diff).toContain('+fresh')
  })

  it('the candidate is created at the LIVE head, not the cached one', async () => {
    const rec = await manager.allocate({ taskId: 'livehead', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'f.txt'), 'committed work\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'agent work'], rec.worktreePath)
    // The cached head is still the base (nothing refreshed it).
    expect(rec.headCommit).toBe(rec.baseCommit)
    // The LIVE head is the agent's commit.
    const live = await manager.refreshHead(rec)
    expect(live).not.toBe(rec.baseCommit)
  })
})

describe('D5 — a promotion advances the REQUESTED branch, not the checked-out one', () => {
  let repo: string
  let pool: string
  let gitService: GitService
  let manager: AgentWorkspaceManager

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'cdx-d5-'))
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'f.txt'), 'base\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'init'], repo)
    git(['checkout', '-qb', 'feature'], repo)
    pool = mkdtempSync(join(tmpdir(), 'cdx-d5pool-'))
    gitService = new GitService()
    manager = new AgentWorkspaceManager(gitService, null, undefined, pool)
  })

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(pool, { recursive: true, force: true })
  })

  it('advances the target the owner NAMED', async () => {
    const rec = await manager.allocate({ taskId: 'targeted', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'f.txt'), 'agent work\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'agent work'], rec.worktreePath)
    const live = await manager.refreshHead(rec)
    const candidateBranch = `${rec.branchName}-candidate`
    await gitService.createBranch(repo, candidateBranch, live)

    // The owner asks to promote into `main` while `feature` is checked out.
    const result = await gitService.fastForwardTo(repo, 'main', candidateBranch)
    expect(result.ok).toBe(true)

    const mainContent = execFileSync('git', ['show', 'main:f.txt'], { cwd: repo, encoding: 'utf8' })
    expect(mainContent).toContain('agent work')
    const featureContent = execFileSync('git', ['show', 'feature:f.txt'], { cwd: repo, encoding: 'utf8' })
    expect(featureContent).not.toContain('agent work')
  })

  it('refuses a fast-forward when the target has DIVERGED', async () => {
    const rec = await manager.allocate({ taskId: 'diverged', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'f.txt'), 'agent work\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'agent work'], rec.worktreePath)
    git(['checkout', '-q', 'main'], repo)
    writeFileSync(join(repo, 'other.txt'), 'someone else\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'unrelated'], repo)
    git(['checkout', '-q', 'feature'], repo)

    const result = await gitService.fastForwardTo(repo, 'main', rec.branchName)
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/moved since|fast-forward/i)
  })
})

describe('D6 — the validation checks run in the CANDIDATE', () => {
  it('uses the candidate path for the command cwd, not the owner root', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'cdx-d6-'))
    const pool = mkdtempSync(join(tmpdir(), 'cdx-d6pool-'))
    try {
      git(['init', '-q', '-b', 'main'], repo)
      writeFileSync(join(repo, 'a.txt'), 'x\n')
      git(['add', '.'], repo)
      git(['commit', '-q', '-m', 'init'], repo)
      const gitService = new GitService()
      const manager = new AgentWorkspaceManager(gitService, null, undefined, pool)
      const rec = await manager.allocate({ taskId: 'checks', repositoryRoot: repo })

      const seenCwds: string[] = []
      const pipeline = new IntegrationPipeline({
        git: gitService,
        workspaces: manager,
        validationCommands: (root) => [{ argv: ['true'], cwd: root, label: 'test' }],
        runCommand: async (cmd) => {
          seenCwds.push(cmd.cwd)
          return { ok: true, output: '' }
        }
      })

      await pipeline.runChecks('checks', `${rec.worktreePath}-candidate`)
      expect(seenCwds[0]).toBe(`${rec.worktreePath}-candidate`)
      expect(seenCwds[0]).not.toBe(rec.repositoryRoot)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(pool, { recursive: true, force: true })
    }
  })
})

describe('D8 — the review and the tool layer agree on what a scope covers', () => {
  it('treats `src/*` as covering a nested file (the tool layer does)', () => {
    const toolAllows = checkOwnership(
      { taskId: 't', allowedPaths: ['src/*'], restrictedPaths: [], allowSharedInterfaceChanges: false },
      'src/deep/x.ts'
    )
    expect(toolAllows.allowed).toBe(true)
    expect(matchesPattern('src/*', normalizeOwnershipPath('src/deep/x.ts'))).toBe(true)
  })

  it('treats `**` as unrestricted (the tool layer does)', () => {
    const toolAllows = checkOwnership(
      { taskId: 't', allowedPaths: ['**'], restrictedPaths: [], allowSharedInterfaceChanges: false },
      'anything/at/all.ts'
    )
    expect(toolAllows.allowed).toBe(true)
    expect(matchesPattern('**', normalizeOwnershipPath('anything/at/all.ts'))).toBe(true)
  })
})

describe('D9/D10 — a scope cannot be escaped with `..`', () => {
  it('collapses `..` so a restricted directory stays restricted', () => {
    expect(normalizeOwnershipPath('src/other/../core/secret.ts')).toBe('src/core/secret.ts')
    const res = checkOwnership(
      { taskId: 't', allowedPaths: ['src'], restrictedPaths: ['src/core'], allowSharedInterfaceChanges: false },
      'src/other/../core/secret.ts'
    )
    expect(res.allowed).toBe(false)
    expect(res.reason).toBe('restricted')
  })

  it('a path that climbs above the root never matches an in-scope pattern', () => {
    expect(normalizeOwnershipPath('../../etc/passwd')).toBe('../../etc/passwd')
    const res = checkOwnership(
      { taskId: 't', allowedPaths: ['src'], restrictedPaths: [], allowSharedInterfaceChanges: false },
      '../../etc/passwd'
    )
    expect(res.allowed).toBe(false)
  })
})

describe('D11 — the loop guard is not defeated by its own eviction', () => {
  it('still fires when the map is flooded with other keys', () => {
    const d = new ConflictLoopDetector()
    const hot = { kind: 'stale_revision' as const, target: 'hot.ts', fingerprint: 'hot', taskId: 't1', at: 1 }
    d.record(hot)
    d.record(hot)
    for (let i = 0; i < 600; i++) {
      d.record({ kind: 'patch_rejected' as const, target: `f${i}.ts`, fingerprint: `f${i}`, taskId: 't1', at: i })
    }
    const verdict = d.record(hot)
    expect(verdict.blocked).toBe(true)
    expect(verdict.attempts).toBe(MAX_IDENTICAL_ATTEMPTS)
  })

  it('the peer-revert map is bounded', () => {
    const d = new ConflictLoopDetector()
    for (let i = 0; i < 2000; i++) {
      d.recordChange('t1', `file-${i}.ts`, `fp-${i}`)
    }
    d.recordChange('t2', 'shared.ts', 'v1')
    const verdict = d.recordChange('t3', 'shared.ts', 'v1')
    expect(verdict.message).toMatch(/revert/i)
  })
})

describe('D12 — the revision sentinel is distinguishable from "unset"', () => {
  it('a write that expected a MISSING file detects that it was created', () => {
    const actual = 'a1b2c3d4e5f60718'
    const res = checkRevision(MISSING_REVISION, actual, false)
    expect(res.ok).toBe(false)
    expect(res.expected).toBe(MISSING_REVISION)
  })

  it('an UNSET expectation still passes (the first-write case)', () => {
    expect(checkRevision(undefined, 'anything').ok).toBe(true)
    expect(checkRevision(null, 'anything').ok).toBe(true)
    expect(checkRevision('', 'anything').ok).toBe(true)
  })
})
