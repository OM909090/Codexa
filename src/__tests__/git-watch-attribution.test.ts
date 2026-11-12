import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitChangedEvent } from '@shared/gitTypes'
import type { IEventBus } from '../main/contracts'
import { ChangeAttribution } from '../main/services/ChangeAttribution'
import { GitWatcher } from '../main/services/GitWatcher'
import { WorkspaceGitService } from '../main/services/WorkspaceGitService'

const run = promisify(execFile)

/** The subset of the event bus these services use. */
class TestBus {
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  on(event: string, fn: (...args: unknown[]) => void): () => void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn])
    return () => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((h) => h !== fn))
  }
  emit(event: string, ...args: unknown[]): void {
    for (const h of [...(this.handlers.get(event) ?? [])]) h(...args)
  }
  removeAllListeners(): void {
    this.handlers.clear()
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('GitWatcher', () => {
  let dir: string
  let watcher: GitWatcher | null = null

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-gitwatch-'))
    await run('git', ['init', '-b', 'main', '.'], { cwd: dir })
    await run('git', ['config', 'user.email', 'a@b.c'], { cwd: dir })
    await run('git', ['config', 'user.name', 'Test'], { cwd: dir })
    await fs.writeFile(path.join(dir, 'README.md'), 'x\n')
    await run('git', ['add', '.'], { cwd: dir })
    await run('git', ['commit', '-m', 'init'], { cwd: dir })
  })

  afterEach(async () => {
    watcher?.dispose()
    watcher = null
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('publishes git:changed for owner operations and for watched working-tree edits', async () => {
    const svc = new WorkspaceGitService()
    const bus = new TestBus()
    watcher = new GitWatcher(bus as unknown as IEventBus, (root) => svc.gitDirs(root))
    const seen: GitChangedEvent[] = []
    bus.on('git:changed', (e) => seen.push(e as GitChangedEvent))
    const top = await watcher.watch(dir)
    expect(top).not.toBeNull()
    watcher.notify(top!, 'operation')
    await wait(60)
    expect(seen.some((e) => e.reasons.includes('operation'))).toBe(true)
    bus.emit('file:changed', { path: path.join(dir, 'new.txt') })
    await wait(900)
    expect(seen.some((e) => e.reasons.includes('worktree'))).toBe(true)
  })

  it('ignores changes inside the git directory', async () => {
    const svc = new WorkspaceGitService()
    const bus = new TestBus()
    watcher = new GitWatcher(bus as unknown as IEventBus, (root) => svc.gitDirs(root))
    const seen: GitChangedEvent[] = []
    bus.on('git:changed', (e) => seen.push(e as GitChangedEvent))
    await watcher.watch(dir)
    bus.emit('file:changed', { path: path.join(dir, '.git', 'index') })
    await wait(700)
    expect(seen.filter((e) => e.reasons.includes('worktree'))).toHaveLength(0)
  })
})

describe('ChangeAttribution', () => {
  let root: string

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-attr-'))
    await fs.mkdir(path.join(root, 'src'), { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  it('attributes an agent diff to its run and the owner save to the user', async () => {
    const bus = new TestBus()
    const attr = new ChangeAttribution(bus as unknown as IEventBus, () => 'Code agent', () => root)
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'a\n')
    bus.emit('agent:event', { type: 'started', taskId: 't1', workspace: 'code', title: 'x', projectRoot: root })
    bus.emit('agent:event', { type: 'diff', taskId: 't1', workspace: 'code', toolId: 'c1', path: 'src/a.ts', added: 1, removed: 0 })
    await fs.writeFile(path.join(root, 'manual.md'), 'm\n')
    attr.recordUser(path.join(root, 'manual.md'))
    const byPath = new Map(attr.forRepo(root).map((a) => [a.path, a]))
    expect(byPath.get('src/a.ts')?.source).toBe('agent')
    expect(byPath.get('src/a.ts')?.label).toBe('Code agent')
    expect(byPath.get('manual.md')?.source).toBe('user')
    attr.dispose()
  })

  it('drops a claim once the file was modified again by someone else', async () => {
    const bus = new TestBus()
    const attr = new ChangeAttribution(bus as unknown as IEventBus, () => 'Code agent', () => root)
    const file = path.join(root, 'src', 'b.ts')
    await fs.writeFile(file, 'b\n')
    bus.emit('agent:event', { type: 'started', taskId: 't2', workspace: 'code', title: 'x', projectRoot: root })
    bus.emit('agent:event', { type: 'diff', taskId: 't2', workspace: 'code', toolId: 'c2', path: 'src/b.ts', added: 1, removed: 0 })
    const later = new Date(Date.now() + 60_000)
    await fs.utimes(file, later, later)
    expect(attr.forRepo(root).some((a) => a.path === 'src/b.ts')).toBe(false)
    attr.dispose()
  })
})
