import { describe, expect, it, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFileTools } from '../main/agent/tools/builtin/FileTools'
import { PathValidator } from '../main/security/PathValidator'
import { compactToolResults } from '../main/agent/Orchestrator'
import { clampMeta } from '../main/db/repositories/MessageRepository'
import { buildRestored } from '../renderer/main/lib/restoreTimeline'
import type { SessionMessage } from '@shared/ipc'

/**
 * THE INLINE DIFF — one truth about what the agent changed.
 *
 * Four separate defects made the green +N / red -M untrustworthy:
 *
 *  1. THE CARD TEXT AND THE BADGE DISAGREED. The tool result said "~+25/-20
 *     lines" (the size of the REPLACED SNIPPET) while the badge and the diff
 *     view said "+2/-1" (the file's real line diff). Replacing a 20-line block
 *     with a 25-line block that shares 18 lines is +7/-2 on the file — the
 *     snippet arithmetic cannot know that.
 *  2. THE LINE REVEAL WAS LOST whenever the file was already open in another
 *     tab: the Monaco wrapper swaps the model instead of remounting, so the
 *     mount event never fired and the cursor stayed where it was.
 *  3. "No recorded change for that file" was shown for edits that WERE
 *     recorded — the card was showing their +N/-M right next to the toast. The
 *     record existed; only the file TEXT had not been kept.
 *  4. AFTER A RESTART the badges were GONE. The persisted tool trail is one
 *     JSON blob with a hard size cap, and the diff text (both sides of every
 *     file) used to blow straight through it — taking the whole trail, and
 *     with it the counts, down with it.
 */

const readSource = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

describe("the tool card reports the FILE's real line diff", () => {
  let root: string
  let file: string

  const tool = (name: string): ReturnType<typeof createFileTools>[number] => {
    const paths = new PathValidator()
    paths.grantRoot(root)
    const found = createFileTools(() => root, paths).find((t) => t.name === name)
    if (!found) throw new Error(`tool ${name} missing`)
    return found
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-diff-'))
    file = join(root, 'sample.ts')
    writeFileSync(file, ['const a = 1', 'const b = 2', 'const c = 3', 'const d = 4', 'const e = 5'].join('\n'))
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('edit_file: the text and the badge carry the SAME number', async () => {
    const res = await tool('edit_file').run(
      {
        path: 'sample.ts',
        // A 3-line block replaced by a 4-line block that shares 2 lines: the
        // snippet arithmetic says "+4/-3", the file really changed by +1/-1.
        oldText: 'const b = 2\nconst c = 3\nconst d = 4',
        newText: 'const b = 2\nconst c = 3\nconst d = 44\nconst e2 = 5'
      },
      new AbortController().signal
    )
    expect(res.isError).toBeFalsy()
    const diff = res.diffs?.[0]
    expect(diff).toBeDefined()
    // The badge's numbers: the file kept `const a = 1`, `const b = 2`,
    // `const c = 3` and `const e = 5`, so the real change is one line replaced
    // by two (+2/-1) — NOT the "+4/-3" the snippet size suggests.
    expect(diff?.added).toBe(2)
    expect(diff?.removed).toBe(1)
    // The text's numbers — the same ones, never the snippet size.
    expect(res.text).toContain(`+${diff?.added}/-${diff?.removed}`)
    expect(res.text).not.toMatch(/~\+\d+\/-\d+/)
  })

  it('edit_many: the per-file outcome carries the file\'s real line diff', async () => {
    const res = await tool('edit_many').run(
      { edits: [{ path: 'sample.ts', oldText: 'const c = 3', newText: 'const c = 33' }] },
      new AbortController().signal
    )
    expect(res.isError).toBeFalsy()
    const diff = res.diffs?.[0]
    expect(diff?.added).toBe(1)
    expect(diff?.removed).toBe(1)
    expect(res.text).toContain(`+${diff?.added}/-${diff?.removed}`)
  })

  it('the edit really landed (the counts describe the file, not a guess)', async () => {
    await tool('edit_file').run(
      { path: 'sample.ts', oldText: 'const c = 3', newText: 'const c = 33' },
      new AbortController().signal
    )
    expect(readFileSync(file, 'utf8')).toContain('const c = 33')
  })
})

describe('the durable tool trail survives a restart', () => {
  it('keeps the COUNTS of a big diff and sheds only the file text', () => {
    const big = 'x'.repeat(80_000)
    const compact = compactToolResults({
      role: 'user',
      content: '',
      toolResults: [
        {
          toolUseId: 'call_1',
          content: 'Edited big.ts',
          diffs: [{ path: 'big.ts', added: 12, removed: 4, before: big, after: `${big}more`, line: 7 }]
        }
      ]
    })
    const diff = compact.toolResults?.[0]?.diffs?.[0]
    // The counts are what the card shows — they must survive.
    expect(diff?.added).toBe(12)
    expect(diff?.removed).toBe(4)
    expect(diff?.line).toBe(7)
    // The 80k text did not fit the per-diff cap, so it is not carried.
    expect(diff?.before).toBeUndefined()
  })

  it('keeps the COUNTS of EVERY file in a batch, not just the first', () => {
    const compact = compactToolResults({
      role: 'user',
      content: '',
      toolResults: [
        {
          toolUseId: 'call_1',
          content: 'batch',
          diffs: [
            { path: 'a.ts', added: 1, removed: 1, before: 'a', after: 'b', line: 1 },
            { path: 'b.ts', added: 2, removed: 2, before: 'a', after: 'b', line: 2 },
            { path: 'c.ts', added: 3, removed: 3, before: 'a', after: 'b', line: 3 }
          ]
        }
      ]
    })
    const diffs = compact.toolResults?.[0]?.diffs ?? []
    expect(diffs).toHaveLength(3)
    expect(diffs.map((d) => d.added)).toEqual([1, 2, 3])
  })

  it('an oversized meta blob is DEGRADED, never dropped (the badges used to vanish)', () => {
    // A meta blob whose diff text alone is far over the 256 KiB column cap.
    const meta = JSON.stringify({
      toolResults: [
        {
          toolUseId: 'call_1',
          content: 'Edited big.ts',
          diffs: [
            {
              path: 'big.ts',
              added: 12,
              removed: 4,
              before: 'x'.repeat(200_000),
              after: 'y'.repeat(200_000),
              line: 7
            }
          ]
        }
      ]
    })
    expect(Buffer.byteLength(meta, 'utf8')).toBeGreaterThan(256 * 1024)
    const stored = clampMeta(meta)
    expect(stored, 'the trail must not be dropped to NULL').not.toBeNull()
    const parsed = JSON.parse(stored!) as {
      toolResults: Array<{ diffs: Array<{ added: number; removed: number; before?: string }> }>
    }
    // The counts survive — the restored card still shows its +N/-M.
    expect(parsed.toolResults[0]?.diffs[0]?.added).toBe(12)
    expect(parsed.toolResults[0]?.diffs[0]?.removed).toBe(4)
    // The heavy text is what was shed.
    expect(parsed.toolResults[0]?.diffs[0]?.before).toBeUndefined()
  })

  it('a meta blob that already fits is stored verbatim', () => {
    const meta = JSON.stringify({ toolResults: [{ toolUseId: 'c', content: 'ok' }] })
    expect(clampMeta(meta)).toBe(meta)
  })

  it('the restored card keeps its counts (the end-to-end restart path)', () => {
    const messages: SessionMessage[] = [
      { role: 'user', content: 'edit it', createdAt: 1 },
      {
        role: 'assistant',
        content: '',
        createdAt: 2,
        toolUses: [{ id: 'call_1', name: 'edit_file', input: { path: 'src/app.ts' } }]
      },
      {
        role: 'user',
        content: '',
        createdAt: 3,
        toolResults: [
          {
            toolUseId: 'call_1',
            content: 'Edited src/app.ts',
            diffs: [{ path: 'src/app.ts', added: 7, removed: 2, line: 42 }]
          }
        ]
      }
    ]
    const tasks = buildRestored(messages, 'code', () => 'id')
    const tool = tasks[0]?.items.find((i) => i.kind === 'tool')
    if (tool?.kind !== 'tool') throw new Error('no tool item')
    expect(tool.diffs[0]?.added).toBe(7)
    expect(tool.diffs[0]?.removed).toBe(2)
    // The line the editor jumps to.
    expect(tool.diffs[0]?.line).toBe(42)
  })
})

describe('the renderer wiring (source-level — this repo has no jsdom)', () => {
  const workspace = readSource('../renderer/main/views/CodeWorkspace.tsx')

  it('applies the pending reveal when the shown file CHANGES, not only on mount', () => {
    // The bug: `onMount` fires only when the editor component mounts, and the
    // Monaco wrapper keeps the instance alive across tab switches (it swaps
    // the model). So opening a file that was already open in another tab
    // switched the file and never moved the cursor.
    const effect = workspace.slice(
      workspace.indexOf('// Apply a pending reveal whenever the shown file changes'),
      workspace.indexOf('// Reveal a file the agent is working on')
    )
    expect(effect).toMatch(/pending\.path !== activePath/)
    expect(effect).toMatch(/\[activePath, content, applyPendingReveal\]/)
  })

  it('the reveal is applied by the mount handler too', () => {
    expect(workspace).toMatch(/onMount=\{\(ed\) => \{[\s\S]{0,400}applyPendingReveal\(ed\)/)
  })

  it('tells "no recorded change" apart from "recorded, but the text was not kept"', () => {
    expect(workspace).toMatch(/No recorded change for that file/)
    // The two are different facts and must not share one message.
    expect(workspace).toMatch(/too large to keep a copy of/)
    const toast = workspace.slice(
      workspace.indexOf('let record: {'),
      workspace.indexOf('const show = (afterText: string)')
    )
    expect(toast).toMatch(/if \(!record\)/)
    expect(toast).toMatch(/if \(before === undefined\)/)
  })

  it('looks the change up by TOOL id first, so the right edit is shown', () => {
    expect(workspace).toMatch(/if \(toolId && item\.toolId !== toolId\) continue/)
    expect(workspace).toMatch(/item\.diffs\.find\(\(d\) => resolveAbs(For\(d\.path, taskId\)|\(d\.path\)) === abs\)/)
  })
})
