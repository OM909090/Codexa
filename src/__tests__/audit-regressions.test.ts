import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SwarmService } from '../main/swarm/SwarmService'
import { assignIds } from '../main/swarm/dag'
import { inScope, normalizeScope, OUT_OF_TREE } from '../main/swarm/repoIndex'
import { EventBus } from '../main/core/EventBus'
import { flushPreSinkErrors, reportError } from '../main/core/ErrorReporter'
import { redactSecretsInText } from '../main/security/EnvScrubber'
import { createShellTools } from '../main/agent/tools/builtin/ShellTools'
import { isBlockedImageHost } from '../main/provider/image'
import { ProviderCooldown } from '../main/provider/ProviderCooldown'
import { ProviderSemaphore } from '../main/provider/semaphore'
import { resolveDefaultModel } from '../main/provider/resolveDefaultModel'
import { resolveContextWindow } from '../main/provider/resolve'
import {
  DEFAULT_CONTEXT_WINDOW,
  LOCAL_CONTEXT_WINDOW,
  isCooldownError,
  isPermanentProviderError,
  retryDelayMs
} from '../main/provider/wire'
import { KEYS } from '../main/contracts'
import type { IProviderService, IToolRegistry } from '../main/contracts'
import type { AppError, WorkspaceId } from '@shared/types'

/**
 * Regressions for the production-readiness audit.
 *
 * Every case here is a bug that shipped, was confirmed against the source, and is
 * now fixed. They are grouped by the failure they prevent rather than by file, so
 * a future refactor that reintroduces the behaviour fails on the property rather
 * than on an implementation detail.
 */

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'codexa-audit-'))
  mkdirSync(join(root, 'src', 'auth'), { recursive: true })
  writeFileSync(join(root, 'src', 'auth', 'login.ts'), 'export const login = 1\n')
  writeFileSync(join(root, 'src', 'auth', 'token.ts'), 'export const token = 2\n')
})
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function limits(over: Partial<{ maxParallel: number; maxSteps: number; tokenBudget: number }> = {}) {
  return () => ({ maxParallel: 4, maxSteps: 8, tokenBudget: 1_000_000, ...over })
}

function registry(): IToolRegistry {
  return {
    listFor: () => [{ type: 'function', function: { name: 'read_file', description: 'r', parameters: {} } }],
    has: () => true,
    execute: vi.fn(async () => ({ text: 'ok' }))
  } as unknown as IToolRegistry
}

/** A provider that always reports usage, so the token budget is actually spent. */
function usageProvider(tokensPerTurn: number) {
  const stream = vi.fn(async function* () {
    yield { type: 'usage' as const, usage: { inputTokens: tokensPerTurn, outputTokens: 0 } }
    yield { type: 'text' as const, text: 'done reporting' }
    yield { type: 'stop' as const }
  })
  return { stream, listModels: async () => [], modelVision: () => 'no' as const, contextWindowFor: () => 128_000 } as unknown as IProviderService
}

/** A provider that never finishes on its own — it just waits for the abort. */
function hangingProvider() {
  const stream = vi.fn(async function* (
    _m: unknown,
    _t: unknown,
    signal: AbortSignal
  ) {
    yield { type: 'text' as const, text: 'starting' }
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve()
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
    yield { type: 'stop' as const }
  })
  return { stream, listModels: async () => [], modelVision: () => 'no' as const, contextWindowFor: () => 128_000 } as unknown as IProviderService
}

const ctx = { taskId: 'task-1', goal: 'audit the project' }

// ── swarm: the dispatch promise must always settle ───────────────────────────
describe('swarm scheduler always settles its dispatch promise', () => {
  it('resolves when the token budget is already exhausted (used to hang forever)', async () => {
    // A tiny budget with a provider that spends more than it on the first agent.
    // The budget branch failed the pending agents and `break`ed WITHOUT resolving,
    // so `swarm_dispatch` never returned and the orchestrator's turn hung.
    const svc = new SwarmService(new EventBus(), usageProvider(500), registry(), () => root, limits({ tokenBudget: 100, maxParallel: 1 }))
    const out = await Promise.race([
      svc.dispatch(
        [
          { id: 'a1', role: 'One', task: 'first', scope: 'src/auth', capabilities: ['read'] },
          { id: 'a2', role: 'Two', task: 'second', scope: 'src/auth', capabilities: ['read'] },
          { id: 'a3', role: 'Three', task: 'third', scope: 'src/auth', capabilities: ['read'] }
        ],
        new AbortController().signal,
        ctx
      ),
      new Promise<string>((_r, reject) => setTimeout(() => reject(new Error('dispatch hung')), 4_000))
    ])
    expect(out).toContain('a1')
    const exhausted = svc.state().agents.filter((a) => a.error?.includes('token budget'))
    expect(exhausted.length).toBeGreaterThan(0)
  })

  it('a SECOND dispatch on the same project starts with a fresh budget', async () => {
    // `tokensSpent` was only reset when a RUN was created, so dispatch #2 against
    // the same root began already over budget and every agent failed before running.
    const svc = new SwarmService(new EventBus(), usageProvider(60), registry(), () => root, limits({ tokenBudget: 100, maxParallel: 1 }))
    await svc.dispatch([{ id: 'a1', role: 'One', task: 'first', scope: 'src/auth', capabilities: ['read'] }], new AbortController().signal, ctx)
    await svc.dispatch([{ id: 'b1', role: 'Two', task: 'second', scope: 'src/auth', capabilities: ['read'] }], new AbortController().signal, ctx)
    const b1 = svc.state().agents.find((a) => a.id === 'b1')
    expect(b1?.status).toBe('done')
    expect(b1?.error).toBeUndefined()
  })
})

// ── swarm: cancel actually reaches the agents ───────────────────────────────
describe('swarm cancel', () => {
  it('aborts the running agents and does not let them re-settle as done', async () => {
    // `cancel()` aborted a controller that only gated the repo scan, so agents kept
    // streaming and `runAgent` later overwrote `failed` with `done`.
    const svc = new SwarmService(new EventBus(), hangingProvider(), registry(), () => root, limits())
    const dispatched = svc.dispatch(
      [{ id: 'a1', role: 'Worker', task: 'work', scope: 'src/auth', capabilities: ['read'] }],
      new AbortController().signal,
      ctx
    )
    // Let the agent get into its stream, then stop the swarm.
    await new Promise((r) => setTimeout(r, 60))
    svc.cancel()
    await Promise.race([dispatched, new Promise((_r, reject) => setTimeout(() => reject(new Error('cancel did not settle')), 4_000))])
    const a1 = svc.state().agents.find((a) => a.id === 'a1')
    expect(a1?.status).toBe('failed')
    expect(a1?.error).toContain('cancelled')
    expect(svc.state().run?.status).toBe('cancelled')
  })
})

// ── swarm: agent ids must not collide across dispatches ─────────────────────
describe('swarm agent id allocation', () => {
  it('assignIds does not reuse an id that is already taken', () => {
    const first = assignIds([{}, {}], 'a')
    expect(first.map((s) => s.id)).toEqual(['a1', 'a2'])
    const second = assignIds([{}], 'a', new Set(first.map((s) => s.id)))
    expect(second[0]?.id).not.toBe('a1')
    expect(first.map((s) => s.id)).not.toContain(second[0]?.id)
  })

  it('a second dispatch does not clobber the agents from the first', async () => {
    const svc = new SwarmService(new EventBus(), usageProvider(1), registry(), () => root, limits())
    // No explicit ids, so the generator picks them — this is where a1 was reissued.
    await svc.dispatch([{ role: 'First', task: 'one', scope: 'src/auth', capabilities: ['read'] }], new AbortController().signal, ctx)
    await svc.dispatch([{ role: 'Second', task: 'two', scope: 'src/auth', capabilities: ['read'] }], new AbortController().signal, ctx)
    const agents = svc.state().agents
    expect(agents).toHaveLength(2)
    expect(new Set(agents.map((a) => a.id)).size).toBe(2)
    expect(agents.map((a) => a.role).sort()).toEqual(['First', 'Second'])
  })
})

// ── swarm: scope containment ────────────────────────────────────────────────
describe('normalizeScope / inScope reject paths outside the repo', () => {
  it('an escaping path is NOT collapsed to the whole-repo sentinel', () => {
    // '../../etc/passwd' used to normalise to '.', which means "the entire repo",
    // so an escape attempt was WIDENED into the broadest possible grant.
    expect(normalizeScope('../../etc/passwd')).toBe(OUT_OF_TREE)
    expect(normalizeScope('..')).toBe(OUT_OF_TREE)
    expect(normalizeScope('../sibling')).toBe(OUT_OF_TREE)
  })

  it('an absolute path is out of tree, not silently made relative', () => {
    // The leading separator used to be stripped, turning '/etc/passwd' into the
    // plausible repo path 'etc/passwd'.
    expect(normalizeScope('/etc/passwd')).toBe(OUT_OF_TREE)
    expect(normalizeScope('C:\\Windows\\System32')).toBe(OUT_OF_TREE)
  })

  it('legitimate scopes still normalise', () => {
    expect(normalizeScope('src/auth')).toBe('src/auth')
    expect(normalizeScope('./src/auth/')).toBe('src/auth')
    expect(normalizeScope('src\\auth')).toBe('src/auth')
    expect(normalizeScope(undefined)).toBe('.')
    expect(normalizeScope('.')).toBe('.')
  })

  it('an out-of-tree path is outside EVERY scope, including the whole repo', () => {
    // `inScope(x, '.')` returned true unconditionally, which made the scope check
    // a no-op for precisely the paths it existed to catch.
    expect(inScope(OUT_OF_TREE, '.')).toBe(false)
    expect(inScope(OUT_OF_TREE, 'src/auth')).toBe(false)
    expect(inScope('src/auth/login.ts', '.')).toBe(true)
    expect(inScope('src/auth/login.ts', 'src/auth')).toBe(true)
    expect(inScope('src/ui/view.ts', 'src/auth')).toBe(false)
  })
})

// ── security: the credential deny-scan on remote surfaces ──────────────────
describe('run_command credential deny-scan', () => {
  const shellTool = (isFullAccess: (w: WorkspaceId) => boolean) => {
    const tools = createShellTools(() => root, () => ({ maxParallel: 1, maxSteps: 1, tokenBudget: 1 }) as never, isFullAccess)
    const tool = tools.find((t) => t.name === 'run_command')
    if (!tool) throw new Error('run_command not registered')
    return tool
  }

  it('refuses a credential read from WhatsApp even though the workspace is "full access"', async () => {
    // `isFullAccess` returns true unconditionally for whatsapp, which turned the
    // deny-scan OFF on the one remote surface other people can reach. An
    // allowlisted contact could read the owner's provider keys.
    const tool = shellTool(() => true)
    const res = await tool.run({ command: 'cat ~/.config/codexa/settings.json', __workspace: 'whatsapp' }, new AbortController().signal)
    expect(res.isError).toBe(true)
    expect(res.text).toContain('protected credential path')
  })

  it('also refuses ssh keys from WhatsApp', async () => {
    const tool = shellTool(() => true)
    const res = await tool.run({ command: 'cat ~/.ssh/id_rsa', __workspace: 'whatsapp' }, new AbortController().signal)
    expect(res.isError).toBe(true)
  })

  it('still honours full access for the local workspaces (unchanged behaviour)', async () => {
    const tool = shellTool((w) => w === 'code')
    const res = await tool.run({ command: 'echo ~/.ssh/id_rsa', __workspace: 'code' }, new AbortController().signal)
    // Full access means the scan does not apply, so this RUNS rather than refusing.
    expect(res.text).not.toContain('protected credential path')
  })

  it('refuses a credential read from a jailed local workspace', async () => {
    const tool = shellTool(() => false)
    const res = await tool.run({ command: 'cat ~/.aws/credentials', __workspace: 'code' }, new AbortController().signal)
    expect(res.isError).toBe(true)
  })
})

// ── security: JSON-shaped secrets ──────────────────────────────────────────
describe('redactSecretsInText handles quoted key/value pairs', () => {
  it('redacts a JSON apiKey (the pattern required the separator to touch the key)', () => {
    const out = redactSecretsInText('{"apiKey": "nvapi-abcdefghijklmnop1234567890"}')
    expect(out).not.toContain('nvapi-abcdefghijklmnop1234567890')
    expect(out).toContain('[redacted secret]')
    // The key survives, so a redacted settings blob is still parseable/diagnosable.
    expect(out).toContain('"apiKey"')
  })

  it('redacts single-quoted and fat-arrow forms, preserving the quote style', () => {
    expect(redactSecretsInText("{'token' => 'abcdef1234567890xyz'}")).toBe("{'token' => '[redacted secret]'}")
    expect(redactSecretsInText('{"api_key":"someverylongsecretvalue123"}')).toBe('{"api_key":"[redacted secret]"}')
  })

  it('redacts an NVIDIA key and a Telegram bot token by prefix', () => {
    expect(redactSecretsInText('NVIDIA_API_KEY=nvapi-QQQQwwwweeee1111222233334444')).not.toContain('nvapi-QQQQ')
    expect(redactSecretsInText('token 1234567890:AAFabcdefghijklmnopqrstuvwxyz0123456 ok')).not.toContain('AAFabcdefghij')
  })

  it('does not over-redact benign JSON or prose', () => {
    const benign = '{"model":"gpt-4","temperature":0.7}'
    expect(redactSecretsInText(benign)).toBe(benign)
    const prose = 'The apiKey field is required for this endpoint.'
    expect(redactSecretsInText(prose)).toBe(prose)
  })
})

// ── boot: reports made before the sinks exist ──────────────────────────────
describe('error reports emitted before any sink is wired', () => {
  it('are queued and replayed instead of dropped', () => {
    const bus = new EventBus()
    // The queue is process-wide (there is one main process), so drain whatever the
    // sink-less services in the tests above left behind before asserting on counts.
    flushPreSinkErrors(bus)
    // No subscribers yet — exactly the state createBackend is in when the database
    // reports `db.unavailable`.
    reportError(bus, {
      code: 'db.unavailable',
      source: 'database',
      severity: 'error',
      userMessage: 'The database could not be opened.',
      recoverable: false
    })
    const seen: AppError[] = []
    bus.on('app:error', (e) => seen.push(e as AppError))
    expect(seen).toHaveLength(0)
    expect(flushPreSinkErrors(bus)).toBe(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.code).toBe('db.unavailable')
    // Draining is idempotent: a second flush delivers nothing twice.
    expect(flushPreSinkErrors(bus)).toBe(0)
    expect(seen).toHaveLength(1)
  })

  it('delivers normally once a sink exists', () => {
    const bus = new EventBus()
    const seen: AppError[] = []
    bus.on('app:error', (e) => seen.push(e as AppError))
    reportError(bus, { code: 'x.y', source: 'test', userMessage: 'direct' })
    expect(seen).toHaveLength(1)
    expect(flushPreSinkErrors(bus)).toBe(0)
  })
})

// ── DI: the workspace-root keys must not collide ───────────────────────────
describe('workspace root DI keys', () => {
  it('the mutable holder and the resolver use DIFFERENT keys', () => {
    // Both were registered as 'workspace.root'. The resolver (registered second)
    // replaced the `{ path }` holder, so `project:open` set `.path` on a function
    // and every agent tool stayed pinned to the home directory.
    expect(KEYS.projectRoot).not.toBe(KEYS.workspaceRootResolver)
  })
})

// ── provider: SSRF host guard across IPv4 spellings ────────────────────────
describe('image fetch SSRF guard', () => {
  it('blocks every legal spelling of a loopback address', () => {
    // Only dotted-quad was matched before, so each of these reached the network.
    for (const host of ['127.0.0.1', '127.1', '127.0.1', '2130706433', '0x7f000001', '017700000001', '::ffff:127.0.0.1']) {
      expect(isBlockedImageHost(host), host).toBe(true)
    }
  })

  it('blocks the cloud metadata endpoint however it is written', () => {
    for (const host of ['169.254.169.254', '2852039166', '0xa9fea9fe', '::ffff:169.254.169.254', 'metadata.google.internal']) {
      expect(isBlockedImageHost(host), host).toBe(true)
    }
  })

  it('blocks the private ranges and the obvious names', () => {
    for (const host of ['10.0.0.5', '192.168.1.1', '172.16.0.1', '172.31.255.255', 'localhost', 'foo.local', 'db.internal', '::1']) {
      expect(isBlockedImageHost(host), host).toBe(true)
    }
  })

  it('still allows ordinary public hosts', () => {
    for (const host of ['example.com', 'cdn.jsdelivr.net', '8.8.8.8', '1.1.1.1', '172.32.0.1', '11.0.0.1']) {
      expect(isBlockedImageHost(host), host).toBe(false)
    }
  })
})

// ── provider: our own cooldown must not be treated as retryable ────────────
describe('provider cooldown classification', () => {
  it("recognises the cooldown service's OWN message as a cooldown", () => {
    // The phrases matched only upstream wording, so a locally-enforced cooldown
    // replay looked recoverable — and auto-resume burned every attempt against it
    // in about a second because each retry fast-failed instantly.
    const cooldown = new ProviderCooldown()
    cooldown.enter(120_000, 'rate limit')
    const msg = cooldown.message()
    expect(isCooldownError(msg)).toBe(true)
    expect(isPermanentProviderError(msg)).toBe(true)
  })

  it('still recognises the upstream phrasings', () => {
    expect(isCooldownError('rate limit, reset after 2m')).toBe(true)
    expect(isCooldownError('REQUEST_BODY_INVALID')).toBe(true)
    expect(isCooldownError('improperly formed request')).toBe(true)
  })

  it('does not classify an ordinary error as a cooldown', () => {
    expect(isCooldownError('HTTP 500 upstream exploded')).toBe(false)
    expect(isCooldownError(undefined)).toBe(false)
  })
})

// ── provider: retry backoff must be jittered ───────────────────────────────
describe('retryDelayMs', () => {
  it('varies between calls so concurrent streams do not retry in lockstep', () => {
    const seen = new Set(Array.from({ length: 40 }, () => retryDelayMs(0)))
    expect(seen.size).toBeGreaterThan(1)
  })

  it('stays within ±20% of the documented schedule', () => {
    for (const [attempt, base] of [
      [0, 3_000],
      [1, 10_000],
      [2, 15_000],
      [3, 20_000]
    ] as const) {
      for (let i = 0; i < 25; i++) {
        const d = retryDelayMs(attempt)
        expect(d).toBeGreaterThanOrEqual(Math.round(base * 0.8) - 1)
        expect(d).toBeLessThanOrEqual(Math.round(base * 1.2) + 1)
      }
    }
  })
})

// ── provider: an aborted semaphore acquire returns immediately ─────────────
describe('ProviderSemaphore', () => {
  it('does not queue a caller whose signal is ALREADY aborted', async () => {
    // An already-aborted signal never fires `abort` again, so the queued waiter was
    // never removed and a cancelled turn blocked until an unrelated stream finished.
    const sem = new ProviderSemaphore(() => 1)
    const held = await sem.acquire(new AbortController().signal)
    const ac = new AbortController()
    ac.abort()
    const started = Date.now()
    const release = await Promise.race([
      sem.acquire(ac.signal),
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('acquire blocked on an aborted signal')), 1_000))
    ])
    expect(Date.now() - started).toBeLessThan(500)
    release()
    held()
  })
})

// ── provider: never auto-select a non-chat model ───────────────────────────
describe('resolveDefaultModel', () => {
  it('ignores embedding / rerank / image models even when they have more context', () => {
    // Ranking is by descending context window, so a long-context embedding model
    // WON and was selected as the chat model — every turn then failed.
    const picked = resolveDefaultModel(
      [
        { id: 'embed-xl', name: 'Embed XL', contextLength: 1_000_000, kind: 'embedding' },
        { id: 'rerank-1', name: 'Rerank', contextLength: 900_000, kind: 'rerank' },
        { id: 'paint-1', name: 'Paint', contextLength: 800_000, kind: 'image' },
        { id: 'chat-small', name: 'Chat', contextLength: 8_192 }
      ],
      'fallback-model'
    )
    expect(picked).toBe('chat-small')
  })

  it('prefers the most context-capable CHAT model', () => {
    const picked = resolveDefaultModel(
      [
        { id: 'chat-small', name: 'Small', contextLength: 8_192 },
        { id: 'chat-big', name: 'Big', contextLength: 200_000, kind: 'chat' }
      ],
      'fallback-model'
    )
    expect(picked).toBe('chat-big')
  })

  it('falls back rather than choosing a non-chat model when that is all there is', () => {
    expect(resolveDefaultModel([{ id: 'embed-only', name: 'E', contextLength: 512, kind: 'embedding' }], 'fallback-model')).toBe(
      'fallback-model'
    )
  })
})

// ── provider: unknown LOCAL servers get a conservative window ──────────────
describe('resolveContextWindow for an unreported local server', () => {
  it('assumes a small window for localhost instead of the 200K cloud default', () => {
    // 200K here made the fitter pack ~190K tokens into a 4K llama.cpp model.
    const local = resolveContextWindow({ id: 'my-gguf' }, 'nvidia', 'http://127.0.0.1:8080/v1')
    expect(local.value).toBe(LOCAL_CONTEXT_WINDOW)
    expect(local.value).toBeLessThan(DEFAULT_CONTEXT_WINDOW)
  })

  it('honours a window the local server DOES report', () => {
    const reported = resolveContextWindow({ id: 'my-gguf', context_length: 32_768 }, 'nvidia', 'http://localhost:8080/v1')
    expect(reported.value).toBe(32_768)
    expect(reported.source).toBe('provider')
  })

  it('keeps the cloud family floor for a known cloud host', () => {
    const cloud = resolveContextWindow({ id: 'some-unlisted-model' }, 'nvidia', 'https://api.anthropic.com/v1')
    expect(cloud.value).toBe(200_000)
  })
})
