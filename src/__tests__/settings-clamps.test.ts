import { describe, expect, it } from 'vitest'
import { MAX_TIMER_LIMIT_MS, OperationalLimits, Settings, defaultSettings } from '../shared/settings'

/**
 * Limits are clamped into range, never rejected.
 *
 * The owner's stored limits were `commandTimeoutMs: 1000` (every run_command
 * killed after one second), `maxSteps: 999999999` and
 * `subAgentMaxSteps: 99999999999`. The Limits tab has been removed from the UI,
 * so none of these could be corrected in the app.
 */
const OWNER_LIMITS = {
  commandTimeoutMs: 1000,
  commandOutputBytes: 1048576,
  fileReadMaxBytes: 10485760,
  treeMaxDepth: 8,
  treeMaxNodes: 4000,
  providerMaxRetries: 10,
  providerRetryBudgetMs: 90000,
  maxSteps: 999999999,
  subAgentMaxParallel: 16,
  subAgentMaxSteps: 99999999999,
  subAgentTokenBudget: 0,
  providerMaxConcurrent: 6,
  memoryWindowSize: 2000,
  historyTokenBudget: 0,
  taskTokenBudget: 0,
  memoryDigestTokenBudget: 0,
  llmCompaction: true,
  knowledgeContextTokenBudget: 800,
  experienceTokenBudget: 500,
  semanticRecall: true,
  voiceAudioMaxBytes: 9437184
}

describe('operational limits are clamped, not rejected', () => {
  it("clamps the owner's stored values into sane ranges", () => {
    const l = OperationalLimits.parse(OWNER_LIMITS)
    expect(l.commandTimeoutMs).toBe(10_000)
    expect(l.maxSteps).toBe(10_000)
    expect(l.subAgentMaxSteps).toBe(2_000)
    expect(l.providerMaxRetries).toBe(10) // already in range: untouched
    expect(l.providerRetryBudgetMs).toBe(90_000)
  })

  it('keeps every OTHER tuned limit (one bad value no longer resets the section)', () => {
    const r = Settings.safeParse({ limits: OWNER_LIMITS })
    expect(r.success).toBe(true)
    if (!r.success) return
    expect(r.data.limits.subAgentMaxParallel).toBe(16)
    expect(r.data.limits.taskTokenBudget).toBe(0)
    expect(r.data.limits.subAgentTokenBudget).toBe(0)
    expect(r.data.limits.memoryWindowSize).toBe(2000)
  })

  it('keeps a timer-backed limit below the point where setTimeout fires at once', () => {
    const l = OperationalLimits.parse({ commandTimeoutMs: 99_999_999_999 })
    expect(l.commandTimeoutMs).toBe(MAX_TIMER_LIMIT_MS)
    expect(l.commandTimeoutMs).toBeLessThan(2 ** 31 - 1)
  })

  it('bounds the retry controls', () => {
    const l = OperationalLimits.parse({ providerMaxRetries: 500, providerRetryBudgetMs: 10 ** 12 })
    expect(l.providerMaxRetries).toBe(20)
    expect(l.providerRetryBudgetMs).toBe(600_000)
    expect(OperationalLimits.parse({ providerMaxRetries: -3 }).providerMaxRetries).toBe(0)
  })

  it('rounds fractions and still rejects a non-number', () => {
    expect(OperationalLimits.parse({ maxSteps: 42.6 }).maxSteps).toBe(43)
    expect(OperationalLimits.safeParse({ maxSteps: 'lots' }).success).toBe(false)
  })

  it('leaves the defaults exactly as they were', () => {
    const l = defaultSettings().limits
    expect(l.commandTimeoutMs).toBe(600_000)
    expect(l.maxSteps).toBe(500)
    expect(l.subAgentMaxSteps).toBe(60)
    expect(l.providerMaxRetries).toBe(6)
    expect(l.providerRetryBudgetMs).toBe(90_000)
  })
})
