import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorkspaceGitService } from '../main/services/WorkspaceGitService'
const execFileAsync = promisify(execFile)
/**
 * Integration tests for the Source Control backend — run against a REAL git
 * repository in a temp dir, exercising the exact argument arrays the IPC
 * handlers call. No mocks of git itself.
 */
describe('WorkspaceGitService — Source Control backend', () => {
  let dir: string
  const svc = new WorkspaceGitService()
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-git-'))
    await execFileAsync('git', ['init', '-b', 'main', '.'], { cwd: dir })
    await execFileAsync('git', ['config', 'user.email', 'a@b.c'], { cwd: dir })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    await fs.writeFile(path.join(dir, 'README.md'), '# test\n')
    await execFileAsync('git', ['add', 'README.md'], { cwd: dir })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir })
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })
  it('status reports untracked, modified and staged files distinctly', async () => {
    await fs.writeFile(path.join(dir, 'new.txt'), 'new\n')
    await fs.writeFile(path.join(dir, 'README.md'), '# changed\n')
    let status = await svc.status(dir)
    const untracked = status.find((s) => s.path === 'new.txt')
    const modified = status.find((s) => s.path === 'README.md')
    expect(untracked?.status).toBe('untracked')
    expect(modified?.status).toBe('modified')
    expect(modified?.staged).toBe(false)
    await svc.setStaged(dir, 'README.md', true)
    status = await svc.status(dir)
    expect(status.find((s) => s.path === 'README.md' && s.staged)).toBeDefined()
    expect(status.find((s) => s.path === 'README.md' && !s.staged)).toBeUndefined()
  })
  it('commit writes a commit and returns the sha', async () => {
    await fs.writeFile(path.join(dir, 'b.txt'), 'b\n')
    await svc.setStaged(dir, 'b.txt', true)
    const res = await svc.commit(dir, 'add b')
    expect(res.ok).toBe(true)
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/)
    const { stdout } = await execFileAsync('git', ['log', '-1', '--format=%s'], { cwd: dir })
    expect(stdout.trim()).toBe('add b')
  })
  it('commit with nothing staged fails cleanly', async () => {
    const res = await svc.commit(dir, 'nothing')
    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/Nothing staged/i)
  })
  it('createBranch + checkout switches HEAD', async () => {
    const create = await svc.createBranch(dir, 'feature/x')
    expect(create.ok).toBe(true)
    const sw = await svc.checkout(dir, 'feature/x')
    expect(sw.ok).toBe(true)
    const branches = await svc.branches(dir)
    const current = branches.local.find((b) => b.current)
    expect(current?.name).toBe('feature/x')
  })
  it('renameBranch renames the current branch', async () => {
    const res = await svc.renameBranch(dir, 'main', 'main2')
    expect(res.ok).toBe(true)
    const branches = await svc.branches(dir)
    expect(branches.local.some((b) => b.name === 'main2' && b.current)).toBe(true)
  })
  it('deleteBranch refuses to delete the checked-out branch', async () => {
    const res = await svc.deleteBranch(dir, 'main')
    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/branch you are on/i)
  })
  it('deleteBranch deletes a merged feature branch', async () => {
    await svc.createBranch(dir, 'feature/y')
    await svc.checkout(dir, 'feature/y')
    await fs.writeFile(path.join(dir, 'y.txt'), 'y\n')
    await svc.setStaged(dir, 'y.txt', true)
    await svc.commit(dir, 'y')
    await svc.checkout(dir, 'main')
    // Merge it back so -d accepts it (git only deletes merged branches with -d).
    await execFileAsync('git', ['merge', '--no-edit', 'feature/y'], { cwd: dir })
    const res = await svc.deleteBranch(dir, 'feature/y')
    expect(res.ok).toBe(true)
    const branches = await svc.branches(dir)
    expect(branches.local.some((b) => b.name === 'feature/y')).toBe(false)
  })
  it('deleteBranch refuses to delete an unmerged branch without force', async () => {
    await svc.createBranch(dir, 'feature/z')
    await svc.checkout(dir, 'feature/z')
    await fs.writeFile(path.join(dir, 'z.txt'), 'z\n')
    await svc.setStaged(dir, 'z.txt', true)
    await svc.commit(dir, 'z')
    await svc.checkout(dir, 'main')
    const res = await svc.deleteBranch(dir, 'feature/z')
    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/not fully merged/i)
  })
  it('branchCompare reports ahead/behind vs a base ref', async () => {
    // Create divergence: one commit on main, branch off, one commit there.
    await fs.writeFile(path.join(dir, 'a.txt'), 'a\n')
    await svc.setStaged(dir, 'a.txt', true)
    await svc.commit(dir, 'a on main')
    await svc.createBranch(dir, 'topic')
    await svc.checkout(dir, 'topic')
    await fs.writeFile(path.join(dir, 'b.txt'), 'b\n')
    await svc.setStaged(dir, 'b.txt', true)
    await svc.commit(dir, 'b on topic')
    const cmp = await svc.branchCompare(dir, 'main')
    expect(cmp.ahead).toBe(1)
    expect(cmp.behind).toBe(0)
  })
  it('log returns first-parent commits with subjects', async () => {
    await fs.writeFile(path.join(dir, 'x.txt'), 'x\n')
    await svc.setStaged(dir, 'x.txt', true)
    await svc.commit(dir, 'second commit')
    const entries = await svc.log(dir, 10)
    expect(entries.length).toBeGreaterThanOrEqual(2)
    expect(entries.map((e) => e.subject)).toContain('second commit')
    expect(entries[0]?.sha).toMatch(/^[0-9a-f]{40}$/)
  })
  it('log carries refs (HEAD -> branch, tag) and per-commit stats', async () => {
    await fs.writeFile(path.join(dir, 'y.txt'), 'y\n')
    await svc.setStaged(dir, 'y.txt', true)
    await svc.commit(dir, 'commit with refs')
    await execFileAsync('git', ['tag', 'v0.1'], { cwd: dir })
    const entries = await svc.log(dir, 10)
    const y = entries.find((e) => e.subject === 'commit with refs')!
    expect(y.refs.some((r) => r.startsWith('HEAD -> '))).toBe(true)
    expect(y.refs).toContain('tag: v0.1')
    expect(y.filesChanged).toBeGreaterThanOrEqual(1)
    expect(y.added).toBeGreaterThanOrEqual(1)
  })
  it('commitStat returns per-file numstat for a non-merge commit', async () => {
    await fs.writeFile(path.join(dir, 'z.txt'), 'one\ntwo\nthree\n')
    await svc.setStaged(dir, 'z.txt', true)
    const c = await svc.commit(dir, 'stat commit')
    expect(c.ok).toBe(true)
    const stat = await svc.commitStat(dir, c.commit ?? '')
    expect(stat.files.some((f) => f.path === 'z.txt')).toBe(true)
    expect(stat.files.find((f) => f.path === 'z.txt')?.added).toBe(3)
    expect(stat.added).toBeGreaterThanOrEqual(3)
  })
  it('setStaged unstages a staged file', async () => {
    await fs.writeFile(path.join(dir, 'u.txt'), 'u\n')
    await svc.setStaged(dir, 'u.txt', true)
    let status = await svc.status(dir)
    expect(status.find((s) => s.path === 'u.txt' && s.staged)).toBeDefined()
    await svc.setStaged(dir, 'u.txt', false)
    status = await svc.status(dir)
    expect(status.find((s) => s.path === 'u.txt' && s.staged)).toBeUndefined()
    expect(status.find((s) => s.path === 'u.txt' && !s.staged)).toBeDefined()
  })
  it('applyPatch applies a real unified diff to the index', async () => {
    // Prepare a modification, then stage ONLY the hunk.
    await fs.writeFile(path.join(dir, 'h.txt'), 'one\ntwo\nthree\n')
    await svc.setStaged(dir, 'h.txt', true)
    await svc.commit(dir, 'base')
    await fs.writeFile(path.join(dir, 'h.txt'), 'one\nTWO\nthree\n')
    const { stdout: diffOut } = await execFileAsync('git', ['diff', 'h.txt'], { cwd: dir })
    const res = await svc.applyPatch(dir, diffOut, { mode: 'cached' })
    expect(res.ok).toBe(true)
    const staged = await execFileAsync('git', ['diff', '--cached', '--name-only'], { cwd: dir })
    expect(staged.stdout).toContain('h.txt')
  })
})
