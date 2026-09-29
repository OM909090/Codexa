import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LocalEmbedder,
  prepareEmbedText,
  requestTimeoutMs,
  MAX_TEXT_CHARS,
  type EmbedWorkerCallbacks,
  type EmbedWorkerFactory,
  type SpawnResult
} from '../main/memory/embedding/localEmbedder'

/**
 * A scripted stand-in for the fastembed Python worker. Tests decide exactly
 * when the model is "ready", which requests get answered, and when the process
 * dies — so the scheduler's recovery paths can be exercised deterministically.
 */
class FakeWorkerHost {
  spawns = 0
  kills = 0
  requests: Array<{ id: string; texts: string[] }> = []
  private cb: EmbedWorkerCallbacks | null = null
  private scriptedSpawns: SpawnResult[] = []

  failNextSpawn(result: SpawnResult): void {
    this.scriptedSpawns.push(result)
  }

  readonly factory: EmbedWorkerFactory = async (cb) => {
    this.spawns++
    const scripted = this.scriptedSpawns.shift()
    if (scripted) return scripted
    this.cb = cb
    return {
      ok: true,
      worker: {
        send: (line: string) => {
          const msg = JSON.parse(line) as { id?: string; texts?: string[] }
          if (msg.id) this.requests.push({ id: msg.id, texts: msg.texts ?? [] })
          return true
        },
        kill: () => {
          this.kills++
        }
      }
    }
  }

  ready(dim = 4): void {
    this.cb?.onLine(JSON.stringify({ ready: true, dim, model: 'fake' }))
  }

  /** Answer a request with vectors whose first component is the text length. */
  answer(req: { id: string; texts: string[] }): void {
    this.cb?.onLine(JSON.stringify({ id: req.id, ok: true, vectors: req.texts.map((t) => [t.length, 0, 0, 0]) }))
  }

  exit(code: number | null): void {
    this.cb?.onExit(code, 'boom')
  }

  last(): { id: string; texts: string[] } {
    const r = this.requests[this.requests.length - 1]
    if (!r) throw new Error('no request sent yet')
    return r
  }
}

const flush = async (): Promise<void> => {
  // Let the async factory + promise chains settle under fake timers.
  await vi.advanceTimersByTimeAsync(0)
}

const texts = (n: number, prefix = 't'): string[] => Array.from({ length: n }, (_, i) => `${prefix}${'x'.repeat(i)}`)

describe('LocalEmbedder scheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('truncates oversized inputs and scales request deadlines with batch size', () => {
    expect(prepareEmbedText('a'.repeat(MAX_TEXT_CHARS + 500))).toHaveLength(MAX_TEXT_CHARS)
    expect(prepareEmbedText('short')).toBe('short')
    expect(requestTimeoutMs(16)).toBeGreaterThan(requestTimeoutMs(1))
    expect(requestTimeoutMs(10_000)).toBeLessThanOrEqual(120_000)
  })

  it('serves an interactive query between background sub-batches and keeps order', async () => {
    const host = new FakeWorkerHost()
    const emb = new LocalEmbedder({ factory: host.factory })
    const bgTexts = texts(40, 'bg')
    const bg = emb.embed(bgTexts, { priority: 'background' })
    await flush()
    expect(host.spawns).toBe(1)
    host.ready()
    await flush()
    // First background sub-batch is in flight.
    expect(host.requests).toHaveLength(1)
    expect(host.last().texts).toHaveLength(16)

    const query = emb.embed(['what did we decide?'], { priority: 'interactive' })
    host.answer(host.last())
    await flush()
    // The query jumps ahead of the remaining 24 background texts.
    expect(host.requests).toHaveLength(2)
    expect(host.last().texts).toEqual(['what did we decide?'])
    host.answer(host.last())
    await expect(query).resolves.toHaveLength(1)

    await flush()
    host.answer(host.last())
    await flush()
    host.answer(host.last())
    const vectors = await bg
    expect(vectors).toHaveLength(40)
    // Order preserved across sub-batches: component 0 is the source text length.
    expect(vectors!.map((v) => v[0])).toEqual(bgTexts.map((t) => t.length))
    emb.dispose()
  })

  it('splits and retries a timed-out batch without failing the jobs queued behind it', async () => {
    const host = new FakeWorkerHost()
    const emb = new LocalEmbedder({ factory: host.factory })
    const first = emb.embed(texts(16, 'a'), { priority: 'background' })
    const second = emb.embed(texts(2, 'b'), { priority: 'background' })
    await flush()
    host.ready()
    await flush()
    expect(host.last().texts).toHaveLength(16)

    // The worker wedges on the 16-text batch.
    await vi.advanceTimersByTimeAsync(requestTimeoutMs(16) + 1)
    expect(host.kills).toBe(1)
    // Restart after the backoff, then the batch is retried at half size.
    await vi.advanceTimersByTimeAsync(1_100)
    expect(host.spawns).toBe(2)
    host.ready()
    await flush()
    expect(host.last().texts).toHaveLength(8)
    host.answer(host.last())
    await flush()
    host.answer(host.last())
    await expect(first).resolves.toHaveLength(16)
    await flush()
    host.answer(host.last())
    await expect(second).resolves.toHaveLength(2)
    expect(emb.status().state).toBe('ready')
    emb.dispose()
  })

  it('re-queues the in-flight job when the worker crashes instead of rejecting it', async () => {
    const host = new FakeWorkerHost()
    const emb = new LocalEmbedder({ factory: host.factory })
    const job = emb.embed(['hello world'], { priority: 'interactive' })
    await flush()
    host.ready()
    await flush()
    host.exit(null)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(host.spawns).toBe(2)
    host.ready()
    await flush()
    host.answer(host.last())
    await expect(job).resolves.toHaveLength(1)
    emb.dispose()
  })

  it('opens the breaker after repeated failures, fails fast, then recovers on its own', async () => {
    const host = new FakeWorkerHost()
    const emb = new LocalEmbedder({ factory: host.factory })
    for (let i = 0; i < 3; i++) host.failNextSpawn({ ok: false, reason: 'transient', permanent: false })
    const doomed = emb.embed(['x'], { priority: 'background' })
    await flush()
    await vi.advanceTimersByTimeAsync(1_100)
    await vi.advanceTimersByTimeAsync(2_100)
    await expect(doomed).resolves.toBeNull()
    expect(emb.status().state).toBe('cooldown')
    // While the breaker is open a request fails fast (lexical fallback).
    await expect(emb.embed(['y'])).resolves.toBeNull()
    expect(host.spawns).toBe(3)

    // After the cooldown the next request probes again and succeeds.
    await vi.advanceTimersByTimeAsync(31_000)
    const probe = emb.embed(['z'], { priority: 'interactive' })
    await flush()
    expect(host.spawns).toBe(4)
    host.ready()
    await flush()
    host.answer(host.last())
    await expect(probe).resolves.toHaveLength(1)
    expect(emb.status().consecutiveFailures).toBe(0)
    expect(emb.status().state).toBe('ready')
    emb.dispose()
  })

  it('treats "fastembed missing" as unavailable, then re-probes later instead of latching forever', async () => {
    const host = new FakeWorkerHost()
    const emb = new LocalEmbedder({ factory: host.factory })
    const job = emb.embed(['x'])
    await flush()
    host.exit(3)
    await expect(job).resolves.toBeNull()
    expect(emb.isPermanentlyUnavailable()).toBe(true)
    expect(emb.status().state).toBe('unavailable')
    await expect(emb.embed(['y'])).resolves.toBeNull()

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
    expect(emb.isPermanentlyUnavailable()).toBe(false)
    const retry = emb.embed(['z'])
    await flush()
    host.ready()
    await flush()
    host.answer(host.last())
    await expect(retry).resolves.toHaveLength(1)
    emb.dispose()
  })

  it('drops an aborted request before it ever reaches the worker', async () => {
    const host = new FakeWorkerHost()
    const emb = new LocalEmbedder({ factory: host.factory })
    const blocker = emb.embed(texts(4, 'bg'), { priority: 'background' })
    const ctl = new AbortController()
    const aborted = emb.embed(['never sent'], { priority: 'background', signal: ctl.signal })
    await flush()
    host.ready()
    await flush()
    ctl.abort()
    await expect(aborted).resolves.toBeNull()
    host.answer(host.last())
    await expect(blocker).resolves.toHaveLength(4)
    await flush()
    expect(host.requests.some((r) => r.texts.includes('never sent'))).toBe(false)
    emb.dispose()
  })

  it('resolves everything pending with null on dispose', async () => {
    const host = new FakeWorkerHost()
    const emb = new LocalEmbedder({ factory: host.factory })
    const a = emb.embed(['a'])
    const b = emb.embed(['b'])
    await flush()
    emb.dispose()
    await expect(a).resolves.toBeNull()
    await expect(b).resolves.toBeNull()
    await expect(emb.embed(['c'])).resolves.toBeNull()
    expect(emb.status().state).toBe('disposed')
  })
})
