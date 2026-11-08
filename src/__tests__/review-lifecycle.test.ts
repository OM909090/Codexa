import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GenerationSnapshotService } from '../main/agent/GenerationSnapshotService'
/**
 * Change-review lifecycle against the REAL snapshot service (same class the
 * agent write seam calls). No mocks — temp files, temp store.
 */
describe('Change review — capture, list, decide, reject are consistent', () => {
  let dir: string
  let store: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-rv-ws-'))
    store = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-rv-store-'))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
    await fs.rm(store, { recursive: true, force: true })
  })
  async function agentWrite(svc: GenerationSnapshotService, gen: string, rel: string, content: string): Promise<void> {
    const abs = path.join(dir, rel)
    await svc.onFileWrite({ generationId: gen, workspace: 'code', absPath: abs, rel, newContent: content })
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, 'utf8')
  }
  it('listReview reports a pending generation with one pending file', async () => {
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'src/a.ts', 'agent text')
    const list = svc.listReview('code')
    const gen = list.find((g) => g.generationId === 'gen1')
    expect(gen).toBeDefined()
    expect(gen?.files).toHaveLength(1)
    expect(gen?.files[0]?.status).toBe('pending')
    expect(gen?.status).toBe('pending')
  })
  it('setReviewFile marks a file approved and it persists', async () => {
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'src/a.ts', 'agent text')
    const target = path.join(dir, 'src/a.ts')
    const ok = await svc.setReviewFile('gen1', target, { status: 'approved' })
    expect(ok).toBe(true)
    const list = svc.listReview('code')
    expect(list[0]?.files[0]?.status).toBe('approved')
    expect(list[0]?.status).toBe('approved')
  })
  it('setReviewFile returns false for an unknown generation', async () => {
    const svc = new GenerationSnapshotService(store)
    expect(await svc.setReviewFile('nope', path.join(dir, 'x.ts'), { status: 'approved' })).toBe(false)
  })
  it('reject restores the pre-generation content via the built-in revert path', async () => {
    await fs.writeFile(path.join(dir, 'keep.ts'), 'original', 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'keep.ts', 'agent text')
    const target = path.join(dir, 'keep.ts')
    // Simulate what ChangeReview's Reject does: mark rejected + restore.
    const res = await svc.apply('gen1', { file: target })
    expect(res.ok).toBe(true)
    expect(await fs.readFile(target, 'utf8')).toBe('original')
  })
  it('getReviewFile returns before and after', async () => {
    await fs.writeFile(path.join(dir, 'g.ts'), 'before content', 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'g.ts', 'after content')
    const target = path.join(dir, 'g.ts')
    const file = svc.getReviewFile('gen1', target)
    expect(file?.before).toBe('before content')
    expect(file?.after).toBe('after content')
    expect(file?.rel).toBe('g.ts')
  })
})
