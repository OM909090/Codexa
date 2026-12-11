import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { WebSocket } from 'ws'

import type { WorkspaceId } from '@shared/types'
import {
  parseEventBody,
  serializeEventBody,
  MAX_LIVE_EVENT_PAYLOAD_BYTES,
  isLiveEventType
} from '../main/live/events'
import {
  mediaUrlsFrom,
  normalizeUrl,
  compileQueryMatchers,
  queryOverlap
} from '../main/agent/tools/builtin/WebSearchTools'
import {
  keyOpenRegExp,
  newArtifactStreamState,
  artifactStreamAdvance
} from '../main/agent/artifactStream'
import { sanitizeMemoryError } from '../main/agent/tools/builtin/MemoryTools'
import { SchedulerService, SLEEP_DRIFT_WARN_MS } from '../main/schedule/SchedulerService'
import { resolveShellInvocation } from '../main/agent/tools/builtin/ShellTools'
import {
  loadToolsDefinitionFor,
  MAX_MCP_DESC_CHARS
} from '../main/agent/tools/toolGroups'
import { sliceLinesNormalized } from '../main/agent/tools/builtin/FileTools'
import { teardownStreamWithTimeout, STREAM_TEARDOWN_TIMEOUT_MS } from '../main/provider/ProviderService'
import {
  buildToolExecutionContext,
  attachLegacyContextFields,
  extractLegacyContext,
  evaluateToolDispatchPolicy
} from '../main/agent/toolDispatchHelpers'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import {
  CallGatewayServer,
  MAX_WS_PAYLOAD_BYTES,
  normalizeRemoteIp,
  isLoopbackHost,
  parseRequestUrl
} from '../main/calls/CallGatewayServer'
import { CallOrchestrator } from '../main/calls/CallOrchestrator'
import { parsePayload } from '../main/calls/CallRepository'
import {
  isLoopbackHostname,
  validateSecureEndpoint,
  readErrorTextCapped
} from '../main/security/SafeFetch'
import {
  ChatterboxCloudPlugin,
  normalizeEndpoint,
  type CloudConfig
} from '../main/voice/plugins/ChatterboxCloudPlugin'
import {
  transcribeCloud,
  rememberTranscript,
  getCachedTranscript,
  clearTranscriptCache,
  getTranscriptCacheSize,
  MAX_TRANSCRIPT_CACHE,
  TRANSCRIPT_CACHE_TTL_MS
} from '../main/voice/stt/SpeechToText'
import {
  PythonWorkerPlugin,
  MAX_MALFORMED_STDOUT_LINES
} from '../main/voice/plugins/PythonWorkerPlugin'
import { parseBenchmarkStdout } from '../main/voice/VoiceBenchmark'
import {
  WAKE_EVENT_SENTINEL,
  parseWakeWordLine
} from '../main/voice/WakeWordEngine'
import { parseEngineProbeOutput } from '../main/voice/plugins/PluginRegistry'
import { AudioCache, retainedBufferBytes } from '../main/voice/runtime/Cache'
import { DiskClipStore } from '../main/voice/runtime/ClipStore'
import {
  CALENDAR_FETCH_TIMEOUT_MS,
  __setCalendarSafeStorageForTests,
  sealCalendarCredentials,
  loadCalendarCredentials,
  fetchTodayEvents,
  clearTodayCache
} from '../main/welcome/calendar'

// ─── Group 1: Live, Search, Stream, Scheduler, Shell, Tools, Files (BUG-111..132) ───

describe('Audit Batch 06 — Group 1 (BUG-111, 112, 114, 115, 116, 117, 121, 122, 123, 129, 130, 131, 132)', () => {
  it('BUG-111: parseEventBody rejects malformed JSON, arrays, primitives, and unknown types without throwing', () => {
    expect(isLiveEventType('PROGRESS')).toBe(true)
    expect(isLiveEventType('bogus_type')).toBe(false)
    expect(parseEventBody('PROGRESS', '{broken json')).toBeNull()
    expect(parseEventBody('PROGRESS', 'null')).toBeNull()
    expect(parseEventBody('PROGRESS', '[1,2,3]')).toBeNull()
    expect(parseEventBody('PROGRESS', '"hello"')).toBeNull()
    expect(parseEventBody('unknown_event', '{"summary":"hi"}')).toBeNull()
    const valid = parseEventBody('PROGRESS', JSON.stringify({ summary: 'Step 1 done' }))
    expect(valid).toEqual({ type: 'PROGRESS', summary: 'Step 1 done' })
  })

  it('BUG-132: serializeEventBody enforces MAX_LIVE_EVENT_PAYLOAD_BYTES cap', () => {
    const huge = 'x'.repeat(MAX_LIVE_EVENT_PAYLOAD_BYTES * 3)
    const serialized = serializeEventBody({ type: 'PROGRESS', summary: huge })
    expect(Buffer.byteLength(serialized.payload, 'utf8')).toBeLessThanOrEqual(MAX_LIVE_EVENT_PAYLOAD_BYTES)
    const parsed = parseEventBody(serialized.type, serialized.payload)
    expect(parsed).not.toBeNull()
  })

  it('BUG-112 & BUG-129: WebSearchTools mediaUrlsFrom simplifies cleanly and normalizeUrl strips tracking params case-insensitively', () => {
    expect(mediaUrlsFrom({ thumbnail_src: 'https://img.example.com/t.jpg', img_src: 'https://img.example.com/full.jpg' }))
      .toEqual({ thumbnail: 'https://img.example.com/t.jpg', image: 'https://img.example.com/full.jpg' })
    expect(mediaUrlsFrom({ thumbnail: '', img_src: 'https://img.example.com/full.jpg' }))
      .toEqual({ thumbnail: 'https://img.example.com/full.jpg', image: 'https://img.example.com/full.jpg' })
    const normalized = normalizeUrl('https://Example.COM/post?UTM_SOURCE=Twitter&FbClId=abc&keep=1&GCLID=xyz')
    expect(normalized).toBe('https://example.com/post?keep=1')
  })

  it('BUG-121: compileQueryMatchers caches compiled token regexes per query and scores overlaps', () => {
    const m1 = compileQueryMatchers('typescript vitest audit')
    const m2 = compileQueryMatchers('typescript vitest audit')
    expect(m1).toBe(m2)
    expect(m1.length).toBeGreaterThan(0)
    const score = queryOverlap('typescript vitest audit', {
      title: 'TypeScript Vitest Guide',
      url: 'https://example.com/ts',
      snippet: 'Running an audit in Vitest',
      engine: 'test'
    })
    expect(score).toBe(1)
  })

  it('BUG-114: artifactStream precompiles key regexes and streams large content incrementally', () => {
    const r1 = keyOpenRegExp('content')
    const r2 = keyOpenRegExp('content')
    expect(r1).toBe(r2)

    const state = newArtifactStreamState()
    const chunks = [
      '{"kind":"html","title":"Demo","content":"<h1>Hel',
      'lo</h1>',
      '<p>World</p>"}'
    ]
    let acc = ''
    let full = ''
    let sawOpen = false
    for (const c of chunks) {
      acc += c
      for (const step of artifactStreamAdvance(state, acc)) {
        if (step.kind === 'open') sawOpen = true
        if (step.kind === 'delta') full += step.text
      }
    }
    expect(sawOpen).toBe(true)
    expect(full).toBe('<h1>Hello</h1><p>World</p>')
  })

  it('BUG-115: sanitizeMemoryError strips local paths, SQLite internals, and stack frames', () => {
    const raw = new Error(
      'SQLITE_BUSY: database is locked at /home/user/.codexa/memory.db\n    at Database.exec (/app/src/db.ts:42:10)'
    )
    const clean = sanitizeMemoryError(raw)
    expect(clean).not.toContain('/home/user')
    expect(clean).not.toContain('SQLITE_BUSY')
    expect(clean).not.toContain('Database.exec')
    expect(clean.length).toBeGreaterThan(0)
  })

  it('BUG-116 & BUG-130: SchedulerService unrefs default interval and handles sleep-drift overdue wakes', () => {
    const fired: string[] = []
    let unrefCalled = false
    const fakeHandle = {
      unref: () => {
        unrefCalled = true
        return fakeHandle
      }
    } as unknown as ReturnType<typeof setInterval>
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValueOnce(fakeHandle)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {})

    let now = 1_000_000
    const store = {
      load: () => [],
      save: () => {}
    }
    const sched = new SchedulerService({
      store,
      now: () => now,
      fire: (w) => {
        fired.push(w.id)
      }
    })
    sched.start()

    const wake = sched.create({
      workspace: 'personal' as WorkspaceId,
      prompt: 'remind me',
      delayMs: 5_000
    })
    expect(unrefCalled).toBe(true)
    // Simulate system sleep longer than SLEEP_DRIFT_WARN_MS.
    now += 5_000 + SLEEP_DRIFT_WARN_MS + 10_000
    sched.tick()
    expect(fired).toEqual([wake.id])

    sched.dispose()
    setIntervalSpy.mockRestore()
    clearIntervalSpy.mockRestore()
  })

  it('BUG-117: TaskSupervisor uses async fs.mkdir instead of sync mkdirSync', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/live/TaskSupervisor.ts'), 'utf8')
    expect(src).not.toContain('mkdirSync')
    expect(src).toContain("from 'node:fs/promises'")
    expect(src).toContain('mkdir(dir, { recursive: true })')
  })

  it('BUG-122: resolveShellInvocation honors ComSpec and UTF-8 codepage on win32', () => {
    const cmdRes = resolveShellInvocation('echo hi', 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' })
    expect(cmdRes.shell).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(cmdRes.args).toContain('/c')
    expect(cmdRes.args.join(' ')).toContain('chcp 65001')

    const psRes = resolveShellInvocation('echo hi', 'win32', { ComSpec: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' })
    expect(psRes.shell).toContain('pwsh.exe')
    expect(psRes.args.join(' ')).toContain('UTF8')

    const unixRes = resolveShellInvocation('echo hi', 'linux', {})
    expect(unixRes.shell).toBe('/bin/sh')
  })

  it('BUG-123: loadToolsDefinitionFor caps MCP server selector menu length', () => {
    const manySelectors = Array.from({ length: 60 }, (_, i) => `mcp:server_${i}_very_long_name:domain-${i}`)
    const def = loadToolsDefinitionFor(['browser'], manySelectors)
    expect(def.function.description.length).toBeLessThanOrEqual(MAX_MCP_DESC_CHARS + 1200)
    expect(def.function.description).toContain('more')
  })

  it('BUG-131: sliceLinesNormalized handles CRLF, CR, and LF consistently', () => {
    const crlf = 'line1\r\nline2\r\nline3\r\nline4'
    const lf = 'line1\nline2\nline3\nline4'
    expect(sliceLinesNormalized(crlf, 2, 2)).toBe(sliceLinesNormalized(lf, 2, 2))
    expect(sliceLinesNormalized('a\rb\rc', 2, 1)).toBe('[lines 2–2 of 3]\nb')
  })
})

// ─── Group 2: Provider, Chat, Orchestrator, ToolRegistry (BUG-113, 118, 119, 120, 126, 127, 128, 133) ───

describe('Audit Batch 06 — Group 2 (BUG-113, 118, 119, 120, 126, 127, 128, 133)', () => {
  it('BUG-120: teardownStreamWithTimeout resolves promptly even when stream cancel hangs', async () => {
    expect(STREAM_TEARDOWN_TIMEOUT_MS).toBeGreaterThan(0)
    const hungStream = {
      cancel: () => new Promise<void>(() => { /* intentionally never resolves */ })
    }
    const t0 = Date.now()
    await teardownStreamWithTimeout(hungStream, 40)
    expect(Date.now() - t0).toBeLessThan(400)
  })

  it('BUG-113 & BUG-133: ProviderService removes non-null target assertion and uses unified flushEarlyBuffer', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/provider/ProviderService.ts'), 'utf8')
    expect(src).not.toContain('targets[cursor++]!')
    expect(src).toContain('flushEarlyBuffer')
  })

  it('BUG-118: ToolRegistry passes ToolExecutionContext and refuses ambiguous MCP name resolution', async () => {
    const reg = new ToolRegistry()
    let seenCtx: unknown = null
    reg.register({
      name: 'mcp__srv_a__search',
      description: 'a',
      inputSchema: { type: 'object', properties: {} },
      workspaces: 'all',
      destructive: false,
      run: async (_input, _signal, ctx) => {
        seenCtx = ctx
        return { text: 'a' }
      }
    })
    reg.register({
      name: 'mcp__srv__a_search',
      description: 'b',
      inputSchema: { type: 'object', properties: {} },
      workspaces: 'all',
      destructive: false,
      run: async () => ({ text: 'b' })
    })
    // Ambiguous mangled name mcp_srv_a_search matches both -> returns undefined instead of guessing
    expect(reg.resolve('mcp_srv_a_search')).toBeUndefined()

    const ctx = buildToolExecutionContext({
      memoryKey: 'personal#c1',
      workspace: 'personal' as WorkspaceId,
      taskId: 't1',
      toolId: 'call-1',
      seeMcpTools: true
    })
    const res = await reg.execute('mcp__srv_a__search', {}, new AbortController().signal, ctx)
    expect(res.text).toBe('a')
    expect(seenCtx).toEqual(ctx)
  })

  it('BUG-127 & BUG-128: toolDispatchHelpers builds typed context, legacy bridge, and policy checks cleanly', () => {
    const ctx = buildToolExecutionContext({
      memoryKey: 'personal#chat-1',
      workspace: 'personal' as WorkspaceId,
      taskId: 'task-9',
      toolId: 'tool-1',
      seeMcpTools: true,
      step: 3
    })
    const bridged = attachLegacyContextFields({ query: 'hello' }, ctx)
    expect(bridged.query).toBe('hello')
    expect(bridged.__scope).toBe('personal#chat-1')
    expect(extractLegacyContext(bridged)).toMatchObject({
      scope: 'personal#chat-1',
      workspace: 'personal',
      taskId: 'task-9'
    })

    const blocked = evaluateToolDispatchPolicy({
      taskId: 'task-9',
      toolName: 'bash',
      modelInput: {},
      rawInput: {},
      parseErrorKey: '__parse_error',
      toolAllowed: () => false,
      registry: { has: () => true },
      unknownToolHelp: (n) => `Unknown ${n}`
    })
    expect(blocked?.isError).toBe(true)
  })

  it('BUG-119 & BUG-126: ChatService uses unified taskStates state machine and concise comments', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/chat/ChatService.ts'), 'utf8')
    expect(src).toContain('taskStates')
    expect(src).toContain('emitTerminalDoneOnce')
    expect(src).not.toContain('THE BUG THIS FIXES')
  })
})

// ─── Group 3: CallGatewayServer, CallOrchestrator, CallRepository (BUG-135, 136, 140..143, 145, 153..157) ───

describe('Audit Batch 06 — Group 3 (BUG-135, 136, 140-143, 145, 153-157)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function makeTempDir(): string {
    const d = mkdtempSync(join(tmpdir(), 'codexa-b06-gw-'))
    dirs.push(d)
    return d
  }

  function makeGateway(dir: string, overrides: Record<string, unknown> = {}): CallGatewayServer {
    const opts = {
      host: '127.0.0.1',
      port: 0,
      repo: {
        listCalls: () => [],
        getCall: () => null,
        getTranscript: () => [],
        getDevice: () => null,
        upsertDevice: () => {}
      },
      orchestrator: {
        onStateChange: () => () => {}
      },
      sessions: {
        list: () => [],
        get: () => undefined
      },
      ...overrides
    } as never
    return new CallGatewayServer(opts, { deviceStorePath: join(dir, 'devices.json'), heartbeatMs: 0 })
  }

  it('BUG-135: refuses plaintext non-loopback bind without TLS or explicit allowInsecureLan, enforces WS maxPayload and Origin check', async () => {
    expect(MAX_WS_PAYLOAD_BYTES).toBe(256 * 1024)
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('0.0.0.0')).toBe(false)

    const dir = makeTempDir()
    const badGw = makeGateway(dir, { host: '0.0.0.0' })
    await expect(badGw.start()).rejects.toThrow(/Refusing plaintext/)

    // Valid loopback gateway rejects unexpected Origin header on WS upgrade with 403
    const gw = makeGateway(dir, { host: '127.0.0.1' })
    const { port } = await gw.start()
    try {
      const statusCode = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream`, {
          headers: { origin: 'https://evil.attacker.example' }
        })
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
        ws.on('open', () => {
          ws.close()
          resolve(101)
        })
        ws.on('error', (err) => {
          if (!String(err.message).includes('403')) reject(err)
        })
      })
      expect(statusCode).toBe(403)
    } finally {
      await gw.stop()
    }
  })

  it('BUG-136: failed start() on EADDRINUSE cleans up state so subsequent start() does not falsely report running', async () => {
    const dir = makeTempDir()
    const blocker = http.createServer()
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r))
    const addr = blocker.address() as { port: number }
    try {
      const gw = makeGateway(dir, { host: '127.0.0.1', port: addr.port })
      await expect(gw.start()).rejects.toThrow()
      // Second start must NOT falsely resolve as already running!
      await expect(gw.start()).rejects.toThrow()
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()))
    }
  })

  it('BUG-140, BUG-143, BUG-157: parseRequestUrl ignores Host header, normalizeRemoteIp canonicalizes loopback/IPv4-mapped IPv6, tokens use v2 salted HMAC', async () => {
    expect(parseRequestUrl('/v1/calls?limit=5').pathname).toBe('/v1/calls')
    expect(parseRequestUrl('http://[::1]:bad').pathname).toBe('/')
    expect(normalizeRemoteIp('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeRemoteIp('::1')).toBe('127.0.0.1')
    expect(normalizeRemoteIp('::ffff:10.0.0.5')).toBe('10.0.0.5')

    const dir = makeTempDir()
    const gw = makeGateway(dir, { host: '127.0.0.1' })
    const { port } = await gw.start()
    try {
      const pair = gw.createPairingCode('Pixel')
      const res = await fetch(`http://127.0.0.1:${port}/v1/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pair.code, name: 'Pixel' })
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { deviceId: string; token: string }
      expect(data.token).toMatch(/^[A-Za-z0-9_-]{40,}$/)
      const stored = JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8')) as Array<{ token: string }>
      expect(stored[0]?.token.startsWith('v2:')).toBe(true)
    } finally {
      await gw.stop()
    }
  })

  it('BUG-156: CallRepository.parsePayload rejects arrays and primitives', () => {
    expect(parsePayload('{"ok":true}')).toEqual({ ok: true })
    expect(parsePayload('[1,2,3]')).toEqual({})
    expect(parsePayload('"primitive"')).toEqual({})
    expect(parsePayload('{bad')).toEqual({})
  })

  it('BUG-141, 142, 145, 153, 154, 155: CallGatewayServer and CallOrchestrator safety invariants hold', () => {
    const gwSrc = readFileSync(join(process.cwd(), 'src/main/calls/CallGatewayServer.ts'), 'utf8')
    expect(gwSrc).not.toContain('this.http!')
    expect(gwSrc).not.toContain('this.replayBuffer[0]!')
    expect(gwSrc).toContain('res.headersSent')
    expect(gwSrc).toContain('fsyncSync')
    expect(gwSrc).toContain('stopPumpIfIdle')

    const orchSrc = readFileSync(join(process.cwd(), 'src/main/calls/CallOrchestrator.ts'), 'utf8')
    expect(orchSrc).toContain('this.recentCalls.delete(')
    expect(CallOrchestrator).toBeDefined()
  })
})

// ─── Group 4: Voice Plugins, STT, Benchmark, WakeWord, Registry, Cache (BUG-137, 138, 146..152, 158, 159) ───

describe('Audit Batch 06 — Group 4 (BUG-137, 138, 146-152, 158, 159)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    clearTranscriptCache()
  })

  it('BUG-137 & BUG-138: validateSecureEndpoint rejects plaintext http:// for remote hosts while allowing https:// and loopback', async () => {
    expect(isLoopbackHostname('127.0.0.1')).toBe(true)
    expect(isLoopbackHostname('localhost')).toBe(true)
    expect(isLoopbackHostname('::1')).toBe(true)
    expect(isLoopbackHostname('192.168.1.5')).toBe(false)

    expect(validateSecureEndpoint('http://remote.example.com')).toBeNull()
    expect(validateSecureEndpoint('http://10.0.0.5:8000')).toBeNull()
    expect(validateSecureEndpoint('http://169.254.169.254')).toBeNull()
    expect(validateSecureEndpoint('https://127.0.0.1:6379')).toBeNull() // Redis internal port blocked
    expect(validateSecureEndpoint('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080')
    expect(validateSecureEndpoint('https://my-gpu.trycloudflare.com/')).toBe('https://my-gpu.trycloudflare.com')
    expect(normalizeEndpoint('http://remote.example.com')).toBe('')

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    expect(await transcribeCloud('UklGRg==', { endpoint: 'http://remote.example.com', token: 'tok' })).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('BUG-138: readErrorTextCapped caps huge HTTP error bodies without reading unbounded stream', async () => {
    let chunksRead = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        chunksRead += 1
        ctrl.enqueue(new Uint8Array(1024).fill(65))
      }
    })
    const res = new Response(stream, { status: 500 })
    const text = await readErrorTextCapped(res, 2048)
    expect(text).toBe('')
    expect(chunksRead).toBeLessThanOrEqual(4)
  })

  it('BUG-148 & BUG-158: ChatterboxCloudPlugin cancels unread /health body and removes abort listener in finally', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('ok'))
      },
      cancel() {
        cancelled = true
      }
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(stream, { status: 200 }))
    const cfg: CloudConfig = {
      endpoint: 'https://gpu.example.com',
      token: 'secret',
      model: 'base',
      voice: 'default',
      exaggeration: 0.5,
      cfgWeight: 0.5,
      language: 'en'
    }
    const plugin = new ChatterboxCloudPlugin(() => cfg)
    expect(await plugin.initialize()).toBe(true)
    expect(cancelled).toBe(true)
    fetchSpy.mockRestore()

    // Verify abort listener is removed after generate() finishes
    const ac = new AbortController()
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener')
    const synthSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('err', { status: 500 }))
    await plugin.generate('hello', { voice: 'default', speed: 1, noise: 0.6, emotion: 'neutral', prosody: { speed: 1, pitch: 1, volume: 1 } } as never, ac.signal)
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function))
    synthSpy.mockRestore()
  })

  it('BUG-146 & BUG-147: transcriptCache enforces strict LRU cap and TTL expiration, and SpeechToText binds all catches', () => {
    clearTranscriptCache()
    const base = 1_000_000
    for (let i = 0; i < MAX_TRANSCRIPT_CACHE + 4; i++) {
      rememberTranscript(`k${i}`, `text-${i}`, base + i)
    }
    expect(getTranscriptCacheSize()).toBe(MAX_TRANSCRIPT_CACHE)
    expect(getCachedTranscript('k0', base + 100)).toBeUndefined()
    expect(getCachedTranscript(`k${MAX_TRANSCRIPT_CACHE + 3}`, base + 100)).toBe(`text-${MAX_TRANSCRIPT_CACHE + 3}`)
    // After TTL expires, entry is evicted
    expect(
      getCachedTranscript(`k${MAX_TRANSCRIPT_CACHE + 3}`, base + MAX_TRANSCRIPT_CACHE + 3 + TRANSCRIPT_CACHE_TTL_MS + 1)
    ).toBeUndefined()

    const sttSrc = readFileSync(join(process.cwd(), 'src/main/voice/stt/SpeechToText.ts'), 'utf8')
    expect(sttSrc).not.toMatch(/\}\s*catch\s*\{/)
  })

  it('BUG-149: PythonWorkerPlugin logs malformed stdout and fails fast on stream desync', () => {
    class TestWorker extends PythonWorkerPlugin {
      readonly id = 'test-tts'
      readonly label = 'Test'
      protected workerScript(): string { return '' }
      protected buildRequest(): Record<string, unknown> { return {} }
      listVoices() { return [] }
      defaultVoice() { return 'default' }
      feed(line: string, ready: (ok: boolean) => void) {
        this.onLine(line, ready)
      }
    }
    const worker = new TestWorker()
    const ready = vi.fn()
    for (let i = 0; i < MAX_MALFORMED_STDOUT_LINES; i++) {
      worker.feed(`not-json-${i}`, ready)
    }
    expect(ready).toHaveBeenCalledWith(false)
  })

  it('BUG-150: parseBenchmarkStdout ignores noisy stdout lines and validates schema', () => {
    const noisy = [
      'UserWarning: deprecated torch op',
      '[1, 2, 3]',
      '{"ok":true,"audioSeconds":2.5,"cpuSeconds":0.4,"wallSeconds":0.5}'
    ].join('\n')
    expect(parseBenchmarkStdout(noisy)).toMatchObject({ ok: true, audioSeconds: 2.5 })

    const badSchema = '{"ok":true,"audioSeconds":"NaN"}'
    expect(parseBenchmarkStdout(badSchema)).toMatchObject({ ok: false })

    const garbage = 'Traceback (most recent call last)\nRuntimeError: boom'
    expect(parseBenchmarkStdout(garbage, 'stderr msg')).toMatchObject({ ok: false })
  })

  it('BUG-151: parseWakeWordLine handles sentinel frames, backwards-compat JSON, and rejects noisy non-JSON', () => {
    expect(parseWakeWordLine(`${WAKE_EVENT_SENTINEL}{"event":"wake","score":0.87}`)).toEqual({
      event: 'wake',
      score: 0.87
    })
    expect(parseWakeWordLine('{"event":"utterance","wav":"/tmp/u.wav"}')).toEqual({
      event: 'utterance',
      wav: '/tmp/u.wav'
    })
    expect(parseWakeWordLine('ALSA lib pcm.c: warning')).toBeNull()
    expect(parseWakeWordLine(`${WAKE_EVENT_SENTINEL}[1,2,3]`)).toBeNull()
    expect(parseWakeWordLine(`${WAKE_EVENT_SENTINEL}{broken`)).toBeNull()
  })

  it('BUG-152: parseEngineProbeOutput tolerates Python deprecation warnings before JSON stdout', () => {
    const stdout = [
      '/venv/lib/python3.11/site-packages/pkg.py:10: DeprecationWarning: old api',
      '{"engines":{"kokoro":true,"kittentts":false,"piper":true},"kokoroLangs":{"en":true,"hi":true}}'
    ].join('\n')
    expect(parseEngineProbeOutput(stdout)).toEqual({
      engines: { kokoro: true, kittentts: false, piper: true },
      kokoroLangs: { en: true, hi: true }
    })
    expect(parseEngineProbeOutput('no json here')).toBeNull()
  })

  it('BUG-159: AudioCache tracks retained large slab overhead and DiskClipStore cleans 0-byte corrupt clips & orphaned temps', async () => {
    const hugeSlab = Buffer.allocUnsafeSlow(32_768)
    const slice = hugeSlab.subarray(0, 64)
    expect(retainedBufferBytes(slice)).toBe(32_768)

    const cache = new AudioCache(10, 1024)
    cache.set('sliced', slice)
    expect(cache.get('sliced')).toBeUndefined() // rejected because backing slab exceeds maxBytes
    expect(cache.getStats().bytes).toBe(0)

    const dir = mkdtempSync(join(tmpdir(), 'codexa-b06-clip-'))
    try {
      writeFileSync(join(dir, 'corrupt.wav'), Buffer.alloc(0))
      writeFileSync(join(dir, 'orphan.wav.123.tmp'), Buffer.from('partial'))
      const store = new DiskClipStore(dir)
      await store.write('k1', Buffer.from('RIFFvalidwavdata'))
      expect(existsSync(join(dir, 'corrupt.wav'))).toBe(false)
      expect(existsSync(join(dir, 'orphan.wav.123.tmp'))).toBe(false)
      const got = await store.read('k1')
      expect(got?.toString('utf8')).toBe('RIFFvalidwavdata')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ─── Group 5: Welcome Calendar (BUG-139, 144, 160) ───

describe('Audit Batch 06 — Group 5 (BUG-139, 144, 160)', () => {
  const dirs: string[] = []
  const mockSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`SEALED:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (enc: Buffer) => {
      const s = enc.toString('utf8')
      if (!s.startsWith('SEALED:')) throw new Error('corrupt')
      return Buffer.from(s.slice('SEALED:'.length), 'base64').toString('utf8')
    }
  }

  beforeEach(() => {
    clearTodayCache()
    __setCalendarSafeStorageForTests(mockSafeStorage)
  })

  afterEach(() => {
    __setCalendarSafeStorageForTests(undefined)
    vi.restoreAllMocks()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('BUG-160: seals OAuth credentials via safeStorage without writing plaintext secrets to disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codexa-b06-cal-'))
    dirs.push(dir)
    const sealedPath = join(dir, 'calendar.sealed.json')
    await sealCalendarCredentials(
      { client_id: 'cid', client_secret: 'super-secret-value', refresh_token: 'refresh-tok-xyz' },
      sealedPath
    )
    const onDisk = readFileSync(sealedPath, 'utf8')
    expect(onDisk).not.toContain('super-secret-value')
    expect(onDisk).not.toContain('refresh-tok-xyz')

    const loaded = await loadCalendarCredentials({ sealedCredPath: sealedPath })
    expect(loaded).toEqual({
      client_id: 'cid',
      client_secret: 'super-secret-value',
      refresh_token: 'refresh-tok-xyz'
    })
  })

  it('BUG-139 & BUG-144: passes AbortSignal timeout to both fetches and returns synced:false on Calendar HTTP or network error', async () => {
    expect(CALENDAR_FETCH_TIMEOUT_MS).toBe(10_000)
    const dir = mkdtempSync(join(tmpdir(), 'codexa-b06-cal2-'))
    dirs.push(dir)
    const sealedPath = join(dir, 'calendar.sealed.json')
    await sealCalendarCredentials(
      { client_id: 'cid', client_secret: 'csec', refresh_token: 'rtok' },
      sealedPath
    )

    // Case 1: Calendar API returns HTTP 403 -> synced must be false, both calls carry AbortSignal
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'at-1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))

    const res403 = await fetchTodayEvents({ sealedCredPath: sealedPath })
    expect(res403?.synced).toBe(false)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect((fetchSpy.mock.calls[0]?.[1] as RequestInit)?.signal).toBeInstanceOf(AbortSignal)
    expect((fetchSpy.mock.calls[1]?.[1] as RequestInit)?.signal).toBeInstanceOf(AbortSignal)
    fetchSpy.mockRestore()

    // Case 2: Calendar API throws network error -> synced must be false
    const errSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'at-2' }), { status: 200 }))
      .mockRejectedValueOnce(new Error('ECONNRESET'))

    const resErr = await fetchTodayEvents({ sealedCredPath: sealedPath })
    expect(resErr?.synced).toBe(false)
    errSpy.mockRestore()
  })
})
