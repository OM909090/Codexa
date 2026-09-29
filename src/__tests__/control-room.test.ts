import { describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { ISSUE_LOG_CAPACITY, IssueRegistry } from '../main/core/controlRoom'
import { createControlRoomTools } from '../main/agent/tools/builtin/ControlRoomTools'
import type { Tool } from '../main/agent/types'
import type { ReportedIssue } from '@shared/types'

/** The single tool the factory returns — resolved once so each test has a
 *  non-optional handle (the factory always yields exactly `report_issue`). */
function reportTool(report: (i: ReportedIssue) => void): Tool {
  const [tool] = createControlRoomTools(report)
  if (!tool) throw new Error('createControlRoomTools returned no tool')
  return tool
}

/**
 * Control Room — the agent-reported-issue ring + the `report_issue` tool.
 *
 * The registry mirrors {@link ErrorLogRegistry}: a PURE `issue:reported`
 * subscriber (no report site imports it), bounded, disposable. The tool is the
 * one emit site — it builds a self-describing {@link ReportedIssue} from the
 * agent's input plus the injected `__workspace` / `__subAgentId` / `__taskId`.
 */

function bus(): EventBus {
  return new EventBus()
}

const issue = (over: Partial<ReportedIssue> = {}): ReportedIssue => ({
  id: over.id ?? Math.random().toString(36).slice(2),
  workspace: over.workspace ?? 'code',
  operation: over.operation ?? 'build the project',
  summary: over.summary ?? 'the build broke',
  severity: over.severity ?? 'warning',
  at: over.at ?? Date.now(),
  ...over
})

describe('IssueRegistry', () => {
  it('retains issues reported on the issue:reported event, newest first', () => {
    const b = bus()
    const reg = new IssueRegistry(b)
    b.emit('issue:reported', issue({ summary: 'first' }))
    b.emit('issue:reported', issue({ summary: 'second' }))
    expect(reg.snapshot().map((i) => i.summary)).toEqual(['second', 'first'])
  })

  it('is bounded — a report loop cannot grow it without limit', () => {
    const b = bus()
    const reg = new IssueRegistry(b, 5)
    for (let i = 0; i < 40; i++) b.emit('issue:reported', issue({ summary: `s${i}` }))
    const snap = reg.snapshot()
    expect(snap).toHaveLength(5)
    expect(snap.map((i) => i.summary)).toEqual(['s39', 's38', 's37', 's36', 's35'])
  })

  it('defaults to a 200-entry capacity', () => {
    expect(ISSUE_LOG_CAPACITY).toBe(200)
  })

  it('returns a copy, so a caller cannot mutate the retained ring', () => {
    const b = bus()
    const reg = new IssueRegistry(b)
    b.emit('issue:reported', issue())
    reg.snapshot().length = 0
    expect(reg.snapshot()).toHaveLength(1)
  })

  it('ignores a malformed payload instead of recording a junk row', () => {
    const b = bus()
    const reg = new IssueRegistry(b)
    b.emit('issue:reported', undefined as never)
    b.emit('issue:reported', { nope: true } as never)
    expect(reg.snapshot()).toHaveLength(0)
  })

  it('stops recording after dispose', () => {
    const b = bus()
    const reg = new IssueRegistry(b)
    reg.dispose()
    b.emit('issue:reported', issue())
    expect(reg.snapshot()).toHaveLength(0)
  })
})

describe('report_issue tool', () => {
  const signal = new AbortController().signal

  it('emits a self-describing issue built from input + injected scope', async () => {
    const seen: ReportedIssue[] = []
    const tool = reportTool((i) => seen.push(i))
    const res = await tool.run(
      {
        operation: 'send a reel to the instagram agent',
        summary: 'the handoff failed',
        detail: 'message_agent returned no recipient',
        severity: 'error',
        __workspace: 'code',
        __subAgentId: 'a7',
        __taskId: 'task-1'
      },
      signal
    )
    expect(res.isError).toBeUndefined()
    expect(seen).toHaveLength(1)
    const rec = seen[0]!
    expect(rec.workspace).toBe('code')
    expect(rec.scope).toBe('a7')
    expect(rec.operation).toBe('send a reel to the instagram agent')
    expect(rec.summary).toBe('the handoff failed')
    expect(rec.detail).toBe('message_agent returned no recipient')
    expect(rec.severity).toBe('error')
    expect(rec.taskId).toBe('task-1')
    expect(typeof rec.id).toBe('string')
    expect(rec.at).toBeGreaterThan(0)
  })

  it('defaults severity to warning and omits an unknown severity', async () => {
    const seen: ReportedIssue[] = []
    const tool = reportTool((i) => seen.push(i))
    await tool.run({ operation: 'op', summary: 'broke', severity: 'catastrophic', __workspace: 'code' }, signal)
    expect(seen[0]!.severity).toBe('warning')
  })

  it('rejects a call missing operation or summary without emitting', async () => {
    const seen: ReportedIssue[] = []
    const tool = reportTool((i) => seen.push(i))
    const res = await tool.run({ operation: 'op only' }, signal)
    expect(res.isError).toBe(true)
    expect(seen).toHaveLength(0)
  })

  it('falls back to the assistant workspace when none is injected', async () => {
    const seen: ReportedIssue[] = []
    const tool = reportTool((i) => seen.push(i))
    await tool.run({ operation: 'op', summary: 'broke' }, signal)
    expect(seen[0]!.workspace).toBe('assistant')
    expect(seen[0]!.scope).toBeUndefined()
  })

  it('is offered to the owner surfaces but NOT the external-contact whatsapp surface', () => {
    const tool = reportTool(() => {})
    expect(tool.name).toBe('report_issue')
    expect(tool.workspaces).toEqual(['assistant', 'code', 'telegram'])
  })
})
