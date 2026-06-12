// Quick smoke test for non-LLM logic
import { ToolSandbox } from '../agent/tools/ToolSandbox'
import { ToolRegistry } from '../agent/tools/ToolRegistry'
import { MessageBus } from '../agent/core/MessageBus'
import { Planner } from '../agent/planning/Planner'
import { TodoManager } from '../agent/planning/TodoManager'
import { safeJsonParse, truncate } from '../utils/helpers'
import path from 'path'
import os from 'os'
import fs from 'fs'

const sandbox = new ToolSandbox('/tmp')
let tests = 0
let passed = 0

function assert(name: string, cond: boolean) {
  tests++
  if (cond) {
    console.log(`✓ ${name}`)
    passed++
  } else {
    console.log(`✗ ${name}`)
  }
}

assert(
  'sandbox.resolveSafe allows paths inside project',
  sandbox.resolveSafe('foo/bar.ts') === '/tmp/foo/bar.ts',
)

try {
  sandbox.resolveSafe('/etc/passwd')
  assert('sandbox.resolveSafe rejects escapes', false)
} catch {
  assert('sandbox.resolveSafe rejects escapes', true)
}

const reg = new ToolRegistry()
assert('registry starts empty', reg.getAllDefinitions().length === 0)

reg.register(
  {
    name: 'test_tool',
    description: 'A test tool',
    inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
    permissionLevel: 'auto',
    timeout: 1000,
    source: 'builtin',
  },
  async (input) => `got ${input.x}`,
)

assert('registry has the tool', reg.has('test_tool'))
assert('registry exposes 1 definition', reg.getAllDefinitions().length === 1)

const bus = new MessageBus()
let received: any = null
bus.subscribe('agent-b', (msg) => {
  received = msg
})
bus.send('agent-a', 'agent-b', 'task_assign', { foo: 1 }, 'conv-1')
assert('message bus delivers direct messages', received?.payload?.foo === 1)

const planner = new Planner()
const fakePlan = {
  title: 'Test',
  summary: 'Test plan',
  steps: [
    { id: '1', index: 0, title: 'Step 1', description: 'Do thing 1', status: 'pending' as const },
    { id: '2', index: 1, title: 'Step 2', description: 'Do thing 2', status: 'pending' as const },
  ],
}
const prompt = planner.buildStepPrompt(fakePlan.steps[0], 'project at /foo')
assert('planner builds step prompt with title', prompt.includes('Step 1'))
assert('planner includes project context', prompt.includes('/foo'))

// TodoManager
const tmpDir = path.join(os.tmpdir(), `codexa-smoke-${Date.now()}`)
fs.mkdirSync(tmpDir, { recursive: true })
const tm = new TodoManager(tmpDir)
const list = tm.setItems('conv-smoke', [
  { content: 'read file', priority: 'high' },
  { content: 'write file', status: 'in_progress' },
])
assert('todo manager creates list', list.items.length === 2)
const item1 = list.items[0]
tm.updateStatus('conv-smoke', item1.id, 'done')
const progress = tm.getProgress('conv-smoke')
assert('todo manager tracks progress', progress.done === 1 && progress.total === 2)
tm.close()
fs.rmSync(tmpDir, { recursive: true, force: true })

// safeJsonParse
const goodResult = safeJsonParse<{ x: number }>('prefix {"x": 42} suffix')
assert('safeJsonParse parses valid JSON', goodResult.ok && goodResult.value?.x === 42)
const badResult = safeJsonParse('not json')
assert('safeJsonParse rejects bad JSON', !badResult.ok)

// truncate
assert('truncate respects max', truncate('hello world', 5) === 'hello…')

console.log(`\n${passed}/${tests} tests passed`)
if (passed < tests) process.exit(1)
