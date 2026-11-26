import test from 'node:test'
import assert from 'node:assert/strict'
import Module from 'node:module'
import type { AgentStreamState } from './agentStreamReducer'

type ModuleLoader = (req: string, parent: unknown, isMain: boolean) => unknown
const moduleInternals = Module as unknown as { _load: ModuleLoader }
const origLoad = moduleInternals._load
moduleInternals._load = function (req: string, parent: unknown, isMain: boolean): unknown {
  if (req === '@shared/types') {
    return { COMPACTION_NOTICE_PREFIX: 'Context compacted:' }
  }
  return origLoad.call(this, req, parent, isMain)
}

/**
 * Simulates React 19 <StrictMode> state updater double-invocation:
 * React invokes the state updater twice with the SAME previous state,
 * discards the second result, and commits the first. Any impure ref mutation
 * inside the updater diverges on the second invocation and creates duplicate
 * thinking/text blocks or double-counted droppedTurns.
 */
function makeStrictDispatcher(reduceAgentEvent: (s: AgentStreamState, e: never) => AgentStreamState) {
  return (state: AgentStreamState, event: unknown): AgentStreamState => {
    const first = reduceAgentEvent(state, event as never)
    const second = reduceAgentEvent(state, event as never)
    assert.deepEqual(second, first, 'Reducer must be strictly pure under React StrictMode double-invocation')
    return first
  }
}

test('StrictMode double-invocation never creates duplicate thinking or text blocks', async () => {
  const { createInitialStreamState, reduceAgentEvent } = await import('./agentStreamReducer')
  const dispatchStrict = makeStrictDispatcher(reduceAgentEvent as never)

  let state = createInitialStreamState()
  const base = { taskId: 'task-1', workspace: 'code' as const }

  state = dispatchStrict(state, { ...base, type: 'started', title: 'Audit' })
  state = dispatchStrict(state, { ...base, type: 'thought', text: 'First thought. ' })
  state = dispatchStrict(state, { ...base, type: 'thought', text: 'Second thought. ' })
  state = dispatchStrict(state, { ...base, type: 'thought', text: 'Third thought.' })
  state = dispatchStrict(state, { ...base, type: 'text_delta', text: 'Hello ' })
  state = dispatchStrict(state, { ...base, type: 'text_delta', text: 'world!' })
  state = dispatchStrict(state, { ...base, type: 'done', reason: 'end_turn' })

  const task = state.tasks[0]
  assert.ok(task)
  assert.equal(task.items.length, 2, 'Expected exactly 1 thinking item and 1 text item')
  const firstItem = task.items[0]
  const secondItem = task.items[1]
  assert.ok(firstItem && firstItem.kind === 'thinking')
  assert.equal(firstItem.text, 'First thought. Second thought. Third thought.')
  assert.ok(secondItem && secondItem.kind === 'text')
  assert.equal(secondItem.text, 'Hello world!')
})

test('whitespace-only text_delta between thought chunks does not split thinking into duplicate blocks', async () => {
  const { createInitialStreamState, reduceAgentEvent } = await import('./agentStreamReducer')
  const dispatchStrict = makeStrictDispatcher(reduceAgentEvent as never)

  let state = createInitialStreamState()
  const base = { taskId: 'task-2', workspace: 'assistant' as const }

  state = dispatchStrict(state, { ...base, type: 'started', title: 'Check' })
  state = dispatchStrict(state, { ...base, type: 'thought', text: 'Step 1. ' })
  state = dispatchStrict(state, { ...base, type: 'text_delta', text: '\n\n  ' })
  state = dispatchStrict(state, { ...base, type: 'thought', text: 'Step 2.' })
  state = dispatchStrict(state, { ...base, type: 'text_delta', text: 'Final answer.' })

  const task = state.tasks[0]
  assert.ok(task)
  const thinkingItems = task.items.filter((i) => i.kind === 'thinking')
  assert.equal(thinkingItems.length, 1, 'Stray whitespace must not split a thinking block')
  const firstThinking = thinkingItems[0]
  assert.ok(firstThinking && firstThinking.kind === 'thinking')
  assert.equal(firstThinking.text, 'Step 1. Step 2.')
  assert.equal(task.items.filter((i) => i.kind === 'text').length, 1)
})

test('tool_call cleanly separates pre-tool and post-tool thinking segments', async () => {
  const { createInitialStreamState, reduceAgentEvent } = await import('./agentStreamReducer')
  const dispatchStrict = makeStrictDispatcher(reduceAgentEvent as never)

  let state = createInitialStreamState()
  const base = { taskId: 'task-3', workspace: 'code' as const }

  state = dispatchStrict(state, { ...base, type: 'started', title: 'Tool turn' })
  state = dispatchStrict(state, { ...base, type: 'thought', text: 'Planning read' })
  state = dispatchStrict(state, {
    ...base,
    type: 'tool_call',
    toolId: 'call-1',
    name: 'read_file',
    input: { path: 'a.ts' }
  })
  state = dispatchStrict(state, {
    ...base,
    type: 'tool_result',
    toolId: 'call-1',
    name: 'read_file',
    text: 'ok',
    isError: false
  })
  state = dispatchStrict(state, { ...base, type: 'thought', text: 'Analyzing result' })
  state = dispatchStrict(state, { ...base, type: 'thought', text: ' and replying.' })

  const task = state.tasks[0]
  assert.ok(task)
  assert.deepEqual(
    task.items.map((i) => i.kind),
    ['thinking', 'tool', 'thinking']
  )
  const preTool = task.items[0]
  const postTool = task.items[2]
  assert.ok(preTool && preTool.kind === 'thinking')
  assert.equal(preTool.text, 'Planning read')
  assert.ok(postTool && postTool.kind === 'thinking')
  assert.equal(postTool.text, 'Analyzing result and replying.')
})

test('droppedTurns counts accurately without double-counting under StrictMode', async () => {
  const { createInitialStreamState, reduceAgentEvent } = await import('./agentStreamReducer')
  const dispatchStrict = makeStrictDispatcher(reduceAgentEvent as never)

  let state = createInitialStreamState()
  for (let i = 0; i < 65; i++) {
    state = dispatchStrict(state, {
      taskId: `t-${i}`,
      workspace: 'code',
      type: 'user_message',
      text: `Prompt ${i}`
    })
  }
  assert.equal(state.tasks.length, 60)
  assert.equal(state.droppedTurns, 5)
})

test('reduceMigratedSession preserves purity and appends migrated tasks', async () => {
  const { createInitialStreamState, reduceMigratedSession } = await import('./agentStreamReducer')
  const init = createInitialStreamState()
  const migratedEvent = {
    type: 'migrated_session' as const,
    workspace: 'code' as const,
    sessionId: 'm1',
    title: 'Restored',
    text: 'Carried over context',
    source: 'model' as const
  }
  const first = reduceMigratedSession(init, migratedEvent)
  const second = reduceMigratedSession(init, migratedEvent)
  assert.deepEqual(second, first)
  assert.equal(first.tasks.length, 1)
})
