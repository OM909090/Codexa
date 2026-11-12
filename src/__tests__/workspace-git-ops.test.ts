import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorkspaceGitService } from '../main/services/WorkspaceGitService'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]): Promise<string> => (await run('git', args, { cwd })).stdout

/**
 * The Git workspace's backend, exercised against REAL repositories in temp
 * directories — no git mocks. Every assertion reads the repository back.
 */
describe('WorkspaceGitService — operations on real repositories', () => {
  let dir: string
  const svc = new WorkspaceGitService()
  const cleanup: string[] = []

  async function commitFile(name: string, content: string, message: string): Promise<void> {
    await fs.writeFile(path.join(dir, name), content)
    expect((await svc.runOp(dir, { op: 'stage', paths: [name] })).ok).toBe(true)
    expect((await svc.runOp(dir, { op: 'commit', message })).ok).toBe(true)
  }

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-wgit-'))
    cleanup.push(dir)
    await git(dir, ['init', '-b', 'main', '.'])
    await git(dir, ['config', 'user.email', 'a@b.c'])
    await git(dir, ['config', 'user.name', 'Test'])
    await fs.writeFile(path.join(dir, 'README.md'), '# test\n')
    await git(dir, ['add', 'README.md'])
    await git(dir, ['commit', '-m', 'init'])
  })

  afterEach(async () => {
    for (const d of cleanup.splice(0)) await fs.rm(d, { recursive: true, force: true })
  })

  it('describes a clean repository', async () => {
    const st = await svc.repoState(dir)
    expect(st.isRepo).toBe(true)
    expect(st.branch).toBe('main')
    expect(st.unborn).toBe(false)
    expect(st.headSubject).toBe('init')
    expect(st.changes).toEqual({ staged: 0, unstaged: 0, untracked: 0, conflicted: 0 })
    expect(st.remotes).toEqual([])
    expect(st.operation).toBe('none')
    expect(st.isLinkedWorktree).toBe(false)
  })

  it('reports an unborn branch in a fresh repository', async () => {
    const fresh = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-unborn-'))
    cleanup.push(fresh)
    await git(fresh, ['init', '-b', 'trunk', '.'])
    const st = await svc.repoState(fresh)
    expect(st.unborn).toBe(true)
    expect(st.headSha).toBe('')
    expect(st.branch).toBe('trunk')
  })

  it('stages, unstages and reports both sides of a file', async () => {
    await fs.writeFile(path.join(dir, 'new.txt'), 'hello\n')
    let tree = await svc.workingTree(dir)
    expect(tree.files.find((f) => f.path === 'new.txt')?.untracked).toBe(true)
    expect((await svc.runOp(dir, { op: 'stage', paths: ['new.txt'] })).ok).toBe(true)
    tree = await svc.workingTree(dir)
    const staged = tree.files.find((f) => f.path === 'new.txt')!
    expect(staged.index).toBe('added')
    expect(staged.untracked).toBe(false)
    expect(staged.stagedAdded).toBe(1)
    expect((await svc.runOp(dir, { op: 'unstage', paths: ['new.txt'] })).ok).toBe(true)
    tree = await svc.workingTree(dir)
    expect(tree.files.find((f) => f.path === 'new.txt')?.untracked).toBe(true)
  })

  it('refuses an empty commit and commits staged work', async () => {
    const empty = await svc.runOp(dir, { op: 'commit', message: 'nothing' })
    expect(empty.ok).toBe(false)
    expect(empty.code).toBe('nothing')
    await commitFile('a.txt', 'a\n', 'add a')
    expect((await svc.repoState(dir)).headSubject).toBe('add a')
  })

  it('amends the last commit, which changes its SHA', async () => {
    await commitFile('a.txt', 'a\n', 'first')
    const before = (await svc.repoState(dir)).headSha
    const amended = await svc.runOp(dir, { op: 'commit', message: 'first (amended)', amend: true })
    expect(amended.ok).toBe(true)
    const after = await svc.repoState(dir)
    expect(after.headSha).not.toBe(before)
    expect(after.headSubject).toBe('first (amended)')
  })

  it('discards changes only when confirmed, and restores the file', async () => {
    const p = path.join(dir, 'README.md')
    await fs.writeFile(p, 'changed\n')
    const refused = await svc.runOp(dir, { op: 'discard', paths: ['README.md'] })
    expect(refused.ok).toBe(false)
    expect(refused.code).toBe('needs_confirmation')
    expect(await fs.readFile(p, 'utf8')).toBe('changed\n')
    const done = await svc.runOp(dir, { op: 'discard', paths: ['README.md'], confirmed: true })
    expect(done.ok).toBe(true)
    expect(await fs.readFile(p, 'utf8')).toBe('# test\n')
  })

  it('creates, renames and deletes branches, refusing to delete the checked-out one', async () => {
    expect((await svc.runOp(dir, { op: 'branch-create', name: 'feature/x' })).ok).toBe(true)
    expect((await svc.runOp(dir, { op: 'checkout', ref: 'feature/x' })).ok).toBe(true)
    const current = await svc.runOp(dir, { op: 'branch-delete', name: 'feature/x' })
    expect(current.ok).toBe(false)
    expect((await svc.runOp(dir, { op: 'checkout', ref: 'main' })).ok).toBe(true)
    expect((await svc.runOp(dir, { op: 'branch-rename', from: 'feature/x', to: 'feature/y' })).ok).toBe(true)
    expect((await svc.runOp(dir, { op: 'branch-delete', name: 'feature/y' })).ok).toBe(true)
    const branches = await svc.branches(dir)
    expect(branches.local.map((b) => b.name)).toEqual(['main'])
  })

  it('stashes, inspects and restores work; dropping a stash needs confirmation', async () => {
    await fs.writeFile(path.join(dir, 'README.md'), 'wip\n')
    expect((await svc.runOp(dir, { op: 'stash-push', message: 'wip note' })).ok).toBe(true)
    expect((await svc.workingTree(dir)).files).toHaveLength(0)
    const details = await svc.stashDetails(dir, 0)
    expect(details?.message).toContain('wip note')
    expect(details?.files.map((f) => f.path)).toEqual(['README.md'])
    expect((await svc.runOp(dir, { op: 'stash-apply', index: 0 })).ok).toBe(true)
    expect(await fs.readFile(path.join(dir, 'README.md'), 'utf8')).toBe('wip\n')
    expect((await svc.runOp(dir, { op: 'stash-drop', index: 0 })).code).toBe('needs_confirmation')
  })

  it('lists history with refs, filters by message, and describes a commit', async () => {
    await commitFile('fix.txt', 'x\n', 'fix: handle empty input')
    await commitFile('feat.txt', 'y\n', 'add feature')
    const page = await svc.graph(dir, { scope: 'all' })
    expect(page.commits.map((c) => c.subject)).toEqual(['add feature', 'fix: handle empty input', 'init'])
    expect(page.commits[0]!.refs.some((r) => r.kind === 'head')).toBe(true)
    expect(page.commits[0]!.refs.some((r) => r.name === 'main' && r.kind === 'local')).toBe(true)
    const fixes = await svc.graph(dir, { scope: 'all', messageTerms: ['fix'] })
    expect(fixes.commits.map((c) => c.subject)).toEqual(['fix: handle empty input'])
    const details = await svc.commitDetails(dir, page.commits[0]!.sha)
    expect(details?.files.map((f) => f.path)).toEqual(['feat.txt'])
    expect(details?.added).toBe(1)
    expect(details?.branches).toContain('main')
  })

  it('builds real before and after sides for unstaged edits', async () => {
    await fs.writeFile(path.join(dir, 'README.md'), 'after\n')
    const sides = await svc.diffSides(dir, { kind: 'head', path: 'README.md' })
    expect(sides?.before).toBe('# test\n')
    expect(sides?.after).toBe('after\n')
    expect(sides?.binary).toBe(false)
  })

  it('publishes a branch, detects a rejected push, and classifies a network failure', async () => {
    const remote = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-remote-'))
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-other-'))
    cleanup.push(remote, other)
    await git(remote, ['init', '--bare', '-b', 'main', '.'])
    await git(dir, ['remote', 'add', 'origin', remote])
    expect((await svc.runOp(dir, { op: 'publish' })).ok).toBe(true)
    expect((await svc.repoState(dir)).upstream).toBe('origin/main')

    // A collaborator pushes first.
    await fs.rm(other, { recursive: true, force: true })
    await run('git', ['clone', remote, other])
    await git(other, ['config', 'user.email', 'b@c.d'])
    await git(other, ['config', 'user.name', 'Other'])
    await fs.writeFile(path.join(other, 'theirs.txt'), 't\n')
    await git(other, ['add', 'theirs.txt'])
    await git(other, ['commit', '-m', 'their work'])
    await git(other, ['push', 'origin', 'main'])

    await commitFile('local.txt', 'l\n', 'local work')
    const rejected = await svc.runOp(dir, { op: 'push' })
    expect(rejected.ok).toBe(false)
    expect(rejected.code).toBe('rejected')

    await git(dir, ['remote', 'add', 'gone', path.join(os.tmpdir(), `cdx-no-such-remote-${Date.now()}`)])
    const network = await svc.runOp(dir, { op: 'fetch', remote: 'gone' })
    expect(network.ok).toBe(false)
    expect(network.code).toBe('network')
  })

  it('reports a merge conflict as an in-progress operation and aborts it', async () => {
    await commitFile('f.txt', 'base\n', 'base file')
    await git(dir, ['checkout', '-b', 'feature'])
    await commitFile('f.txt', 'feature\n', 'feature line')
    await git(dir, ['checkout', 'main'])
    await commitFile('f.txt', 'main\n', 'main line')
    const merged = await svc.runOp(dir, { op: 'merge', ref: 'feature' })
    expect(merged.ok).toBe(false)
    expect(merged.code).toBe('conflict')
    const st = await svc.repoState(dir)
    expect(st.operation).toBe('merge')
    expect(st.changes.conflicted).toBe(1)
    expect((await svc.runOp(dir, { op: 'abort', what: 'merge' })).ok).toBe(true)
    expect((await svc.repoState(dir)).operation).toBe('none')
  })

  it('lists the open folder as the current worktree', async () => {
    const trees = await svc.worktrees(dir)
    expect(trees).toHaveLength(1)
    expect(trees[0]!.current).toBe(true)
  })
})
