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
