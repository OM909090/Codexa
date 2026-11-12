import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildPartialPatch, changedLineIndices, parseFilePatch } from '@shared/gitPatch'
import { WorkspaceGitService } from '../main/services/WorkspaceGitService'

const run = promisify(execFile)

const SAMPLE = [
  'diff --git a/f.txt b/f.txt',
  'index 1111111..2222222 100644',
  '--- a/f.txt',
  '+++ b/f.txt',
  '@@ -1,3 +1,3 @@',
  ' a',
  '-b',
  '+B',
  ' c',
  '@@ -10,3 +10,4 @@ fn',
  ' x',
  '+y',
  ' z',
  ' w',
  ''
].join('\n')

describe('parseFilePatch', () => {
  it('parses hunks, their line kinds and the enclosing section', () => {
    const p = parseFilePatch(SAMPLE)
    expect(p.hunks).toHaveLength(2)
    expect(p.hunks[0]!.lines.map((l) => l.kind)).toEqual([' ', '-', '+', ' '])
    expect(p.hunks[1]!.section).toBe('fn')
    expect(changedLineIndices(p.hunks[0]!)).toEqual([1, 2])
    expect(p.binary).toBe(false)
  })

  it('writes hunk headers whose counts match the lines selected', () => {
    const patch = buildPartialPatch(parseFilePatch(SAMPLE), [{ hunk: 0, lines: [1] }], { reverse: false })
    // Only the removal of "b" is staged: the old side keeps a, b, c and the new side keeps a, c.
    expect(patch).toContain('@@ -1,3 +1,2 @@')
    expect(patch).not.toContain('+B')
  })
})

describe('partial staging through git (real repository)', () => {
  let dir: string
  const svc = new WorkspaceGitService()
  const base = () => Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-patch-'))
    await run('git', ['init', '-b', 'main', '.'], { cwd: dir })
    await run('git', ['config', 'user.email', 'a@b.c'], { cwd: dir })
    await run('git', ['config', 'user.name', 'Test'], { cwd: dir })
    await fs.writeFile(path.join(dir, 'f.txt'), base().join('\n') + '\n')
    await run('git', ['add', '.'], { cwd: dir })
    await run('git', ['commit', '-m', 'init'], { cwd: dir })
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  /** Two edits far enough apart to be two separate hunks. */
  async function editTwoPlaces(): Promise<void> {
    const lines = base()
    lines[1] = 'LINE 2 changed'
    lines[17] = 'LINE 18 changed'
    await fs.writeFile(path.join(dir, 'f.txt'), lines.join('\n') + '\n')
  }

  it('stages one hunk and leaves the other unstaged change in the working tree', async () => {
    await editTwoPlaces()
    const file = await svc.filePatch(dir, 'f.txt', false)
    const parsed = parseFilePatch(file!.patch)
    expect(parsed.hunks).toHaveLength(2)
    const patch = buildPartialPatch(parsed, [{ hunk: 0 }], { reverse: false })
    const res = await svc.runOp(dir, { op: 'apply-patch', patch, cached: true, reverse: false })
    expect(res.ok).toBe(true)
    const staged = await run('git', ['show', ':f.txt'], { cwd: dir })
    expect(staged.stdout).toContain('LINE 2 changed')
    expect(staged.stdout).not.toContain('LINE 18 changed')
    expect(await fs.readFile(path.join(dir, 'f.txt'), 'utf8')).toContain('LINE 18 changed')
  })

  it('unstages one hunk of a fully staged change', async () => {
    await editTwoPlaces()
    await run('git', ['add', 'f.txt'], { cwd: dir })
    const staged = await svc.filePatch(dir, 'f.txt', true)
    const parsed = parseFilePatch(staged!.patch)
    expect(parsed.hunks).toHaveLength(2)
    const patch = buildPartialPatch(parsed, [{ hunk: 1 }], { reverse: true })
    const res = await svc.runOp(dir, { op: 'apply-patch', patch, cached: true, reverse: true })
    expect(res.ok).toBe(true)
    const index = await run('git', ['show', ':f.txt'], { cwd: dir })
    expect(index.stdout).toContain('LINE 2 changed')
    expect(index.stdout).not.toContain('LINE 18 changed')
    expect(await fs.readFile(path.join(dir, 'f.txt'), 'utf8')).toContain('LINE 18 changed')
  })

  it('discards one hunk from the working tree and refuses without confirmation', async () => {
    await editTwoPlaces()
    const file = await svc.filePatch(dir, 'f.txt', false)
    const parsed = parseFilePatch(file!.patch)
    const patch = buildPartialPatch(parsed, [{ hunk: 1 }], { reverse: true })
    const refused = await svc.runOp(dir, { op: 'apply-patch', patch, cached: false, reverse: true })
    expect(refused.code).toBe('needs_confirmation')
    const done = await svc.runOp(dir, { op: 'apply-patch', patch, cached: false, reverse: true, confirmed: true })
    expect(done.ok).toBe(true)
    const now = await fs.readFile(path.join(dir, 'f.txt'), 'utf8')
    expect(now).toContain('LINE 2 changed')
    expect(now).toContain('line 18')
    expect(now).not.toContain('LINE 18 changed')
  })
})
