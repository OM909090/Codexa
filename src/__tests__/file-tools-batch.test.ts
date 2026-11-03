import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileTools } from '../main/agent/tools/builtin/FileTools'
import { PathValidator } from '../main/security/PathValidator'

/**
 * `edit_many` — a batch of surgical edits.
 *
 * The bug this exists for: two edits to the SAME file in one call. Phase 1
 * validated (and pre-computed) every replacement against the ORIGINAL file, so
 * writing them in turn made the SECOND write revert the FIRST — the file ended
 * up with only the last edit, and the batch's own read-back correctly reported
 * that the first replacement was missing.
 */
describe('edit_many — two edits to the same file', () => {
  let root: string
  let file: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-editmany-'))
    file = join(root, 'MessageRepository.ts')
    writeFileSync(file, 'const a = 1\nconst b = 2\nconst c = 3\n')
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const tool = () => {
    const paths = new PathValidator()
    paths.grantRoot(root)
    return createFileTools(() => root, paths).find((t) => t.name === 'edit_many')!
  }

  it('applies BOTH edits to the same file', async () => {
    const res = await tool().run(
      {
        edits: [
          { path: 'MessageRepository.ts', oldText: 'const a = 1', newText: 'const a = 111' },
          { path: 'MessageRepository.ts', oldText: 'const c = 3', newText: 'const c = 333' }
        ]
      },
      new AbortController().signal
    )
    expect(res.isError).toBeFalsy()
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('const a = 111')
    expect(text).toContain('const c = 333')
    // And nothing was reverted.
    expect(text).toContain('const b = 2')
  })

  it('reports the line counts for the file it edited', async () => {
    const res = await tool().run(
      {
        edits: [
          { path: 'MessageRepository.ts', oldText: 'const b = 2', newText: 'const b = 22\nconst b2 = 22' }
        ]
      },
      new AbortController().signal
    )
    expect(res.isError).toBeFalsy()
    const diffs = res.diffs ?? []
    expect(diffs).toHaveLength(1)
    expect(diffs[0]?.added).toBeGreaterThan(0)
    // The pre-edit content rides along, so the transcript can show the real
    // change (not a whole-file addition).
    expect(diffs[0]?.before).toContain('const b = 2')
  })

  it('stops with a clear error when an earlier edit changed the region', async () => {
    const res = await tool().run(
      {
        edits: [
          { path: 'MessageRepository.ts', oldText: 'const a = 111', newText: 'const a = 999' },
          { path: 'MessageRepository.ts', oldText: 'const a = 111', newText: 'const a = 888' }
        ]
      },
      new AbortController().signal
    )
    // The second edit targets text the first one already replaced — the batch
    // must say so instead of silently writing a file that lost an edit.
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/changed by an earlier edit/i)
  })
})
