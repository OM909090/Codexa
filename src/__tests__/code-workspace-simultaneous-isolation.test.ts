import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatService } from '../main/chat/ChatService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import type { IOrchestrator, RunOptions } from '../main/contracts'
import type { Tool } from '../main/agent/types'
import {
  BATCH_READ_CONCURRENCY,
  BATCH_READ_MAX_FILES,
  batchBudgetReached,
  batchOmittedNote,
  planBatchRead,
  splitWaves
} from '@shared/batchRead'
import { countVisibleFiles, filterFileTree } from '@shared/fileTree'
import { fileIconColor, languageForPath } from '@shared/fileKind'
import { agentEventIsForShownSession } from '@shared/types'
import { workspaceRootDirs, resolveWorkspaceRoot } from '../main/agent/tools/workspaceRoots'
import type { FileNode } from '@shared/ipc'

/**
 * CODE WORKSPACE — SIMULTANEOUS-AGENT NO-COLLISION PROOF.
 *
 * The user's question: "prove simultaneous running agents never collide / leak
 * context or outputs to other sessions or other workspaces".
 *
 * This is the single proof suite that ties the four isolation layers together
 * while they are all LIVE at once:
 *   1. ChatService session-scoped keys (multi-session workspaces run concurrently)
 *   2. MemoryService per-scope windows (prompts never cross scopes)
 *   3. SessionService task→session binding (tool events attribute to the owning
 *      session only; ghosts mutate nothing)
 *   4. ToolRegistry execute authorization (naming a tool is not enough to run it)
 *   5. Renderer event routing predicate (agentEventIsForShownSession)
 *   6. Batch-read contract (shared cap/waves/budget — the "batch reading files"
 *      tool the request asks for) + explorer filter + file-kind coverage
 *      (the "very small missing features" shipped with this change).
 */

function harness() {
  const bus = new EventBus()
  const sessions = new SessionService(null, bus, null)
  const memory = new MemoryService(null)
  const predicates = new Map<string, () => boolean>()
  const resolvers = new Map<string, () => void>()
  const memKeys = new Map<string, string>()
  const workspaces = new Map<string, string>()
  const orchestrator: IOrchestrator = {
    run: (opts: RunOptions) => {
      predicates.set(opts.taskId, () => opts.isSuperseded?.() ?? false)
      memKeys.set(opts.taskId, opts.memoryKey ?? '')
      workspaces.set(opts.taskId, opts.workspace)
      return new Promise<void>((resolve) => resolvers.set(opts.taskId, resolve))
    }
  }
  return {
    chat: new ChatService(orchestrator, memory, sessions, bus),
    sessions,
    memory,
    bus,
    isSuperseded: (taskId: string) => predicates.get(taskId)?.() ?? false,
    finish: (taskId: string) => resolvers.get(taskId)?.(),
    memKeyOf: (taskId: string) => memKeys.get(taskId),
    wsOf: (taskId: string) => workspaces.get(taskId)
  }
}

function tool(name: string, workspaces: Tool['workspaces']): Tool {
  return {
    name,
    description: 'test tool',
    workspaces,
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    run: () => Promise.resolve({ text: `${name} RAN` })
  }
}

const sig = (): AbortSignal => new AbortController().signal

describe('simultaneous agents across sessions AND workspaces never collide', () => {
  it('three in-flight runs (code-A, code-B, assistant) keep distinct keys, memories, and liveness', async () => {
    const h = harness()
    // Session A starts and stays running.
    const a = await h.chat.start('code', 'long task in code session A')
    expect(h.isSuperseded(a.taskId)).toBe(false)
    // A second code session starts while A is still in flight.
    h.sessions.create('code')
    const b = await h.chat.start('code', 'unrelated task in code session B')
    // An assistant run starts while BOTH code runs are in flight.
    const c = await h.chat.start('assistant', 'assistant task while code runs twice')

    // All three are live at once — none superseded another.
    expect(h.isSuperseded(a.taskId)).toBe(false)
    expect(h.isSuperseded(b.taskId)).toBe(false)
    expect(h.isSuperseded(c.taskId)).toBe(false)
    expect(h.chat.isTaskActive(a.taskId)).toBe(true)
    expect(h.chat.isTaskActive(b.taskId)).toBe(true)
    expect(h.chat.isTaskActive(c.taskId)).toBe(true)
    expect(new Set([a.taskId, b.taskId, c.taskId]).size).toBe(3)

    // Distinct orchestrator scopes → distinct memory windows.
    const keyA = h.memKeyOf(a.taskId)!
    const keyB = h.memKeyOf(b.taskId)!
    const keyC = h.memKeyOf(c.taskId)!
    expect(keyA).toBeTruthy()
    expect(keyB).toBeTruthy()
    expect(keyC).toBeTruthy()
    expect(new Set([keyA, keyB, keyC]).size).toBe(3)
    expect(h.wsOf(a.taskId)).toBe('code')
    expect(h.wsOf(b.taskId)).toBe('code')
    expect(h.wsOf(c.taskId)).toBe('assistant')

    // No prompt crossed into another window — even while all three ran together.
    expect(h.memory.recall(keyA).map((m) => m.content)).toEqual(['long task in code session A'])
    expect(h.memory.recall(keyB).map((m) => m.content)).toEqual(['unrelated task in code session B'])
    expect(h.memory.recall(keyC).map((m) => m.content)).toEqual(['assistant task while code runs twice'])

    h.finish(a.taskId)
    h.finish(b.taskId)
    h.finish(c.taskId)
  })

  it('20 sequential session pairs keep distinct keys with zero cross-writes (spec 20-iteration separation)', async () => {
    // Req 9.1/9.5 shape: identical prompts in distinct sessions must still
    // separate. Twenty pairs run back-to-back with byte-identical task text in
    // the SAME ChatService (one shared MemoryService, like production).
    // Keys must differ per pair, and — the actual no-leak invariant — the
    // second session's window must contain ONLY its own prompt: zero content
    // from the first session's window may appear there, and vice versa.
    // (Same-session resends intentionally supersede and share a window — that
    // is single-flight continuity, not a leak — so each pair uses a FRESH
    // harness-equivalent session pair, asserted cross-wise, not by reusing one
    // long-lived conversation.)
    for (let i = 0; i < 20; i++) {
      const h = harness()
      const first = await h.chat.start('code', 'identical prompt')
      h.sessions.create('code')
      const second = await h.chat.start('code', 'identical prompt')
      const keyFirst = h.memKeyOf(first.taskId)!
      const keySecond = h.memKeyOf(second.taskId)!
      expect(keyFirst).toBeTruthy()
      expect(keySecond).toBeTruthy()
      expect(keyFirst).not.toBe(keySecond)
      const firstContents = h.memory.recall(keyFirst).map((m) => m.content)
      const secondContents = h.memory.recall(keySecond).map((m) => m.content)
      // Each window holds its own prompt…
      expect(firstContents).toContain('identical prompt')
      expect(secondContents).toEqual(['identical prompt'])
      // …and the second window contains nothing from any other session: its
      // single entry is exactly its own prompt (length 1 proves no cross-write
      // appended a foreign turn into it).
      expect(secondContents).toHaveLength(1)
      h.finish(first.taskId)
      h.finish(second.taskId)
    }
  })

  it('tool events attribute to the owning session only; a ghost task mutates nothing', async () => {
    const h = harness()
    const a = await h.chat.start('code', 'session A work')
    h.sessions.create('code')
    const b = await h.chat.start('code', 'session B work')
    // listState() reports only the ACTIVE session for the workspace (B, created
    // second) — so per-session attribution must be read via sessionForTask +
    // the bound session's record, never via the workspace-active slot. Reading
    // through listState here would assert against B's counter for A's event.
    const sessionOf = (taskId: string): string => h.sessions.sessionForTask(taskId)!
    const toolCountOfSession = (sessionId: string): number =>
      (h.sessions as unknown as { records: Map<string, { toolCount: number }> }).records.get(sessionId)?.toolCount ?? -1
    const sessionA = sessionOf(a.taskId)
    const sessionB = sessionOf(b.taskId)
    expect(sessionA).toBeTruthy()
    expect(sessionB).toBeTruthy()
    expect(sessionA).not.toBe(sessionB)
    expect(toolCountOfSession(sessionA)).toBe(0)
    expect(toolCountOfSession(sessionB)).toBe(0)

    // Ghost: bound to nothing — must not bump either session.
    h.bus.emit('agent:event', {
      type: 'tool_call',
      taskId: 'ghost-task',
      workspace: 'code',
      toolId: 'x',
      name: 'read_file',
      input: {}
    })
    expect(toolCountOfSession(sessionA)).toBe(0)
    expect(toolCountOfSession(sessionB)).toBe(0)

    // A's own tool call attributes to A's bound session only — B untouched.
    h.bus.emit('agent:event', {
      type: 'tool_call',
      taskId: a.taskId,
      workspace: 'code',
      toolId: 'y',
      name: 'read_file',
      input: {}
    })
    expect(toolCountOfSession(sessionA)).toBe(1)
    expect(toolCountOfSession(sessionB)).toBe(0)
    // B's memory window is untouched by A's tool traffic.
    const keyB = h.memKeyOf(b.taskId)!
    expect(h.memory.recall(keyB).map((m) => m.content)).toEqual(['session B work'])

    h.finish(a.taskId)
    h.finish(b.taskId)
  })

  it('renderer routing drops only genuine known-vs-known session mismatches', () => {
    // Same predicate the renderer's useAgentStream reducer uses.
    expect(agentEventIsForShownSession('ws:code-AAA', 'ws:code-BBB')).toBe(false)
    expect(agentEventIsForShownSession('ws:code-AAA', 'ws:code-AAA')).toBe(true)
    // Fails OPEN on both unknowns — single-session surfaces never stamp.
    expect(agentEventIsForShownSession(undefined, 'ws:code-AAA')).toBe(true)
    expect(agentEventIsForShownSession('ws:code-AAA', null)).toBe(true)
    expect(agentEventIsForShownSession(undefined, undefined)).toBe(true)
  })

  it('workspace data roots are distinct per workspace so file outputs never collide', async () => {
    const dirs = workspaceRootDirs('/home/u')
    expect(new Set(Object.values(dirs)).size).toBe(4)
    // Code follows the open project; every other workspace stays in its own folder.
    expect(resolveWorkspaceRoot('code', '/home/u/projects/app', '/home/u', dirs)).toBe('/home/u/projects/app')
    expect(resolveWorkspaceRoot('assistant', '/home/u/projects/app', '/home/u', dirs)).toBe(dirs.assistant)
    expect(resolveWorkspaceRoot('telegram', '/home/u/projects/app', '/home/u', dirs)).toBe(dirs.telegram)
    expect(resolveWorkspaceRoot('whatsapp', '/home/u/projects/app', '/home/u', dirs)).toBe(dirs.whatsapp)
  })

  it('ToolRegistry authorizes per-workspace at execute time — simultaneous callers cannot borrow each other\'s tools', async () => {
    const reg = new ToolRegistry()
    reg.register(tool('code_only', ['code']))
    reg.register(tool('global_tool', 'all'))
    // Same tool name, two workspaces, at the "same time": code runs, whatsapp refused.
    const [ok, denied] = await Promise.all([
      reg.execute('code_only', { __workspace: 'code' }, sig()),
      reg.execute('code_only', { __workspace: 'whatsapp' }, sig())
    ])
    expect(ok.isError).toBeFalsy()
    expect(denied.isError).toBe(true)
    // 'all' tools run everywhere — hardening must not break the global surface.
    for (const ws of ['assistant', 'code', 'telegram', 'whatsapp'] as const) {
      expect((await reg.execute('global_tool', { __workspace: ws }, sig())).isError).toBeFalsy()
    }
    // Bogus workspace fails closed.
    expect((await reg.execute('code_only', { __workspace: 'admin' }, sig())).isError).toBe(true)
    expect((await reg.execute('code_only', {}, sig())).isError).toBe(true)
  })
})

describe('batch file reading — one shared contract (backend tool ≡ renderer ≡ tests)', () => {
  it('planBatchRead caps at 20, waves at 6, drops non-strings, keeps order', () => {
    expect(BATCH_READ_MAX_FILES).toBe(20)
    expect(BATCH_READ_CONCURRENCY).toBe(6)
    const paths = Array.from({ length: 25 }, (_, i) => `f${i}.txt`)
    const plan = planBatchRead(paths)
    expect(plan.accepted).toEqual(paths.slice(0, 20))
    expect(plan.omittedForCount).toEqual(paths.slice(20))
    expect(plan.omittedCount).toBe(5)
    expect(plan.waves.flat()).toEqual(plan.accepted)
    for (const w of plan.waves) expect(w.length).toBeLessThanOrEqual(6)
    expect(plan.waveCount).toBe(4) // 20 files in waves of 6 → 6+6+6+2
    expect(batchOmittedNote(plan)).toContain('max 20 per call')

    const dirty = planBatchRead(['a.txt', '', '  ', 42 as unknown as string, null as unknown as string, 'b.txt'])
    expect(dirty.accepted).toEqual(['a.txt', 'b.txt'])
    expect(planBatchRead([]).waves).toEqual([])
  })

  it('splitWaves and the cumulative budget behave identically for every caller', () => {
    expect(splitWaves(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 6)).toEqual([
      ['a', 'b', 'c', 'd', 'e', 'f'],
      ['g']
    ])
    expect(splitWaves([], 6)).toEqual([])
    expect(batchBudgetReached(0)).toBe(false)
    expect(batchBudgetReached(5 * 1024 * 1024)).toBe(true)
    expect(batchBudgetReached(99_999_999)).toBe(true)
  })

  it('FileTools batch read honors the SAME cap and reports inline errors without failing the rest', async () => {
    const { createFileTools } = await import('../main/agent/tools/builtin/FileTools')
    const { PathValidator } = await import('../main/security/PathValidator')
    const dir = mkdtempSync(join(tmpdir(), 'cdx-batch-proof-'))
    try {
      const pv = new PathValidator()
      pv.grantRoot(dir)
      const names: string[] = []
      for (let i = 0; i < 5; i++) {
        const name = `p${i}.txt`
        names.push(name)
        writeFileSync(join(dir, name), `content-${i}`, 'utf8')
      }
      const tools = createFileTools(() => dir, pv, () => false)
      const read = tools.find((t) => t.name === 'read_file')!
      const s = new AbortController().signal

      // Over-cap batch: 5 real + 20 missing = 25 → only the first 20 are read.
      const over = [...names, ...Array.from({ length: 20 }, (_, i) => `missing-${i}.txt`)]
      expect(over.length).toBe(25)
      const res = await read.run({ paths: over, __workspace: 'assistant' }, s)
      expect(res.isError).toBeFalsy()
      for (const name of names) expect(res.text).toContain(`=== ${name} ===\ncontent-`)
      expect(res.text).toContain('more path(s) omitted (max 20 per call)')

      // Inline error: one missing file does not fail its siblings.
      const mixed = await read.run({ paths: [names[0]!, 'nope-missing.txt', names[1]!], __workspace: 'assistant' }, s)
      expect(mixed.isError).toBeFalsy()
      expect(mixed.text).toContain(`=== ${names[0]} ===`)
      expect(mixed.text).toContain('=== nope-missing.txt ===\n[error:')
      expect(mixed.text).toContain(`=== ${names[1]} ===`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('code workspace micro-features — explorer filter + file kinds', () => {
  const tree: FileNode[] = [
    {
      name: 'src',
      path: '/r/src',
      type: 'dir',
      children: [
        { name: 'index.ts', path: '/r/src/index.ts', type: 'file' },
        { name: 'App.css', path: '/r/src/App.css', type: 'file' }
      ]
    },
    { name: 'README.md', path: '/r/README.md', type: 'file' },
    {
      name: 'docs',
      path: '/r/docs',
      type: 'dir',
      children: [{ name: 'guide.md', path: '/r/docs/guide.md', type: 'file' }]
    }
  ]

  it('filterFileTree matches names/paths case-insensitively and prunes non-matches', () => {
    expect(filterFileTree(tree, '')).toBe(tree)
    const byName = filterFileTree(tree, 'INDEX')
    expect(countVisibleFiles(byName)).toBe(1)
    const byExt = filterFileTree(tree, '.md')
    expect(countVisibleFiles(byExt)).toBe(2) // README.md + docs/guide.md
    // A matching folder keeps its FULL listing.
    const dirHit = filterFileTree(tree, 'docs')
    expect(dirHit.map((n) => n.name)).toEqual(['docs'])
    expect(countVisibleFiles(dirHit)).toBe(1)
    // No match → empty (the UI then shows the no-match state, never a stale tree).
    expect(filterFileTree(tree, 'zzz-no-such-file')).toEqual([])
    expect(countVisibleFiles([])).toBe(0)
  })

  it('languageForPath covers the languages the old 14-extension map dropped to plaintext', () => {
    // Previously covered (must not regress).
    expect(languageForPath('/a/b.ts')).toBe('typescript')
    expect(languageForPath('/a/b.py')).toBe('python')
    // Previously plaintext (the gap this change closes).
    expect(languageForPath('/a/main.c')).toBe('c')
    expect(languageForPath('/a/Main.java')).toBe('java')
    expect(languageForPath('/a/App.kt')).toBe('kotlin')
    expect(languageForPath('/a/q.sql')).toBe('sql')
    expect(languageForPath('/a/App.vue')).toBe('html')
    expect(languageForPath('/r/Dockerfile')).toBe('dockerfile')
    expect(languageForPath('/r/Makefile')).toBe('makefile')
    expect(languageForPath(null)).toBe('plaintext')
    expect(languageForPath('/r/noext')).toBe('plaintext')
  })

  it('fileIconColor gives the newly-covered kinds a non-grey tint', () => {
    const grey = '#8b949e'
    expect(fileIconColor('main.c')).not.toBe(grey)
    expect(fileIconColor('Main.java')).not.toBe(grey)
    expect(fileIconColor('App.kt')).not.toBe(grey)
    expect(fileIconColor('q.sql')).not.toBe(grey)
    expect(fileIconColor('App.vue')).not.toBe(grey)
    expect(fileIconColor('Dockerfile')).not.toBe(grey)
    // Unknown kinds stay grey (safe fallback, never a crash).
    expect(fileIconColor('file.unknownext123')).toBe(grey)
  })
})
