/**
 * Regression: the kiro/Anthropic-backed proxy rejects any request whose assistant
 * `tool_use` ids are not each answered by a `tool_result` in the immediately
 * following message (HTTP 400 TOOL_USE_RESULT_MISMATCH). A persisted/rehydrated
 * trail that was interrupted mid-tool-batch can carry exactly that imbalance, so
 * `normalizeConvo` (run by BOTH wire builders on every request) must heal it.
 *
 * Live curl against the proxy proved these are the ONLY shapes that 400:
 *   K: 2 tool_use, 1 tool_result  (count mismatch)
 *   L: tool_result id doesn't match the tool_use id
 *   plus: a dangling assistant tool_use with NO following results turn.
 * Every case below must come out balanced (every kept tool_use has a matching
 * tool_result in the next turn, and vice-versa).
 */
import { describe, it, expect } from 'vitest'
import { normalizeConvo } from '../main/provider/conversation'
import type { ChatMessage } from '@shared/types'

/** Assert every assistant tool_use is answered in the next turn, and every
 *  tool_result references a tool_use in the previous turn. */
function assertBalanced(msgs: ChatMessage[]): void {
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!
    if (m.role === 'assistant' && m.toolUses?.length) {
      const next = msgs[i + 1]
      const resultIds = new Set((next?.role === 'user' ? next.toolResults ?? [] : []).map((r) => r.toolUseId))
      for (const t of m.toolUses) expect(resultIds.has(t.id), `tool_use ${t.id} unmatched`).toBe(true)
    }
    if (m.role === 'user' && m.toolResults?.length) {
      const prev = msgs[i - 1]
      const useIds = new Set((prev?.role === 'assistant' ? prev.toolUses ?? [] : []).map((t) => t.id))
      for (const r of m.toolResults) expect(useIds.has(r.toolUseId), `tool_result ${r.toolUseId} orphaned`).toBe(true)
    }
  }
}

describe('normalizeConvo tool_use/tool_result pairing repair', () => {
  it('K: drops a tool_use whose result is missing (2 calls, 1 result)', () => {
    const out = normalizeConvo([
      { role: 'user', content: '2+2 and 3+3' },
      { role: 'assistant', content: '', toolUses: [{ id: 'c1', name: 'calc', input: {} }, { id: 'c2', name: 'calc', input: {} }] },
      { role: 'user', content: '', toolResults: [{ toolUseId: 'c1', content: '4' }] }
    ])
    assertBalanced(out)
    const asst = out.find((m) => m.role === 'assistant')!
    expect(asst.toolUses?.map((t) => t.id)).toEqual(['c1'])
  })

  it('L: drops both sides when the tool_result id does not match the tool_use', () => {
    const out = normalizeConvo([
      { role: 'user', content: '2+2' },
      { role: 'assistant', content: '', toolUses: [{ id: 'c1', name: 'calc', input: {} }] },
      { role: 'user', content: '', toolResults: [{ toolUseId: 'WRONG', content: '4' }] }
    ])
    assertBalanced(out)
  })

  it('dangling: strips a trailing assistant tool_use that has no results turn at all', () => {
    const out = normalizeConvo([
      { role: 'user', content: 'do it' },
      { role: 'assistant', content: '', toolUses: [{ id: 'c1', name: 'calc', input: {} }] }
    ])
    assertBalanced(out)
    // The empty, now-toolless assistant turn should be dropped entirely.
    expect(out.some((m) => m.role === 'assistant' && (m.toolUses?.length ?? 0) > 0)).toBe(false)
  })

  it('balanced input passes through unchanged', () => {
    const out = normalizeConvo([
      { role: 'user', content: '2+2' },
      { role: 'assistant', content: '', toolUses: [{ id: 'c1', name: 'calc', input: {} }] },
      { role: 'user', content: '', toolResults: [{ toolUseId: 'c1', content: '4' }] }
    ])
    assertBalanced(out)
    expect(out.find((m) => m.role === 'assistant')!.toolUses?.map((t) => t.id)).toEqual(['c1'])
  })
})
