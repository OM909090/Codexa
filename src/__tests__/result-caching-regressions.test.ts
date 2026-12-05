import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '@shared/types'
import { revisionOf } from '@shared/fileRevision'
import { Orchestrator, compactToolResults, summarizeLargeToolResult } from '../main/agent/Orchestrator'
import {
  dedupKeyFor,
  dedupMarker,
  isDedupCacheable,
  isDedupEligible,
  stableFingerprint,
  stripDedupMarker,
  ToolResultDedupCache
} from '../main/agent/toolResultCache'
import { createFileTools } from '../main/agent/tools/builtin/FileTools'
import { PathValidator } from '../main/security/PathValidator'
import { EventBus } from '../main/core/EventBus'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import type { IProviderService } from '../main/contracts'
import type { Tool } from '../main/agent/types'

/**
 * Result / file caching (audit R2) — regression pins.
 *
 * Three mechanisms, one file:
 *   (a) the per-run READ cache in FileTools: a repeat full read of an
 *       unchanged file in the same run returns "[unchanged since step N]"
 *       instead of re-reading disk and re-sending the content;
 *   (b) the large-result SUMMARY in compactToolResults: a result over the
 *       16k spill threshold enters durable history as head + tail + counts
 *       + spill path, not as the capped head re-sent verbatim;
 *   (c) the per-run DEDUP cache in the Orchestrator: an identical pure read
 *       (search_files / list_dir) returns the cached result, marked
 *       "[cached result from step N]", instead of re-executing — without
 *       hiding a real loop from the loop detector.
 *
 * Style follows the project pattern: pure-module behaviour where the module
 * is pure, the temp-dir harness from edit-revision-registry.test.ts for the
 * file tools, and the recording-provider harness from
 * tool-catalog-bypass.test.ts for the orchestrator seam.
 *
 * NOT run here (no `node_modules` in this copy): `vitest run
 * src/__tests__/result-caching-regressions.test.ts` once dependencies are
 * installed.
 */

// ── (a) fingerprint + dedup cache (pure units) ─────────────────────────────

describe('stableFingerprint', () => {
  it('is order-independent at every level, including nested objects', () => {
    expect(stableFingerprint({ b: 1, a: 2 })).toBe(stableFingerprint({ a: 2, b: 1 }))
    expect(stableFingerprint({ x: { b: 1, a: 2 } })).toBe(stableFingerprint({ x: { a: 2, b: 1 } }))
    expect(stableFingerprint({ edits: [{ path: 'a', text: 'x' }, { path: 'b', text: 'y' }] })).toBe(
      stableFingerprint({ edits: [{ text: 'x', path: 'a' }, { text: 'y', path: 'b' }] })
    )
  })

  it('distinguishes different values, and array order (which is meaningful)', () => {
    expect(stableFingerprint({ a: 1 })).not.toBe(stableFingerprint({ a: 2 }))
    expect(stableFingerprint({ a: [1, 2] })).not.toBe(stableFingerprint({ a: [2, 1] }))
  })

  it('strips orchestrator-injected `__` keys, so the step/scope never splits a call', () => {
    expect(stableFingerprint({ a: 1, __scope: 'code', __step: 3 })).toBe(stableFingerprint({ a: 1, __scope: 'code', __step: 9 }))
    expect(stableFingerprint({ a: 1 })).toBe(stableFingerprint({ a: 1, __taskId: 't-1' }))
  })

  it('dedupKeyFor prefixes the tool name', () => {
    expect(dedupKeyFor('search_files', { query: 'x' })).not.toBe(dedupKeyFor('list_dir', { query: 'x' }))
    expect(dedupKeyFor('search_files', { query: 'x' })).toBe(dedupKeyFor('search_files', { query: 'x' }))
  })
})

describe('dedup allowlist rule', () => {
  it('admits only search_files / list_dir, non-destructive and parallel-safe', () => {
    expect(isDedupEligible('search_files', false, true)).toBe(true)
    expect(isDedupEligible('list_dir', false, true)).toBe(true)
    // Destructive for this input, or not parallel-safe: never deduped.
    expect(isDedupEligible('search_files', true, true)).toBe(false)
    expect(isDedupEligible('search_files', false, false)).toBe(false)
    // read_file has its own revision-aware cache — never deduped here.
    expect(isDedupEligible('read_file', false, true)).toBe(false)
    // Mutating, polling, wall-clock and MCP tools are never deduped.
    expect(isDedupEligible('write_file', true, false)).toBe(false)
    expect(isDedupEligible('run_command', true, false)).toBe(false)
    expect(isDedupEligible('render_status', false, true)).toBe(false)
    expect(isDedupEligible('get_window_state', false, true)).toBe(false)
    expect(isDedupEligible('mcp__github__search_issues', false, true)).toBe(false)
    expect(isDedupEligible('load_tools', false, true)).toBe(false)
  })

  it('only plain successful text results are cacheable', () => {
    expect(isDedupCacheable({ text: 'ok' })).toBe(true)
    expect(isDedupCacheable({ text: 'boom', isError: true })).toBe(false)
    expect(isDedupCacheable({ text: 'img', images: ['data:image/png;base64,xx'] })).toBe(false)
    expect(isDedupCacheable({ text: 'm', media: [{ kind: 'image', path: 'x.png', id: 'm-1', mime: 'image/png', name: 'x.png', size: 1024, source: 'local' }] })).toBe(false)
    expect(isDedupCacheable({ text: 'd', diffs: [{ path: 'a', added: 1, removed: 0 }] })).toBe(false)
  })
})

describe('ToolResultDedupCache', () => {
  it('stores per run and isolates runs from each other', () => {
    const cache = new ToolResultDedupCache()
    cache.set('task-1', 'k', { text: 'one' }, 3)
    expect(cache.get('task-1', 'k')).toEqual({ result: { text: 'one' }, step: 3 })
    expect(cache.get('task-2', 'k')).toBeUndefined()
    cache.clearTask('task-1')
    expect(cache.get('task-1', 'k')).toBeUndefined()
  })

  it('evicts the oldest entry past the per-run bound', () => {
    const cache = new ToolResultDedupCache()
    for (let i = 0; i < 101; i++) cache.set('t', `k${i}`, { text: `v${i}` }, 1)
    expect(cache.get('t', 'k0')).toBeUndefined()
    expect(cache.get('t', 'k100')).toEqual({ result: { text: 'v100' }, step: 1 })
  })
})

describe('dedup marker', () => {
  it('round-trips: the marker strips back to the original text', () => {
    const original = 'line one\nline two'
    const marked = `${dedupMarker(3)}\n${original}`
    expect(marked.startsWith('[cached result from step 3 — identical call, not re-executed]')).toBe(true)
    expect(stripDedupMarker(marked)).toBe(original)
  })

  it('strip is a no-op on unmarked text', () => {
    expect(stripDedupMarker('plain result')).toBe('plain result')
    expect(stripDedupMarker('[cached result from step 3 — identical call, not re-executed]')).toBe(
      '[cached result from step 3 — identical call, not re-executed]'
    ) // no trailing newline: not a marker line
  })
})

// ── (b) large-result summary ───────────────────────────────────────────────

function spilledResult(totalChars: number, totalLines: number, spillPath: string, keptLines: number): string {
  const kept = Array.from({ length: keptLines }, (_, i) => `line ${i + 1} — some content here to fill the result out to sixty-plus chars`).join('\n')
  const omittedChars = Math.max(0, totalChars - kept.length)
  const omittedLines = Math.max(0, totalLines - keptLines)
  return (
    kept +
    `\n\n--- [TOOL OUTPUT CEILING: ${totalChars} chars / ${totalLines} lines total; ${omittedChars} chars / ${omittedLines} lines omitted] ---\n` +
    `Full output was saved to \`${spillPath}\` so nothing is lost. ` +
    'Use `read_file` (with `startLine`/`endLine`) or `search_files` on that path if you need to inspect or verify the remaining content — never guess omitted lines.'
  )
}

describe('summarizeLargeToolResult', () => {
  it('returns null at or below the 16k spill threshold', () => {
    expect(summarizeLargeToolResult('small')).toBeNull()
    expect(summarizeLargeToolResult('x'.repeat(16_000))).toBeNull()
    expect(summarizeLargeToolResult('x'.repeat(16_001))).not.toBeNull()
  })

  it('summarises a spilled result: head + tail + counts + spill path, no middle, no footer', () => {
    const spill = '/tmp/codexa-tool-outputs/read_file-1234-ab12.txt'
    const summary = summarizeLargeToolResult(spilledResult(84_213, 1_204, spill, 300))
    expect(summary).not.toBeNull()
    const s = summary!
    expect(s).toContain('[tool result summarised for history: 84213 chars / 1204 lines total]')
    expect(s).toContain('--- first 30 lines ---')
    expect(s).toContain('line 1 — some content')
    expect(s).toContain('line 30 — some content')
    expect(s).not.toContain('line 150 — some content') // middle is omitted
    expect(s).toContain('--- last 10 lines (lines 291–300 of 1204) ---')
    expect(s).toContain('line 300 — some content')
    expect(s).toContain(`[full output saved to \`${spill}\``)
    expect(s).not.toContain('[TOOL OUTPUT CEILING') // the registry marker is not quoted twice
    expect(s.length).toBeLessThan(16_000)
  })

  it('says plainly when there is no spill file (ceiling overridden)', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `row ${i + 1} — ${'y'.repeat(60)}`).join('\n')
    const s = summarizeLargeToolResult(lines)!
    expect(s).toContain('[no spill file for this result — re-run the tool or read the source file for any other part; never guess omitted lines]')
    expect(s).toContain('--- first 30 lines ---')
    expect(s).toContain('--- last 10 lines (lines 291–300 of 300) ---')
  })

  it('still marks omission when the kept text is few very long lines', () => {
    const lines = Array.from({ length: 5 }, (_, i) => `L${i} ${'z'.repeat(4_000)}`).join('\n')
    const s = summarizeLargeToolResult(lines)!
    expect(s).toContain('omitted after the lines above')
    expect(s.length).toBeLessThan(16_000)
  })

  it('bounds a single pathological line instead of carrying it', () => {
    const s = summarizeLargeToolResult('q'.repeat(20_000))!
    expect(s.length).toBeLessThan(8_000)
    expect(s).toContain('…')
  })
})

describe('compactToolResults', () => {
  const msg = (content: string, toolUseId = 'c1', isError = false) => ({
    role: 'user' as const,
    content: '',
    toolResults: [{ toolUseId, content, isError }]
  })

  it('keeps small results verbatim, pairing and flags intact', () => {
    const out = compactToolResults(msg('hello', 'c9', true))
    expect(out.toolResults).toHaveLength(1)
    expect(out.toolResults![0]!.content).toBe('hello')
    expect(out.toolResults![0]!.toolUseId).toBe('c9')
    expect(out.toolResults![0]!.isError).toBe(true)
  })

  it('summarises a large result and keeps its diffs', () => {
    const big = spilledResult(84_213, 1_204, '/tmp/codexa-tool-outputs/x.txt', 300)
    const out = compactToolResults({
      role: 'user',
      content: '',
      toolResults: [{ toolUseId: 'c1', content: big, diffs: [{ path: 'a.ts', added: 3, removed: 1 }] }]
    })
    const r = out.toolResults![0]!
    expect(r.content).toContain('[tool result summarised for history:')
    expect(r.content).not.toContain('line 150 — some content')
    expect(r.diffs).toEqual([{ path: 'a.ts', added: 3, removed: 1 }])
  })

  it('passes through a message with no tool results', () => {
    const m = { role: 'user' as const, content: 'hi' }
    expect(compactToolResults(m)).toBe(m)
  })
})

// ── (a) read cache, via the real file tools ────────────────────────────────

describe('read_file per-run cache', () => {
  let root: string
  let tools: ReturnType<typeof createFileTools>
  const run = (name: string, input: Record<string, unknown>) => {
    const t = tools.find((t) => t.name === name)!
    return t.run(input, new AbortController().signal)
  }
  const content = 'export const a = 1\nline2\nline3\n'

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-read-cache-'))
    writeFileSync(join(root, 'a.ts'), content)
    writeFileSync(join(root, 'b.ts'), 'export const b = 1\nline2\n')
    const paths = new PathValidator()
    paths.grantRoot(root)
    tools = createFileTools(() => root, paths)
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('second full read in the same run returns the unchanged note, not the content', async () => {
    const first = await run('read_file', { path: 'a.ts', __taskId: 'run-1', __step: 3 })
    expect(first.text).toBe(content)
    const second = await run('read_file', { path: 'a.ts', __taskId: 'run-1', __step: 9 })
    expect(second.isError).toBeFalsy()
    expect(second.text).toBe(
      `[unchanged since step 3] "a.ts" (revision ${revisionOf(content)}) — content already in this conversation; use the earlier read, or re-read with offset/limit for a specific range.`
    )
  })

  it('a different run re-reads the file (per-run scope, not per-process)', async () => {
    await run('read_file', { path: 'a.ts', __taskId: 'run-2', __step: 1 })
    const second = await run('read_file', { path: 'a.ts', __taskId: 'run-3', __step: 1 })
    expect(second.text).toBe(content)
  })

  it('an agent write between reads invalidates the cache (revision bump)', async () => {
    await run('read_file', { path: 'b.ts', __taskId: 'run-4', __step: 1 })
    const edited = await run('edit_file', { path: 'b.ts', oldText: 'line2', newText: 'line2-edited', __taskId: 'run-4', __step: 2 })
    expect(edited.isError).toBeFalsy()
    const second = await run('read_file', { path: 'b.ts', __taskId: 'run-4', __step: 3 })
    expect(second.text).toContain('line2-edited')
    expect(second.text).not.toContain('unchanged since')
  })

  it('a foreign write between reads invalidates the cache (stat moved)', async () => {
    await run('read_file', { path: 'a.ts', __taskId: 'run-5', __step: 1 })
    writeFileSync(join(root, 'a.ts'), 'export const a = 99\nline2\nline3\nline4-extra\n')
    const second = await run('read_file', { path: 'a.ts', __taskId: 'run-5', __step: 2 })
    expect(second.text).toContain('export const a = 99')
    expect(second.text).not.toContain('unchanged since')
    // Restore for the other tests.
    writeFileSync(join(root, 'a.ts'), content)
  })

  it('without a task id there is no caching at all (fail-safe: re-read)', async () => {
    const first = await run('read_file', { path: 'a.ts', __step: 1 })
    expect(first.text).toBe(content)
    const second = await run('read_file', { path: 'a.ts', __step: 2 })
    expect(second.text).toBe(content)
  })

  it('ranged reads never populate the cache and never get the note', async () => {
    const ranged = await run('read_file', { path: 'a.ts', offset: 2, limit: 1, __taskId: 'run-6', __step: 1 })
    expect(ranged.text).toBe('[lines 2–2 of 4]\nline2')
    // A full read after a ranged read still reads disk (the slice is not the content).
    const full = await run('read_file', { path: 'a.ts', __taskId: 'run-6', __step: 2 })
    expect(full.text).toBe(content)
    // And a ranged read after a full read re-reads the slice (no note).
    const ranged2 = await run('read_file', { path: 'a.ts', offset: 1, limit: 1, __taskId: 'run-6', __step: 3 })
    expect(ranged2.text).toBe('[lines 1–1 of 4]\nexport const a = 1')
  })

  it('a deleted file errors instead of serving a stale note', async () => {
    await run('read_file', { path: 'b.ts', __taskId: 'run-7', __step: 1 })
    rmSync(join(root, 'b.ts'), { force: true })
    const second = await run('read_file', { path: 'b.ts', __taskId: 'run-7', __step: 2 })
    expect(second.isError).toBe(true)
    writeFileSync(join(root, 'b.ts'), 'export const b = 1\nline2\n')
  })

  it('batch reads cache per file', async () => {
    const first = await run('read_file', { paths: ['a.ts', 'b.ts'], __taskId: 'run-8', __step: 1 })
    expect(first.text).toContain('export const a = 1')
    const second = await run('read_file', { paths: ['a.ts', 'b.ts'], __taskId: 'run-8', __step: 2 })
    expect(second.text).toContain('[unchanged since step 1] "a.ts"')
    expect(second.text).toContain('[unchanged since step 1] "b.ts"')
    expect(second.text).not.toContain('export const a = 1')
  })
})

// ── (c) dedup, end to end through the orchestrator ─────────────────────────

function countingTool(
  name: string,
  opts: { destructive: boolean; parallelSafe?: boolean },
  calls: { name: string; count: number }[],
  text = 'search hit 1\nsearch hit 2'
): Tool {
  return {
    name,
    description: `counting ${name}`,
    inputSchema: { type: 'object', properties: {} },
    workspaces: 'all',
    destructive: opts.destructive,
    ...(opts.parallelSafe ? { parallelSafe: true } : {}),
    run: async () => {
      const entry = calls.find((c) => c.name === name) ?? { name, count: 0 }
      if (!calls.includes(entry)) calls.push(entry)
      entry.count++
      return { text }
    }
  }
}

type StreamEvent = { type: string; [k: string]: unknown }

function scriptedProvider(scripts: StreamEvent[][]): IProviderService {
  let call = 0
  return {
    listModels: async () => [],
    modelVision: () => 'unknown' as const,
    contextWindowFor: () => 128_000,
    stream: async function* (_messages: unknown, tools: unknown) {
      void tools
      call++
      for (const e of scripts[call - 1] ?? [{ type: 'text', text: 'done' }, { type: 'stop' }]) {
        yield e as never
      }
    }
  } as unknown as IProviderService
}

function toolStep(toolId: string, name: string, input: Record<string, unknown>): StreamEvent[] {
  return [
    { type: 'tool_use', toolId, toolName: name },
    { type: 'tool_input', toolId, inputJson: JSON.stringify(input) },
    { type: 'stop' }
  ]
}

function toolResults(events: AgentEvent[]): Array<Extract<AgentEvent, { type: 'tool_result' }>> {
  return events.filter((e): e is Extract<AgentEvent, { type: 'tool_result' }> => e.type === 'tool_result')
}

describe('orchestrator dedup', () => {
  it('second identical search_files returns the cached result, marked, without re-executing', async () => {
    const calls: { name: string; count: number }[] = []
    const registry = new ToolRegistry()
    registry.registerAll([
      countingTool('search_files', { destructive: false, parallelSafe: true }, calls, 'hit alpha\nhit beta'),
      countingTool('list_dir', { destructive: false, parallelSafe: true }, calls, 'src/\nREADME.md'),
      countingTool('read_file', { destructive: false, parallelSafe: true }, calls, 'file content')
    ])
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    const orch = new Orchestrator(
      scriptedProvider([
        toolStep('c1', 'search_files', { query: 'alpha' }),
        toolStep('c2', 'list_dir', { path: '.' }),
        toolStep('c3', 'search_files', { query: 'alpha' })
      ]),
      registry,
      bus
    )

    await orch.run({
      taskId: 'dedup-1',
      workspace: 'code',
      prompt: 'find alpha twice',
      signal: new AbortController().signal
    })

    expect(calls.find((c) => c.name === 'search_files')?.count).toBe(1)
    expect(calls.find((c) => c.name === 'list_dir')?.count).toBe(1)
    const results = toolResults(events)
    expect(results).toHaveLength(3)
    expect(results[0]!.result).toBe('hit alpha\nhit beta')
    expect(results[0]!.isError).toBeFalsy()
    expect(results[2]!.result).toBe('[cached result from step 1 — identical call, not re-executed]\nhit alpha\nhit beta')
    expect(results[2]!.isError).toBeFalsy()
  })

  it('a successful write between two identical searches invalidates the dedup cache', async () => {
    const calls: { name: string; count: number }[] = []
    const registry = new ToolRegistry()
    registry.registerAll([
      countingTool('search_files', { destructive: false, parallelSafe: true }, calls, 'hit alpha'),
      countingTool('write_file', { destructive: true }, calls, 'Wrote x.ts')
    ])
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    const orch = new Orchestrator(
      scriptedProvider([
        toolStep('c1', 'search_files', { query: 'alpha' }),
        toolStep('c2', 'write_file', { path: 'x.ts', content: 'hello' }),
        toolStep('c3', 'search_files', { query: 'alpha' })
      ]),
      registry,
      bus
    )

    await orch.run({
      taskId: 'dedup-2',
      workspace: 'code',
      prompt: 'search, write, search again',
      signal: new AbortController().signal
    })

    expect(calls.find((c) => c.name === 'search_files')?.count).toBe(2)
    const results = toolResults(events)
    expect(results[2]!.result).toBe('hit alpha')
    expect(results[2]!.result).not.toContain('cached result from step')
  })

  it('three identical searches in a row are still loop-blocked on the third — dedup hides nothing', async () => {
    const calls: { name: string; count: number }[] = []
    const registry = new ToolRegistry()
    registry.registerAll([countingTool('search_files', { destructive: false, parallelSafe: true }, calls, 'same hit')])
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
    const orch = new Orchestrator(
      scriptedProvider([
        toolStep('c1', 'search_files', { query: 'loop' }),
        toolStep('c2', 'search_files', { query: 'loop' }),
        toolStep('c3', 'search_files', { query: 'loop' })
      ]),
      registry,
      bus
    )

    await orch.run({
      taskId: 'dedup-3',
      workspace: 'code',
      prompt: 'search the same thing three times',
      signal: new AbortController().signal
    })

    // Only the first call executed; the second was a dedup hit; the third was
    // refused by the loop guard — the marker is stripped before settling, so
    // the detector fingerprints the hit exactly like the original execution.
    expect(calls.find((c) => c.name === 'search_files')?.count).toBe(1)
    const results = toolResults(events)
    expect(results).toHaveLength(3)
    expect(results[1]!.result).toContain('[cached result from step 1 — identical call, not re-executed]')
    expect(results[2]!.isError).toBe(true)
    expect(results[2]!.result).toContain('detected repetitive loop')
  })

  it('a repeat read_file through the real file tools returns the unchanged note (step injected)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cdx-read-cache-e2e-'))
    try {
      writeFileSync(join(root, 'a.ts'), 'export const a = 1\nline2\nline3\n')
      const paths = new PathValidator()
      paths.grantRoot(root)
      const registry = new ToolRegistry()
      registry.registerAll(createFileTools(() => root, paths))
      const events: AgentEvent[] = []
      const bus = new EventBus()
      bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
      const orch = new Orchestrator(
        scriptedProvider([
          toolStep('c1', 'read_file', { path: 'a.ts' }),
          toolStep('c2', 'read_file', { path: 'a.ts' })
        ]),
        registry,
        bus
      )

      await orch.run({
        taskId: 'dedup-4',
        workspace: 'code',
        prompt: 'read a.ts twice',
        signal: new AbortController().signal
      })

      const results = toolResults(events)
      expect(results).toHaveLength(2)
      expect(results[0]!.result).toContain('export const a = 1')
      expect(results[1]!.result).toContain('[unchanged since step 1] "a.ts"')
      expect(results[1]!.result).not.toContain('export const a = 1')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
