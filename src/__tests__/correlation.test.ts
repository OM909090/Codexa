import { afterEach, describe, expect, it } from 'vitest'
import { logEvent, setCorrelationProvider, setLogSink } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { currentCorrelation, installCorrelation, withCorrelation } from '../main/core/correlation'

/**
 * Wave 2.8 — correlation IDs.
 *
 * The property under test is attribution: a log line emitted many awaits deep
 * inside a turn must carry that turn's id WITHOUT the emitting code knowing
 * anything about it. Without this, four parallel sub-agents hitting the same
 * provider/tool/memory services produce interleaved, unattributable lines.
 */

function capture(): { lines: string[]; detach: () => void } {
  const lines: string[] = []
  setLogSink((_level, _scope, args) => {
    lines.push(args.map((a) => String(a)).join(' '))
  })
  return { lines, detach: () => setLogSink(null) }
}

afterEach(() => {
  setLogSink(null)
  setCorrelationProvider(null)
})

describe('correlation', () => {
  it('stamps a log line emitted deep inside the scope, with no id passed down', async () => {
    installCorrelation()
    const { lines, detach } = capture()

    // Three awaits and a timer between the scope and the log call — exactly the
    // shape of provider → tool → memory inside a turn.
    const deep = async (): Promise<void> => {
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 1))
      await Promise.resolve()
      logEvent('memory', 'digest_failed', { key: 'assistant' })
    }

    await withCorrelation({ taskId: '8f2c1a04-dead-beef-0000-111122223333', workspace: 'code' }, deep)
    detach()

    expect(lines).toHaveLength(1)
    // The UUID is shortened to its first segment so it never dominates the line.
    expect(lines[0]).toContain('task=8f2c1a04')
    expect(lines[0]).toContain('ws=code')
    expect(lines[0]).toContain('key=assistant')
  })

  it('stamps swallow() too, so a discarded rejection is attributable to its turn', async () => {
    installCorrelation()
    const { lines, detach } = capture()

    await withCorrelation({ taskId: 'abc12345-0000', workspace: 'telegram' }, async () => {
      await Promise.reject(new Error('nope')).catch((err) => swallow(err, 'tool.rejected_after_timeout'))
    })
    detach()

    expect(lines[0]).toContain('task=abc12345')
    expect(lines[0]).toContain('ws=telegram')
    expect(lines[0]).toContain('tool.rejected_after_timeout')
  })

  it('a nested scope refines the parent instead of replacing it', async () => {
    installCorrelation()
    const { lines, detach } = capture()

    await withCorrelation({ taskId: 'parent01-x', workspace: 'assistant' }, async () => {
      // A sub-agent adds only its own id; taskId + workspace must survive.
      await withCorrelation({ subAgentId: 'sa_3_abc' }, async () => {
        await Promise.resolve()
        logEvent('subagent', 'result_lost')
      })
    })
    detach()

    expect(lines[0]).toContain('task=parent01')
    expect(lines[0]).toContain('ws=assistant')
    expect(lines[0]).toContain('sub=sa_3_abc')
  })

  it('keeps concurrent scopes separate', async () => {
    installCorrelation()
    const { lines, detach } = capture()

    const run = (id: string, delay: number): Promise<void> =>
      withCorrelation({ taskId: id, subAgentId: `sa_${id}` }, async () => {
        await new Promise((r) => setTimeout(r, delay))
        logEvent('subagent', 'step')
      })

    // Interleaved on purpose (staggered delays) so the two scopes overlap in
    // flight. The ARRIVAL ORDER of the two lines is a pure timing detail — under
    // parallel test load the 1ms/8ms delays can coincide or invert — so this
    // asserts the actual guarantee (ISOLATION: each line carries ONLY its own
    // scope, with no bleed) rather than which line lands first. Order-independent,
    // and strictly stronger than the old positional check.
    await Promise.all([run('aaaaaaaa-1', 8), run('bbbbbbbb-2', 1)])
    detach()

    expect(lines).toHaveLength(2)
    const lineA = lines.find((l) => l.includes('task=aaaaaaaa'))
    const lineB = lines.find((l) => l.includes('task=bbbbbbbb'))
    expect(lineA, 'scope A did not log its own line').toBeDefined()
    expect(lineB, 'scope B did not log its own line').toBeDefined()
    // Each line carries its OWN sub id and NEVER the other scope's — the point.
    expect(lineA).toContain('sub=sa_aaaaaaaa-1')
    expect(lineA).not.toContain('bbbbbbbb')
    expect(lineB).toContain('sub=sa_bbbbbbbb-2')
    expect(lineB).not.toContain('aaaaaaaa')
  })

  it('adds nothing outside a scope, and an explicit field wins over the ambient one', () => {
    installCorrelation()
    const { lines, detach } = capture()

    logEvent('boot', 'ready')
    withCorrelation({ taskId: 'ambient1-x' }, () => logEvent('boot', 'override', { task: 'explicit' }))
    detach()

    expect(lines[0]).toBe('boot.ready')
    expect(lines[1]).toContain('task=explicit')
    expect(lines[1]).not.toContain('ambient1')
  })

  it('survives a throwing provider — the line is still emitted', () => {
    setCorrelationProvider(() => {
      throw new Error('provider is broken')
    })
    const { lines, detach } = capture()
    expect(() => logEvent('boot', 'ready', { a: 1 })).not.toThrow()
    detach()
    expect(lines[0]).toBe('boot.ready a=1')
  })

  it('propagates the return value and rejections unchanged', async () => {
    expect(withCorrelation({ taskId: 't' }, () => 42)).toBe(42)
    await expect(
      withCorrelation({ taskId: 't' }, async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
  })

  it('exposes the current context for a caller that needs it directly', () => {
    expect(currentCorrelation()).toBeUndefined()
    withCorrelation({ taskId: 'abc', workspace: 'code' }, () => {
      expect(currentCorrelation()).toEqual({ taskId: 'abc', workspace: 'code' })
    })
  })
})
