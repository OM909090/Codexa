import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { contextFillPct } from '@shared/contextFill'
import { compactThresholdFor, usableContextFor } from '../main/agent/context/ContextAssembler'

/**
 * The context GAUGE reads the backend ledger (ContextState) — live and on restore.
 *
 * Renderer tests here are source-level (no jsdom in this repo): they pin the wiring
 * that decides WHICH number the gauge shows, which is exactly what used to drift.
 */

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const hook = read('../renderer/main/hooks/useContextWindow.ts')
const gauge = read('../renderer/main/components/ContextGauge.tsx')
const preload = read('../preload/index.ts')
const ipc = read('../main/backend/ipc.ts')
const whatsapp = read('../renderer/main/views/WhatsAppView.tsx')
const checkpoint = read('../renderer/main/components/CompactionCheckpoint.tsx')

describe('useContextWindow — one number, live and restored', () => {
  it('folds the live `context_state` reading into the gauge', () => {
    expect(hook).toMatch(/e\.type === 'context_state' && e\.workspace === workspace/)
    expect(hook).toMatch(/setLedger\(state\)/)
  })

  it('hydrates a restored/switched-to session from the PERSISTED reading', () => {
    expect(hook).toMatch(/codexa\.getContextState\(id\)/)
    // …inside the generation-guarded hydrate, before any state is written.
    const hydrate = hook.slice(hook.indexOf('const hydrate = async'), hook.indexOf('const unsubCreated'))
    expect(hydrate).toMatch(/getContextState/)
    expect(hydrate.indexOf('getContextState')).toBeLessThan(hydrate.indexOf('setLastInputTokens(u.inputTokens)'))
  })

  it('never lets an auxiliary call (compaction summarizer, voice narration) read as the last turn or the peak', () => {
    const start = hook.indexOf('e.purpose !== undefined')
    expect(start).toBeGreaterThan(0)
    const branch = hook.slice(start, hook.indexOf("e.type === 'context_state'"))
    expect(branch).toMatch(/setSessionInputTokens/)
    expect(branch).not.toMatch(/setLastInputTokens|setPeakInputTokens/)
  })

  it('prefers the ledger for the headline, the tick and the peak', () => {
    expect(hook).toMatch(/contextPct: L \? contextFillPct\(L\.contextTokens, lu\)/)
    expect(hook).toMatch(/compactionPct: L \? contextFillPct\(L\.compactionThreshold, lu\)/)
    expect(hook).toMatch(/peakPct: L \? contextFillPct\(L\.peakContextTokens, lu\)/)
  })
})

describe('ContextGauge', () => {
  it('draws the compaction tick on the bar and marks an uncalibrated reading "~"', () => {
    expect(gauge).toMatch(/cdx-ctxgauge__tick/)
    expect(gauge).toMatch(/left: `\$\{compactionPct\}%`/)
    expect(gauge).toMatch(/fromLedger && !calibrated/)
  })

  it('shows where the last compaction took the context (before → after)', () => {
    expect(gauge).toMatch(/lastCompaction\.beforePct\}% → \$\{lastCompaction\.afterPct\}%/)
  })

  it('the tick sits at 85% of the usable capacity by construction', () => {
    for (const [win, reserve] of [
      [200_000, 32_000],
      [1_000_000, 32_000],
      [128_000, 8_192]
    ] as const) {
      expect(contextFillPct(compactThresholdFor(win, reserve), usableContextFor(win, reserve))).toBe(85)
    }
  })
})

describe('plumbing', () => {
  it('exposes the persisted reading over IPC', () => {
    expect(preload).toMatch(/getContextState: \(sessionId\) => invoke\(IPC\.contextState, sessionId\)/)
    expect(ipc).toMatch(/handle\(IPC\.contextState,/)
    expect(ipc).toMatch(/contextStateForSession\?\.\(sid\)/)
  })

  it('the WhatsApp per-contact bar uses the same ledger axis when it has a reading', () => {
    expect(ipc).toMatch(/contextStateForScope\?\.\(scope\)/)
    expect(whatsapp).toMatch(/row\.usableContext/)
  })

  it('the compaction checkpoint reports the restart point on the meter axis', () => {
    expect(checkpoint).toMatch(/contextFillPct\(item\.contextAfter/)
    expect(checkpoint).toMatch(/of usable/)
  })
})
