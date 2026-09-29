import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GenerationSnapshotService, isUtf8 } from '../main/agent/GenerationSnapshotService'

/**
 * REVERT SAFETY — the destructive-failure cases.
 *
 * `generation-revert.test.ts` covers the happy path (restore/delete/conflict).
 * This file covers the three ways revert used to DESTROY user data while
 * reporting success, plus the guards that stop it racing a live run. Every test
 * here corresponds to a real defect:
 *
 *   1. An unreadable / over-cap pre-image was recorded as `before = null`, and
 *      `null` is ALSO the sentinel for "the generation created this file" — so
 *      Revert DELETED a pre-existing file the agent had merely overwritten.
 *   2. Pre-images were captured and restored as UTF-8, so a binary file was
 *      round-tripped through U+FFFD and silently corrupted. The hash was taken
 *      over the already-mangled string, so no integrity check could fire.
 *   3. `rec.reverted` was assigned unconditionally, so a partial failure was
 *      persisted as a completed revert: the control flipped to "Restore again"
 *      (a REDO) and the files that failed became unrecoverable through the UI.
 */
describe('GenerationSnapshotService — destructive-failure safety', () => {
  let dir: string
  let store: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-ws-'))
    store = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-snap-'))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
    await fs.rm(store, { recursive: true, force: true })
  })

  async function agentWrite(
    svc: GenerationSnapshotService,
    gen: string,
    rel: string,
    content: string
  ): Promise<void> {
    const abs = path.join(dir, rel)
    await svc.onFileWrite({ generationId: gen, workspace: 'code', absPath: abs, rel, newContent: content })
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, 'utf8')
  }
  const exists = async (rel: string): Promise<boolean> => {
    try {
      await fs.stat(path.join(dir, rel))
      return true
    } catch {
      return false
    }
  }

  // ── 1. an uncapturable pre-image must NEVER be treated as "created" ────────

  it('does NOT delete a pre-existing file whose pre-image could not be captured', async () => {
    // A file too large to snapshot. `readRaw` reports `error`, NOT `missing`.
    const big = path.join(dir, 'big.csv')
    await fs.writeFile(big, 'x'.repeat(13 * 1024 * 1024), 'utf8') // > MAX_CAPTURE_BYTES (12 MiB)

    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'big.csv', 'AGENT OVERWROTE IT')

    const res = await svc.apply('gen1')

    // The file must still be there. Before the fix this returned ok:true with
    // `deleted: ['big.csv']` and the user's 13 MB file was gone.
    expect(await exists('big.csv')).toBe(true)
    expect(res.deleted).not.toContain('big.csv')
    // And it must be reported as a conflict, not silently skipped.
    expect(res.ok).toBe(false)
    expect(res.status).toBe('conflict')
    expect(res.conflicts.some((c) => c.path === 'big.csv')).toBe(true)
  })

  it('marks a generation with an uncapturable file as incomplete BEFORE a revert is attempted', async () => {
    await fs.writeFile(path.join(dir, 'big.bin'), 'y'.repeat(13 * 1024 * 1024), 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'big.bin', 'AGENT')

    const [gen] = svc.list('code')
    // The user can see the undo will be partial without having to run it first.
    expect(gen?.incomplete).toBe(true)
  })

  // ── 2. binary pre-images must round-trip byte-exact ───────────────────────

  it('restores a BINARY file byte-exact after the agent overwrote it with text', async () => {
    // A real PNG header + bytes that are NOT valid UTF-8.
    const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0xc0, 0x00, 0x80])
    expect(isUtf8(original)).toBe(false)
    const abs = path.join(dir, 'logo.png')
    await fs.writeFile(abs, original)

    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'logo.png', 'oops, the agent wrote text here')

    const res = await svc.apply('gen1')
    expect(res.ok).toBe(true)

    const restored = await fs.readFile(abs)
    // Before the fix this was EF BF BD ... (U+FFFD per invalid byte) — silent,
    // unrecoverable corruption reported as a successful revert.
    expect(restored.equals(original)).toBe(true)
  })

  it('still round-trips ordinary UTF-8 text (including multi-byte) unchanged', async () => {
    const text = 'héllo — 世界 🌍\nsecond line\n'
    expect(isUtf8(Buffer.from(text, 'utf8'))).toBe(true)
    const abs = path.join(dir, 'notes.md')
    await fs.writeFile(abs, text, 'utf8')

    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'notes.md', 'replaced')
    expect((await svc.apply('gen1')).ok).toBe(true)
    expect(await fs.readFile(abs, 'utf8')).toBe(text)
  })

  it('treats a NUL-bearing pre-image as binary (write_file cannot restore NUL as text)', () => {
    expect(isUtf8(Buffer.from([0x61, 0x00, 0x62]))).toBe(false)
  })

  // ── 3. a partial failure must not be recorded as a completed revert ────────

  it('does NOT mark the generation reverted when a file could not be written back', async () => {
    await fs.writeFile(path.join(dir, 'ok.txt'), 'OK_ORIGINAL', 'utf8')
    await fs.writeFile(path.join(dir, 'locked.txt'), 'LOCKED_ORIGINAL', 'utf8')

    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'ok.txt', 'agent-ok')
    await agentWrite(svc, 'gen1', 'locked.txt', 'agent-locked')

    // Make one file impossible to restore: replace it with a DIRECTORY at the same
    // path. The planner refuses it (it is no longer a regular file, so there is no
    // safe write) while the other file restores fine — a genuinely PARTIAL pass.
    await fs.rm(path.join(dir, 'locked.txt'))
    await fs.mkdir(path.join(dir, 'locked.txt'))

    const res = await svc.apply('gen1', { force: true })

    // `force` cannot conjure a safe write for a path that is now a directory, so
    // the pass must NOT report success just because the other file worked.
    expect(res.ok).toBe(false)
    // The generation must stay NOT-reverted so the control still offers Revert
    // (a retry) rather than "Restore again" (a redo that strands the failure).
    expect(res.reverted).toBe(false)
    expect(svc.list('code')[0]?.reverted).toBe(false)
    // And the message must say it was partial, not report a clean success.
    expect(res.message).toMatch(/Partly reverted/i)
    expect(res.conflicts.some((c) => c.path === 'locked.txt')).toBe(true)
  })

  it('reports which conflicts a forced revert overrode instead of discarding them', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'ORIGINAL', 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'a.txt', 'AGENT')
    await fs.writeFile(path.join(dir, 'a.txt'), 'USER EDIT AFTER THE RUN', 'utf8')

    const res = await svc.apply('gen1', { force: true })
    expect(res.ok).toBe(true)
    // The user's edit WAS destroyed — that is what force means — so the result has
    // to name it. Previously `conflicts` was replaced by write errors and the
    // original conflict list was silently dropped.
    expect(res.conflicts.some((c) => c.path === 'a.txt')).toBe(true)
    expect(res.message).toMatch(/Forced past 1 conflict/i)
  })

  // ── guards against racing a live run / another revert ─────────────────────

  it('refuses to revert a generation whose run is still in flight', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'ORIGINAL', 'utf8')
    const running = new Set<string>(['gen1'])
    const svc = new GenerationSnapshotService(store, undefined, (id) => running.has(id))
    await agentWrite(svc, 'gen1', 'a.txt', 'AGENT')

    const blocked = await svc.apply('gen1')
    expect(blocked.ok).toBe(false)
    expect(blocked.status).toBe('conflict')
    expect(blocked.message).toMatch(/still working/i)
    // Nothing was touched.
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('AGENT')

    // Once the run finishes, the same revert succeeds.
    running.delete('gen1')
    const after = await svc.apply('gen1')
    expect(after.ok).toBe(true)
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('ORIGINAL')
  })

  it('serializes two concurrent reverts of the same generation', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'ORIGINAL', 'utf8')
    const svc = new GenerationSnapshotService(store)
    await agentWrite(svc, 'gen1', 'a.txt', 'AGENT')

    const [first, second] = await Promise.all([svc.apply('gen1'), svc.apply('gen1')])
    // Exactly one performs the revert; the other is refused rather than both
    // planning against the same on-disk state and both writing.
    const outcomes = [first, second]
    expect(outcomes.filter((r) => r.ok)).toHaveLength(1)
    expect(outcomes.filter((r) => !r.ok && /already being reverted/i.test(r.message))).toHaveLength(1)
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('ORIGINAL')
  })

  // ── back-compat: a snapshot written by the previous build still works ─────

  it('reads a pre-existing snapshot that has no beforeState/beforeEncoding fields', async () => {
    const abs = path.join(dir, 'legacy.txt')
    await fs.writeFile(abs, 'AGENT WROTE THIS', 'utf8')
    // Exactly the shape the previous version persisted.
    const legacy = {
      generationId: 'legacy1',
      workspace: 'code',
      createdAt: Date.now(),
      reverted: false,
      bytes: 0,
      files: {
        [abs]: {
          path: abs,
          rel: 'legacy.txt',
          before: 'THE ORIGINAL',
          beforeHash: require('node:crypto').createHash('sha256').update('THE ORIGINAL', 'utf8').digest('hex'),
          after: 'AGENT WROTE THIS',
          afterHash: require('node:crypto').createHash('sha256').update('AGENT WROTE THIS', 'utf8').digest('hex')
        }
      }
    }
    await fs.writeFile(path.join(store, 'legacy1.json'), JSON.stringify(legacy), 'utf8')

    const svc = new GenerationSnapshotService(store)
    await svc.init()
    const res = await svc.apply('legacy1')
    expect(res.ok).toBe(true)
    expect(await fs.readFile(abs, 'utf8')).toBe('THE ORIGINAL')
  })
})
