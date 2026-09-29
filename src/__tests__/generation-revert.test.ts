import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GenerationSnapshotService } from '../main/agent/GenerationSnapshotService'

/**
 * Generation-scoped revert — the safety-critical claim of the feature.
 *
 * These tests exercise the REAL flow: `onFileWrite` is called (capturing the
 * pre-write on-disk state, exactly as the file-tool seam does) and THEN the file
 * is actually written — so the service sees the same before/after a live agent
 * run would. They prove the workspace returns to its exact pre-generation state,
 * that later generations are unaffected, and that a change made after a
 * generation BLOCKS a destructive revert instead of clobbering it.
 */
describe('GenerationSnapshotService — full generation revert', () => {
  let dir: string // the "workspace" (files live here)
  let store: string // where snapshots persist

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-ws-'))
    store = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-snap-'))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
    await fs.rm(store, { recursive: true, force: true })
  })

  /** Mimic an agent file write: capture-before-write (as FileTools does), then write. */
  async function agentWrite(svc: GenerationSnapshotService, gen: string, rel: string, content: string): Promise<void> {
    const abs = path.join(dir, rel)
    await svc.onFileWrite({ generationId: gen, workspace: 'code', absPath: abs, rel, newContent: content })
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, 'utf8')
  }
  const read = (rel: string) => fs.readFile(path.join(dir, rel), 'utf8')
  const exists = async (rel: string): Promise<boolean> => {
    try {
      await fs.stat(path.join(dir, rel))
      return true
    } catch {
      return false
    }
  }

  it('restores a MODIFIED file to its exact pre-generation content', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'ORIGINAL', 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'a.txt', 'CHANGED BY AGENT')
    expect(await read('a.txt')).toBe('CHANGED BY AGENT')

    const res = await svc.apply('gen1')
    expect(res.ok).toBe(true)
    expect(res.status).toBe('reverted')
    expect(res.restored).toContain('a.txt')
    expect(await read('a.txt')).toBe('ORIGINAL')
  })

  it('removes a CREATED file (one that did not exist before the generation)', async () => {
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'new/created.ts', 'export const x = 1')
    expect(await exists('new/created.ts')).toBe(true)

    const res = await svc.apply('gen1')
    expect(res.ok).toBe(true)
    expect(res.deleted).toContain('new/created.ts')
    expect(await exists('new/created.ts')).toBe(false)
  })

  it('reverts C then B independently, leaving A intact (the A/B/C spec case)', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'A0', 'utf8')
    const svc = new GenerationSnapshotService(store)

    // Generation A → a.txt; B → b.txt; C → c.txt (each a DIFFERENT file).
    await agentWrite(svc, 'A', 'a.txt', 'A1')
    await agentWrite(svc, 'B', 'b.txt', 'B1')
    await agentWrite(svc, 'C', 'c.txt', 'C1')

    // Revert C → A + B remain, C's file gone.
    const rc = await svc.apply('C')
    expect(rc.ok).toBe(true)
    expect(await read('a.txt')).toBe('A1')
    expect(await read('b.txt')).toBe('B1')
    expect(await exists('c.txt')).toBe(false)

    // Revert B → only A remains.
    const rb = await svc.apply('B')
    expect(rb.ok).toBe(true)
    expect(await read('a.txt')).toBe('A1')
    expect(await exists('b.txt')).toBe(false)

    // Revert A → original workspace (a.txt back to A0).
    const ra = await svc.apply('A')
    expect(ra.ok).toBe(true)
    expect(await read('a.txt')).toBe('A0')
  })

  it('BLOCKS revert and preserves the user\u2019s change when a file was edited after the generation', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'ORIGINAL', 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'a.txt', 'AGENT VERSION')

    // The user edits the file AFTER the generation.
    await fs.writeFile(path.join(dir, 'a.txt'), 'USER EDIT ON TOP', 'utf8')

    const res = await svc.apply('gen1')
    expect(res.ok).toBe(false)
    expect(res.status).toBe('conflict')
    expect(res.conflicts[0]?.path).toBe('a.txt')
    // Crucially, the user's change is untouched.
    expect(await read('a.txt')).toBe('USER EDIT ON TOP')
  })

  it('force-reverts through a conflict when explicitly told to', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'ORIGINAL', 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'a.txt', 'AGENT VERSION')
    await fs.writeFile(path.join(dir, 'a.txt'), 'USER EDIT', 'utf8')

    const res = await svc.apply('gen1', { force: true })
    expect(res.ok).toBe(true)
    expect(await read('a.txt')).toBe('ORIGINAL')
  })

  it('keeps the FIRST pre-image across multiple writes to one file in a generation', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'PRE_GEN', 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'a.txt', 'first agent write')
    await agentWrite(svc, 'gen1', 'a.txt', 'second agent write')
    expect(await read('a.txt')).toBe('second agent write')

    const res = await svc.apply('gen1')
    expect(res.ok).toBe(true)
    expect(await read('a.txt')).toBe('PRE_GEN') // not "first agent write"
  })

  it('re-applies (redo) a reverted generation when the pre-gen state is intact', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'ORIGINAL', 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'a.txt', 'AGENT')

    const undo = await svc.apply('gen1')
    expect(undo.reverted).toBe(true)
    expect(await read('a.txt')).toBe('ORIGINAL')

    const redo = await svc.apply('gen1')
    expect(redo.ok).toBe(true)
    expect(redo.status).toBe('restored')
    expect(redo.reverted).toBe(false)
    expect(await read('a.txt')).toBe('AGENT')
  })

  it('persists snapshots so a generation is revertable after a restart', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'ORIGINAL', 'utf8')
    const first = new GenerationSnapshotService(store)
    await agentWrite(first, 'gen1', 'a.txt', 'AGENT')

    // Simulate an app restart: a fresh service over the same store dir.
    const restarted = new GenerationSnapshotService(store)
    await restarted.init()
    expect(restarted.list('code').map((g) => g.generationId)).toContain('gen1')

    const res = await restarted.apply('gen1')
    expect(res.ok).toBe(true)
    expect(await read('a.txt')).toBe('ORIGINAL')
  })

  it('lists only file-touching generations, most-recent-first, with reverted state', async () => {
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'old', 'x.txt', '1')
    await new Promise((r) => setTimeout(r, 5))
    await agentWrite(svc, 'new', 'y.txt', '2')

    const list = svc.list('code')
    expect(list.map((g) => g.generationId)).toEqual(['new', 'old'])
    expect(list[0]?.fileCount).toBe(1)
    expect(list[0]?.reverted).toBe(false)

    await svc.apply('new')
    expect(svc.get('new')?.reverted).toBe(true)
  })

  it('ignores writes with no generation id (a non-agent / editor save is never snapshotted)', async () => {
    const svc = new GenerationSnapshotService(store)
    await svc.onFileWrite({ absPath: path.join(dir, 'manual.txt'), rel: 'manual.txt', newContent: 'x' })
    expect(svc.list()).toHaveLength(0)
  })
})
