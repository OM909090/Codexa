import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitService } from '../main/services/GitService'
import { AgentWorkspaceManager } from '../main/services/AgentWorkspaceManager'
import { IntegrationPipeline, parseDiffFiles } from '../main/services/IntegrationPipeline'

/**
 * INTEGRATION PIPELINE
 *
 * The contract these tests pin down:
 *   1. The review reports the REAL change set (from Git), not a summary.
 *   2. The per-file +N/-M counts come from the DIFF, not from file sizes.
 *   3. A file outside the task's declared scope is flagged as unexpected.
 *   4. Two tasks claiming the same path are flagged as a semantic conflict.
 *   5. A failed validation BLOCKS the promotion and the candidate is preserved.
 *   6. A failed promotion preserves the candidate branch.
 *   7. A successful promotion is reported with the target and the commit.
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

describe('integration pipeline', () => {
  let repo: string
  let pool: string
  let gitService: GitService
  let manager: AgentWorkspaceManager

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'cdx-int-repo-'))
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'initial'], repo)

    pool = mkdtempSync(join(tmpdir(), 'cdx-int-pool-'))
    gitService = new GitService()
    manager = new AgentWorkspaceManager(gitService, null, undefined, pool)
  })

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(pool, { recursive: true, force: true })
  })

  it('counts the added and removed lines FROM THE DIFF', () => {
    const diff = [
      'diff --git a/a.txt b/a.txt',
      'index 1234567..89abcde 100644',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,3 +1,4 @@',
      ' one',
      '-two',
      '+TWO',
      '+two-and-a-half',
      ' three'
    ].join('\n')
    const files = parseDiffFiles(diff)
    expect(files).toHaveLength(1)
    expect(files[0]!.path).toBe('a.txt')
    expect(files[0]!.added).toBe(2)
    expect(files[0]!.removed).toBe(1)
  })

  it('reports a BINARY file as binary rather than miscounting it', () => {
    const diff = [
      'diff --git a/logo.png b/logo.png',
      'index 111..222 100644',
      'Binary files a/logo.png and b/logo.png differ'
    ].join('\n')
    const files = parseDiffFiles(diff)
    expect(files).toHaveLength(1)
    expect(files[0]!.binary).toBe(true)
    expect(files[0]!.added).toBe(0)
    expect(files[0]!.removed).toBe(0)
  })

  it('reviews the REAL change set of a completed task', async () => {
    const rec = await manager.allocate({ taskId: 'review-task', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'a.txt'), 'one\nTWO\nthree\nfour\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'edit a.txt'], rec.worktreePath)

    const pipeline = new IntegrationPipeline({ git: gitService, workspaces: manager })
    const review = await pipeline.review('review-task')

    expect(review.stage).toBe('review')
    expect(review.files).toHaveLength(1)
    expect(review.files[0]!.path).toBe('a.txt')
    expect(review.totalAdded).toBe(2)
    expect(review.totalRemoved).toBe(1)
    expect(review.mergeable).toBe(true)
  })

  it('flags a file OUTSIDE the task declared scope as unexpected', async () => {
    const rec = await manager.allocate({
      taskId: 'scope-task',
      repositoryRoot: repo,
      allowedPaths: ['a.txt']
    })
    writeFileSync(join(rec.worktreePath, 'a.txt'), 'one\nTWO\nthree\n')
    writeFileSync(join(rec.worktreePath, 'sneaky.txt'), 'not declared\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'touch a.txt and add sneaky.txt'], rec.worktreePath)

    const pipeline = new IntegrationPipeline({ git: gitService, workspaces: manager })
    const review = await pipeline.review('scope-task')
    expect(review.stage).toBe('blocked')
    expect(review.unexpectedFiles).toContain('sneaky.txt')
  })

  it('flags a SEMANTIC conflict when two tasks claim the same path', async () => {
    const a = await manager.allocate({
      taskId: 'shared-a',
      repositoryRoot: repo,
      allowedPaths: ['shared/thing.ts']
    })
    const b = await manager.allocate({
      taskId: 'shared-b',
      repositoryRoot: repo,
      allowedPaths: ['shared/thing.ts']
    })
    writeFileSync(join(a.worktreePath, 'a.txt'), 'one\nTWO\nthree\n')
    git(['add', '.'], a.worktreePath)
    git(['commit', '-q', '-m', 'A edits'], a.worktreePath)
    writeFileSync(join(b.worktreePath, 'a.txt'), 'one\nTWO\nthree\n')
    git(['add', '.'], b.worktreePath)
    git(['commit', '-q', '-m', 'B edits'], b.worktreePath)

    const pipeline = new IntegrationPipeline({ git: gitService, workspaces: manager })
    const review = await pipeline.review('shared-a')
    expect(review.stage).toBe('conflict')
    expect(review.conflicts.some((c) => c.kind === 'overlapping_scope')).toBe(true)
  })

  it('BLOCKS the promotion when a validation check FAILS, preserving the candidate', async () => {
    const rec = await manager.allocate({ taskId: 'check-fail-task', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'a.txt'), 'one\nTWO\nthree\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'edit'], rec.worktreePath)

    const promoteCalls: string[] = []
    const pipeline = new IntegrationPipeline({
      git: gitService,
      workspaces: manager,
      validationCommands: () => [{ argv: ['false'], cwd: repo, label: 'unit tests' }],
      runCommand: async () => ({ ok: false, output: '3 tests failed' }),
      createCandidate: async (task) => ({ branch: `${task.branchName}-candidate`, worktreePath: task.worktreePath }),
      promote: async (opts) => {
        promoteCalls.push(opts.candidateBranch)
        return { ok: true }
      },
      defaultTarget: 'main'
    })

    const result = await pipeline.promote('check-fail-task')
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/validation failed/i)
    expect(result.preservedCandidate).toContain('candidate')
    expect(promoteCalls).toHaveLength(0)
  })

  it('preserves the candidate when the PROMOTION itself fails', async () => {
    const rec = await manager.allocate({ taskId: 'promote-fail-task', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'a.txt'), 'one\nTWO\nthree\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'edit'], rec.worktreePath)

    const pipeline = new IntegrationPipeline({
      git: gitService,
      workspaces: manager,
      createCandidate: async (task) => ({ branch: `${task.branchName}-candidate`, worktreePath: task.worktreePath }),
      promote: async () => ({ ok: false, reason: 'the target branch is checked out elsewhere' }),
      defaultTarget: 'main'
    })

    const result = await pipeline.promote('promote-fail-task')
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/checked out elsewhere/)
    expect(result.preservedCandidate).toContain('candidate')
    expect(existsSync(rec.worktreePath)).toBe(true)
  })

  it('promotes a clean, validated change and reports the commit', async () => {
    const rec = await manager.allocate({ taskId: 'promote-ok-task', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'a.txt'), 'one\nTWO\nthree\n')
    git(['add', '.'], rec.worktreePath)
    git(['commit', '-q', '-m', 'edit'], rec.worktreePath)

    const pipeline = new IntegrationPipeline({
      git: gitService,
      workspaces: manager,
      validationCommands: () => [{ argv: ['true'], cwd: repo, label: 'unit tests' }],
      runCommand: async () => ({ ok: true, output: 'all good' }),
      createCandidate: async (task) => ({ branch: `${task.branchName}-candidate`, worktreePath: task.worktreePath }),
      promote: async () => ({ ok: true, commit: 'deadbeef' }),
      defaultTarget: 'main'
    })

    const result = await pipeline.promote('promote-ok-task')
    expect(result.ok).toBe(true)
    expect(result.target).toBe('main')
    expect(result.commit).toBe('deadbeef')
  })

  it('refuses to promote a task that produced NO changes', async () => {
    await manager.allocate({ taskId: 'empty-task', repositoryRoot: repo })
    const pipeline = new IntegrationPipeline({ git: gitService, workspaces: manager })
    const review = await pipeline.review('empty-task')
    expect(review.stage).toBe('failed')
    expect(review.message).toMatch(/no changes/i)
  })
})
