/**
 * P0 regression pins from the parallel audit (read-only findings, fixed here).
 *
 * Each test exists because the audit found a REAL defect that no existing test
 * covered — a class of bug where the system reports success, or silently loses
 * data, rather than crashing.
 */
import { describe, it, expect } from 'vitest'
import { isValidKokoroVoice } from '../main/voice/plugins/KokoroPlugin'
import { estimateMessageTokens } from '../main/provider/TokenService'
import { isNoReply } from '../main/services/whatsapp/waContext'

describe('Kokoro voice id — a path-traversal boundary, not a format check', () => {
  it('accepts real voice ids', () => {
    for (const v of ['af_heart', 'hm_psi', 'am_michael', 'zf_xiaobei']) {
      expect(isValidKokoroVoice(v), v).toBe(true)
    }
  })

  it('REFUSES anything that could steer torch.load off the voices dir', () => {
    // The worker resolves `voice` to <voices_dir>/<voice>.pt and torch.loads it,
    // and `voice` comes straight from `synthesize_speech` model input — so an
    // unvalidated id was an arbitrary-file pickle deserialization primitive.
    for (const bad of [
      '../../../../tmp/evil',
      '/etc/passwd',
      '..\\..\\windows\\system32',
      'af_heart/../../../etc/shadow',
      'af heart',
      'AF_HEART'
    ]) {
      expect(isValidKokoroVoice(bad), bad).toBe(false)
    }
  })

  it('refuses empty and oversized ids', () => {
    expect(isValidKokoroVoice('')).toBe(false)
    expect(isValidKokoroVoice('   ')).toBe(false)
    expect(isValidKokoroVoice('a'.repeat(200))).toBe(false)
  })
})

describe('token estimation — replayed reasoning must be counted', () => {
  it('counts m.reasoning, which openai.ts really does re-send', () => {
    // openai.ts puts `reasoning_content` on every assistant tool-use turn when
    // the endpoint needs thinking replay. Not counting it made the fitter blind
    // to 1-8K hidden tokens per turn, so compaction under-reserved and the
    // request overflowed the window mid-run.
    const base = { role: 'assistant' as const, content: 'ok' }
    const withReasoning = { ...base, reasoning: 'thinking about the right approach for a while'.repeat(20) }
    expect(estimateMessageTokens(withReasoning as never)).toBeGreaterThan(
      estimateMessageTokens(base as never)
    )
  })

  it('leaves a plain turn unchanged', () => {
    const plain = { role: 'assistant' as const, content: 'hello' }
    expect(estimateMessageTokens(plain as never)).toBeGreaterThan(0)
  })
})

describe('isNoReply — the Telegram silent path depends on this', () => {
  it('treats NO_REPLY and empty as silent', () => {
    expect(isNoReply('')).toBe(true)
    expect(isNoReply('NO_REPLY')).toBe(true)
    expect(isNoReply('no reply.')).toBe(true)
  })

  it('does NOT swallow a real answer (it must still be sent)', () => {
    // Guards the regression where a superseded/cancelled turn sent the literal
    // "(no response)" into the chat: a REAL reply must never be classified silent.
    for (const real of ['here is your answer', 'no replies needed, done', 'ok']) {
      expect(isNoReply(real), real).toBe(false)
    }
  })
})