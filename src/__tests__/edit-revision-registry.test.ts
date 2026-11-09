import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileTools } from '../main/agent/tools/builtin/FileTools'
import { PathValidator } from '../main/security/PathValidator'

/**
 * RE-EDIT AFTER OUR OWN EDIT — the seen-revision registry must follow
 * `edit_file` / `edit_many` writes, not just `write_file`.
 *
 * Bug: the read records the revision the agent last saw; a write by the AGENT
 * ITSELF changed the file but never refreshed the registry, so the very next
 * edit (with no explicit expectedRevision) was refused as STALE_REVISION —
 * the agent had to re-read after EVERY edit, again and again. The fix: the
 * edit tools record the revision they produced, exactly like write_file.
 */

describe('edit tools keep the seen-revision registry in step', () => {
  let root: string
  let tools: ReturnType<typeof createFileTools>
  const run = (name: string, input: Record<string, unknown>) => {
    const t = tools.find((t) => t.name === name)!
    return t.run(input, new AbortController().signal)
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-edit-rev-'))
    writeFileSync(join(root, 'a.ts'), 'export const a = 1\nline2\nline3\n')
    writeFileSync(join(root, 'b.ts'), 'export const b = 1\nline2\nline3\n')
    const paths = new PathValidator()
    paths.grantRoot(root)
    tools = createFileTools(() => root, paths)
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('a second edit_file on a file the agent JUST edited is NOT refused as stale', async () => {
    const read = await run('read_file', { path: 'a.ts' })
    expect(read.isError).toBeFalsy()

    const first = await run('edit_file', { path: 'a.ts', oldText: 'export const a = 1', newText: 'export const a = 2' })
    expect(first.isError).toBeFalsy()

    // NO re-read between the two edits — this used to be refused as
    // STALE_REVISION ("the file changed on disk since you read it").
    const second = await run('edit_file', { path: 'a.ts', oldText: 'line3', newText: 'line3-edited' })
    expect(second.isError).toBeFalsy()
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toContain('line3-edited')
  })

  it('an edit_many batch also refreshes the registry, so the next call is not stale', async () => {
    const read = await run('read_file', { path: 'b.ts' })
    expect(read.isError).toBeFalsy()

    const batch = await run('edit_many', {
      edits: [
        { path: 'b.ts', oldText: 'export const b = 1', newText: 'export const b = 2' },
        { path: 'b.ts', oldText: 'line2', newText: 'line2-batch' }
      ]
    })
    expect(batch.isError).toBeFalsy()

    const after = await run('edit_file', { path: 'b.ts', oldText: 'line3', newText: 'line3-after-batch' })
    expect(after.isError).toBeFalsy()
    expect(readFileSync(join(root, 'b.ts'), 'utf8')).toContain('line3-after-batch')
  })

  it('still refuses a write when a FOREIGN writer changed the file after our edit', async () => {
    await run('read_file', { path: 'b.ts' })
    // Foreign writer touches the file behind the tool's back.
    writeFileSync(join(root, 'b.ts'), readFileSync(join(root, 'b.ts'), 'utf8') + '\nexport const foreign = true\n')

    const res = await run('write_file', { path: 'b.ts', content: 'export const b = 2\nline2\nline3\n' })
    expect(res.isError).toBe(true)
    expect(res.code).toBe('STALE_REVISION')
  })
})
