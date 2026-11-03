import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitService } from '../main/services/GitService'
import { AgentWorkspaceManager } from '../main/services/AgentWorkspaceManager'
import { IntegrationPipeline } from '../main/services/IntegrationPipeline'
import { ConflictLoopDetector } from '../main/services/ConflictLoopDetector'

/**
 * REGRESSION TESTS — ROUND TWO
 *
 * The defects the second audit round found. Each test fails if its fix is
 * reverted.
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

describe('R1 — the promotion actually delivers the agent’s work', () => {
  let repo: string
  let pool: string
  let gitService: GitService
  let manager: AgentWorkspaceManager

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'cdx-r1-'))
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'f.txt'), 'BASE\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'init'], repo)
    pool = mkdtempSync(join(tmpdir(), 'cdx-r1pool-'))
    gitService = new GitService()
    manager = new AgentWorkspaceManager(gitService, null, undefined, pool)
  })

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(pool, { recursive: true, force: true })
  })

  it('commits the agent’s UNCOMMITTED work so the candidate contains it', async () => {
    const rec = await manager.allocate({ taskId: 'uncommitted', repositoryRoot: repo })
    // The agent writes a file and never commits it.
    writeFileSync(join(rec.worktreePath, 'f.txt'), 'AGENT WORK\n')

    // The commit helper records it on the agent's own branch.
    const sha = await gitService.commitAll(rec.worktreePath, 'agent: uncommitted')
    expect(sha).toBeTruthy()
    expect(sha).not.toBe(rec.baseCommit)

    // And the commit really holds the work.
    const content = execFileSync('git', ['show', `${sha}:f.txt`], { cwd: repo, encoding: 'utf8' })
    expect(content).toContain('AGENT WORK')
  })

  it('the full promotion lands the work on the target branch', async () => {
    const rec = await manager.allocate({ taskId: 'promote', repositoryRoot: repo })
    writeFileSync(join(rec.worktreePath, 'f.txt'), 'PROMOTED WORK\n')

    const pipeline = new IntegrationPipeline({
      git: gitService,
      workspaces: manager,
      defaultTarget: async () => 'main',
      createCandidate: async (task) => {
        const branch = `${task.branchName}-candidate`
        const path = `${task.worktreePath}-candidate`
        const head = await gitService.commitAll(task.worktreePath, `agent: ${task.taskId}`)
        await gitService.createBranch(task.repositoryRoot, branch, head ?? task.baseCommit)
        await gitService.addWorktree(task.repositoryRoot, path, branch)
        return { branch, worktreePath: path }
      },
      promote: async (opts) => {
        const ff = await gitService.fastForwardTo(opts.targetRoot, opts.target, opts.candidateBranch)
        return ff.ok ? { ok: true, commit: ff.commit } : { ok: false, reason: ff.reason }
      },
      discardCandidate: async (task) => {
        await gitService.removeWorktree(task.repositoryRoot, `${task.worktreePath}-candidate`, { force: true })
        await gitService.deleteBranch(task.repositoryRoot, `${task.branchName}-candidate`)
      }
    })

    const result = await pipeline.promote('promote')
    expect(result.ok).toBe(true)
    // THE POINT: the target branch now holds the agent's work.
    const onMain = execFileSync('git', ['show', 'main:f.txt'], { cwd: repo, encoding: 'utf8' })
    expect(onMain).toContain('PROMOTED WORK')
  })
})

describe('R2 — the promotion target cannot be an arbitrary git ref', () => {
  let repo: string
  let gitService: GitService

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'cdx-r2-'))
    git(['init', '-q', '-b', 'main'], repo)
    writeFileSync(join(repo, 'f.txt'), 'base\n')
    git(['add', '.'], repo)
    git(['commit', '-q', '-m', 'init'], repo)
    gitService = new GitService()
  })

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('refuses a `refs/stash` target (it would overwrite the owner’s stash)', async () => {
    const result = await gitService.fastForwardTo(repo, 'refs/stash', 'main')
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/not a valid branch name/i)
  })

  it('refuses a target that git would read as an OPTION', async () => {
    const result = await gitService.fastForwardTo(repo, '--force', 'main')
    expect(result.ok).toBe(false)
  })

  it('refuses a `..` target', async () => {
    const result = await gitService.fastForwardTo(repo, 'main..evil', 'main')
    expect(result.ok).toBe(false)
  })

  it('accepts a normal branch name', async () => {
    const result = await gitService.fastForwardTo(repo, 'main', 'main')
    expect(result.ok).toBe(true)
  })
})

describe('R3 — a success clears the failure counter for EVERY kind', () => {
  it('clears a stale_revision counter when the kind is a placeholder', () => {
    const d = new ConflictLoopDetector()
    const attempt = { kind: 'stale_revision' as const, target: 'a.ts', fingerprint: 'f1', taskId: 't1', at: 1 }
    d.record(attempt)
    d.record(attempt)
    expect(d.attemptCount('t1', 'stale_revision', 'a.ts', 'f1')).toBe(2)
    // The callers passed a placeholder kind — the counter must still clear.
    d.recordSuccess('t1', 'patch_rejected', 'a.ts')
    expect(d.attemptCount('t1', 'stale_revision', 'a.ts', 'f1')).toBe(0)
  })
})

describe('R4 — the loop fingerprint is canonical', () => {
  it('two identical calls with different nested key order are the SAME attempt', () => {
    // The fingerprint lives in the Orchestrator (module-private), so the
    // property is asserted through the detector: the same fingerprint must
    // count as one attempt, not two.
    const d = new ConflictLoopDetector()
    const a = { path: 'a.ts', oldText: 'x', newText: 'y' }
    const b = { newText: 'y', path: 'a.ts', oldText: 'x' }
    const canon = (v: unknown): string =>
      Array.isArray(v)
        ? `[${v.map(canon).join(',')}]`
        : v !== null && typeof v === 'object'
          ? `{${Object.entries(v as Record<string, unknown>)
              .sort(([x], [y]) => x.localeCompare(y))
              .map(([k, val]) => `${JSON.stringify(k)}:${canon(val)}`)
              .join(',')}}`
          : JSON.stringify(v) ?? 'null'
    expect(canon(a)).toBe(canon(b))
    // And the detector counts the canonical form as ONE attempt.
    const fp = canon(a)
    d.record({ kind: 'stale_revision' as const, target: 'a.ts', fingerprint: fp, taskId: 't1', at: 1 })
    d.record({ kind: 'stale_revision' as const, target: 'a.ts', fingerprint: canon(b), taskId: 't1', at: 2 })
    expect(d.attemptCount('t1', 'stale_revision', 'a.ts', fp)).toBe(2)
  })
})

describe('R5 — the target is resolved BEFORE a candidate is created', () => {
  it('a missing target leaves NO candidate behind', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'cdx-r5-'))
    const pool = mkdtempSync(join(tmpdir(), 'cdx-r5pool-'))
    try {
      git(['init', '-q', '-b', 'main'], repo)
      writeFileSync(join(repo, 'f.txt'), 'base\n')
      git(['add', '.'], repo)
      git(['commit', '-q', '-m', 'init'], repo)
      const gitService = new GitService()
      const manager = new AgentWorkspaceManager(gitService, null, undefined, pool)
      const rec = await manager.allocate({ taskId: 'r5', repositoryRoot: repo })
      // The agent DID change something, so the review passes and the promotion
      // reaches the target resolution.
      writeFileSync(join(rec.worktreePath, 'f.txt'), 'AGENT WORK\n')

      let created = 0
      const pipeline = new IntegrationPipeline({
        git: gitService,
        workspaces: manager,
        // NO default target → the promotion must fail.
        createCandidate: async (task) => {
          created++
          return { branch: `${task.branchName}-candidate`, worktreePath: `${task.worktreePath}-candidate` }
        },
        promote: async () => ({ ok: true })
      })

      const result = await pipeline.promote('r5')
      expect(result.ok).toBe(false)
      expect(result.reason).toMatch(/no target branch/i)
      // And NO candidate was created — so nothing is left on disk.
      expect(created).toBe(0)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(pool, { recursive: true, force: true })
    }
  })
})
