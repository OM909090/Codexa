import test from 'node:test'
import assert from 'node:assert/strict'
import Module from 'node:module'
import type * as FormatMod from './format'
import type * as RestoreMod from './restoreTimeline'
import type * as CacheMod from './sessionStreamCache'

// Lightweight test-only shim for missing @shared/* modules in this snapshot.
type ModuleLoader = (request: string, parent: unknown, isMain: boolean) => unknown
const moduleInternals = Module as unknown as { _load: ModuleLoader }
const origLoad = moduleInternals._load
moduleInternals._load = function (request: string, parent: unknown, isMain: boolean): unknown {
  if (request === '@shared/types') {
    return { COMPACTION_NOTICE_PREFIX: 'Context compacted' }
  }
  if (request === '@shared/waMaster') {
    return { WA_MASTER_CONVERSATION_ID: 'wa-master' }
  }
  if (request === '@shared/team') {
    return { parseTeamUpdate: () => null }
  }
  return origLoad.call(this, request, parent, isMain)
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { describeTool } = require('./format') as typeof FormatMod
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildRestored } = require('./restoreTimeline') as typeof RestoreMod
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {
  SessionStreamCache,
  WA_MASTER_CACHE_KEY,
  mergeRestoredWithLive
} = require('./sessionStreamCache') as typeof CacheMod

test('describeTool handles undefined, null, empty names and non-object inputs without throwing', () => {
  assert.deepEqual(describeTool(undefined, undefined), { verb: 'Ran', target: 'tool' })
  assert.deepEqual(describeTool(null, null), { verb: 'Ran', target: 'tool' })
  assert.deepEqual(describeTool('', { path: 'src/App.tsx' }), { verb: 'Ran', target: 'App.tsx' })
  assert.deepEqual(describeTool('parallel_web_search', { query: 'react 19' }), {
    verb: 'Searched',
    target: 'react 19'
  })
  assert.deepEqual(describeTool('web_fetch', { url: 'https://example.com' }), {
    verb: 'Fetched',
    target: 'https://example.com'
  })
})

test('buildRestored normalizes malformed WhatsApp Master toolUses missing name/input', () => {
  const tasks = buildRestored(
    [
      { role: 'user', content: 'Check messages' } as never,
      {
        role: 'assistant',
        content: 'Checking...',
        toolUses: [{ id: undefined, name: undefined, input: null }, null]
      } as never
    ],
    'whatsapp',
    (() => {
      let n = 0
      return () => `r${++n}`
    })()
  )
  assert.equal(tasks.length, 1)
  const toolItems = tasks[0]!.items.filter((i) => i.kind === 'tool')
  assert.equal(toolItems.length, 1)
  const tool = toolItems[0]!
  assert.equal(tool.kind, 'tool')
  assert.equal(tool.name, 'tool')
  assert.deepEqual(tool.input, {})
  // Calling describeTool on the normalized item must never throw
  assert.doesNotThrow(() => describeTool(tool.name, tool.input))
})

test('SessionStreamCache preserves running state and streaming deltas across session switches', () => {
  const cache = new SessionStreamCache()

  // Session A starts running and streams tokens while user switches to Session B
  cache.applyEvent({
    type: 'started',
    taskId: 't-a1',
    workspace: 'code',
    sessionId: 'sess-code-A',
    title: 'Refactor auth'
  } as never)
  cache.applyEvent({
    type: 'user_message',
    taskId: 't-a1',
    workspace: 'code',
    sessionId: 'sess-code-A',
    text: 'Refactor auth'
  } as never)
  cache.applyEvent({
    type: 'text_delta',
    taskId: 't-a1',
    workspace: 'code',
    sessionId: 'sess-code-A',
    text: 'Working on auth...'
  } as never)

  // User switches to Session B and interacts there
  cache.applyEvent({
    type: 'started',
    taskId: 't-b1',
    workspace: 'code',
    sessionId: 'sess-code-B',
    title: 'Fix CSS'
  } as never)
  cache.applyEvent({
    type: 'done',
    taskId: 't-b1',
    workspace: 'code',
    sessionId: 'sess-code-B',
    reason: 'end_turn'
  } as never)

  // Meanwhile, more live tokens arrive for Session A in the background!
  cache.applyEvent({
    type: 'text_delta',
    taskId: 't-a1',
    workspace: 'code',
    sessionId: 'sess-code-A',
    text: ' Done inspecting.'
  } as never)

  // User switches back to Session A: SQLite history arrives with status='done' on old turns + synthetic pending user turn
  const restoredFromDb = buildRestored(
    [
      { role: 'user', content: 'Earlier question' } as never,
      { role: 'assistant', content: 'Earlier answer', taskId: 't-a0' } as never,
      { role: 'user', content: 'Refactor auth' } as never
    ],
    'code',
    (() => {
      let n = 0
      return () => `r${++n}`
    })()
  )

  const merged = cache.mergeRestored('sess-code-A', restoredFromDb, { isBackendRunning: true })

  // Must keep earlier persisted history + upgrade the live running turn without duplicating it!
  assert.equal(merged.tasks.length, 2)
  assert.equal(merged.tasks[0]!.taskId, 't-a0')
  assert.equal(merged.tasks[0]!.status, 'done')
  assert.equal(merged.tasks[1]!.taskId, 't-a1')
  assert.equal(merged.tasks[1]!.status, 'running')
  const streamedText = merged.tasks[1]!.items.find((i) => i.kind === 'text')
  assert.equal(streamedText?.kind, 'text')
  assert.equal(streamedText?.text, 'Working on auth... Done inspecting.')
})

test('mergeRestoredWithLive preserves backend running state immediately when no live deltas cached yet', () => {
  const restored = buildRestored(
    [{ role: 'user', content: 'Long background job' } as never],
    'assistant',
    () => 'r1'
  )
  assert.equal(restored[0]!.status, 'done')

  const merged = mergeRestoredWithLive(restored, undefined, { isBackendRunning: true })
  assert.equal(merged.tasks.length, 1)
  assert.equal(merged.tasks[0]!.status, 'running')
})

test('SessionStreamCache tracks WhatsApp Master multi-session events under WA_MASTER_CACHE_KEY', () => {
  const cache = new SessionStreamCache()
  const folded = cache.applyEvent({
    type: 'started',
    taskId: 't-wam-1',
    workspace: 'whatsapp',
    conversationId: 'wa-master:session-2',
    title: 'Summarize unread'
  } as never)
  assert.equal(folded?.key, WA_MASTER_CACHE_KEY)
  assert.equal(cache.hasRunningTask(WA_MASTER_CACHE_KEY), true)
})
