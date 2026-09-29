import { describe, expect, it } from 'vitest'
import {
  LOOP_REPEAT_THRESHOLD,
  LoopDetector,
  NORMAL_HARD_LIMIT,
  POLL_HARD_LIMIT,
  POLL_STALL_THRESHOLD,
  loopClassOf,
  loopRefusalText
} from '../main/agent/loopDetector'
import { Orchestrator } from '../main/agent/Orchestrator'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService, ProviderStreamEvent } from '../main/contracts'
import type { Tool } from '../main/agent/types'
import type { AgentEvent } from '@shared/types'

/**
 * The loop guard judges repetition by PROGRESS.
 *
 * The owner's logs show the old guard (third identical call = loop, whatever
 * it returned) flagging render polling, UI-state reads and waits. Those were
 * let through only because Full Access happened to be on.
 */

/** Drive `n` identical calls, each returning `result(i)`. Returns the verdicts. */
function drive(det: LoopDetector, name: string, n: number, result: (i: number) => string, args = '{"id":"job-1"}') {
  const out: ReturnType<LoopDetector['check']>[] = []
  for (let i = 0; i < n; i++) {
    const v = det.check(name, args)
    out.push(v)
    if (!v.looped) v.settle(result(i), false)
  }
  return out
}

describe('loopClassOf', () => {
  it('recognises polling and state-reading tools, including provider-mangled MCP names', () => {
    for (const n of [
      'mcp__remotion-studio__render_status',
      'mcp_remotion-studio_render_status',
      'computer_use_status',
      'remotion_status',
      'mcp__browseros__wait',
      'mcp__cua-driver__get_window_state',
      'mcp__cua-driver__verify_state'
    ]) {
      expect(loopClassOf(n), n).toBe('poll')
    }
  })

  it('keeps acting tools strict even when they mention a status', () => {
    for (const n of ['whatsapp_send_status', 'set_state', 'update_status', 'read_file', 'run_command', 'write_todos', 'browser_click']) {
      expect(loopClassOf(n), n).toBe('normal')
    }
  })

  it('never blocks capture tools', () => {
    for (const n of ['share_screenshot', 'mcp__cua-driver__screenshot', 'browser_snapshot']) expect(loopClassOf(n), n).toBe('exempt')
  })
})

describe('LoopDetector — normal tools', () => {
  it('blocks the third identical call that keeps returning the same thing', () => {
    const v = drive(new LoopDetector(), 'read_file', LOOP_REPEAT_THRESHOLD, () => 'same body')
    expect(v.map((x) => x.looped)).toEqual([false, false, true])
    expect(v[2]!.reason).toBe('same_result')
  })

  it('allows an identical call while its result keeps changing (paging, a growing log)', () => {
    const v = drive(new LoopDetector(), 'browser_click', 6, (i) => `page ${['one', 'two', 'three', 'four', 'five', 'six'][i]}`)
    expect(v.every((x) => !x.looped)).toBe(true)
  })

  it('treats output that differs only by numbers (timestamps, durations) as the same result', () => {
    const v = drive(new LoopDetector(), 'run_command', 3, (i) => `FAIL 3 tests — finished in ${1.2 + i}s at 12:0${i}`)
    expect(v[2]!.looped).toBe(true)
  })

  it('still blocks identical calls issued together in one step (no results yet)', () => {
    const det = new LoopDetector()
    const v = [det.check('read_file', '{"p":1}'), det.check('read_file', '{"p":1}'), det.check('read_file', '{"p":1}')]
    expect(v.map((x) => x.looped)).toEqual([false, false, true])
  })

  it('resets when a different call comes in between', () => {
    const det = new LoopDetector()
    drive(det, 'read_file', 2, () => 'x')
    det.check('edit_file', '{}').settle('ok', false)
    expect(drive(det, 'read_file', 2, () => 'x').some((v) => v.looped)).toBe(false)
  })

  it('has a hard ceiling even when results keep changing', () => {
    const v = drive(new LoopDetector(), 'browser_click', NORMAL_HARD_LIMIT, (i) => `state ${'abcdefghijklmnopqrstuvwxyz'[i]}`)
    expect(v.slice(0, -1).every((x) => !x.looped)).toBe(true)
    expect(v.at(-1)).toMatchObject({ looped: true, reason: 'hard_limit', count: NORMAL_HARD_LIMIT })
  })

  it('never counts a refused call as progress', () => {
    const det = new LoopDetector()
    const v = drive(det, 'read_file', 5, () => 'same')
    expect(v.map((x) => x.looped)).toEqual([false, false, true, true, true])
  })
})

describe('LoopDetector — polling tools', () => {
  const POLL = 'mcp__remotion-studio__render_status'

  it('lets a render be polled while its progress moves, all the way to done', () => {
    const steps = ['queued', 'rendering 5%', 'rendering 20%', 'rendering 20%', 'rendering 41%', 'rendering 63%', 'rendering 80%', 'rendering 97%', 'done']
    const v = drive(new LoopDetector(), POLL, steps.length, (i) => steps[i]!)
    expect(v.every((x) => !x.looped)).toBe(true)
  })

  it('stops a poll that has returned the same result too many times running', () => {
    const v = drive(new LoopDetector(), POLL, POLL_STALL_THRESHOLD + 1, () => 'rendering 20%')
    expect(v.slice(0, -1).every((x) => !x.looped)).toBe(true)
    expect(v.at(-1)).toMatchObject({ looped: true, reason: 'no_progress' })
    expect(loopRefusalText(POLL, v.at(-1)!)).toMatch(/Wait before checking again/)
  })

  it('has a hard ceiling for polls too', () => {
    const v = drive(new LoopDetector(), POLL, POLL_HARD_LIMIT, (i) => `rendering ${i}%`)
    expect(v.at(-1)).toMatchObject({ looped: true, reason: 'hard_limit' })
  })

  it('never blocks capture tools', () => {
    expect(drive(new LoopDetector(), 'share_screenshot', 100, () => 'same frame').some((v) => v.looped)).toBe(false)
  })
})

describe('Orchestrator — loop guard end to end', () => {
  function scripted(calls: Array<{ name: string; input: Record<string, unknown> }>): IProviderService {
    let step = 0
    return {
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000,
      stream: async function* () {
        const c = calls[step++]
        if (c) {
          yield { type: 'tool_use', toolId: `t${step}`, toolName: c.name } as ProviderStreamEvent
          yield { type: 'tool_input', toolId: `t${step}`, inputJson: JSON.stringify(c.input) } as ProviderStreamEvent
          yield { type: 'stop' } as ProviderStreamEvent
          return
        }
        yield { type: 'text', text: 'finished' } as ProviderStreamEvent
        yield { type: 'stop' } as ProviderStreamEvent
      }
    } as unknown as IProviderService
  }

  const tool = (name: string, run: () => string): Tool => ({
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
    workspaces: 'all',
    destructive: false,
    run: async () => ({ text: run() })
  })

  async function runWith(provider: IProviderService, tools: Tool[]): Promise<AgentEvent[]> {
    const reg = new ToolRegistry()
    reg.registerAll(tools)
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.on('agent:event', (e) => events.push(e as AgentEvent))
    const orch = new Orchestrator(provider, reg, bus, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ maxSteps: 30, autoResumeMax: 0 }))
    await orch.run({ taskId: 'loop', workspace: 'code', prompt: 'go', signal: new AbortController().signal })
    return events
  }

  it('follows a progressing status poll to completion without a loop refusal', async () => {
    const progress = ['rendering 10%', 'rendering 35%', 'rendering 60%', 'rendering 85%', 'done: out.mp4']
    let polls = 0
    const events = await runWith(
      scripted(progress.map(() => ({ name: 'job_status', input: { jobId: 'j1' } }))),
      [tool('job_status', () => progress[polls++]!)]
    )
    expect(polls).toBe(progress.length)
    expect(events.some((e) => e.type === 'notice' && /Loop/.test((e as { text?: string }).text ?? ''))).toBe(false)
  })

  it('still breaks a stuck read that keeps returning the same thing', async () => {
    let reads = 0
    const events = await runWith(
      scripted(Array.from({ length: 5 }, () => ({ name: 'read_notes', input: { path: 'a.md' } }))),
      [tool('read_notes', () => (reads++, 'same notes'))]
    )
    expect(reads).toBe(LOOP_REPEAT_THRESHOLD - 1)
    const refusals = events.filter((e) => e.type === 'tool_result' && (e as { isError?: boolean }).isError)
    expect(refusals.length).toBeGreaterThan(0)
    expect((refusals[0] as { result?: string }).result).toMatch(/repetitive loop/)
  })
})
