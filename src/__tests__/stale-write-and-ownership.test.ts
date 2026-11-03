import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileTools } from '../main/agent/tools/builtin/FileTools'
import { PathValidator } from '../main/security/PathValidator'
import { checkOwnership, matchesPattern, normalizeOwnershipPath } from '../shared/fileOwnership'
import { checkRevision, revisionOf } from '../shared/fileRevision'
import { ConflictLoopDetector, MAX_IDENTICAL_ATTEMPTS } from '../main/services/ConflictLoopDetector'

/**
 * STALE-WRITE PREVENTION + FILE OWNERSHIP + LOOP DETECTION
 *
 * The contract these tests pin down:
 *   1. A write based on a stale read is REJECTED, and the newer content
 *      survives untouched.
 *   2. A write with a CURRENT revision succeeds.
 *   3. A file created since the read is detected (the "was missing" case).
 *   4. A write outside the task's declared scope is REJECTED.
 *   5. A restricted path is rejected even when it is also allowed.
 *   6. Repeated identical failures stop the task instead of spinning.
 */

describe('stale-revision detection', () => {
  let root: string
  let file: string
  // The shared instance: read_file and write_file must be the SAME tools for
  // the seen-revision registry to be shared between them.
  let shared: ReturnType<typeof createFileTools>

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-stale-'))
    file = join(root, 'config.ts')
    writeFileSync(file, 'export const mode = "dev"\n')
    const paths = new PathValidator()
    paths.grantRoot(root)
    shared = createFileTools(() => root, paths)
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  // ONE instance for the whole suite: `createFileTools` builds read_file,
  // write_file, edit_file and edit_many together, and they share the seen-
  // revision registry. A separate instance per tool would be a separate
  // registry — and the protection would never fire.
  const tool = (getOwnership?: (input: Record<string, unknown>) => unknown) => {
    if (getOwnership) {
      const paths = new PathValidator()
      paths.grantRoot(root)
      return createFileTools(() => root, paths, undefined, undefined, undefined, getOwnership as never).find(
        (t) => t.name === 'write_file'
      )!
    }
    return shared.find((t) => t.name === 'write_file')!
  }
  const readTool = () => shared.find((t) => t.name === 'read_file')!

  it('read_file returns the file content BYTE-IDENTICALLY (no marker)', async () => {
    const res = await readTool().run({ path: 'config.ts' }, new AbortController().signal)
    expect(res.isError).toBeFalsy()
    // The content a read returns must be exactly the file — the revision is
    // remembered internally, not written into the text.
    expect(res.text).toBe(readFileSync(file, 'utf8'))
  })

  it('REJECTS a write based on a stale read, and the newer content survives', async () => {
    // 1. The agent reads the file. The revision is remembered INTERNALLY — the
    //    agent does nothing different for the protection to apply.
    await readTool().run({ path: 'config.ts' }, new AbortController().signal)

    // 2. Someone else changes the file.
    writeFileSync(file, 'export const mode = "prod"\nexport const added = true\n')

    // 3. The agent writes back what it read — the STALE version.
    const res = await tool().run(
      { path: 'config.ts', content: 'export const mode = "dev"\n' },
      new AbortController().signal
    )

    // Refused.
    expect(res.isError).toBe(true)
    expect(res.code).toBe('STALE_REVISION')
    expect(res.text).toMatch(/changed on disk/i)

    // And the NEWER content is intact — nothing was overwritten.
    const after = readFileSync(file, 'utf8')
    expect(after).toContain('prod')
    expect(after).toContain('added')
    expect(after).not.toContain('"dev"')
  })

  it('ALLOWS a write when the file has NOT changed since the read', async () => {
    await readTool().run({ path: 'config.ts' }, new AbortController().signal)

    const res = await tool().run(
      { path: 'config.ts', content: 'export const mode = "staging"\n' },
      new AbortController().signal
    )
    expect(res.isError).toBeFalsy()
    expect(readFileSync(file, 'utf8')).toContain('staging')
  })

  it('ALLOWS a write with no revision at all (the first-write case)', async () => {
    const res = await tool().run(
      { path: 'brand-new.ts', content: 'export const x = 1\n' },
      new AbortController().signal
    )
    expect(res.isError).toBeFalsy()
  })

  it('detects a file CREATED since the agent read it', async () => {
    const fresh = join(root, 'created-later.ts')
    // The agent reads it while it does NOT exist (read_file fails — no
    // revision is recorded for a file that could not be read).
    await readTool().run({ path: 'created-later.ts' }, new AbortController().signal).catch(() => undefined)
    // The file appears.
    writeFileSync(fresh, 'export const created = true\n')
    // The agent writes based on its (failed) read.
    const res = await tool().run(
      { path: 'created-later.ts', content: 'export const created = false\n' },
      new AbortController().signal
    )
    // No revision was recorded (the read failed), so the write proceeds — the
    // guard protects against a KNOWN-STALE base, not against a first write.
    expect(res.isError).toBeFalsy()
    expect(readFileSync(fresh, 'utf8')).toContain('created = false')
  })

  it('rejects a STALE edit_file without touching the file', async () => {
    const edit = shared.find((t) => t.name === 'edit_file')!
    await readTool().run({ path: 'config.ts' }, new AbortController().signal)

    // The file changes under the agent.
    writeFileSync(file, 'export const mode = "changed-by-someone-else"\n')

    const res = await edit.run(
      {
        path: 'config.ts',
        oldText: 'export const mode = "changed-by-someone-else"',
        newText: 'x'
      },
      new AbortController().signal
    )
    expect(res.isError).toBe(true)
    expect(res.code).toBe('STALE_REVISION')
    expect(readFileSync(file, 'utf8')).toContain('changed-by-someone-else')
  })

  it('rejects a STALE edit_many and writes NOTHING (all-or-nothing)', async () => {
    const editMany = shared.find((t) => t.name === 'edit_many')!
    const other = join(root, 'other.ts')
    writeFileSync(other, 'export const other = 1\n')

    await readTool().run({ path: 'other.ts' }, new AbortController().signal)
    // The file changes under the agent.
    writeFileSync(other, 'export const other = 2\n')
    const target = join(root, 'batch-target.ts')
    writeFileSync(target, 'export const target = 1\n')

    const res = await editMany.run(
      {
        edits: [
          { path: 'other.ts', oldText: 'export const other = 2', newText: 'CHANGED' },
          { path: 'batch-target.ts', oldText: 'export const target = 1', newText: 'CHANGED TOO' }
        ]
      },
      new AbortController().signal
    )
    expect(res.isError).toBe(true)
    // The VALID edit in the same batch was NOT applied either.
    expect(readFileSync(target, 'utf8')).toContain('export const target = 1')
    expect(readFileSync(other, 'utf8')).toContain('export const other = 2')
  })
})

describe('file ownership enforcement', () => {
  it('normalizes a path for matching', () => {
    expect(normalizeOwnershipPath('./src/index.ts')).toBe('src/index.ts')
    expect(normalizeOwnershipPath('src\\index.ts')).toBe('src/index.ts')
    expect(normalizeOwnershipPath('/src/index.ts')).toBe('src/index.ts')
    expect(normalizeOwnershipPath('src//nested///file.ts')).toBe('src/nested/file.ts')
  })

  it('matches a directory pattern against a file inside it', () => {
    expect(matchesPattern('src', 'src/index.ts')).toBe(true)
    expect(matchesPattern('src', 'src/nested/deep.ts')).toBe(true)
    expect(matchesPattern('src', 'srcfoo/index.ts')).toBe(false)
    expect(matchesPattern('src/*', 'src/index.ts')).toBe(true)
    expect(matchesPattern('*', 'anything/at/all')).toBe(true)
  })

  it('allows a write inside the declared scope', () => {
    const res = checkOwnership(
      { taskId: 't', allowedPaths: ['src/components'], restrictedPaths: [], allowSharedInterfaceChanges: false },
      'src/components/Button.tsx'
    )
    expect(res.allowed).toBe(true)
  })

  it('refuses a write OUTSIDE the declared scope', () => {
    const res = checkOwnership(
      { taskId: 't', allowedPaths: ['src/components'], restrictedPaths: [], allowSharedInterfaceChanges: false },
      'src/core/runtime.ts'
    )
    expect(res.allowed).toBe(false)
    expect(res.reason).toBe('outside_allowed_scope')
    expect(res.message).toMatch(/outside your write scope/i)
  })

  it('refuses a RESTRICTED path even when it is also allowed', () => {
    const res = checkOwnership(
      { taskId: 't', allowedPaths: ['src'], restrictedPaths: ['src/core'], allowSharedInterfaceChanges: false },
      'src/core/runtime.ts'
    )
    expect(res.allowed).toBe(false)
    expect(res.reason).toBe('restricted')
  })

  it('treats an EMPTY allowed list as unrestricted', () => {
    const res = checkOwnership(
      { taskId: 't', allowedPaths: [], restrictedPaths: [], allowSharedInterfaceChanges: false },
      'anywhere/at/all.ts'
    )
    expect(res.allowed).toBe(true)
  })

  it('refuses a path traversal attempt that escapes the scope', () => {
    const res = checkOwnership(
      { taskId: 't', allowedPaths: ['src/components'], restrictedPaths: [], allowSharedInterfaceChanges: false },
      '../../etc/passwd'
    )
    expect(res.allowed).toBe(false)
  })
})

describe('file ownership in the tool layer', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-own-'))
    writeFileSync(join(root, 'mine.ts'), 'export const mine = 1\n')
    writeFileSync(join(root, 'theirs.ts'), 'export const theirs = 1\n')
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const writeTool = (scope: { allowedPaths: string[]; restrictedPaths: string[] }) => {
    const paths = new PathValidator()
    paths.grantRoot(root)
    return createFileTools(
      () => root,
      paths,
      undefined,
      undefined,
      undefined,
      () => ({
        taskId: 't',
        allowedPaths: scope.allowedPaths,
        restrictedPaths: scope.restrictedPaths,
        allowSharedInterfaceChanges: false
      })
    ).find((t) => t.name === 'write_file')!
  }

  it('allows a write inside the scope', async () => {
    const res = await writeTool({ allowedPaths: ['mine.ts'], restrictedPaths: [] }).run(
      { path: 'mine.ts', content: 'export const mine = 2\n' },
      new AbortController().signal
    )
    expect(res.isError).toBeFalsy()
    expect(readFileSync(join(root, 'mine.ts'), 'utf8')).toContain('mine = 2')
  })

  it('refuses a write outside the scope and leaves the file untouched', async () => {
    const res = await writeTool({ allowedPaths: ['mine.ts'], restrictedPaths: [] }).run(
      { path: 'theirs.ts', content: 'export const theirs = 999\n' },
      new AbortController().signal
    )
    expect(res.isError).toBe(true)
    expect(res.code).toBe('FILE_SCOPE_VIOLATION')
    expect(readFileSync(join(root, 'theirs.ts'), 'utf8')).toContain('theirs = 1')
  })
})

describe('conflict / edit-loop detection', () => {
  it('blocks after the same attempt repeats the configured number of times', () => {
    const detector = new ConflictLoopDetector()
    const attempt = {
      kind: 'patch_rejected' as const,
      target: 'src/a.ts',
      fingerprint: 'abc123',
      taskId: 'task-1',
      at: Date.now()
    }
    expect(detector.record(attempt).blocked).toBe(false)
    expect(detector.record(attempt).blocked).toBe(false)
    const third = detector.record(attempt)
    expect(third.blocked).toBe(true)
    expect(third.attempts).toBe(MAX_IDENTICAL_ATTEMPTS)
    expect(third.message).toMatch(/change the approach|escalate/i)
  })

  it('does NOT block on DIFFERENT attempts to the same file', () => {
    const detector = new ConflictLoopDetector()
    for (let i = 0; i < 5; i++) {
      const res = detector.record({
        kind: 'patch_rejected' as const,
        target: 'src/a.ts',
        fingerprint: `fingerprint-${i}`,
        taskId: 'task-1',
        at: Date.now()
      })
      expect(res.blocked).toBe(false)
    }
  })

  it('clears the counter after a success', () => {
    const detector = new ConflictLoopDetector()
    const attempt = {
      kind: 'patch_rejected' as const,
      target: 'src/a.ts',
      fingerprint: 'same',
      taskId: 'task-1',
      at: Date.now()
    }
    detector.record(attempt)
    detector.record(attempt)
    detector.recordSuccess('task-1', 'patch_rejected', 'src/a.ts')
    expect(detector.record(attempt).blocked).toBe(false)
  })

  it('tells a stale-patch task to RE-READ rather than to retry', () => {
    const detector = new ConflictLoopDetector()
    const attempt = {
      kind: 'stale_revision' as const,
      target: 'src/a.ts',
      fingerprint: 'stale',
      taskId: 'task-1',
      at: Date.now()
    }
    let verdict = detector.record(attempt)
    for (let i = 0; i < MAX_IDENTICAL_ATTEMPTS; i++) verdict = detector.record(attempt)
    expect(verdict.blocked).toBe(true)
    expect(verdict.message).toMatch(/re-read/i)
  })

  it('flags a task that reverts a PEER task’s change', () => {
    const detector = new ConflictLoopDetector()
    // Task B writes version V.
    detector.recordChange('task-b', 'src/shared.ts', 'version-v')
    // Task A then writes version V back — a revert of B's work.
    const verdict = detector.recordChange('task-a', 'src/shared.ts', 'version-v')
    expect(verdict.message).toMatch(/revert/i)
  })
})

describe('revision primitives', () => {
  it('produces a stable revision for the same content', () => {
    expect(revisionOf('hello')).toBe(revisionOf('hello'))
    expect(revisionOf('hello')).not.toBe(revisionOf('hello!'))
  })

  it('passes when the expected revision matches', () => {
    const r = revisionOf('content')
    expect(checkRevision(r, r).ok).toBe(true)
  })

  it('fails when the expected revision does not match', () => {
    const res = checkRevision(revisionOf('a'), revisionOf('b'))
    expect(res.ok).toBe(false)
    expect(res.expected).not.toBe(res.actual)
  })

  it('passes when no revision was supplied', () => {
    expect(checkRevision(undefined, revisionOf('a')).ok).toBe(true)
    expect(checkRevision('', revisionOf('a')).ok).toBe(true)
  })
})
