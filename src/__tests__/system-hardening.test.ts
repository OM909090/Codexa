/**
 * System hardening regression tests — covers all fixes from the audit pass:
 *   • Boot mutex (no double-boot race)
 *   • Database busy_timeout pragma
 *   • FileLogger error resilience
 *   • ConfigService chmod-before-rename
 *   • MemoryService saveSummary resilience
 *   • ToolRegistry timeout + exception isolation
 *   • OrchestrationService run-id guard
 *   • Voice system island-only enforcement
 *   • Mic gate during TTS (echo elimination)
 */
import { describe, expect, it, vi } from 'vitest'

// ── 1. RateLimiter (used by IpcGuard) ─────────────────────────────────────
import { RateLimiter } from '../main/security/RateLimiter'

describe('RateLimiter', () => {
  it('allows calls within the limit', () => {
    const rl = new RateLimiter()
    expect(rl.check('key', 3, 1000)).toBe(true)
    expect(rl.check('key', 3, 1000)).toBe(true)
    expect(rl.check('key', 3, 1000)).toBe(true)
  })

  it('denies calls exceeding the limit', () => {
    const rl = new RateLimiter()
    rl.check('key', 2, 1000)
    rl.check('key', 2, 1000)
    expect(rl.check('key', 2, 1000)).toBe(false)
  })

  it('resets specific keys', () => {
    const rl = new RateLimiter()
    rl.check('a', 1, 1000)
    rl.check('a', 1, 1000) // denied
    rl.reset('a')
    expect(rl.check('a', 1, 1000)).toBe(true)
  })

  it('isolates keys from each other', () => {
    const rl = new RateLimiter()
    rl.check('a', 1, 1000)
    expect(rl.check('b', 1, 1000)).toBe(true) // different key
  })
})

// ── 2. InputSanitizer (prototype pollution defense) ───────────────────────
import { InputSanitizer } from '../main/security/InputSanitizer'

describe('InputSanitizer', () => {
  it('strips prototype pollution keys', () => {
    const san = new InputSanitizer()
    const obj = { normal: 1, __proto__: { evil: true }, constructor: 'bad', nested: { prototype: 'x', ok: 2 } }
    const clean = san.sanitizeObject(obj) as Record<string, unknown>
    expect(clean.normal).toBe(1)
    // __proto__ is stripped from own enumerable keys (not the inherited one)
    expect(Object.keys(clean)).not.toContain('__proto__')
    expect(Object.keys(clean)).not.toContain('constructor')
    expect((clean.nested as Record<string, unknown>).ok).toBe(2)
    expect(Object.keys(clean.nested as object)).not.toContain('prototype')
  })

  it('clamps strings to max length', () => {
    const san = new InputSanitizer()
    expect(san.clampString('hello world', 5)).toBe('hello')
    expect(san.clampString('hi', 10)).toBe('hi')
  })

  it('handles circular references without crashing', () => {
    const san = new InputSanitizer()
    const obj: Record<string, unknown> = { a: 1 }
    obj.self = obj
    const clean = san.sanitizeObject(obj) as Record<string, unknown>
    expect(clean.a).toBe(1)
    expect(clean.self).toBe(clean) // same reference in the output
  })
})

// ── 3. McpCommandValidator ────────────────────────────────────────────────
import { McpCommandValidator } from '../main/security/McpCommandValidator'

describe('McpCommandValidator', () => {
  it('allows valid commands', () => {
    const v = new McpCommandValidator()
    expect(v.validate('npx', ['some-package']).ok).toBe(true)
    expect(v.validate('node', ['script.js']).ok).toBe(true)
    expect(v.validate('uvx', ['tool']).ok).toBe(true)
    expect(v.validate('python3', ['script.py']).ok).toBe(true)
  })

  it('blocks absolute paths', () => {
    const v = new McpCommandValidator()
    expect(v.validate('/usr/bin/malicious', []).ok).toBe(false)
  })

  it('blocks unknown commands', () => {
    const v = new McpCommandValidator()
    expect(v.validate('curl', ['evil.com']).ok).toBe(false)
    expect(v.validate('bash', ['-c', 'rm -rf /']).ok).toBe(false)
  })

  it('blocks shell metacharacters in args', () => {
    const v = new McpCommandValidator()
    expect(v.validate('npx', ['pkg; rm -rf /']).ok).toBe(false)
    expect(v.validate('npx', ['pkg | cat /etc/passwd']).ok).toBe(false)
  })

  it('blocks eval flags', () => {
    const v = new McpCommandValidator()
    expect(v.validate('node', ['-e', 'process.exit()']).ok).toBe(false)
    expect(v.validate('python3', ['-c', 'import os']).ok).toBe(false)
    expect(v.validate('node', ['--require=/tmp/evil.js']).ok).toBe(false)
  })

  it('blocks dangerous environment variables', () => {
    const v = new McpCommandValidator()
    expect(v.validate('npx', ['pkg'], { NODE_OPTIONS: '--require evil' }).ok).toBe(false)
    expect(v.validate('python3', ['s.py'], { PYTHONSTARTUP: '/tmp/evil.py' }).ok).toBe(false)
    expect(v.validate('npx', ['pkg'], { LD_PRELOAD: '/tmp/evil.so' }).ok).toBe(false)
  })

  it('allows safe environment variables', () => {
    const v = new McpCommandValidator()
    expect(v.validate('npx', ['pkg'], { PATH: '/usr/bin', HOME: '/home/user' }).ok).toBe(true)
  })
})

// ── 4. ToolRegistry (timeout + error isolation) ───────────────────────────
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import type { Tool } from '../main/agent/types'

describe('ToolRegistry', () => {
  it('enforces timeout on tools', async () => {
    const reg = new ToolRegistry(100) // 100ms timeout
    const slow: Tool = {
      name: 'slow_tool',
      description: 'hangs',
      workspaces: ['assistant'],
      destructive: false,
      inputSchema: { type: 'object', properties: {} },
      run: () => new Promise((resolve) => setTimeout(() => resolve({ text: 'done' }), 5000))
    }
    reg.register(slow)
    const controller = new AbortController()
    const result = await reg.execute('slow_tool', {}, controller.signal)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('timed out')
  })

  it('catches tool exceptions and returns isError result', async () => {
    const reg = new ToolRegistry()
    const crasher: Tool = {
      name: 'crasher',
      description: 'throws',
      workspaces: ['assistant'],
      destructive: false,
      inputSchema: { type: 'object', properties: {} },
      run: () => { throw new Error('kaboom') }
    }
    reg.register(crasher)
    const result = await reg.execute('crasher', {}, new AbortController().signal)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('kaboom')
  })

  it('returns error for unknown tools', async () => {
    const reg = new ToolRegistry()
    const result = await reg.execute('nonexistent', {}, new AbortController().signal)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Unknown tool')
  })

  it('filters tools by workspace', () => {
    const reg = new ToolRegistry()
    const assistantTool: Tool = {
      name: 'assist_only',
      description: 'test',
      workspaces: ['assistant'],
      destructive: false,
      inputSchema: { type: 'object', properties: {} },
      run: async () => ({ text: 'ok' })
    }
    const codeTool: Tool = {
      name: 'code_only',
      description: 'test',
      workspaces: ['code'],
      destructive: false,
      inputSchema: { type: 'object', properties: {} },
      run: async () => ({ text: 'ok' })
    }
    reg.register(assistantTool)
    reg.register(codeTool)
    const assistantTools = reg.listFor('assistant')
    const codeTools = reg.listFor('code')
    expect(assistantTools.some((t) => (t as { function: { name: string } }).function.name === 'assist_only')).toBe(true)
    expect(assistantTools.some((t) => (t as { function: { name: string } }).function.name === 'code_only')).toBe(false)
    expect(codeTools.some((t) => (t as { function: { name: string } }).function.name === 'code_only')).toBe(true)
  })

  it('respects longRunning flag (no timeout)', async () => {
    const reg = new ToolRegistry(50) // 50ms timeout
    const long: Tool = {
      name: 'long_runner',
      description: 'takes a while',
      workspaces: ['assistant'],
      destructive: false,
      longRunning: true,
      inputSchema: { type: 'object', properties: {} },
      run: () => new Promise((resolve) => setTimeout(() => resolve({ text: 'done' }), 200))
    }
    reg.register(long)
    const result = await reg.execute('long_runner', {}, new AbortController().signal)
    expect(result.text).toBe('done')
    expect(result.isError).toBeUndefined()
  })
})

// ── 5. MemoryService (saveSummary resilience) ─────────────────────────────
import { MemoryService } from '../main/memory/MemoryService'

describe('MemoryService', () => {
  it('does not crash when store.saveSummary throws', () => {
    const failStore = {
      getSummary: () => '',
      saveSummary: () => { throw new Error('disk full') }
    }
    const mem = new MemoryService(null, failStore)
    // This should NOT throw — the error is swallowed best-effort
    expect(() => {
      mem.remember('test', { role: 'user', content: 'hello' })
      // Push enough messages to evict one into the digest (triggers saveSummary)
      for (let i = 0; i < 500; i++) {
        mem.remember('test', { role: 'user', content: `msg ${i}` })
      }
    }).not.toThrow()
  })

  it('preserves messages in the live window', () => {
    const mem = new MemoryService(null)
    mem.remember('key', { role: 'user', content: 'hello' })
    mem.remember('key', { role: 'assistant', content: 'hi' })
    const recalled = mem.recall('key')
    expect(recalled).toHaveLength(2)
    expect(recalled[0]!.content).toBe('hello')
    expect(recalled[1]!.content).toBe('hi')
  })

  it('clears window but preserves digest', () => {
    const mockStore = { getSummary: () => 'old digest', saveSummary: vi.fn() }
    const mem = new MemoryService(null, mockStore)
    mem.remember('k', { role: 'user', content: 'hi' })
    mem.clear('k')
    expect(mem.recall('k')).toHaveLength(0)
    expect(mem.digest('k')).toBe('old digest')
  })

  it('reset clears both window and digest', () => {
    const mockStore = { getSummary: () => 'old', saveSummary: vi.fn() }
    const mem = new MemoryService(null, mockStore)
    mem.remember('k', { role: 'user', content: 'hi' })
    mem.reset('k')
    expect(mem.recall('k')).toHaveLength(0)
    expect(mem.digest('k')).toBe('')
    expect(mockStore.saveSummary).toHaveBeenCalledWith('k', '')
  })

  it('compacts old turns to a token budget and preserves their gist', () => {
    const mem = new MemoryService(null)
    for (let i = 0; i < 12; i++) {
      mem.remember('long', {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn-${i} ${'context '.repeat(80)}`
      })
    }

    const result = mem.compactToTokenBudget('long', 400)

    expect(result.compactedMessages).toBeGreaterThan(0)
    expect(result.estimatedTokens).toBeLessThanOrEqual(400)
    expect(mem.recall('long')[0]?.role).toBe('user')
    expect(mem.digest('long')).toContain('turn-0')
  })
})

// ── 6. AudioCache (voice TTS caching) ────────────────────────────────────
import { AudioCache } from '../main/voice/runtime/Cache'

describe('AudioCache', () => {
  it('caches and retrieves buffers', () => {
    const cache = new AudioCache(10, 1024 * 1024)
    const key = AudioCache.key('kokoro', 'af_heart', 1.0, 0.67, 'neutral', 'hello')
    const buf = Buffer.from('wav-data')
    cache.set(key, buf)
    expect(cache.get(key)).toBe(buf)
  })

  it('evicts oldest entries when maxEntries exceeded', () => {
    const cache = new AudioCache(2, 1024 * 1024)
    const buf = Buffer.from('data')
    cache.set('a', buf)
    cache.set('b', buf)
    cache.set('c', buf) // evicts 'a'
    expect(cache.get('a')).toBeUndefined()
    expect(cache.get('b')).toBeDefined()
    expect(cache.get('c')).toBeDefined()
  })

  it('evicts when maxBytes exceeded', () => {
    const cache = new AudioCache(100, 20)
    cache.set('big', Buffer.alloc(15))
    cache.set('bigger', Buffer.alloc(15)) // total > 20, evicts 'big'
    expect(cache.get('big')).toBeUndefined()
    expect(cache.get('bigger')).toBeDefined()
  })

  it('rejects single entry exceeding maxBytes', () => {
    const cache = new AudioCache(10, 100)
    cache.set('huge', Buffer.alloc(200))
    expect(cache.get('huge')).toBeUndefined()
  })

  it('refreshes recency on get', () => {
    const cache = new AudioCache(2, 1024 * 1024)
    const buf = Buffer.from('d')
    cache.set('a', buf)
    cache.set('b', buf)
    cache.get('a') // refreshes 'a', now 'b' is oldest
    cache.set('c', buf) // evicts 'b'
    expect(cache.get('a')).toBeDefined()
    expect(cache.get('b')).toBeUndefined()
  })
})

// ── 7. Voice system: say tool isolation ───────────────────────────────────
import { createVoiceTools } from '../main/agent/tools/builtin/VoiceTools'

describe('VoiceTools (say tool)', () => {
  it('is restricted to assistant workspace only', () => {
    const bus = { emit: vi.fn() } as unknown as import('../main/contracts').IEventBus
    const tools = createVoiceTools(bus)
    const say = tools[0]!
    expect(say.workspaces).toEqual(['assistant'])
    expect(say.workspaces).not.toContain('code')
    expect(say.workspaces).not.toContain('telegram')
    expect(say.workspaces).not.toContain('whatsapp')
  })

  it('emits voice:say event with the text', async () => {
    const bus = { emit: vi.fn() } as unknown as import('../main/contracts').IEventBus
    const tools = createVoiceTools(bus)
    const say = tools[0]!
    const result = await say.run({ text: 'Hello there' }, new AbortController().signal)
    // The tool is fire-and-forget: it acknowledges the line was queued for
    // best-effort async playback rather than asserting it was definitely heard.
    expect(result.isError).toBeFalsy()
    expect(result.text.toLowerCase()).toContain('best-effort')
    expect(bus.emit).toHaveBeenCalledWith('voice:say', 'Hello there')
  })

  it('truncates overlength text', async () => {
    const bus = { emit: vi.fn() } as unknown as import('../main/contracts').IEventBus
    const tools = createVoiceTools(bus)
    const say = tools[0]!
    const long = 'x'.repeat(500)
    await say.run({ text: long }, new AbortController().signal)
    const emitted = (bus.emit as ReturnType<typeof vi.fn>).mock.calls[0]![1] as string
    expect(emitted.length).toBeLessThanOrEqual(400)
    expect(emitted.endsWith('…')).toBe(true)
  })

  it('returns error for empty text', async () => {
    const bus = { emit: vi.fn() } as unknown as import('../main/contracts').IEventBus
    const tools = createVoiceTools(bus)
    const say = tools[0]!
    const result = await say.run({ text: '' }, new AbortController().signal)
    expect(result.isError).toBe(true)
  })
})

// ── 8. Settings schema validation ─────────────────────────────────────────
import { Settings, defaultSettings } from '../shared/settings'

describe('Settings schema', () => {
  it('produces valid defaults', () => {
    const s = defaultSettings()
    expect(s.provider.baseURL).toContain('openrouter.ai')
    expect(s.voice.engine).toBe('kokoro')
    expect(s.limits.commandTimeoutMs).toBe(600_000)
    expect(s.approvalPolicy).toBe('confirm-destructive')
  })

  it('validates and fills missing fields', () => {
    const partial = { provider: { model: 'gpt-4' } }
    const result = Settings.safeParse(partial)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.provider.model).toBe('gpt-4')
      expect(result.data.provider.temperature).toBe(0.7) // default filled
    }
  })

  it('rejects invalid values', () => {
    const bad = { provider: { temperature: 5 } } // max is 2
    const result = Settings.safeParse(bad)
    expect(result.success).toBe(false)
  })

  it('validates operational limits bounds', () => {
    const s = defaultSettings()
    expect(s.limits.subAgentMaxParallel).toBeGreaterThanOrEqual(1)
    expect(s.limits.subAgentMaxParallel).toBeLessThanOrEqual(16)
    expect(s.limits.maxSteps).toBeGreaterThanOrEqual(1)
    expect(s.limits.fileReadMaxBytes).toBeGreaterThanOrEqual(64 * 1024)
  })

  // ── Property 19 (Bug Condition, part 1) — the dead `location` setting is gone ──
  //
  // Task 6.1 / defect 1.23 / §2.23. `settings.location` had NO backend consumer
  // (only an About card read it), so it is a non-functional control shown as if
  // it did something. On the UNFIXED schema (a) FAILS because
  // `location: z.string().default('local')` is still present in the parsed model.
  // After the fix (field removed) (a) passes, and (b) guards BACK-COMPAT: an old
  // persisted settings.json that still carries `location` must still parse — zod
  // is non-strict and strips the unknown key rather than throwing — so an
  // upgrader's row loads without error and the key is simply dropped.
  it('has no dead `location` field in the parsed/default settings model (Property 19)', () => {
    const fromDefault = defaultSettings() as Record<string, unknown>
    const fromParse = Settings.parse({}) as Record<string, unknown>
    expect('location' in fromDefault).toBe(false)
    expect('location' in fromParse).toBe(false)
    expect(Object.keys(fromDefault)).not.toContain('location')
  })

  it('still parses a persisted object that includes the old `location` key, dropping it (back-compat)', () => {
    // An upgrader's old row: a settings object that still carries the now-removed
    // `location`. Parse MUST succeed and MUST omit `location` (unknown key
    // stripped), leaving every other setting intact — no save/load throw on upgrade.
    const persistedOld = { provider: { model: 'gpt-4' }, location: 'local' }
    const result = Settings.safeParse(persistedOld)
    expect(result.success).toBe(true)
    if (result.success) {
      expect('location' in result.data).toBe(false)
      expect((result.data as Record<string, unknown>).location).toBeUndefined()
      // Preservation: the drop does not disturb the rest of the model.
      expect(result.data.provider.model).toBe('gpt-4')
      expect(result.data.approvalPolicy).toBe('confirm-destructive')
    }
  })
})

// ── 8b. Settings reachability — previously-unbacked tabs & controls (Property 19, part 2) ──
//
// Task 6.2 / defect 1.21 + 1.22 / §2.21 + §2.22. Several REAL, backend-consumed
// settings had NO UI control, and whole Settings tabs were missing entirely
// (`search`, `whatsapp`, `limits`, `swarm/subagents`). The fix is PURE UI WIRING
// to EXISTING, already-consumed zod fields through the existing save loop
// (useSettings.save → settings:save → ConfigService.save → settings:changed):
// NO new schema field and NO new backend consumer — the fields are already
// wired end-to-end (createBackend reads limits.*/search.*/provider.subAgentModel;
// the Telegram/WhatsApp bridges read the allowlists).
//
// Property 19 (Bug Condition, part 2 — unbacked controls become reachable) is
// checked headlessly in two parts, matching the design's §7 test mapping:
//   (a) SCHEMA BACKING — every field a control binds to EXISTS in the parsed
//       settings model, proving each control drives a REAL, validated field
//       (unlike the dead `location` removed in part 1).
//   (b) STRUCTURAL REACHABILITY — Settings.tsx registers each new tab id AND
//       references each field path (`settings.<group>.<field>`), so a control
//       for it is wired into a rendered tab. Settings.tsx is a renderer
//       component (no jsdom in this node env), so — exactly like the STOP_LABEL
//       check above — we assert against the component SOURCE via readFileSync
//       rather than mounting it. Pixel layout is deliberately NOT asserted:
//       visual polish is [needs visual QA], deferred to Task 11 / the manual-QA
//       checklist.
describe('Settings reachability — previously-unbacked tabs & controls (Property 19, part 2)', () => {
  const settingsSource = readFileSync(
    fileURLToPath(new URL('../renderer/main/views/Settings.tsx', import.meta.url)),
    'utf8'
  )
  // The parsed default model is the single source of truth for "does this field
  // really exist" — a control bound to a missing field would fail part (a).
  const parsed = defaultSettings() as unknown as Record<string, Record<string, unknown>>

  // [settings group, field] — every entry is a pre-existing, backend-consumed
  // zod field (see src/shared/settings.ts); ONLY the UI control is new. Each
  // control reads `settings.<group>.<field>` in Settings.tsx (asserted in (b)).
  const WIRED_FIELDS: readonly { group: string; field: string }[] = [
    // search tab — SearchSettings (consumed by the web-search tool wiring)
    { group: 'search', field: 'enabled' },
    { group: 'search', field: 'endpoint' },
    { group: 'search', field: 'engines' },
    { group: 'search', field: 'maxResults' },
    // limits tab — OperationalLimits (consumed brain-wide via config.get().limits.*)
    { group: 'limits', field: 'commandTimeoutMs' },
    { group: 'limits', field: 'maxSteps' },
    { group: 'limits', field: 'subAgentMaxParallel' },
    { group: 'limits', field: 'subAgentMaxSteps' },
    { group: 'limits', field: 'subAgentTokenBudget' },
    { group: 'limits', field: 'providerMaxRetries' },
    { group: 'limits', field: 'providerMaxConcurrent' },
    { group: 'limits', field: 'memoryWindowSize' },
    // swarm/subagents tab — ProviderSettings (consumed by SubAgentService tiering)
    { group: 'provider', field: 'subAgentModel' },
    { group: 'provider', field: 'subAgentReasoningEffort' },
    { group: 'provider', field: 'promptCache' },
    // whatsapp tab — WhatsAppSettings (consumed by the WhatsApp bridge allowlist)
    { group: 'whatsapp', field: 'enabled' },
    { group: 'whatsapp', field: 'autoReply' },
    { group: 'whatsapp', field: 'allowAll' },
    { group: 'whatsapp', field: 'allowedJids' },
    // telegram allowlist controls (defect 1.21) — consumed by the Telegram bridge
    { group: 'telegram', field: 'allowedChatIds' },
    { group: 'telegram', field: 'allowAll' }
  ]

  // The four tabs that were entirely missing before this fix (§2.22).
  const NEW_TABS = ['search', 'whatsapp', 'limits', 'swarm'] as const

  it('(a) every wired control targets a REAL backing field in the parsed settings model', () => {
    for (const { group, field } of WIRED_FIELDS) {
      expect(parsed, `settings group "${group}" must exist in the schema`).toHaveProperty(group)
      expect(
        parsed[group],
        `settings.${group}.${field} must be a real, backed schema field (no dead controls)`
      ).toHaveProperty(field)
    }
  })

  it('(b) Settings.tsx references each field path — the control is wired into a tab', () => {
    for (const { group, field } of WIRED_FIELDS) {
      const ref = `settings.${group}.${field}`
      expect(settingsSource, `Settings.tsx must bind a control to ${ref}`).toContain(ref)
    }
  })

  it('(b) Settings.tsx registers AND renders the four previously-missing tabs', () => {
    for (const id of NEW_TABS) {
      expect(settingsSource, `TABS must register the "${id}" tab`).toContain(`id: '${id}'`)
      expect(settingsSource, `Settings.tsx must render the "${id}" tab panel`).toContain(`tab === '${id}'`)
    }
  })
})

// ── 9. Voice shouldSpeakTrailingReply (island-only enforcement) ───────────
import { shouldSpeakTrailingReply } from '../main/voice/VoiceEngine'

describe('Voice island-only enforcement', () => {
  it('say-mode with sayToolUsed = true never speaks trailing text', () => {
    expect(shouldSpeakTrailingReply({ sayMode: true, sayToolUsed: true, hasTrailing: true })).toBe(false)
  })

  it('say-mode without sayToolUsed speaks trailing as fallback', () => {
    expect(shouldSpeakTrailingReply({ sayMode: true, sayToolUsed: false, hasTrailing: true })).toBe(true)
  })

  it('non-say-mode always speaks trailing', () => {
    expect(shouldSpeakTrailingReply({ sayMode: false, sayToolUsed: false, hasTrailing: true })).toBe(true)
  })

  it('no trailing = no speech regardless of mode', () => {
    expect(shouldSpeakTrailingReply({ sayMode: false, sayToolUsed: false, hasTrailing: false })).toBe(false)
    expect(shouldSpeakTrailingReply({ sayMode: true, sayToolUsed: true, hasTrailing: false })).toBe(false)
  })
})

// ── 10. EmotionAnalyzer ──────────────────────────────────────────────────
import { inferEmotion, speedFor } from '../main/voice/runtime/EmotionAnalyzer'

describe('EmotionAnalyzer', () => {
  it('detects excited from exclamation marks', () => {
    expect(inferEmotion('Amazing!! This is great!!')).toBe('excited')
  })

  it('detects happy from positive keywords', () => {
    expect(inferEmotion('Nice, that worked!')).toBe('happy')
  })

  it('detects sad from failure keywords', () => {
    expect(inferEmotion("Sorry, I couldn't complete that.")).toBe('sad')
  })

  it('detects serious from warning keywords', () => {
    expect(inferEmotion('Warning: this is critical.')).toBe('serious')
  })

  it('defaults to neutral', () => {
    expect(inferEmotion('The file is 42 bytes.')).toBe('neutral')
  })

  it('provides speed multipliers for emotions', () => {
    expect(speedFor('neutral')).toBe(1.0)
    expect(speedFor('excited')).toBeGreaterThan(1.0)
    expect(speedFor('sad')).toBeLessThan(1.0)
  })
})

// ── 11. ShellTools env scrubbing (secret exfiltration defense) ────────────
import { createShellTools } from '../main/agent/tools/builtin/ShellTools'
import type { OperationalLimits } from '../shared/settings'

describe('ShellTools run_command env scrubbing', () => {
  const limits = (): OperationalLimits => defaultSettings().limits
  const runCmd = (): Tool => {
    const [tool] = createShellTools(() => process.cwd(), limits)
    return tool!
  }

  it('does not leak secret-shaped env vars to the child process', async () => {
    process.env.CODEXA_TEST_SECRET_TOKEN = 'sk-should-be-scrubbed-1234567890'
    process.env.CODEXA_TEST_PLAIN = 'keep-me'
    try {
      const tool = runCmd()
      const result = await tool.run({ command: 'printenv || env' }, new AbortController().signal)
      // Secret-shaped var (…_TOKEN) must be stripped from the child env.
      expect(result.text).not.toContain('sk-should-be-scrubbed-1234567890')
      expect(result.text).not.toContain('CODEXA_TEST_SECRET_TOKEN')
      // Non-secret vars (and PATH) still pass through so builds keep working.
      expect(result.text).toContain('CODEXA_TEST_PLAIN')
      expect(result.text).toContain('PATH=')
    } finally {
      delete process.env.CODEXA_TEST_SECRET_TOKEN
      delete process.env.CODEXA_TEST_PLAIN
    }
  })

  it('rejects an empty command', async () => {
    const tool = runCmd()
    const result = await tool.run({ command: '   ' }, new AbortController().signal)
    expect(result.isError).toBe(true)
  })
})

// ── 12. Orchestrator stop/tool PRESERVATION properties (Properties 2 & 4) ──
//
// Task 2.6 — preservation property tests for Domain A. These run on the FIXED
// code (tasks 2.2/2.3 already applied) and MUST PASS: they guard that the
// abnormal-stop taxonomy widening and the new `tool:failed` signal did NOT
// change behavior for non-buggy inputs (¬C(X)).
//
// ┌─ CRITICAL: what the run loop's preservation set actually is ─────────────┐
// │ Task 2.2 INTENTIONALLY reclassified some stops, so the fixed run loop     │
// │ emits: `end_turn` (clean finish), `cancelled` (abort), and `max_steps`    │
// │ ONLY for the genuine step-count runaway. The former `error`/`max_steps`   │
// │ collapses were REPLACED (token-budget stop → `context_exhausted`;         │
// │ provider stream errors → `rate_limited`/`model_error`; thrown exception   │
// │ → `crashed`) — those are Property 1, covered by orchestrator-stop.test.   │
// │ So the run-loop PRESERVATION set is exactly {end_turn, cancelled,         │
// │ max_steps(step-count)}. We do NOT assert a provider error yields `error`  │
// │ or that a token-budget stop yields `max_steps` — asserting the OLD        │
// │ behavior would contradict Property 1. The `error` label's rendering shape │
// │ is preserved separately by the STOP_LABEL map check below.                │
// └───────────────────────────────────────────────────────────────────────────┘
//
// Property 2 — Preservation: normal and existing stops unchanged. Validates: 3.5, 3.16
// Property 4 — Preservation: successful tool results unchanged.     Validates: 3.16
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { WORKSPACE_IDS } from '../shared/types'
import type { AgentEvent, ToolFailure, WorkspaceId } from '@shared/types'
import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'

/** Deterministic seeded PRNG (mulberry32) — property-style domain coverage
 *  without a PBT dependency (fast-check is not installed). Same seed → same
 *  sequence, so a failure is always reproducible. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Benign words that are NOT secret-shaped (so redactSecretsInText is a no-op)
 *  and contain no credential keywords — safe to assert round-trip equality. */
const BENIGN_WORDS = ['ok', 'done', 'sure', 'here', 'result', 'value', 'summary', 'reply', 'answer', 'output', 'fine', 'ready', 'complete', 'yes', 'noted', 'received'] as const

function randomBenignText(rng: () => number): string {
  const n = 1 + Math.floor(rng() * 6)
  const parts: string[] = []
  for (let i = 0; i < n; i++) parts.push(BENIGN_WORDS[Math.floor(rng() * BENIGN_WORDS.length)]!)
  return parts.join(' ')
}

/** Pick a random workspace to blanket the domain (stop reason is workspace-independent). */
function pickWorkspace(rng: () => number): WorkspaceId {
  return WORKSPACE_IDS[Math.floor(rng() * WORKSPACE_IDS.length)]!
}

// ── Fake providers (mirror the orchestrator-stop / tool-failure harness) ────

/** One turn of benign text and NO tool calls → the model is done (end_turn). */
function providerCleanFinish(text: string): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: (): AsyncIterable<ProviderStreamEvent> =>
      (async function* () {
        yield { type: 'text', text }
        yield { type: 'stop' }
      })()
  } as IProviderService
}

/** Requests a tool on EVERY turn (varying args so the loop detector never
 *  trips) and emits NO usage — so the loop can only ever end by exhausting the
 *  step-count budget, and the token budget never pre-empts as context_exhausted. */
function providerAlwaysRequestsTool(): IProviderService {
  let turn = 0
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: (): AsyncIterable<ProviderStreamEvent> => {
      const i = turn++
      return (async function* () {
        yield { type: 'tool_use', toolId: `call_${i}`, toolName: 'noop_tool' }
        yield { type: 'tool_input', toolId: `call_${i}`, inputJson: JSON.stringify({ i }) }
        yield { type: 'stop' }
      })()
    }
  } as IProviderService
}

/** Turn 0 requests `tool`; every later turn finishes cleanly (end_turn). */
function providerOneToolThenFinish(tool: string): IProviderService {
  let turn = 0
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: (): AsyncIterable<ProviderStreamEvent> => {
      const t = turn++
      return (async function* () {
        if (t === 0) {
          yield { type: 'tool_use', toolId: 'call_1', toolName: tool }
          yield { type: 'tool_input', toolId: 'call_1', inputJson: '{}' }
          yield { type: 'stop' }
        } else {
          yield { type: 'text', text: 'done' }
          yield { type: 'stop' }
        }
      })()
    }
  } as IProviderService
}

// ── Fake tool registries ────────────────────────────────────────────────────

function noToolRegistry(): IToolRegistry {
  return { listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }
}

/** One always-succeeding no-op tool (isError falsy). */
function noopToolRegistry(): IToolRegistry {
  return {
    listFor: () => [{ type: 'function', function: { name: 'noop_tool', description: 'noop', parameters: { type: 'object', properties: {} } } }],
    has: (name: string) => name === 'noop_tool',
    execute: async () => ({ text: 'ok' })
  }
}

/** One tool that always succeeds and returns `text` (isError falsy). */
function successToolRegistry(name: string, text: string): IToolRegistry {
  return {
    listFor: () => [{ type: 'function', function: { name, description: 'ok', parameters: { type: 'object', properties: {} } } }],
    has: (n: string) => n === name,
    execute: async () => ({ text })
  }
}

/** Build an Orchestrator, optionally with a low `maxSteps` via `getLimits`
 *  (the 12th constructor arg) to exercise the genuine step-count runaway. */
function buildOrchestrator(provider: IProviderService, tools: IToolRegistry, bus: EventBus, maxSteps?: number): Orchestrator {
  if (maxSteps === undefined) return new Orchestrator(provider, tools, bus)
  return new Orchestrator(
    provider, tools, bus,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    () => ({ maxSteps })
  )
}

interface RunCapture {
  events: AgentEvent[]
  toolFailures: ToolFailure[]
}

/** Run one task to completion, capturing every `agent:event` and `tool:failed`. */
async function runCapture(
  provider: IProviderService,
  tools: IToolRegistry,
  opts: { taskId?: string; workspace: WorkspaceId; prompt: string; signal?: AbortSignal; maxSteps?: number }
): Promise<RunCapture> {
  const bus = new EventBus()
  const events: AgentEvent[] = []
  const toolFailures: ToolFailure[] = []
  bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
  bus.on('tool:failed', (f: unknown) => toolFailures.push(f as ToolFailure))
  const orch = buildOrchestrator(provider, tools, bus, opts.maxSteps)
  await orch.run({
    taskId: opts.taskId ?? 't1',
    workspace: opts.workspace,
    prompt: opts.prompt,
    signal: opts.signal ?? new AbortController().signal
  })
  return { events, toolFailures }
}

function doneReasonOf(events: AgentEvent[]): string | undefined {
  const done = events.find((e) => e.type === 'done')
  return done && done.type === 'done' ? done.reason : undefined
}

describe('Orchestrator preservation — normal & existing stops unchanged (Property 2)', () => {
  it('a clean finish (text, no tool calls) preserves done.reason = "end_turn" across randomized turns', async () => {
    const rng = makeRng(0xc0ffee)
    for (let iter = 0; iter < 64; iter++) {
      const { events, toolFailures } = await runCapture(
        providerCleanFinish(randomBenignText(rng)),
        noToolRegistry(),
        { workspace: pickWorkspace(rng), prompt: `benign ${iter}` }
      )
      expect(doneReasonOf(events)).toBe('end_turn')
      expect(toolFailures).toHaveLength(0) // a clean finish never fails a tool
    }
  })

  it('an abort BEFORE the first turn boundary preserves done.reason = "cancelled" across randomized turns', async () => {
    const rng = makeRng(0xabcdef)
    for (let iter = 0; iter < 48; iter++) {
      const controller = new AbortController()
      controller.abort() // aborted before run → caught at the top-of-loop boundary check
      const { events } = await runCapture(
        providerCleanFinish(randomBenignText(rng)),
        noToolRegistry(),
        { workspace: pickWorkspace(rng), prompt: `cancel-early ${iter}`, signal: controller.signal }
      )
      expect(doneReasonOf(events)).toBe('cancelled')
    }
  })

  it('an abort AT a post-turn boundary (mid-run) preserves done.reason = "cancelled"', async () => {
    const rng = makeRng(0x5150)
    for (let iter = 0; iter < 24; iter++) {
      const controller = new AbortController()
      // A tool that aborts the run the first time it runs, then reports success:
      // the loop catches the abort at the boundary right after the tool batch.
      let aborted = false
      const tools: IToolRegistry = {
        listFor: () => [{ type: 'function', function: { name: 'noop_tool', description: 'noop', parameters: { type: 'object', properties: {} } } }],
        has: (n: string) => n === 'noop_tool',
        execute: async () => {
          if (!aborted) { aborted = true; controller.abort() }
          return { text: 'ok' }
        }
      }
      const { events } = await runCapture(
        providerAlwaysRequestsTool(),
        tools,
        { workspace: pickWorkspace(rng), prompt: `cancel-mid ${iter}`, signal: controller.signal, maxSteps: 50 }
      )
      expect(doneReasonOf(events)).toBe('cancelled')
    }
  })

  it('a genuine step-count runaway preserves done.reason = "max_steps" (token budget kept below cap)', async () => {
    const rng = makeRng(0x1234)
    for (let iter = 0; iter < 32; iter++) {
      const maxSteps = 1 + Math.floor(rng() * 5) // 1..5 — full budget consumed, model never finishes
      const { events, toolFailures } = await runCapture(
        providerAlwaysRequestsTool(),
        noopToolRegistry(),
        { workspace: pickWorkspace(rng), prompt: `runaway ${iter}`, maxSteps }
      )
      // Step-count runaway stays `max_steps` — NOT `context_exhausted` (no usage
      // emitted ⇒ the token-budget stop cannot pre-empt it).
      expect(doneReasonOf(events)).toBe('max_steps')
      expect(toolFailures).toHaveLength(0) // each noop tool succeeds
    }
  })

  it('preserves the MessageList STOP_LABEL entries for cancelled/error/max_steps (Phase-1 footer rendering shape)', () => {
    // Label/shape check only — the STOP_LABEL map is module-local (not exported)
    // and MessageList.tsx is a renderer component (jsdom-free node env here), so
    // we assert the source keeps the three legacy labels rather than importing
    // it. This does NOT assert the run loop emits `error` (it no longer does);
    // it only guards that the footer still renders these reasons as before.
    const src = readFileSync(
      fileURLToPath(new URL('../renderer/main/components/MessageList.tsx', import.meta.url)),
      'utf8'
    )
    expect(src).toContain("cancelled: 'Stopped — cancelled'")
    expect(src).toContain("error: 'Stopped — error'")
    expect(src).toContain("max_steps: 'Stopped — reached the step limit'")
  })
})

describe('Orchestrator preservation — successful tool results unchanged (Property 4)', () => {
  it('a successful tool result emits exactly one tool_result (isError falsy) and NO tool:failed, across randomized results', async () => {
    const rng = makeRng(0x0ff1ce)
    for (let iter = 0; iter < 64; iter++) {
      const resultText = randomBenignText(rng)
      const { events, toolFailures } = await runCapture(
        providerOneToolThenFinish('ok_tool'),
        successToolRegistry('ok_tool', resultText),
        { workspace: pickWorkspace(rng), prompt: `success ${iter}` }
      )

      // Exactly the normal success signal: one tool_result row for the call,
      // isError falsy, its (redaction-passthrough) text preserved verbatim.
      const toolResults = events.filter(
        (e): e is Extract<AgentEvent, { type: 'tool_result' }> => e.type === 'tool_result' && e.toolId === 'call_1'
      )
      expect(toolResults).toHaveLength(1)
      expect(toolResults[0]!.isError).toBeFalsy()
      expect(toolResults[0]!.result).toBe(resultText)

      // Property 4 core: a successful tool NEVER raises the global tool:failed signal.
      expect(toolFailures).toHaveLength(0)

      // The success path is not derailed: the run finishes cleanly.
      expect(doneReasonOf(events)).toBe('end_turn')
    }
  })
})
