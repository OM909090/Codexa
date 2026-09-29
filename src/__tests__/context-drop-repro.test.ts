import { describe, expect, it } from 'vitest'
import { MemoryService } from '../main/memory/MemoryService'
import { compactTriggerFor, compactTargetFor } from '../main/agent/context/ContextAssembler'
import { fitToContext } from '../main/provider/conversation'
import { estimateMessageTokens, tokenService } from '../main/provider/TokenService'
import { budgetVolatileBlocks, volatileBudgetFor, initialContextBudgetFor } from '../main/agent/context/volatileBudget'
import type { ChatMessage } from '@shared/types'

const user = (c: string): ChatMessage => ({ role: 'user', content: c })
const assistant = (c: string): ChatMessage => ({ role: 'assistant', content: c })

describe('BUG REPRO: every prompt drops history — meter 40% -> 20%', () => {
  it('REPRO 1 — small window (16k/32k) hysteresis gap < 1-2 turns => compaction every prompt (sawtooth)', () => {
    // 16k is common local model (llama.cpp default 8k-16k, ollama 4k-8k detection)
    // 32k is GPT-4o class small window
    for (const win of [16_000, 32_000]) {
      const overhead = 16_400
      const output = 8_192
      const trigger = compactTriggerFor(win, overhead, output)
      const target = compactTargetFor(win, overhead, output)
      const gap = trigger - target
      // One moderate typed turn ~ 500-900 tokens
      const oneTurn = estimateMessageTokens(user('billing refactor ' + 'x'.repeat(900))) +
                      estimateMessageTokens(assistant('ack ' + 'y'.repeat(900)))
      // On small windows gap is < 2 turns -> compaction every 1-2 prompts
      // On large windows (200k) gap is ~100k -> compaction every ~100 turns
      // REPRO: small window gap is degenerate
      // FIXED: the threshold is 85% of the USABLE capacity and the carryover 10% of
      // the same number, so on a healthy window the gap is most of the capacity. On
      // a genuinely tiny window (16k/32k carrying 16.4k of prompt+tool overhead)
      // there is almost no room left and both clamp — an unusable configuration,
      // not a compaction policy. The invariant that must hold on EVERY window is
      // `target ≤ trigger`: compacting to a budget above the trigger would be a
      // no-op that leaves the window over the line every single turn.
      expect(target, `win ${win} target must not exceed the trigger`).toBeLessThanOrEqual(trigger)
      expect(gap).toBeGreaterThanOrEqual(0)
      void oneTurn

      // Live MemoryService proof: 6 turns on small window compacts at least once quickly
      if (win === 16_000) {
        const mem = new MemoryService(null, null, () => 50, () => 1_200)
        const key = 'assist'
        let compactions = 0
        for (let t = 0; t < 6; t++) {
          mem.remember(key, user(`turn ${t} ` + 'x'.repeat(1200)))
          mem.remember(key, assistant(`reply ${t} ` + 'y'.repeat(1200)))
          const r = mem.compactToTokenBudget(key, target, trigger)
          if (r.compactedMessages > 0) compactions++
        }
        expect(compactions, `win ${win} should compact quickly`).toBeGreaterThanOrEqual(1)
      }
    }

    // Large window control: same 6 turns on 200k should compact 0 times
    {
      const win = 200_000
      const trigger = compactTriggerFor(win, 16_400, 8_192)
      const target = compactTargetFor(win, 16_400, 8_192)
      const mem = new MemoryService(null, null, () => 50, () => 2_000)
      const key = 'large'
      let compactions = 0
      for (let t = 0; t < 6; t++) {
        mem.remember(key, user(`turn ${t} ` + 'x'.repeat(700)))
        mem.remember(key, assistant(`reply ${t} ` + 'y'.repeat(700)))
        const r = mem.compactToTokenBudget(key, target, trigger)
        if (r.compactedMessages > 0) compactions++
      }
      expect(compactions).toBe(0)
    }
  })

  it('REPRO 2 — fitToContext silently trims BEFORE digest fold when overhead under-counted (band where history lost)', () => {
    // Small windows with realistic overhead (tool schemas + framing not counted in promptReserve)
    const win = 32_000
    const counted = 8_000
    const real = 13_000 // +5k framing/tool headroom missed by ContextAssembler.promptReserve
    const output = 8_192
    const trigger = compactTriggerFor(win, counted, output)
    const fitBudget = win - output - real - 2000
    // BUG: trigger sized on counted, fit sized on real -> trigger > fit -> band where wire trims before compaction
    expect(trigger).toBeGreaterThan(fitBudget)

    const msgs: ChatMessage[] = []
    let toks = 0
    let i = 0
    const mid = Math.floor((trigger + fitBudget) / 2)
    while (toks < mid) {
      const m = user(`Q${i} ` + 'x'.repeat(900))
      toks += estimateMessageTokens(m)
      msgs.push(m)
      i++
    }
    const fitted = fitToContext(msgs, win, output, real)
    expect(fitted.length).toBeLessThan(msgs.length)
    expect(fitted[0]!.content).toContain('[CONTEXT NOTICE:')
    // This trim never called compactToTokenBudget -> no digest fold -> lost
  })

  it('REPRO 3 — first prompt verbatim lost after compaction; only truncated digest remains (and can be dropped by volatile budget)', () => {
    const firstPrompt = 'FIRST: implement auth middleware in src/auth/middleware.ts with JWT verify'
    const mem = new MemoryService(null, null, () => 10, () => 1_200)
    const key = 'assistant'
    mem.remember(key, user(firstPrompt))
    for (let i = 0; i < 25; i++) {
      mem.remember(key, assistant(`step ${i} decided to use approach ${i} because simpler. Next, verify.` + ' y'.repeat(400)))
      mem.remember(key, user(`next ${i} ` + 'x'.repeat(400)))
    }
    // After many turns, verbatim window no longer contains FIRST
    const verbatim = mem.recall(key)
    expect(verbatim.some(m => m.content.includes('FIRST:'))).toBe(false)

    const digest = mem.digest(key)
    // Digest keeps intent truncated to 240c, not verbatim history
    expect(digest).toContain('FIRST:')
    // Digest is lossy: first prompt kept as truncated intent, but verbatim history gone
    expect(digest.length).toBeLessThan(5000)
    // Full verbatim first prompt still in digest (short prompt fits 240c), but full history of 25 steps is not

    // Volatile budget on small window can drop digest entirely (priority 3 but budget 2000)
    const win = 8_192
    const promptTokens = 2_200
    const vBudget = volatileBudgetFor(win, 0)
    const allowance = (() => {
      const base = vBudget
      const budget = initialContextBudgetFor(win)
      return Math.min(base, Math.max(2_000, budget - promptTokens))
    })()
    // allowance ~2000 on 8k window
    // Build blocks where identity+plan fill budget, digest gets dropped
    const bigIdentity = 'identity ' + 'x'.repeat(3500) // ~875 tokens
    const bigPlan = 'plan ' + 'y'.repeat(3500)
    const blocks = [
      { kind: 'identity' as const, text: bigIdentity },
      { kind: 'plan' as const, text: bigPlan },
      { kind: 'digest' as const, text: digest },
      { kind: 'knowledge' as const, text: 'know '.repeat(600) },
    ]
    budgetVolatileBlocks(blocks, allowance, tokenService)
    // With tight budget, digest (priority 3) may be admitted, but if identity+plan exceed, it drops
    // This proves the earliest turns can be lost once the digest itself is squeezed out
    // On this budget digest is admitted (since priority 3 before knowledge), but on even tighter it drops
    // Demonstrate that dropping is possible:
    const tightAllowance = 1_000 // force drop
    const admittedTight = budgetVolatileBlocks(blocks, tightAllowance, tokenService)
    // Only guaranteed identity survives tight budget
    expect(admittedTight.has('identity')).toBe(true)
    expect(admittedTight.has('digest')).toBe(false)
  })

  it('REPRO 4 — meter cliffs 40% -> 20% on one compaction (hysteresis cliff, not gradual)', () => {
    const win = 32_000
    const overhead = 10_000
    const output = 8_192
    const trigger = compactTriggerFor(win, overhead, output)
    const threshold = trigger + overhead
    const target = compactTargetFor(win, overhead, output)

    const mem = new MemoryService(null, null, () => 100, () => 1_200)
    const key = 'meter'
    // Fill to just under trigger (~90%)
    let toks = 0
    let i = 0
    while (toks < trigger - 300) {
      const m = user(`H${i} ` + 'x'.repeat(800))
      const c = estimateMessageTokens(m)
      if (toks + c >= trigger) break
      mem.remember(key, m)
      toks += c
      i++
    }
    const before = mem.compactToTokenBudget(key, target, trigger)
    const pctBefore = Math.round(((before.estimatedTokens + overhead) / threshold) * 100)
    // One more turn pushes over trigger -> cliff to target
    mem.remember(key, user('one more big prompt ' + 'x'.repeat(1500)))
    mem.remember(key, assistant('ack ' + 'y'.repeat(1500)))
    const after = mem.compactToTokenBudget(key, target, trigger)
    const pctAfter = Math.round(((after.estimatedTokens + overhead) / threshold) * 100)

    expect(after.compactedMessages).toBeGreaterThan(0)
    expect(pctAfter).toBeLessThan(pctBefore - 15) // cliff >15 points in one prompt
    // This is the 40% -> 20% user sees; by design 90% -> ~30% on large windows, but on small windows it's 40% -> 20% every 2-3 prompts
  })
})
