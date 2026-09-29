import { describe, it, expect } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { AskService, autoAnswers } from '../main/chat/AskService'
import type { AskRequest } from '@shared/ipc'

/**
 * The `ask_questions` round-trip: `ask()` emits `ask:request` and parks a promise
 * the renderer resolves via `respond()`. If the owner never answers (cancel /
 * timeout) it auto-resolves to the RECOMMENDED options so the agent never hangs.
 */
const req = (over: Partial<AskRequest> = {}): AskRequest => ({
  id: 'r1',
  taskId: 't1',
  workspace: 'assistant',
  questions: [
    { id: 'q1', text: 'Pick one', options: [{ value: 'A' }, { value: 'B', recommended: true }] },
    { id: 'q2', text: 'Free text', options: [] }
  ],
  ...over
})

describe('AskService', () => {
  it('emits ask:request and resolves with the owner-submitted answers', async () => {
    const bus = new EventBus()
    const svc = new AskService(bus)
    const seen: AskRequest[] = []
    bus.on('ask:request', (r) => seen.push(r as AskRequest))
    const p = svc.ask(req())
    expect(seen.map((r) => r.id)).toEqual(['r1']) // the form was raised
    svc.respond('r1', [{ id: 'q1', values: ['A'] }, { id: 'q2', values: [], text: 'hello' }])
    const res = await p
    expect(res.auto).toBeFalsy()
    expect(res.answers.find((a) => a.id === 'q1')?.values).toEqual(['A'])
    expect(res.answers.find((a) => a.id === 'q2')?.text).toBe('hello')
  })

  it('auto-resolves to the recommended options when the task is cancelled mid-wait', async () => {
    const bus = new EventBus()
    const svc = new AskService(bus)
    const resolved: string[] = []
    bus.on('ask:resolved', (id) => resolved.push(id as string))
    const ctl = new AbortController()
    const p = svc.ask(req(), ctl.signal)
    ctl.abort()
    const res = await p
    expect(res.auto).toBe(true)
    expect(res.answers.find((a) => a.id === 'q1')?.values).toEqual(['B']) // the recommended option
    expect(resolved).toContain('r1') // the UI was told to dismiss the form
  })

  it('auto-picks immediately when already aborted (never shows a form)', async () => {
    const bus = new EventBus()
    const svc = new AskService(bus)
    let emitted = 0
    bus.on('ask:request', () => { emitted++ })
    const ctl = new AbortController()
    ctl.abort()
    const res = await svc.ask(req(), ctl.signal)
    expect(res.auto).toBe(true)
    expect(emitted).toBe(0)
  })

  it('returns an empty auto response when there are no questions', async () => {
    const res = await new AskService(new EventBus()).ask(req({ questions: [] }))
    expect(res.answers).toEqual([])
    expect(res.auto).toBe(true)
  })

  it('autoAnswers: recommended wins, else first option, honours multi, empty for free-text', () => {
    const a = autoAnswers(
      req({
        questions: [
          { id: 'q1', text: '', options: [{ value: 'A' }, { value: 'B', recommended: true }] },
          { id: 'q2', text: '', options: [{ value: 'X' }, { value: 'Y' }] },
          { id: 'q3', text: '', options: [{ value: 'M', recommended: true }, { value: 'N', recommended: true }], multi: true },
          { id: 'q4', text: '', options: [] }
        ]
      })
    )
    expect(a.find((x) => x.id === 'q1')?.values).toEqual(['B'])
    expect(a.find((x) => x.id === 'q2')?.values).toEqual(['X']) // no recommended → first option
    expect(a.find((x) => x.id === 'q3')?.values).toEqual(['M', 'N']) // multi keeps all recommended
    expect(a.find((x) => x.id === 'q4')?.values).toEqual([]) // free-text → nothing to auto-pick
  })
})
