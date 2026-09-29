import { describe, expect, it } from 'vitest'
import { MemoryService, continuationAnchor, type DigestStore } from '../main/memory/MemoryService'
import { ChatService } from '../main/chat/ChatService'
import { EventBus } from '../main/core/EventBus'
import type { MessageRef, WatermarkStore } from '../main/contracts'
import type { SessionMessage } from '../shared/ipc'
import type { ChatMessage } from '../shared/types'

/**
 * COMPACTION DURABILITY — the watermark + the valid window front.
 *
 * Real data this pins (a user's session, read-only from their DB): a compaction
 * took the context 217k → 26k, and the next message after a restart re-sent the
 * WHOLE 1,280-row transcript (~216k) because re-adoption replayed every row while
 * the digest already summarized the folded ones. Now the newest folded row is
 * recorded (the watermark) and re-adoption replays only what came after it.
 */

const SID = 'ws:telegram-11111111-1111-1111-1111-111111111111'
const ref = (id: number): MessageRef => ({ sessionId: SID, id })

class DigestFiles implements DigestStore {
  readonly files = new Map<string, string>()
  failWrites = false
  getSummary(scope: string): string {
    return this.files.get(scope) ?? ''
  }
  saveSummary(scope: string, text: string): void {
    if (this.failWrites) throw new Error('EACCES')
    if (text.trim()) this.files.set(scope, text)
  }
  deleteSummary(scope: string): void {
    this.files.delete(scope)
  }
}

class Marks implements WatermarkStore {
  readonly marks = new Map<string, MessageRef>()
  cleared: string[] = []
  getWatermark(scope: string): MessageRef | null {
    return this.marks.get(scope) ?? null
  }
  setWatermark(scope: string, r: MessageRef): void {
    this.marks.set(scope, r)
  }
  clearWatermark(scope: string): void {
    this.cleared.push(scope)
    this.marks.delete(scope)
  }
}

function newMemory(): { memory: MemoryService; digests: DigestFiles; marks: Marks } {
  const digests = new DigestFiles()
  const marks = new Marks()
  const memory = new MemoryService(null, digests, () => 5_000, () => 2_000, marks)
  return { memory, digests, marks }
}

const prompt = (content: string): ChatMessage => ({ role: 'user', content })
const call = (i: number): ChatMessage => ({
  role: 'assistant',
  content: '',
  toolUses: [{ id: `t${i}`, name: 'read_file', input: { path: `src/f${i}.ts` } }]
})
const result = (i: number, size = 2_000): ChatMessage => ({
  role: 'user',
  content: '',
  toolResults: [{ toolUseId: `t${i}`, content: `result ${i} `.padEnd(size, 'x') }]
})

/** A valid wire conversation: opens on a clean user turn; every result pairs with the call before it. */
function assertValidFront(window: ChatMessage[]): void {
  const first = window[0]
  expect(first?.role).toBe('user')
  expect(first?.toolResults?.length ?? 0).toBe(0)
  for (let i = 0; i < window.length; i++) {
    const m = window[i]!
    if (m.role !== 'user' || !m.toolResults?.length) continue
    const prev = window[i - 1]
    const ids = new Set((prev?.toolUses ?? []).map((t) => t.id))
    for (const r of m.toolResults) expect(ids.has(r.toolUseId), `orphan result ${r.toolUseId}`).toBe(true)
  }
}

/** One long ReAct run: a single prompt then `n` tool steps. */
function seedRun(memory: MemoryService, key: string, n: number, request = 'Refactor the billing module'): number {
  let id = 1
  memory.remember(key, prompt(request), ref(id++))
  for (let i = 0; i < n; i++) {
    memory.remember(key, call(i), ref(id++))
    memory.remember(key, result(i), ref(id++))
  }
  return id - 1
}

describe('compaction watermark', () => {
  it('records the newest FOLDED row as the watermark once the digest is saved', () => {
    const { memory, marks } = newMemory()
    seedRun(memory, 'telegram', 20)
    const out = memory.compactToTokenBudget('telegram', 4_000)
    expect(out.compactedMessages).toBeGreaterThan(0)
    const mark = memory.watermark('telegram')
    expect(mark?.sessionId).toBe(SID)
    // Every folded row is ≤ the mark; the mark is exactly the newest folded row.
    expect(mark?.id).toBe(out.compactedMessages)
    expect(marks.marks.get('telegram')).toEqual(mark)
  })

  it('does NOT move the watermark when the digest that covers those rows could not be saved', () => {
    const { memory, digests } = newMemory()
    seedRun(memory, 'telegram', 20)
    digests.failWrites = true
    memory.compactToTokenBudget('telegram', 4_000)
    // A mark without its digest would make a restart skip rows nobody summarized.
    expect(memory.watermark('telegram')).toBeUndefined()
  })

  it('reset() clears the watermark in memory and in the store', () => {
    const { memory, marks } = newMemory()
    seedRun(memory, 'telegram', 20)
    memory.compactToTokenBudget('telegram', 4_000)
    expect(memory.watermark('telegram')).toBeDefined()
    memory.reset('telegram')
    expect(memory.watermark('telegram')).toBeUndefined()
    expect(marks.cleared).toContain('telegram')
  })
})

describe('compaction front — the verbatim tail survives a cut mid tool-chain', () => {
  it('keeps the tail behind a continuation anchor that quotes the request', () => {
    const { memory } = newMemory()
    seedRun(memory, 'k', 30, 'Refactor the billing module')
    const out = memory.compactToTokenBudget('k', 8_000)
    const window = memory.recall('k')
    assertValidFront(window)
    // The anchor, not a stripped window: it names the request being continued…
    expect(window[0]!.content).toContain('Refactor the billing module')
    expect(window[0]!.content).toContain('do not restart it')
    // …and the recent steps stay verbatim right behind it (the old pass either
    // stripped them all or left a front the wire then stripped).
    expect(window[1]!.role).toBe('assistant')
    expect(window.length).toBeGreaterThan(4)
    expect(out.estimatedTokens).toBeLessThanOrEqual(8_000 + 600)
  })

  it('lands on a clean user turn when that still keeps at least half the carryover', () => {
    const { memory } = newMemory()
    let id = 1
    memory.remember('k', prompt('first task'), ref(id++))
    for (let i = 0; i < 10; i++) {
      memory.remember('k', call(i), ref(id++))
      memory.remember('k', result(i), ref(id++))
    }
    memory.remember('k', prompt('second task'), ref(id++))
    for (let i = 10; i < 16; i++) {
      memory.remember('k', call(i), ref(id++))
      memory.remember('k', result(i), ref(id++))
    }
    memory.compactToTokenBudget('k', 6_000)
    const window = memory.recall('k')
    assertValidFront(window)
    expect(window[0]!.content).toBe('second task')
  })

  it('does NOT land on the brand-new prompt when that would fold the whole tail', () => {
    const { memory } = newMemory()
    const last = seedRun(memory, 'k', 30)
    memory.remember('k', prompt('now also update the docs'), ref(last + 1))
    memory.compactToTokenBudget('k', 8_000)
    const window = memory.recall('k')
    assertValidFront(window)
    // The new prompt is still the last turn — and the previous run's recent steps
    // are still in front of it, behind the anchor.
    expect(window[window.length - 1]!.content).toBe('now also update the docs')
    expect(window.filter((m) => m.toolUses?.length).length).toBeGreaterThan(1)
    expect(window[0]!.content).toContain('Refactor the billing module')
  })

  it('never folds the synthetic anchor into the digest on a later cycle', () => {
    const { memory } = newMemory()
    seedRun(memory, 'k', 40)
    memory.compactToTokenBudget('k', 10_000)
    memory.compactToTokenBudget('k', 5_000)
    expect(memory.digest('k')).not.toContain('Context note:')
    // Re-anchoring still quotes the ORIGINAL request, not the generic wording.
    expect(memory.recall('k')[0]!.content).toContain('Refactor the billing module')
  })
})

describe('LLM digest apply — generation guard', () => {
  it('discards a summary written for a digest that has since moved on', () => {
    const { memory } = newMemory()
    seedRun(memory, 'k', 40)
    const first = memory.compactToTokenBudget('k', 12_000)
    const second = memory.compactToTokenBudget('k', 6_000)
    const before = memory.digest('k')
    expect(memory.applyLlmDigest('k', 'STALE SUMMARY', first.generation)).toBe(false)
    expect(memory.digest('k')).toBe(before)
    expect(memory.applyLlmDigest('k', 'FRESH SUMMARY', second.generation)).toBe(true)
    expect(memory.digest('k')).toBe('FRESH SUMMARY')
  })
})

describe('re-adoption honours the watermark (ChatService)', () => {
  /** A transcript as the store returns it: rows with durable ids. */
  function transcript(): SessionMessage[] {
    const rows: SessionMessage[] = [{ id: 1, role: 'user', content: 'Build the export feature' }]
    let id = 2
    for (let i = 0; i < 12; i++) {
      rows.push({ id: id++, role: 'assistant', content: '', toolUses: call(i).toolUses })
      rows.push({ id: id++, role: 'user', content: '', toolResults: result(i).toolResults })
    }
    return rows
  }

  function newChat(memory: MemoryService): EventBus {
    const bus = new EventBus()
    const session = new Proxy({} as Record<string, unknown>, {
      get: (_t, prop) => (prop === 'parentOf' ? () => undefined : () => undefined)
    })
    const orchestrator = { run: async () => undefined }
    /* eslint-disable @typescript-eslint/no-explicit-any */
    new ChatService(orchestrator as any, memory, session as any, bus as any)
    /* eslint-enable @typescript-eslint/no-explicit-any */
    return bus
  }

  it('replays ONLY the rows after the watermark, re-anchored on the request they continue', () => {
    const { memory, marks } = newMemory()
    // Rows 1..9 were folded into the digest before the restart.
    marks.setWatermark('telegram', { sessionId: SID, id: 9 })
    const bus = newChat(memory)
    const rows = transcript()
    bus.emit('session:history', SID, rows)
    const window = memory.recall('telegram')
    assertValidFront(window)
    // 25 rows persisted, 9 folded → 16 replayed (+ the anchor in front).
    expect(window.length).toBe(rows.length - 9 + 1)
    expect(window[0]!.content).toContain('Build the export feature')
  })

  it('replays everything when there is no watermark, or it belongs to another session', () => {
    const { memory, marks } = newMemory()
    const bus = newChat(memory)
    const rows = transcript()
    bus.emit('session:history', SID, rows)
    expect(memory.recall('telegram').length).toBe(rows.length)

    marks.setWatermark('telegram', { sessionId: 'ws:telegram-other', id: 20 })
    const fresh = newMemory()
    fresh.marks.setWatermark('telegram', { sessionId: 'ws:telegram-other', id: 20 })
    const bus2 = newChat(fresh.memory)
    bus2.emit('session:history', SID, rows)
    expect(fresh.memory.recall('telegram').length).toBe(rows.length)
  })
})

describe('continuationAnchor', () => {
  it('quotes a bounded request and falls back to generic wording', () => {
    expect(continuationAnchor('fix the build')).toContain('"fix the build"')
    expect(continuationAnchor('x'.repeat(10_000)).length).toBeLessThan(2_400)
    expect(continuationAnchor('')).toContain('continue the work already in progress')
  })
})
