import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Property 2: Preservation — No Regression on Verified Behavior
 *
 * **Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8**
 *
 * Observation-first preservation suite (Task 2). Run on UNFIXED code (F).
 * EXPECTED OUTCOME: PASSES — locks healthy baselines that F' must keep identical.
 * DO NOT FIX code. Read-only probes except temp-dir writes. Secrets synthetic + redacted.
 *
 * Observed baselines locked (F, 2026-10-11):
 *  - Gates: package.json scripts typecheck=`tsc --noEmit -p tsconfig.json`,
 *    lint=`eslint src/`, test=`vitest run`, build=`electron-vite build`;
 *    vitest include src/__tests__ + src/evals; 5-file healthy subset green (64 tests).
 *  - Effects oracle: FileTools read_file single === fs.readFile; batch `paths`
 *    returns `=== p ===` per file, inline `[error:]`, cap 20, waves of 6,
 *    5MiB budget; write returns `Wrote N bytes`; edit is surgical exact-once.
 *  - Round-trip oracle: ConfigService save→get→reload deep-equal;
 *    MemoryService remember→recall identical per scope; file write→read byte-identical.
 *  - Truthful UI oracle: callModel separates terminal vs live-media vs ringing;
 *    requested→active rejected; reconcile never ACTIVE (active→failed,
 *    requested→cancelled, ringing→missed, ending→ended, terminal→null, idempotent);
 *    unknown `teleporting` rejected; WhatsApp→health mapping
 *    connected→connected/connecting→retrying/qr→degraded/disconnected+logged_out→disconnected.
 *  - Isolation/redaction verdicts: isHardIsolated/whatsapp=true, unknown/''=true,
 *    owner surfaces=false; isOwnerWorkspace assistant/code/telegram=true whatsapp=false;
 *    autonomy unknown→deny; sanitizeSegment strips traversal + leading dots, cap 80;
 *    perUserSubdir whatsapp-only; PathValidator fail-closed; logEvent redacts keys,
 *    preserves inputTokens/outputTokens counts, trunc 200; EnvScrubber scrubs shapes,
 *    leaves benign prose; ConfigService.redacted blanks to `***`, retains real in memory.
 *  - Doc agreement: CallModel.kt names `src/shared/callModel.ts`; CALL_STATUSES/
 *    CALL_END_REASONS exactly mirror Kotlin; FileTools descriptions name batching.
 *  - Report-only: VERIFICATION_MATRIX/SCORECARD/BLOCKERS absent (no destructive audit);
 *    write_file rejects missing content (no truncate-to-empty); edit rejects empty/
 *    multi-match; EventBus isolates throwers; terminal recovery is idempotent.
 */

function src(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
}

/**
 * Whether the Android companion app is PRESENT.
 *
 * The app is being rebuilt from scratch, so the Kotlin side may legitimately
 * not exist for a while. The cross-boundary checks that read it SKIP while it
 * is absent, and resume automatically once it reappears — they are the
 * contract that keeps the phone and the desktop from drifting apart.
 */
const ANDROID_APP_PRESENT = existsSync(
  fileURLToPath(
    new URL(
      '../../codexa-android/app/src/main/kotlin/ai/codexa/companion/core/model/CallModel.kt',
      import.meta.url
    )
  )
)

// Seeded mulberry32 — same seed → same sequence, no PBT dep.
function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)]!
}

function randomText(rng: () => number, len: number): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-.\n'
  let out = ''
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * chars.length)]
  return out
}

// ── 3.1 Gate preservation ─────────────────────────────────────────────
// **Validates: Requirements 3.1**
describe('preservation 3.1 — verified gates stay green with identical scope', () => {
  it('gate scripts + configs exist with the observed scope (no gate removed)', () => {
    const pkg = JSON.parse(src('../../package.json')) as { scripts: Record<string, string> }
    expect(pkg.scripts.typecheck).toContain('tsc --noEmit')
    expect(pkg.scripts.lint).toContain('eslint src/')
    expect(pkg.scripts.test).toContain('vitest run')
    expect(pkg.scripts.build).toContain('electron-vite build')
    expect(src('../../vitest.config.ts')).toContain('src/__tests__')
    expect(src('../../tsconfig.json')).toContain('"strict": true')
    const eslintCfg = existsSync(fileURLToPath(new URL('../../eslint.config.mjs', import.meta.url)))
      ? src('../../eslint.config.mjs')
      : src('../../eslint.config.js')
    expect(eslintCfg.length).toBeGreaterThan(0)
  })

  it('healthy baseline suites exist (the green floor F’ must keep green)', () => {
    const healthy = [
      '../__tests__/call-state-machine.test.ts',
      '../__tests__/channel-health.test.ts',
      '../__tests__/path-validator.test.ts',
      '../__tests__/secret-redaction.test.ts',
      '../__tests__/workspace-roots.test.ts',
      '../__tests__/call-contract-parity.test.ts',
      '../__tests__/session-isolation.test.ts',
      '../__tests__/log-event.test.ts',
      '../main/agent/tools/builtin/FileTools.ts',
      '../shared/callModel.ts',
      '../shared/logger.ts',
      '../main/security/PathValidator.ts',
      '../main/security/EnvScrubber.ts',
    ]
    for (const rel of healthy) {
      expect(existsSync(fileURLToPath(new URL(rel, import.meta.url))), rel).toBe(true)
    }
  })

  it('seeded healthy file-set is deterministically reproducible (same seed → same set)', () => {
    const build = (seed: number): string[] => {
      const rng = makeRng(seed)
      const pool = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'sub/f.txt'] as const
      const out: string[] = []
      for (let i = 0; i < 4; i++) out.push(pick(rng, pool))
      return out
    }
    expect(build(0x3a1)).toEqual(build(0x3a1))
    // Different seeds diverge at least sometimes across many draws (sanity that rng varies).
    let diverged = false
    for (let s = 1; s < 20; s++) {
      if (JSON.stringify(build(s)) !== JSON.stringify(build(s + 1000))) { diverged = true; break }
    }
    expect(diverged).toBe(true)
  })
})

// ── 3.2 Effect preservation ───────────────────────────────────────────
// **Validates: Requirements 3.2**
describe('preservation 3.2 — correct tool/provider/MCP effects stay identical', () => {
  let dir: string
  let cleanup: string[] = []
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cdx-pres-fx-'))
    cleanup.push(dir)
  })
  afterEach(() => {
    for (const d of cleanup) try { rmSync(d, { recursive: true, force: true }) } catch { /* best-effort */ }
    cleanup = []
  })

  it('FileTools metadata pins the observed effect contract (destructive + routing + timeouts)', async () => {
    const { createFileTools } = await import('../main/agent/tools/builtin/FileTools')
    const tools = createFileTools(() => dir)
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
    // Exactly the 5 observed tools (edit_many joined as the batched-edit primitive).
    expect(Object.keys(byName).sort()).toEqual(['edit_file', 'edit_many', 'list_dir', 'read_file', 'write_file'])
    expect(byName.read_file!.destructive).toBe(false)
    expect(byName.list_dir!.destructive).toBe(false)
    expect(byName.write_file!.destructive).toBe(true)
    expect(byName.edit_file!.destructive).toBe(true)
    expect(byName.edit_many!.destructive).toBe(true)
    // Routing: reads are visible to whatsapp (jailed per-user); writes are not.
    expect(byName.read_file!.workspaces).toContain('whatsapp')
    expect(byName.list_dir!.workspaces).toContain('whatsapp')
    expect(byName.write_file!.workspaces).not.toContain('whatsapp')
    expect(byName.edit_file!.workspaces).not.toContain('whatsapp')
    expect(byName.edit_many!.workspaces).not.toContain('whatsapp')
    // Batched edits are serial mutations, never parallel-safe.
    expect(byName.edit_many!.parallelSafe).not.toBe(true)
    // Observe-before-assert: every mutating file tool declares a readBack.
    for (const name of ['write_file', 'edit_file', 'edit_many']) {
      expect(typeof byName[name]!.readBack, `${name} declares readBack`).toBe('function')
    }
    // Batched-edit schema carries the edits array (probe 6 primitive).
    expect(JSON.stringify(byName.edit_many!.inputSchema)).toContain('edits')
    // Parallel-safe reads, bounded timeouts.
    expect(byName.read_file!.parallelSafe).toBe(true)
    expect(byName.list_dir!.parallelSafe).toBe(true)
    expect(byName.read_file!.timeoutMs).toBe(30_000)
    expect(byName.list_dir!.timeoutMs).toBe(15_000)
    // Batch primitive exists (the one healthy leg from Task 1).
    expect(JSON.stringify(byName.read_file!.inputSchema)).toContain('paths')
  })

  it('single read ≡ fs oracle; batch read ≡ per-file oracle with inline errors (seeded healthy traces)', async () => {
    const { createFileTools } = await import('../main/agent/tools/builtin/FileTools')
    const { PathValidator } = await import('../main/security/PathValidator')
    const rng = makeRng(0x3201)
    const pv = new PathValidator()
    pv.grantRoot(dir)
    const tools = createFileTools(() => dir, pv, () => false)
    const read = tools.find((t) => t.name === 'read_file')!
    const sig = new AbortController().signal
    for (let iter = 0; iter < 12; iter++) {
      const n = 1 + Math.floor(rng() * 5)
      const names: string[] = []
      for (let i = 0; i < n; i++) {
        const name = `f${iter}_${i}.txt`
        names.push(name)
        writeFileSync(join(dir, name), randomText(rng, 10 + Math.floor(rng() * 200)), 'utf8')
      }
      // Single-read oracle.
      for (const name of names) {
        const oracle = readFileSync(join(dir, name), 'utf8')
        const got = await read.run({ path: name, __workspace: 'assistant' }, sig)
        expect(got.isError).toBeFalsy()
        expect(got.text).toBe(oracle)
        // Idempotent: second read identical.
        const again = await read.run({ path: name, __workspace: 'assistant' }, sig)
        expect(again.text).toBe(got.text)
      }
      // Batch oracle: each file under `=== p ===`, missing file inline error, rest intact.
      const missing = `missing_${iter}.txt`
      const batch = await read.run({ paths: [...names, missing], __workspace: 'assistant' }, sig)
      expect(batch.isError).toBeFalsy()
      for (const name of names) {
        const oracle = readFileSync(join(dir, name), 'utf8')
        expect(batch.text).toContain(`=== ${name} ===\n${oracle}`)
      }
      expect(batch.text).toContain(`=== ${missing} ===\n[error:`)
    }
  })

  it('write → read-back → edit preserves identical observable effects (seeded contents)', async () => {
    const { createFileTools } = await import('../main/agent/tools/builtin/FileTools')
    const { PathValidator } = await import('../main/security/PathValidator')
    const rng = makeRng(0x3202)
    const pv = new PathValidator()
    pv.grantRoot(dir)
    const tools = createFileTools(() => dir, pv, () => false)
    const read = tools.find((t) => t.name === 'read_file')!
    const write = tools.find((t) => t.name === 'write_file')!
    const edit = tools.find((t) => t.name === 'edit_file')!
    const sig = new AbortController().signal
    for (let iter = 0; iter < 8; iter++) {
      const name = `w${iter}.txt`
      const content = `header-${iter}\n${randomText(rng, 60)}\nfooter-${iter}\n`
      const w = await write.run({ path: name, content, __workspace: 'code' }, sig)
      expect(w.isError).toBeFalsy()
      // The report must NAME the file and its size. It used to pin the exact
      // wording ("Wrote 79 bytes to w0.txt"), which went stale when the tool
      // started reporting the line count too — so the shape is pinned instead
      // of the sentence, which is what the property is actually about.
      expect(w.text).toContain(name)
      expect(w.text).toContain(`${Buffer.byteLength(content, 'utf8')} bytes`)
      // Read-back observation before assert: bytes on disk identical.
      expect(readFileSync(join(dir, name), 'utf8')).toBe(content)
      const r = await read.run({ path: name, __workspace: 'code' }, sig)
      expect(r.text).toBe(content)
      // Surgical edit preserves the rest.
      const oldText = `header-${iter}`
      const newText = `header-${iter}-edited`
      const e = await edit.run({ path: name, oldText, newText, __workspace: 'code' }, sig)
      expect(e.isError).toBeFalsy()
      expect(e.text).toContain(`Edited ${name}`)
      const expected = content.replace(oldText, newText)
      expect(readFileSync(join(dir, name), 'utf8')).toBe(expected)
    }
  })

  it('channel-health effect is exactly one stamped event (no duplication, no loss)', async () => {
    const { EventBus } = await import('../main/core/EventBus')
    const { emitChannelHealth, ChannelHealthRegistry } = await import('../main/core/channelHealth')
    const rng = makeRng(0x3203)
    const channels = ['voice', 'telegram', 'whatsapp'] as const
    const statuses = ['connected', 'degraded', 'disconnected', 'retrying'] as const
    for (let iter = 0; iter < 15; iter++) {
      const bus = new EventBus()
      const reg = new ChannelHealthRegistry(bus)
      const seen: unknown[] = []
      bus.on('channel:health', (h) => seen.push(h))
      const channel = pick(rng, channels)
      const status = pick(rng, statuses)
      const before = Date.now()
      emitChannelHealth(bus, { channel, status })
      expect(seen).toHaveLength(1)
      const h = seen[0] as { channel: string; status: string; at: number; detail?: string }
      expect(h.channel).toBe(channel)
      expect(h.status).toBe(status)
      expect(h.at).toBeGreaterThanOrEqual(before)
      expect(h.detail).toBeUndefined()
      // Registry caches latest; latest wins (subscribed before emit).
      expect(reg.snapshot().find((x) => x.channel === channel)?.status).toBe(status)
      reg.dispose()
    }
  })
})

// ── 3.3 Round-trip preservation ───────────────────────────────────────
// **Validates: Requirements 3.3**
describe('preservation 3.3 — correct round-trips stay byte-identical + backward compatible', () => {
  let dirs: string[] = []
  afterEach(() => {
    for (const d of dirs) try { rmSync(d, { recursive: true, force: true }) } catch { /* best-effort */ }
    dirs = []
  })
  const fresh = (tag: string): string => {
    const d = mkdtempSync(join(tmpdir(), `cdx-pres-${tag}-`))
    dirs.push(d)
    return d
  }

  it('ConfigService save→get→reload round-trips byte-identical for healthy patches (seeded)', async () => {
    const { ConfigService } = await import('../main/core/ConfigService')
    const rng = makeRng(0x3301)
    const models = ['gpt-4o', 'openai/gpt-4.1', 'minimax/abab6.5'] as const
    const urls = ['https://api.openai.com/v1', 'https://api.anthropic.com'] as const
    for (let iter = 0; iter < 10; iter++) {
      const d = fresh('cfg')
      const cfg = new ConfigService(d)
      const patch = {
        provider: {
          model: pick(rng, models),
          baseURL: pick(rng, urls),
          temperature: [0, 0.2, 0.9, 1.3][Math.floor(rng() * 4)]!,
        },
      }
      const saved = cfg.save(patch)
      expect(saved.provider.model).toBe(patch.provider.model)
      expect(saved.provider.baseURL).toBe(patch.provider.baseURL)
      expect(cfg.get().provider.model).toBe(patch.provider.model)
      // Reload from disk: identical observable state (backward compatible).
      const reloaded = new ConfigService(d)
      expect(reloaded.get().provider.model).toBe(patch.provider.model)
      expect(reloaded.get().provider.baseURL).toBe(patch.provider.baseURL)
      expect(reloaded.get().provider.temperature).toBe(patch.provider.temperature)
      // Raw file is valid JSON (no corruption).
      expect(() => JSON.parse(readFileSync(join(d, 'settings.json'), 'utf8'))).not.toThrow()
    }
  })

  it('MemoryService remember→recall round-trips per scope with no crossover (seeded orderings)', async () => {
    const { MemoryService } = await import('../main/memory/MemoryService')
    const rng = makeRng(0x3302)
    for (let iter = 0; iter < 10; iter++) {
      const mem = new MemoryService(null)
      const keyA = `code#ws:code-a${iter}`
      const keyB = `code#ws:code-b${iter}`
      const aMsgs = [`prompt A ${randomText(rng, 20)}`, `follow A ${randomText(rng, 20)}`]
      const bMsgs = [`prompt B ${randomText(rng, 20)}`]
      // Interleave orderings randomly: isolation must hold regardless of order.
      const order = rng() < 0.5 ? ['a', 'b'] : ['b', 'a']
      for (const which of [...order, ...order]) {
        if (which === 'a' && aMsgs.length) mem.remember(keyA, { role: 'user', content: aMsgs[0]! })
        if (which === 'b' && bMsgs.length) mem.remember(keyB, { role: 'user', content: bMsgs[0]! })
        break
      }
      for (const m of aMsgs) mem.remember(keyA, { role: 'user', content: m })
      for (const m of bMsgs) mem.remember(keyB, { role: 'user', content: m })
      const gotA = mem.recall(keyA).map((m) => m.content)
      const gotB = mem.recall(keyB).map((m) => m.content)
      // Each scope holds only its own prompts; recall is deterministic (F ≡ F).
      for (const m of aMsgs) expect(gotA).toContain(m)
      for (const m of bMsgs) expect(gotB).toContain(m)
      for (const m of bMsgs) expect(gotA).not.toContain(m)
      for (const m of aMsgs.slice(1)) expect(gotB).not.toContain(m)
      expect(mem.recall(keyA).map((m) => m.content)).toEqual(gotA)
    }
  })

  it('file write→read round-trips byte-identical including unicode + newlines (seeded)', async () => {
    const { createFileTools } = await import('../main/agent/tools/builtin/FileTools')
    const { PathValidator } = await import('../main/security/PathValidator')
    const rng = makeRng(0x3303)
    const d = fresh('rt')
    const pv = new PathValidator()
    pv.grantRoot(d)
    const tools = createFileTools(() => d, pv, () => false)
    const read = tools.find((t) => t.name === 'read_file')!
    const write = tools.find((t) => t.name === 'write_file')!
    const sig = new AbortController().signal
    for (let iter = 0; iter < 8; iter++) {
      const name = `rt${iter}.txt`
      const content = `ünïcodé-${iter} ✓\n${randomText(rng, 80)}\nline3\tend\n`
      await write.run({ path: name, content, __workspace: 'assistant' }, sig)
      const bytes = Buffer.byteLength(content, 'utf8')
      const onDisk = readFileSync(join(d, name))
      expect(onDisk.length).toBe(bytes)
      expect(onDisk.toString('utf8')).toBe(content)
      const viaTool = await read.run({ path: name, __workspace: 'assistant' }, sig)
      expect(viaTool.text).toBe(content)
      // Checksum stability: same content → same length twice.
      expect(Buffer.byteLength(viaTool.text, 'utf8')).toBe(bytes)
    }
  })

  it('ChannelHealthRegistry snapshot order is stable voice→telegram→whatsapp (no reorder)', async () => {
    const { EventBus } = await import('../main/core/EventBus')
    const { emitChannelHealth, ChannelHealthRegistry } = await import('../main/core/channelHealth')
    const bus = new EventBus()
    const reg = new ChannelHealthRegistry(bus)
    emitChannelHealth(bus, { channel: 'whatsapp', status: 'connected' })
    emitChannelHealth(bus, { channel: 'voice', status: 'connected' })
    emitChannelHealth(bus, { channel: 'telegram', status: 'connected' })
    expect(reg.snapshot().map((h) => h.channel)).toEqual(['voice', 'telegram', 'whatsapp'])
    reg.dispose()
    expect(reg.snapshot()).toHaveLength(0)
  })
})

// ── 3.4 Truthfulness preservation ─────────────────────────────────────
// **Validates: Requirements 3.4**
describe('preservation 3.4 — already-truthful UI observation stays truthful (zero optimism)', () => {
  it('call domain separates over vs flowing vs ringing (no conflation)', async () => {
    const m = await import('@shared/callModel')
    // Terminal ≠ live-media ≠ ringing — three independent questions.
    expect(m.isTerminalStatus('ended')).toBe(true)
    expect(m.hasLiveMedia('ended')).toBe(false)
    expect(m.hasLiveMedia('active')).toBe(true)
    expect(m.hasLiveMedia('on_hold')).toBe(true)
    expect(m.hasLiveMedia('connecting')).toBe(false)
    expect(m.isTerminalStatus('connecting')).toBe(false)
    expect(m.isRinging('ringing')).toBe(true)
    expect(m.isRinging('connecting')).toBe(false)
    expect(m.isRinging('active')).toBe(false)
    // Direction vocabulary is fixed (a call never changes initiator).
    const rec = { direction: 'agent_to_user' } as { direction: 'agent_to_user' | 'user_to_agent' }
    expect(['agent_to_user', 'user_to_agent']).toContain(rec.direction)
  })

  it('never skips unanswered→connected; illegal moves throw loudly with legal list', async () => {
    const m = await import('@shared/callModel')
    expect(m.canTransition('requested', 'ringing')).toBe(true)
    expect(m.canTransition('requested', 'queued')).toBe(true)
    expect(m.canTransition('ringing', 'connecting')).toBe(true)
    expect(m.canTransition('connecting', 'active')).toBe(true)
    // The forbidden skip that would invent audio before any ring.
    expect(m.canTransition('requested', 'active')).toBe(false)
    expect(m.canTransition('ringing', 'active')).toBe(false)
    expect(m.canTransition('queued', 'connecting')).toBe(false)
    // Terminal is final.
    for (const t of ['ended', 'rejected', 'missed', 'cancelled', 'failed'] as const) {
      expect(m.nextStatuses(t)).toEqual([])
      expect(m.canTransition(t, 'active')).toBe(false)
    }
    expect(() => m.assertTransition('requested', 'active')).toThrow(m.IllegalTransitionError)
    expect(() => m.assertTransition('ended', 'active')).toThrow(/terminal/)
    expect(() => m.assertTransition('ringing', 'connected' as never)).toThrow(/unknown call status/)
    expect(() => m.assertTransition('ringing', 'active')).toThrow(/connecting, rejected, missed, cancelled, failed/)
    // Unknown statuses never coerce (a live call must not vanish as Idle).
    for (const bad of ['teleporting', 'CALLING', 'Calling', 'active ', '', null, 42, undefined]) {
      expect(m.isCallStatus(bad)).toBe(false)
    }
    for (const s of m.CALL_STATUSES) expect(m.isCallStatus(s)).toBe(true)
  })

  it('restart never resumes ACTIVE; terminal untouched; recovery idempotent (seeded statuses)', async () => {
    const m = await import('@shared/callModel')
    const rng = makeRng(0x3401)
    const inFlight = ['requested', 'queued', 'ringing', 'connecting', 'active', 'on_hold', 'ending'] as const
    for (let iter = 0; iter < 20; iter++) {
      const s = pick(rng, inFlight)
      const after = m.reconcileAfterRestart(s)!
      expect(m.isTerminalStatus(after)).toBe(true)
      expect(after).not.toBe('active' as never)
      // Recovery idempotent: second run changes nothing.
      expect(m.reconcileAfterRestart(after)).toBeNull()
    }
    expect(m.reconcileAfterRestart('requested')).toBe('cancelled')
    expect(m.reconcileAfterRestart('queued')).toBe('cancelled')
    expect(m.reconcileAfterRestart('ringing')).toBe('missed')
    expect(m.reconcileAfterRestart('connecting')).toBe('failed')
    expect(m.reconcileAfterRestart('active')).toBe('failed')
    expect(m.reconcileAfterRestart('on_hold')).toBe('failed')
    expect(m.reconcileAfterRestart('ending')).toBe('ended')
  })

  it('seeded legal walks stay legal; every non-terminal can still end (no dead ends)', async () => {
    const m = await import('@shared/callModel')
    const rng = makeRng(0x3402)
    for (let iter = 0; iter < 25; iter++) {
      let cur: (typeof m.CALL_STATUSES)[number] = 'requested'
      const seen: (typeof m.CALL_STATUSES)[number][] = [cur]
      for (let step = 0; step < 6; step++) {
        const nexts = m.nextStatuses(cur)
        if (nexts.length === 0) break
        const nxt = pick(rng, nexts)
        expect(m.canTransition(cur, nxt)).toBe(true)
        expect(() => m.assertTransition(cur, nxt)).not.toThrow()
        cur = nxt
        seen.push(cur)
        if (m.isTerminalStatus(cur)) break
      }
      // Walk never invented a status outside the vocabulary.
      for (const s of seen) expect(m.isCallStatus(s)).toBe(true)
    }
    for (const from of m.CALL_STATUSES.filter((s) => !m.isTerminalStatus(s))) {
      expect(m.nextStatuses(from).some((t) => m.isTerminalStatus(t)), `${from} dead-end`).toBe(true)
    }
  })

  it.skipIf(!ANDROID_APP_PRESENT)('WhatsApp→health mapping + Kotlin direction truthfulness hold (no optimism)', async () => {
    const { whatsAppStatusToHealth } = await import('../main/core/channelHealth')
    expect(whatsAppStatusToHealth('connected')).toBe('connected')
    expect(whatsAppStatusToHealth('connecting')).toBe('retrying')
    expect(whatsAppStatusToHealth('qr')).toBe('degraded')
    expect(whatsAppStatusToHealth('disconnected')).toBe('disconnected')
    expect(whatsAppStatusToHealth('logged_out')).toBe('disconnected')
    // Kotlin direction: only agent-originated rings the phone; unknown never coerces.
    const kt = src('../../codexa-android/app/src/main/kotlin/ai/codexa/companion/core/model/CallModel.kt')
    expect(kt).toContain('AGENT_TO_USER')
    expect(kt).toContain('USER_TO_AGENT')
    expect(kt).toContain('isIncoming')
    expect(kt).toContain('fromWire')
  })
})

// ── 3.5 Isolation preservation ────────────────────────────────────────
// **Validates: Requirements 3.5**
describe('preservation 3.5 — isolation + auth boundaries + redaction hold (zero leaks)', () => {
  it('workspace predicates fail closed (unknown → isolated/deny/external)', async () => {
    const t = await import('@shared/types')
    expect(t.isHardIsolatedWorkspace('whatsapp')).toBe(true)
    for (const v of ['', undefined, null, 42, {}, 'nope', 'studio', 'WHATSAPP']) {
      expect(t.isHardIsolatedWorkspace(v), String(v)).toBe(true)
    }
    for (const owner of ['assistant', 'code', 'telegram']) {
      expect(t.isHardIsolatedWorkspace(owner), owner).toBe(false)
    }
    expect(t.isOwnerWorkspace('assistant')).toBe(true)
    expect(t.isOwnerWorkspace('code')).toBe(true)
    expect(t.isOwnerWorkspace('telegram')).toBe(true)
    expect(t.isOwnerWorkspace('whatsapp')).toBe(false)
    expect(t.isOwnerWorkspace(undefined)).toBe(false)
    expect(t.isOwnerWorkspace(null)).toBe(false)
    expect(t.isOwnerWorkspace('')).toBe(false)
    expect(t.autonomyFor('assistant')).toBe('prompt')
    expect(t.autonomyFor('code')).toBe('prompt')
    expect(t.autonomyFor('telegram')).toBe('owner')
    expect(t.autonomyFor('whatsapp')).toBe('owner')
    expect(t.autonomyFor('nope')).toBe('deny')
    expect(t.autonomyFor(undefined)).toBe('deny')
    expect(t.autonomyFor('')).toBe('deny')
    // Session ids fail closed: unparseable → undefined (never assistant).
    expect(t.parseSessionWorkspace('garbage')).toBeUndefined()
    expect(t.parseSessionWorkspace('')).toBeUndefined()
    expect(t.parseSessionWorkspace('ws:assistant-123')).toBe('assistant')
  })

  it('per-user subdirs + roots isolate whatsapp contacts; other workspaces shared (seeded JIDs)', async () => {
    const { sanitizeSegment, perUserSubdir, workspaceRootDirs, resolveWorkspaceRoot } = await import(
      '../main/agent/tools/workspaceRoots'
    )
    const rng = makeRng(0x3501)
    const jids = ['alice@s.whatsapp.net', 'bob+1/x@y', '../../etc/passwd', '...hidden', 'a'.repeat(200)]
    for (let iter = 0; iter < 12; iter++) {
      const jid = pick(rng, jids) + iter
      const seg = sanitizeSegment(jid)
      // Observed rule: separators → '_', leading dots stripped, cap 80.
      // `../../etc/passwd` → `_.._etc_passwd` (no `/`, bounded, non-empty);
      // the jail guarantee is join(root, seg) staying inside root — verified
      // by the FileTools jail test pinning resolveJailed denial of `..`.
      expect(seg).not.toContain('/')
      expect(seg).not.toMatch(/^\.+/)
      expect(seg.length).toBeLessThanOrEqual(80)
      expect(seg.length).toBeGreaterThan(0)
      expect(perUserSubdir('whatsapp', jid)).toBe(seg)
      expect(perUserSubdir('assistant', jid)).toBe('')
      expect(perUserSubdir('code', jid)).toBe('')
      expect(perUserSubdir('telegram', jid)).toBe('')
    }
    expect(sanitizeSegment('')).toBe('user')
    expect(sanitizeSegment('...')).toBe('user')
    expect(perUserSubdir('whatsapp', '')).toBe('')
    expect(perUserSubdir('whatsapp', undefined)).toBe('')
    const dirs = workspaceRootDirs('/home/u')
    expect(new Set(Object.values(dirs)).size).toBe(4)
    for (const w of ['assistant', 'code', 'telegram', 'whatsapp'] as const) {
      expect(dirs[w]).toContain(join('.codexa', 'workspaces', w))
      expect(dirs[w]).not.toContain(join('.config', 'codexa'))
    }
    expect(resolveWorkspaceRoot('code', '/home/u/projects/app', '/home/u', dirs)).toBe('/home/u/projects/app')
    expect(resolveWorkspaceRoot('assistant', '/home/u/projects/app', '/home/u', dirs)).toBe(dirs.assistant)
  })

  it('PathValidator fail-closed: denies escapes/symlink-out/protected/sensitive, allows legit new leaf', async () => {
    const { PathValidator } = await import('../main/security/PathValidator')
    const root = mkdtempSync(join(tmpdir(), 'cdx-pres-pv-'))
    const outside = mkdtempSync(join(tmpdir(), 'cdx-pres-out-'))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'synthetic-secret-outside')
      mkdirSync(join(root, 'sub'), { recursive: true })
      writeFileSync(join(root, 'sub', 'ok.txt'), 'fine')
      const v = new PathValidator()
      v.grantRoot(root)
      expect(v.validate(join(root, 'sub', 'ok.txt'))).toBe(join(root, 'sub', 'ok.txt'))
      expect(v.validate(join(root, 'sub', 'about-to-be-written.txt'))).toBe(join(root, 'sub', 'about-to-be-written.txt'))
      expect(() => v.validate(join(outside, 'secret.txt'))).toThrow(/outside every granted root/)
      expect(() => v.validate(join(root, '..', '..', 'etc', 'passwd'))).toThrow()
      expect(() => v.validate(`${root}/a\0b`)).toThrow(/null byte/)
      for (const p of ['/etc/passwd', '/proc/self/environ', '/sys/kernel']) {
        expect(() => v.validate(p)).toThrow()
      }
      for (const name of ['.env', '.env.production', 'id_rsa', 'server.pem', 'app.key', 'credentials.json']) {
        expect(() => v.validate(join(root, name))).toThrow(/sensitive credential pattern/)
      }
      // Listing sees the name; content still refused (no leak via listing).
      expect(v.validateForListing(join(root, '.env'))).toBe(join(root, '.env'))
      expect(() => v.validate(join(root, '.env'))).toThrow(/sensitive credential pattern/)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('FileTools jail holds: traversal rejected, whatsapp never Full-Access (seeded paths)', async () => {
    const { createFileTools } = await import('../main/agent/tools/builtin/FileTools')
    const { PathValidator } = await import('../main/security/PathValidator')
    const rng = makeRng(0x3502)
    const root = mkdtempSync(join(tmpdir(), 'cdx-pres-jail-'))
    try {
      writeFileSync(join(root, 'inner.txt'), 'inner')
      const pv = new PathValidator()
      pv.grantRoot(root)
      // Even with Full-Access ON for owner surfaces, whatsapp stays jailed.
      const tools = createFileTools(() => root, pv, () => true)
      const read = tools.find((t) => t.name === 'read_file')!
      const sig = new AbortController().signal
      const escapes = ['../outside.txt', '..', '/etc/passwd', '../../etc/shadow']
      for (let iter = 0; iter < 8; iter++) {
        const evil = pick(rng, escapes)
        const r = await read.run({ path: evil, __workspace: 'whatsapp', __conversationId: `user${iter}@s.whatsapp.net` }, sig)
        expect(r.isError).toBe(true)
        expect(r.text).toMatch(/outside|escapes|granted root|protected/i)
        expect(r.text).not.toContain('inner')
      }
      // Legit per-user read works and is isolated per contact.
      const ok = await read.run({ path: 'inner.txt', __workspace: 'assistant' }, sig)
      // assistant root is `root` (no subdir) so inner.txt is visible there.
      expect(ok.isError).toBeFalsy()
      expect(ok.text).toBe('inner')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('redaction holds with zero leaks: logEvent + EnvScrubber + ConfigService (seeded secrets)', async () => {
    const { logEvent, setLogSink } = await import('@shared/logger')
    const { redactSecretsInText } = await import('../main/security/EnvScrubber')
    const { ConfigService } = await import('../main/core/ConfigService')
    const { REDACTED, SECRET_PATHS } = await import('@shared/settings')
    // SECRET_PATHS pins every credential that must never leave main unredacted.
    for (const p of ['provider.apiKey', 'telegram.botToken', 'voice.cloud.token']) {
      expect(SECRET_PATHS).toContain(p)
    }
    // logEvent: secret keys redacted, counts preserved, truncation + collapses.
    const lines: string[] = []
    setLogSink((_level, _scope, args) => { lines.push(args.map((a) => String(a)).join(' ')) })
    try {
      const rng = makeRng(0x3503)
      for (let iter = 0; iter < 8; iter++) {
        lines.length = 0
        const sk = `sk-test-synthetic-${iter}-abcdef0123456789`
        logEvent('provider', 'auth', { apiKey: sk, botToken: 'synthetic-bot-token', model: 'gpt-x', inputTokens: 10 + iter })
        const line = lines[0]!
        expect(line).not.toContain(sk)
        expect(line).not.toContain('synthetic-bot-token')
        expect(line).toContain('apiKey=[redacted]')
        expect(line).toContain('botToken=[redacted]')
        expect(line).toContain('model=gpt-x')
        expect(line).toContain(`inputTokens=${10 + iter}`)
        void rng
      }
      // Plural counts are metrics, not secrets.
      lines.length = 0
      logEvent('usage', 'turn', { inputTokens: 1234, outputTokens: 56 })
      expect(lines[0]).toBe('usage.turn inputTokens=1234 outputTokens=56')
    } finally {
      setLogSink(null)
    }
    // EnvScrubber: scrubs shapes, leaves benign prose byte-identical.
    expect(redactSecretsInText('here is my token sk-abcdef0123456789ABCDEF keep it safe')).toContain('[redacted secret]')
    expect(redactSecretsInText('here is my token sk-abcdef0123456789ABCDEF keep it safe')).not.toContain('sk-abcdef0123456789ABCDEF')
    const benign = 'The build finished in 42 seconds and all 418 tests passed.'
    expect(redactSecretsInText(benign)).toBe(benign)
    expect(redactSecretsInText('')).toBe('')
    // ConfigService: real secret retained in memory, DTO blanked to ***, round-trip never leaks.
    const d = mkdtempSync(join(tmpdir(), 'cdx-pres-red-'))
    try {
      const synthetic = 'SYNTHETIC-SECRET-for-preservation-only-abc123'
      const cfg = new ConfigService(d)
      cfg.save({ provider: { apiKey: synthetic } })
      expect(cfg.get().provider.apiKey).toBe(synthetic)
      expect(cfg.redacted().provider.apiKey).toBe(REDACTED)
      expect(JSON.stringify(cfg.lastChange())).not.toContain(synthetic)
      expect(JSON.stringify(cfg.redacted())).not.toContain(synthetic)
      // Saving the redacted marker back never destroys the stored secret.
      cfg.save({ provider: { apiKey: REDACTED } } as never)
      expect(cfg.get().provider.apiKey).toBe(synthetic)
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})

// ── 3.6 Doc agreement preservation ────────────────────────────────────
// **Validates: Requirements 3.6**
describe('preservation 3.6 — already-matching docs stay matching (no new drift)', () => {
  it.skipIf(!ANDROID_APP_PRESENT)('Android ↔ desktop call contract still mirrors exactly (no drift introduced)', async () => {
    const m = await import('@shared/callModel')
    const kt = src('../../codexa-android/app/src/main/kotlin/ai/codexa/companion/core/model/CallModel.kt')
    expect(kt).toContain('src/shared/callModel.ts')
    const entries = (name: string): string[] => {
      const start = kt.indexOf(`enum class ${name} {`)
      expect(start, `${name} missing`).toBeGreaterThan(-1)
      const out: string[] = []
      for (const raw of kt.slice(start + `enum class ${name} {`.length).split('\n')) {
        const line = raw.trim().replace(/[,;]$/, '').replace(/^\|/, '').trim()
        if (out.length === 0 && line === '') continue
        if (!/^[A-Z][A-Z0-9_]*$/.test(line)) break
        out.push(line)
      }
      return out
    }
    expect(entries('CallStatus').slice().sort()).toEqual(m.CALL_STATUSES.map((s) => s.toUpperCase()).slice().sort())
    expect(entries('CallEndReason').slice().sort()).toEqual(m.CALL_END_REASONS.map((s) => s.toUpperCase()).slice().sort())
    expect(kt).toContain('fromWire')
  })

  it('tool docs still describe the shipped behavior (no doc/code drift on healthy leg)', async () => {
    const { createFileTools } = await import('../main/agent/tools/builtin/FileTools')
    const tools = createFileTools(() => '/tmp')
    const read = tools.find((t) => t.name === 'read_file')!
    const write = tools.find((t) => t.name === 'write_file')!
    const edit = tools.find((t) => t.name === 'edit_file')!
    // Batching documented where it ships.
    expect(read.description).toMatch(/MANY|batch/i)
    expect(JSON.stringify(read.inputSchema)).toContain('paths')
    expect(write.description).toMatch(/bytes written/i)
    expect(edit.description).toMatch(/SURGICAL|exact/i)
  })
})

// ── 3.7 Healthy-behavior identity ─────────────────────────────────────
// **Validates: Requirements 3.7**
describe('preservation 3.7 — non-buggy inputs behave identically to pre-fix F (F ≡ F)', () => {
  it('healthy reads/recalls/snapshots are deterministic across repetitions (seeded)', async () => {
    const { createFileTools } = await import('../main/agent/tools/builtin/FileTools')
    const { PathValidator } = await import('../main/security/PathValidator')
    const { MemoryService } = await import('../main/memory/MemoryService')
    const { EventBus } = await import('../main/core/EventBus')
    const { emitChannelHealth } = await import('../main/core/channelHealth')
    const rng = makeRng(0x3701)
    const d = mkdtempSync(join(tmpdir(), 'cdx-pres-ident-'))
    try {
      const pv = new PathValidator()
      pv.grantRoot(d)
      const tools = createFileTools(() => d, pv, () => false)
      const read = tools.find((t) => t.name === 'read_file')!
      const write = tools.find((t) => t.name === 'write_file')!
      const sig = new AbortController().signal
      const mem = new MemoryService(null)
      for (let iter = 0; iter < 10; iter++) {
        // Healthy file trace: same input → same output twice.
        const name = `id${iter}.txt`
        const content = randomText(rng, 30 + Math.floor(rng() * 60))
        await write.run({ path: name, content, __workspace: 'code' }, sig)
        const r1 = await read.run({ path: name, __workspace: 'code' }, sig)
        const r2 = await read.run({ path: name, __workspace: 'code' }, sig)
        expect(r1.text).toBe(r2.text)
        expect(r1.text).toBe(content)
        // Healthy memory trace: same scope → same recall twice.
        const key = `assistant#ws:assistant-ident-${iter}`
        mem.remember(key, { role: 'user', content: `hello ${iter}` })
        expect(mem.recall(key).map((m) => m.content)).toEqual(mem.recall(key).map((m) => m.content))
        // Healthy channel timeline without flaps: emit → snapshot stable.
        const bus = new EventBus()
        const seen: string[] = []
        bus.on('channel:health', (h) => seen.push((h as { status: string }).status))
        emitChannelHealth(bus, { channel: 'telegram', status: 'connected' })
        expect(seen).toEqual(['connected'])
      }
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('valid states/snapshots never invent optimism (seeded healthy sequences)', async () => {
    const m = await import('@shared/callModel')
    const rng = makeRng(0x3702)
    // Healthy snapshot sequences without Unknown-invention: only vocabulary statuses.
    for (let iter = 0; iter < 15; iter++) {
      const s = pick(rng, m.CALL_STATUSES)
      expect(m.isCallStatus(s)).toBe(true)
      // Truthful derivations hold for every healthy status.
      expect(typeof m.isTerminalStatus(s)).toBe('boolean')
      expect(typeof m.hasLiveMedia(s)).toBe('boolean')
      expect(typeof m.isRinging(s)).toBe('boolean')
      // No healthy status is both terminal and live (would be optimistic).
      if (m.isTerminalStatus(s)) expect(m.hasLiveMedia(s)).toBe(false)
      if (s === 'ringing') expect(m.isRinging(s)).toBe(true)
      if (s !== 'ringing') expect(m.isRinging(s)).toBe(false)
    }
  })
})

// ── 3.8 Report-only preservation ──────────────────────────────────────
// **Validates: Requirements 3.8**
describe('preservation 3.8 — above-policy risk stays report-only (no destructive change)', () => {
  it('audit artifacts exist WITHOUT destructively rewriting code (matrices present, code intact)', () => {
    // Task 3.8 ran: the matrix/scorecard/blockers exist as audit evidence.
    // The invariant is now presence + integrity — the audit classified and
    // scored, but deleted nothing to green the matrix.
    for (const rel of ['../../VERIFICATION_MATRIX.md', '../../SCORECARD.md', '../../BLOCKERS.md']) {
      expect(existsSync(fileURLToPath(new URL(rel, import.meta.url))), rel).toBe(true)
    }
    // The healthy legs are still present (not deleted to fake batch-tooling or
    // to satisfy a status).
    expect(src('../main/agent/tools/builtin/FileTools.ts')).toContain('paths')
    expect(src('../shared/callModel.ts')).toContain('reconcileAfterRestart')
  })

  it('guards refuse destructively instead of destroying (no truncate/overwrite/coerce)', async () => {
    const { createFileTools } = await import('../main/agent/tools/builtin/FileTools')
    const { PathValidator } = await import('../main/security/PathValidator')
    const { EventBus } = await import('../main/core/EventBus')
    const m = await import('@shared/callModel')
    const d = mkdtempSync(join(tmpdir(), 'cdx-pres-safe-'))
    try {
      const pv = new PathValidator()
      pv.grantRoot(d)
      const tools = createFileTools(() => d, pv, () => false)
      const write = tools.find((t) => t.name === 'write_file')!
      const edit = tools.find((t) => t.name === 'edit_file')!
      const sig = new AbortController().signal
      writeFileSync(join(d, 'keep.txt'), 'keep me')
      // Missing content rejected — never silently truncated to empty (data loss).
      const noContent = await write.run({ path: 'keep.txt', __workspace: 'assistant' }, sig)
      expect(noContent.isError).toBe(true)
      expect(readFileSync(join(d, 'keep.txt'), 'utf8')).toBe('keep me')
      // Empty oldText rejected; multi-match rejected (no blind replace).
      expect((await edit.run({ path: 'keep.txt', oldText: '', newText: 'x', __workspace: 'assistant' }, sig)).isError).toBe(true)
      writeFileSync(join(d, 'dup.txt'), 'a a a')
      expect((await edit.run({ path: 'dup.txt', oldText: 'a', newText: 'b', __workspace: 'assistant' }, sig)).isError).toBe(true)
      expect(readFileSync(join(d, 'dup.txt'), 'utf8')).toBe('a a a')
      // Missing file guides to write_file instead of creating destructively.
      const miss = await edit.run({ path: 'nope.txt', oldText: 'x', newText: 'y', __workspace: 'assistant' }, sig)
      expect(miss.isError).toBe(true)
      expect(miss.text).toMatch(/write_file|not an existing file/i)
      // Bus isolates a throwing subscriber (report, don’t abort fanout).
      const bus = new EventBus()
      const got: string[] = []
      bus.on('evt', () => { throw new Error('synthetic listener failure') })
      bus.on('evt', () => got.push('second'))
      expect(() => bus.emit('evt', {})).not.toThrow()
      expect(got).toEqual(['second'])
      // Terminal recovery never re-terminates (report-only idempotence).
      for (const t of m.CALL_STATUSES.filter((s) => m.isTerminalStatus(s))) {
        expect(m.reconcileAfterRestart(t)).toBeNull()
      }
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})
