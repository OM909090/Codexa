/**
 * Settings PRESERVATION — Property 20 (wired settings groups still drive their consumers).
 *
 * **Validates: Requirements 3.12, 2.24**  ·  **Property: 20**
 *
 * Task 6.4. Task 6.3 added a PURELY OBSERVATIONAL diagnostic to the settings
 * loop: `ConfigService.save` now records a redacted `lastChange()` diff, and the
 * four `settings:changed` consumers log WHICH key made them react via
 * `changedUnder(config.lastChange(), <group>)`. That logging runs BEFORE the
 * existing consumer logic and changes no control flow. Property 20 pins that the
 * already-wired groups STILL drive their consumers after that addition — i.e.
 * the save→attribute path a real consumer keys on is intact for every wired
 * group, and a change is NEVER attributed to an unrelated group.
 *
 * ── Why a wiring stand-in (not the real consumer objects) ───────────────────
 * The four real consumers (`src/main/backend/createBackend.ts` `syncWakeWord`;
 * `VoiceEngine`; `TelegramBridge.reconfigure`; `WhatsAppBridge.reconfigure`)
 * each decide/log via the SAME primitive: `changedUnder(config.lastChange(),
 * '<group>')`. But every one is wired inside a constructor with a heavy
 * dependency graph (ChatService+Orchestrator, live sockets, STT warmup / a
 * Python voice venv) and real side effects, so none can be booted in isolation
 * headlessly. We therefore exercise the EXACT attribution primitive they share
 * through a tiny stand-in that mirrors the createBackend wiring
 * (`bus.on('settings:changed', () => { if (changedUnder(cfg.lastChange(), g).length) fired.push(g) })`).
 * This faithfully pins "wired groups still drive their consumers" without the
 * boot cost — it is the very decision each real consumer makes.
 *
 * The suite is a seeded-mulberry32 property style (fast-check is not a dep):
 * same seed → same sequence, so any failure is deterministically reproducible.
 * It runs on the FIXED code and MUST pass (a preservation property).
 */
import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ConfigService } from '../main/core/ConfigService'
import { EventBus } from '../main/core/EventBus'
import { changedUnder, formatSettingsChange } from '../main/core/settingsDiagnostics'
import {
  REDACTED,
  type ApprovalPolicy,
  type DeepPartialSettings,
  type ReasoningEffort,
  type Settings,
  type VoicePersonality,
  type WireFormat
} from '../shared/settings'

// ── Deterministic seeded PRNG (mulberry32) ──────────────────────────────────
// Same seed → same sequence; no PBT dependency required.
function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── Temp-dir'd ConfigService factory (never touches the real settings file) ──
const tempDirs: string[] = []
function freshConfig(): ConfigService {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codexa-settings-pres-'))
  tempDirs.push(dir)
  return new ConfigService(dir)
}
afterAll(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
  }
})

// ── The already-wired groups Requirement 3.12 / Property 20 protects ─────────
type WiredGroup = 'provider' | 'voice' | 'telegram' | 'whatsapp' | 'island' | 'approvalPolicy' | 'appearance'
const WIRED_GROUPS: readonly WiredGroup[] = [
  'provider', 'voice', 'telegram', 'whatsapp', 'island', 'approvalPolicy', 'appearance'
]

// ── One randomized single-leaf patch under a group ───────────────────────────
interface LeafPatch {
  /** Dotted key-path the patch changes (e.g. `provider.temperature`). */
  path: string
  /** The partial settings patch handed to `ConfigService.save`. */
  patch: DeepPartialSettings
  /** The new leaf value (reused for both the patch and the persisted assertion). */
  value: unknown
}
/** Produces a patch that changes exactly ONE leaf to a value guaranteed to
 *  differ from `current` (so the save is never a no-op). */
type LeafGen = (rng: () => number, current: Settings) => LeafPatch

/** Pick an element of `options` that differs from `current` (deterministic). */
function pickDifferent<T>(rng: () => number, options: readonly T[], current: T): T {
  const pool = options.filter((o) => o !== current)
  const src = pool.length > 0 ? pool : options
  return src[Math.floor(rng() * src.length)]!
}

// Typed option pools (differ-from-current is enforced by pickDifferent).
const WIRE_FORMATS: readonly WireFormat[] = ['auto', 'anthropic', 'openai']
const REASONING: readonly ReasoningEffort[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max']
const PERSONALITIES: readonly VoicePersonality[] = ['jarvis', 'friday', 'plain']
const ISLAND_MODES = ['hidden', 'compact', 'persistent'] as const
const APPROVALS: readonly ApprovalPolicy[] = ['auto', 'confirm-destructive', 'confirm-all']
const MODELS = ['gpt-4o', 'openai/gpt-4.1', 'minimax/abab6.5', 'anthropic/claude-3-haiku'] as const
const BASE_URLS = ['https://api.openai.com/v1', 'https://api.anthropic.com', 'https://example.test/v1'] as const
const SUBAGENT_MODELS = ['gpt-4o-mini', 'anthropic/claude-3-haiku', 'minimax/abab6.5', 'llama3-8b'] as const
const ENGINES = ['piper', 'coqui', 'system', 'kokoro'] as const
const WAKE_PHRASES = ['computer', 'friday', 'hey-jarvis', 'athena'] as const
const ACCENTS = ['#FF3300', '#00CC88', '#123456', '#EDEDF0'] as const
const TEMPS = [0, 0.2, 0.9, 1.3, 1.8] as const
const MAX_TOKENS = [0, 128, 512, 2048] as const
const RATES = [0.5, 0.75, 1.25, 1.75] as const

// NON-secret leaves per wired group. Secret leaves (provider.apiKey,
// telegram.botToken) are covered separately below so their redaction can be
// asserted. Generators that don't use `rng` omit it; toggles use only `current`
// (its trailing use keeps the leading `rng` param non-flagged under
// noUnusedParameters).
const NON_SECRET_LEAVES: Record<WiredGroup, readonly LeafGen[]> = {
  provider: [
    (rng, c) => { const v = pickDifferent(rng, BASE_URLS, c.provider.baseURL); return { path: 'provider.baseURL', value: v, patch: { provider: { baseURL: v } } } },
    (rng, c) => { const v = pickDifferent(rng, MODELS, c.provider.model); return { path: 'provider.model', value: v, patch: { provider: { model: v } } } },
    (rng, c) => { const v = pickDifferent(rng, TEMPS, c.provider.temperature); return { path: 'provider.temperature', value: v, patch: { provider: { temperature: v } } } },
    (rng, c) => { const v = pickDifferent(rng, MAX_TOKENS, c.provider.maxTokens); return { path: 'provider.maxTokens', value: v, patch: { provider: { maxTokens: v } } } },
    (rng, c) => { const v = pickDifferent(rng, REASONING, c.provider.reasoningEffort); return { path: 'provider.reasoningEffort', value: v, patch: { provider: { reasoningEffort: v } } } },
    (rng, c) => { const v = pickDifferent(rng, WIRE_FORMATS, c.provider.wireFormat); return { path: 'provider.wireFormat', value: v, patch: { provider: { wireFormat: v } } } },
    (rng, c) => { const v = pickDifferent(rng, SUBAGENT_MODELS, c.provider.subAgentModel); return { path: 'provider.subAgentModel', value: v, patch: { provider: { subAgentModel: v } } } },
    (rng, c) => { const v = pickDifferent(rng, REASONING, c.provider.subAgentReasoningEffort); return { path: 'provider.subAgentReasoningEffort', value: v, patch: { provider: { subAgentReasoningEffort: v } } } },
    (_rng, c) => { const v = !c.provider.promptCache; return { path: 'provider.promptCache', value: v, patch: { provider: { promptCache: v } } } }
  ],
  voice: [
    (_rng, c) => { const v = !c.voice.enabled; return { path: 'voice.enabled', value: v, patch: { voice: { enabled: v } } } },
    (rng, c) => { const v = pickDifferent(rng, RATES, c.voice.rate); return { path: 'voice.rate', value: v, patch: { voice: { rate: v } } } },
    (_rng, c) => { const v = !c.voice.wakeWord; return { path: 'voice.wakeWord', value: v, patch: { voice: { wakeWord: v } } } },
    (rng, c) => { const v = pickDifferent(rng, WAKE_PHRASES, c.voice.wakeWordPhrase); return { path: 'voice.wakeWordPhrase', value: v, patch: { voice: { wakeWordPhrase: v } } } },
    (rng, c) => { const v = pickDifferent(rng, ENGINES, c.voice.engine); return { path: 'voice.engine', value: v, patch: { voice: { engine: v } } } },
    (rng, c) => { const v = pickDifferent(rng, PERSONALITIES, c.voice.personality); return { path: 'voice.personality', value: v, patch: { voice: { personality: v } } } },
    (_rng, c) => { const v = !c.voice.continuousListen; return { path: 'voice.continuousListen', value: v, patch: { voice: { continuousListen: v } } } }
  ],
  telegram: [
    (_rng, c) => { const v = !c.telegram.enabled; return { path: 'telegram.enabled', value: v, patch: { telegram: { enabled: v } } } },
    (_rng, c) => { const v = !c.telegram.allowAll; return { path: 'telegram.allowAll', value: v, patch: { telegram: { allowAll: v } } } },
    (rng) => { const v = [1000 + Math.floor(rng() * 8999)]; return { path: 'telegram.allowedChatIds', value: v, patch: { telegram: { allowedChatIds: v } } } }
  ],
  whatsapp: [
    (_rng, c) => { const v = !c.whatsapp.enabled; return { path: 'whatsapp.enabled', value: v, patch: { whatsapp: { enabled: v } } } },
    (_rng, c) => { const v = !c.whatsapp.autoReply; return { path: 'whatsapp.autoReply', value: v, patch: { whatsapp: { autoReply: v } } } },
    (_rng, c) => { const v = !c.whatsapp.allowAll; return { path: 'whatsapp.allowAll', value: v, patch: { whatsapp: { allowAll: v } } } },
    (rng) => { const v = [`${1000 + Math.floor(rng() * 8999)}@s.whatsapp.net`]; return { path: 'whatsapp.allowedJids', value: v, patch: { whatsapp: { allowedJids: v } } } }
  ],
  island: [
    (rng, c) => { const v = pickDifferent(rng, ISLAND_MODES, c.island.mode); return { path: 'island.mode', value: v, patch: { island: { mode: v } } } }
  ],
  approvalPolicy: [
    (rng, c) => { const v = pickDifferent(rng, APPROVALS, c.approvalPolicy); return { path: 'approvalPolicy', value: v, patch: { approvalPolicy: v } } }
  ],
  appearance: [
    (rng, c) => { const v = pickDifferent(rng, ACCENTS, c.appearance.accent); return { path: 'appearance.accent', value: v, patch: { appearance: { accent: v } } } },
    (_rng, c) => { const v = !c.appearance.reducedMotion; return { path: 'appearance.reducedMotion', value: v, patch: { appearance: { reducedMotion: v } } } }
  ]
}

/** Read a dotted leaf out of a settings object. */
function getLeaf(settings: Settings, dotted: string): unknown {
  let cursor: unknown = settings
  for (const key of dotted.split('.')) {
    if (cursor == null || typeof cursor !== 'object') return undefined
    cursor = (cursor as Record<string, unknown>)[key]
  }
  return cursor
}

/** Register one stand-in `settings:changed` consumer per wired group that
 *  mirrors the createBackend wiring: it reacts iff `changedUnder(lastChange,
 *  group)` is non-empty — the exact decision the four real consumers make. */
function wireStandIns(bus: EventBus, cfg: ConfigService): string[] {
  const fired: string[] = []
  for (const g of WIRED_GROUPS) {
    bus.on('settings:changed', () => {
      if (changedUnder(cfg.lastChange(), g).length > 0) fired.push(g)
    })
  }
  return fired
}

// ─────────────────────────────────────────────────────────────────────────────
// Property 20 (a) — the save→attribute path is intact for every wired group:
// a save persists the change AND changedUnder(lastChange, group) returns exactly
// the changed key(s) for that group (so a consumer keyed on it WOULD fire), and
// the change is NEVER attributed to any other wired group.
// ─────────────────────────────────────────────────────────────────────────────
describe('Property 20 — save→attribute path stays intact for every wired group', () => {
  it('persists each change and attributes it to exactly the changed group (never misattributes)', () => {
    const rng = makeRng(0x50f720a1)
    for (const group of WIRED_GROUPS) {
      const gens = NON_SECRET_LEAVES[group]
      for (let iter = 0; iter < 30; iter++) {
        const cfg = freshConfig()
        const gen = gens[Math.floor(rng() * gens.length)]!
        const leaf = gen(rng, cfg.get())

        const saved = cfg.save(leaf.patch)

        // (1) Persisted: the leaf equals the patched value on the returned model
        //     AND on the live in-memory model.
        expect(getLeaf(saved, leaf.path)).toEqual(leaf.value)
        expect(getLeaf(cfg.get(), leaf.path)).toEqual(leaf.value)

        // (2) Attributed to THIS group — a consumer keying on it WOULD fire.
        const change = cfg.lastChange()
        expect(change).not.toBeNull()
        expect(changedUnder(change, group)).toEqual([leaf.path])

        // (3) NEVER misattributed to any other wired group.
        for (const other of WIRED_GROUPS) {
          if (other === group) continue
          expect(changedUnder(change, other)).toHaveLength(0)
        }
      }
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Property 20 (b) — the real consumer-reaction decision fires for exactly the
// changed group. We construct a real EventBus and register a stand-in per group
// mirroring the createBackend wiring, then emit `settings:changed` after a save
// (the real order: save sets lastChange, then the redacted payload is emitted).
// Exactly the changed group's consumer must fire.
// ─────────────────────────────────────────────────────────────────────────────
describe('Property 20 — wired-group consumer fires for exactly its own change', () => {
  it('emitting settings:changed after a save fires only the changed group\'s consumer', () => {
    const rng = makeRng(0x20b3ff01)
    for (const group of WIRED_GROUPS) {
      const gens = NON_SECRET_LEAVES[group]
      for (let iter = 0; iter < 20; iter++) {
        const cfg = freshConfig()
        const bus = new EventBus()
        const fired = wireStandIns(bus, cfg)

        const gen = gens[Math.floor(rng() * gens.length)]!
        const leaf = gen(rng, cfg.get())

        cfg.save(leaf.patch)                          // sets lastChange (real order)
        bus.emit('settings:changed', cfg.redacted())  // real emit payload

        expect([...fired].sort()).toEqual([group])
      }
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Property 20 (c) — secret groups still drive their consumer, and the raw secret
// never appears in the diagnostic trace (ties Property 20 to the 6.3 redaction).
// ─────────────────────────────────────────────────────────────────────────────
describe('Property 20 — secret-group changes still drive their consumer, redacted', () => {
  const SECRET_CASES = [
    {
      group: 'provider' as WiredGroup,
      sibling: 'telegram' as WiredGroup,
      path: 'provider.apiKey',
      make: (secret: string): DeepPartialSettings => ({ provider: { apiKey: secret } }),
      read: (s: Settings): string => s.provider.apiKey
    },
    {
      group: 'telegram' as WiredGroup,
      sibling: 'provider' as WiredGroup,
      path: 'telegram.botToken',
      make: (secret: string): DeepPartialSettings => ({ telegram: { botToken: secret } }),
      read: (s: Settings): string => s.telegram.botToken
    }
  ]

  it('fires the owning group consumer, retains the secret in-memory, never leaks it into the trace', () => {
    const rng = makeRng(0x5ec20a20)
    for (const c of SECRET_CASES) {
      for (let iter = 0; iter < 10; iter++) {
        const secret = `SUPER-SECRET-${c.group}-${Math.floor(rng() * 1e9).toString(36)}-tail`
        const cfg = freshConfig()
        const bus = new EventBus()
        const fired = wireStandIns(bus, cfg)

        cfg.save(c.make(secret))
        bus.emit('settings:changed', cfg.redacted())

        // The consumer for the secret's group fired — and ONLY it.
        expect([...fired].sort()).toEqual([c.group])

        // Mechanism intact: the real secret is retained in-memory (unredacted),
        // so the consuming service still receives the genuine value.
        expect(c.read(cfg.get())).toBe(secret)

        const change = cfg.lastChange()
        expect(change).not.toBeNull()
        // Attributed to the group, marked secret, redacted on BOTH sides.
        expect(change!.changed).toContain(c.path)
        const entry = change!.entries.find((e) => e.path === c.path)
        expect(entry).toBeDefined()
        expect(entry!.secret).toBe(true)
        expect(entry!.from).toBe(REDACTED)
        expect(entry!.to).toBe(REDACTED)

        // The raw secret NEVER appears in the diagnostic record, its one-line
        // log form, or the emitted (redacted) payload.
        expect(JSON.stringify(change)).not.toContain(secret)
        expect(formatSettingsChange(change!)).not.toContain(secret)
        expect(formatSettingsChange(change!)).toContain(`${c.path}=${REDACTED}`)
        expect(JSON.stringify(cfg.redacted())).not.toContain(secret)

        // No misattribution to the sibling wired group.
        expect(changedUnder(change, c.sibling)).toHaveLength(0)
      }
    }
  })
})
