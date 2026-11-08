/**
 * WhatsApp steps rail — pure-reducer tests + source guards.
 *
 * The rail itself is a read-only mirror of the running task's timeline; there is
 * no backend call, no new event, no phone-side sync path. The tests pin:
 *
 *   • the reducer (buildStepsModel) over a representative TimelineTask — a
 *     tool-call chain with mixed pending/done/error kinds shows up in order,
 *     caps at MAX_STEPS, and keeps the +N-earlier counter honest;
 *   • source guards that the rail opened here is the one the WhatsApp view
 *     renders, the phone-surface payload stays free of rail markup, and the
 *     popover implements the esc/outside-click contract our users expect.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildStepsModel, MAX_STEPS } from '../renderer/main/components/WaStepsRail'
import type { TimelineTask } from '../renderer/main/lib/restoreTimeline'
function readRendererFile(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
}
function makeTask(items: TimelineTask['items'], overrides: Partial<TimelineTask> = {}): TimelineTask {
  return {
    taskId: 't-1',
    workspace: 'whatsapp',
    title: 'Turn',
    status: 'running',
    items,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    toolCount: items.filter((i) => i.kind === 'tool').length,
    ...overrides
  }
}
describe('WaStepsRail reducer', () => {
  it('keeps tools in call order with verb/target derived from inputs', () => {
    const task = makeTask([
      { id: 'i1', kind: 'tool', toolId: 't1', name: 'search_files', input: { pattern: 'pkg.json' }, diffs: [] },
      { id: 'i2', kind: 'tool', toolId: 't2', name: 'read_file', input: { path: 'pkg.json' }, result: '{}', diffs: [] },
      { id: 'i3', kind: 'tool', toolId: 't3', name: 'web_search', input: { query: 'node version' }, diffs: [] }
    ])
    const model = buildStepsModel(task)
    expect(model.total).toBe(3)
    expect(model.items.map((i) => i.verb)).toEqual(['Search', 'Read', 'Web search'])
    expect(model.items[0]?.target).toBe('pkg.json')
    expect(model.omitted).toBe(0)
  })
  it('marks tool rows pending until their result lands', () => {
    const task = makeTask([
      { id: 'i1', kind: 'tool', toolId: 't1', name: 'read_file', input: { path: 'a.ts' }, diffs: [] },
      { id: 'i2', kind: 'tool', toolId: 't2', name: 'read_file', input: { path: 'b.ts' }, result: 'file a', diffs: [] }
    ])
    const model = buildStepsModel(task)
    expect(model.items[0]?.pending).toBe(true)
    expect(model.items[1]?.pending).toBe(false)
    expect(model.items[1]?.resultChars).toBe(6)
  })
  it('surfaces isError for failed tools without inventing result text', () => {
    const task = makeTask([
      { id: 'i1', kind: 'tool', toolId: 't1', name: 'read_file', input: { path: 'missing.ts' }, result: 'nope', isError: true, diffs: [] }
    ])
    expect(buildStepsModel(task).items[0]?.isError).toBe(true)
  })
  it('caps to the most recent MAX_STEPS rows and reports the dropped head', () => {
    const items: TimelineTask['items'] = Array.from({ length: MAX_STEPS + 7 }, (_, n) => ({
      id: `i${n}`,
      kind: 'tool' as const,
      toolId: `t${n}`,
      name: 'read_file',
      input: { path: `f${n}.ts` },
      result: 'ok',
      diffs: []
    }))
    const model = buildStepsModel(makeTask(items))
    expect(model.total).toBe(MAX_STEPS + 7)
    expect(model.omitted).toBe(7)
    expect(model.items).toHaveLength(MAX_STEPS)
    // newest kept — the last index is total-1
    expect(model.items[model.items.length - 1]?.index).toBe(MAX_STEPS + 7)
  })
  it('falls back to generic description for unknown tools and MCP namespace', () => {
    const task = makeTask([
      { id: 'i1', kind: 'tool', toolId: 't1', name: 'totally_unknown_tool', input: {}, diffs: [] },
      { id: 'i2', kind: 'tool', toolId: 't2', name: 'mcp__web__search', input: {}, diffs: [] }
    ])
    const model = buildStepsModel(task)
    expect(model.items[0]?.verb).toBe('Tool')
    expect(model.items[1]?.verb).toBe('MCP')
  })
})
describe('WaStepsRail — source guards', () => {
  const rail = readRendererFile('../renderer/main/components/WaStepsRail.tsx')
  const view = readRendererFile('../renderer/main/views/WhatsAppView.tsx')
  const phone = readRendererFile('../main/services/WhatsAppBridge.ts')
  it('popover implements the esc/outside-click contract and is clamped at MAX_STEPS', () => {
    expect(rail).toContain("e.key === 'Escape'")
    expect(rail).toContain("window.addEventListener('pointerdown', onPointer, true)")
    expect(rail).toContain('MAX_STEPS')
    expect(rail).toContain('+{model.omitted} earlier')
    expect(rail).toContain('buildStepsModel')
  })
  it('surfaces inside the WhatsApp view and nowhere on the phone path', () => {
    expect(view).toContain("from '../components/WaStepsRail'")
    expect(view).toContain('<WaStepsRail task={latestWaTask} />')
    // The phone bridge must never carry the rail markup — it sends only
    // person-visible text/media, not internal step rows.
    expect(phone).not.toContain('WaStepsRail')
    expect(phone).not.toContain('cdx-wa-steps')
  })
})
