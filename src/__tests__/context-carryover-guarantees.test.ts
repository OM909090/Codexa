import { describe, expect, it } from 'vitest'
import { ContextAssembler, fitTextToTokens } from '../main/agent/context/ContextAssembler'
import { buildSessionHandoff, HANDOFF_TOKEN_BUDGET } from '../main/agent/context/handoff'
import { digestBudgetFor } from '../main/agent/context/volatileBudget'
import { MemoryService, type DigestStore } from '../main/memory/MemoryService'
import { tokenService } from '../main/provider/TokenService'
import type { IProviderService } from '../main/contracts'
import type { ChatMessage } from '../shared/types'

/**
 * The CARRYOVER must reach the model: the summary a compaction writes, the one a
 * session roll hands over, and the one a later fold builds on.
 */

/** A digest of roughly `tokens` tokens, with recognisable head and tail. */
function digestOf(tokens: number): string {
  const body = Array.from({ length: Math.ceil(tokens / 12) }, (_, i) => `- step ${i}: edited src/module${i}.ts and ran the tests`).join('\n')
  return `**Session intent:** HEAD-MARKER migrate the billing module\n${body}\n**Next steps:** TAIL-MARKER finish the API`
}

function provider(window: number): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => window,
    fitReserveFor: () => 32_000,
    stream: async function* () {
      yield { type: 'stop' as const }
    }
  } as unknown as IProviderService
}

function memoryWithDigest(digest: string) {
  return {
    remember: () => undefined,
    recall: (): ChatMessage[] => [],
    estimatedTokensFor: () => 1_000,
    digest: () => digest,
    clear: () => undefined,
    reset: () => undefined,
    compactToTokenBudget: () => ({ compactedMessages: 0, estimatedTokens: 1_000 })
  }
}

async function assemble(window: number, digest: string) {
  const assembler = new ContextAssembler(provider(window), {
    memory: memoryWithDigest(digest) as never,
    getDigestTokenBudget: () => digestBudgetFor(window, 0)
  })
  return assembler.assemble({
    workspace: 'assistant',
    memKey: 'assistant#k',
    prompt: 'continue',
    voice: false,
    island: false,
    voiceTurn: false,
    signal: new AbortController().signal
  })
}

describe('the digest always reaches the prompt', () => {
  it('admits a window-scaled digest on a large window (it used to lose the ~4k shared race)', async () => {
    // 1M window → digest budget 15k. The shared volatile allowance is capped near
    // 10k minus the prompt, so a 12k digest was dropped WHOLE before.
    const digest = digestOf(12_000)
    expect(tokenService.countText(digest)).toBeGreaterThan(8_000)
    const ctx = await assemble(1_000_000, digest)
    const volatile = ctx.systemMessages.map((m) => m.content).join('\n')
    expect(volatile).toContain('HEAD-MARKER')
    expect(volatile).toContain('TAIL-MARKER')
  })

  it('truncates (head + tail) instead of dropping a digest larger than its reserved share', async () => {
    const window = 200_000 // digest budget 3k
    const digest = digestOf(9_000)
    const ctx = await assemble(window, digest)
    const volatile = ctx.systemMessages.map((m) => m.content).join('\n')
    expect(volatile).toContain('HEAD-MARKER')
    expect(volatile).toContain('TAIL-MARKER')
    expect(volatile).toContain('summary truncated to fit the context budget')
  })

  it('fitTextToTokens keeps both ends and respects the budget', () => {
    const text = digestOf(5_000)
    const out = fitTextToTokens(text, 1_000, tokenService)
    expect(tokenService.countText(out)).toBeLessThanOrEqual(1_000)
    expect(out.startsWith('**Session intent:** HEAD-MARKER')).toBe(true)
    expect(out.endsWith('TAIL-MARKER finish the API')).toBe(true)
    expect(fitTextToTokens('short', 1_000, tokenService)).toBe('short')
  })
})

describe('session handoff', () => {
  it('carries the notes when the roll moves to a NEW scope', () => {
    const out = buildSessionHandoff({ digest: 'did things', plan: '- [ ] ship it', notes: 'DECISION: keep the v2 schema' })
    expect(out).toContain('### Your notes (carried over)')
    expect(out).toContain('DECISION: keep the v2 schema')
  })

  it('is sized to the digest slot it is seeded into, not a flat 1.1k', () => {
    const digest = digestOf(2_500)
    const small = buildSessionHandoff({ digest })
    const sized = buildSessionHandoff({ digest, budget: 4_000 })
    expect(tokenService.countText(small)).toBeLessThanOrEqual(HANDOFF_TOKEN_BUDGET + 10)
    expect(sized).toContain('TAIL-MARKER')
    // Even the small one keeps the tail now (head + tail truncation).
    expect(small).toContain('HEAD-MARKER')
    expect(small).toContain('TAIL-MARKER')
  })
})

describe('a later fold keeps the previous summary', () => {
  it('truncates the carryover instead of dropping it when new folds overflow the budget', () => {
    const files = new Map<string, string>()
    const store: DigestStore = {
      getSummary: (s) => files.get(s) ?? '',
      saveSummary: (s, t) => void files.set(s, t),
      deleteSummary: (s) => void files.delete(s)
    }
    const memory = new MemoryService(null, store, () => 5_000, () => 2_000)
    memory.applyLlmDigest('k', digestOf(1_600))
    // Fold enough new activity to push the rendered digest over its 2k budget.
    for (let i = 0; i < 40; i++) memory.remember('k', { role: 'assistant', content: `decided to use approach ${i} `.repeat(20) })
    memory.compactToTokenBudget('k', 500)
    const digest = memory.digest('k')
    expect(digest).toContain('HEAD-MARKER')
    expect(tokenService.countText(digest)).toBeLessThanOrEqual(2_000)
  })
})
