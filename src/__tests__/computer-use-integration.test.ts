/**
 * Computer-use INTEGRATION-CONTRACT regression tests (Cua Driver engine).
 *
 * Native desktop control is delegated to the EXTERNAL Cua Driver MCP server
 * (trycua/cua — `cua-driver mcp`), which drives apps in the background via
 * AT-SPI + XTEST without stealing focus. Cua Driver is a native binary the app
 * cannot bundle, so ComputerUseEngine:
 *   • detects the installed `cua-driver` binary and returns a clear install
 *     message when it is absent (rather than a cryptic connect failure);
 *   • launches it through a `node` LAUNCHER SHIM — `node` is the only launcher
 *     Codexa's McpCommandValidator permits, so the shim (app-authored) reaches
 *     the binary WITHOUT weakening that gate;
 *   • enables the AT-SPI bus BEFORE spawning, and runs in `standard` permission
 *     mode via CUA_DRIVER_PERMISSION_MODE.
 *
 * These tests lock the in-repo contract this repo owns — public tool names +
 * backward compatibility, the workspace SAFETY gate, the settings gate, the
 * launch contract, a11y ordering, single-flight/idempotent start, honest
 * failure, and shutdown. node:fs and node:child_process are mocked so the
 * a11y-enable step and shim write never touch the host.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { IConfigService, IMcpService, McpServerStatus } from '../main/contracts'
import type { Settings } from '@shared/settings'

// Hoisted so the (hoisted) vi.mock factories can reference it. Tracks whether the
// cua-driver binary is "installed", the ORDER of a11y execFile calls vs connect,
// and the shim writes.
const hoisted = vi.hoisted(() => ({
  binaryInstalled: true,
  timeline: [] as string[],
  writes: [] as string[]
}))

vi.mock('node:child_process', () => ({
  execFile: (cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
    hoisted.timeline.push(`exec:${cmd}`)
    cb(null)
  }
}))

vi.mock('node:fs', () => ({
  // A binary candidate ends in `/cua-driver`; the shim ends in `.cjs`, so this
  // only reports the binary present (never the shim path) — and only when the
  // test says it's installed.
  existsSync: (p: string) => hoisted.binaryInstalled && String(p).endsWith('cua-driver'),
  mkdirSync: () => undefined,
  writeFileSync: (p: string) => {
    hoisted.writes.push(String(p))
  }
}))

// Imported AFTER the mocks are registered.
import {
  ComputerUseEngine,
  COMPUTER_USE_MCP_ID,
  COMPUTER_USE_MCP_WORKSPACES,
  CUA_DRIVER_INSTALL_HINT
} from '../main/system/ComputerUseEngine'
import { createComputerUseTools } from '../main/agent/tools/builtin/ComputerUseTools'

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeConfig(computerUse: { enabled: boolean; enableShell: boolean }): IConfigService {
  return { get: () => ({ computerUse }) as unknown as Settings } as unknown as IConfigService
}

interface McpDouble {
  mcp: IMcpService
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  setStatus: (s: McpServerStatus | undefined) => void
}

function makeMcp(): McpDouble {
  let status: McpServerStatus | undefined
  const setConnected = (v: boolean): void => {
    status = v ? { status: 'connected', toolCount: 15 } : { status: 'disconnected', toolCount: 0 }
  }
  const connect = vi.fn(async () => {
    hoisted.timeline.push('connect')
    if (status === undefined || status.status !== 'connected') setConnected(true)
  })
  const disconnect = vi.fn(async () => {
    setConnected(false)
  })
  const mcp = {
    connect,
    disconnect,
    serverStatus: (id: string) => (id === COMPUTER_USE_MCP_ID ? status : undefined)
  } as unknown as IMcpService
  return { mcp, connect, disconnect, setStatus: (s) => { status = s } }
}

beforeEach(() => {
  hoisted.binaryInstalled = true
  hoisted.timeline.length = 0
  hoisted.writes.length = 0
})

// ── Public tool-name / back-compat surface ───────────────────────────────────

describe('computer-use public tool surface (backward compatibility)', () => {
  it('exposes EXACTLY the three lifecycle tool names, unchanged', () => {
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), makeMcp().mcp)
    const names = createComputerUseTools(engine).map((t) => t.name)
    // Public contract, referenced by the skill, system prompt, and tool-group
    // routing — a migration must NOT rename them.
    expect(names).toEqual(['computer_use_start', 'computer_use_stop', 'computer_use_status'])
  })

  it('uses the MCP namespace id `cua-driver` (→ mcp__cua-driver__* tools)', () => {
    expect(COMPUTER_USE_MCP_ID).toBe('cua-driver')
  })

  it('marks lifecycle tools non-destructive; status is read-only/parallel-safe', () => {
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), makeMcp().mcp)
    const tools = createComputerUseTools(engine)
    expect(tools).toHaveLength(3)
    expect(tools.map((t) => t.destructive)).toEqual([false, false, false])
    expect(tools.find((t) => t.name === 'computer_use_status')?.parallelSafe).toBe(true)
    for (const t of tools) expect(t.inputSchema).toEqual({ type: 'object', properties: {} })
  })
})

// ── Workspace safety gate ─────────────────────────────────────────────────────

describe('computer-use workspace safety gate', () => {
  it('NEVER offers computer control to whatsapp', () => {
    expect(COMPUTER_USE_MCP_WORKSPACES).not.toContain('whatsapp')
  })
  it('offers it to exactly the owner surfaces (assistant, code, telegram)', () => {
    expect([...COMPUTER_USE_MCP_WORKSPACES].sort()).toEqual(['assistant', 'code', 'telegram'])
  })
  it('scopes every lifecycle tool to those same workspaces', () => {
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), makeMcp().mcp)
    for (const t of createComputerUseTools(engine)) {
      expect(t.workspaces).toEqual(['assistant', 'code', 'telegram'])
    }
  })
})

// ── Settings gate ─────────────────────────────────────────────────────────────

describe('computer-use settings gate', () => {
  it('does NOT spawn (or touch a11y) when disabled', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: false, enableShell: false }), m.mcp)
    const res = await engine.ensureStarted()
    expect(res.ok).toBe(false)
    expect(res.detail).toMatch(/disabled/i)
    expect(m.connect).not.toHaveBeenCalled()
    expect(hoisted.timeline).toEqual([])
  })
})

// ── Missing-binary detection (Cua Driver is installed out-of-band) ────────────

describe('computer-use missing-binary handling', () => {
  it('returns an actionable install message and does NOT connect when cua-driver is absent', async () => {
    hoisted.binaryInstalled = false
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    const res = await engine.ensureStarted()
    expect(res.ok).toBe(false)
    expect(res.detail).toMatch(/not found/i)
    expect(res.detail).toContain(CUA_DRIVER_INSTALL_HINT)
    expect(res.detail).toMatch(/CUA_DRIVER_BIN/) // mentions the override
    expect(m.connect).not.toHaveBeenCalled()
    // Fails BEFORE touching accessibility or writing the shim.
    expect(hoisted.timeline).toEqual([])
    expect(hoisted.writes).toEqual([])
  })
})

// ── Launch contract to the shim + binary ──────────────────────────────────────

describe('computer-use launch contract', () => {
  it('launches `node <shim> mcp` with standard permission mode and the resolved binary', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    const res = await engine.ensureStarted()

    expect(res.ok).toBe(true)
    expect(m.connect).toHaveBeenCalledTimes(1)
    const [id, name, spec] = m.connect.mock.calls[0] as [string, string, Record<string, unknown>]
    expect(id).toBe(COMPUTER_USE_MCP_ID)
    expect(name).toBe('Cua Driver')
    // `node` is the only validator-permitted launcher that can reach a native binary.
    expect(spec.command).toBe('node')
    const args = spec.args as string[]
    expect(args).toHaveLength(2)
    expect(args[0]?.endsWith('cua-driver-launch.cjs')).toBe(true) // the shim
    expect(args[1]).toBe('mcp')
    const env = spec.env as Record<string, string>
    expect(env.CUA_DRIVER_PERMISSION_MODE).toBe('standard')
    expect(env.CUA_DRIVER_BIN?.endsWith('cua-driver')).toBe(true)
    expect(spec.workspaces).toEqual(COMPUTER_USE_MCP_WORKSPACES)
    // The launcher shim was actually written to disk.
    expect(hoisted.writes.some((p) => p.endsWith('cua-driver-launch.cjs'))).toBe(true)
  })

  it('withholds the broken session lifecycle tools (the "session has ended" loop) at connect', async () => {
    // ROOT CAUSE, from the logs: on this Linux backend `start_session` returns ok,
    // then the driver ends the session within seconds and every follow-up reports
    // "this session has ended", so the model retries start_session in a loop. The
    // stateless tools need no session, so the session tools are denied at
    // registration and the model can never open one to lose.
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    await engine.ensureStarted()
    const [, , spec] = m.connect.mock.calls[0] as [string, string, Record<string, unknown>]
    const deny = spec.toolDeny as string[]
    expect(Array.isArray(deny)).toBe(true)
    for (const t of ['start_session', 'end_session', 'get_session', 'list_sessions', 'get_session_state', 'escalate_session']) {
      expect(deny, `${t} must be withheld`).toContain(t)
    }
    // The stateless driving tools must NOT be denied — they are the supported path.
    for (const keep of ['get_window_state', 'click', 'type_text', 'press_key', 'list_windows']) {
      expect(deny, `${keep} must stay available`).not.toContain(keep)
    }
  })

  it('enables the AT-SPI bus BEFORE spawning the server', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    await engine.ensureStarted()
    expect(hoisted.timeline).toEqual(['exec:gsettings', 'exec:dbus-send', 'connect'])
  })
})

// ── Start lifecycle: idempotency, single-flight, failure honesty ──────────────

describe('computer-use start lifecycle', () => {
  it('is idempotent: a second start when connected does not re-spawn', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    const first = await engine.ensureStarted()
    const second = await engine.ensureStarted()
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(second.detail).toMatch(/already running/i)
    expect(m.connect).toHaveBeenCalledTimes(1)
  })

  it('single-flights concurrent starts into one connect', async () => {
    const m = makeMcp()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    m.connect.mockImplementationOnce(async () => {
      hoisted.timeline.push('connect')
      await gate
      m.setStatus({ status: 'connected', toolCount: 15 })
    })
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    const a = engine.ensureStarted()
    const b = engine.ensureStarted()
    release()
    const [ra, rb] = await Promise.all([a, b])
    expect(ra.ok).toBe(true)
    expect(rb.ok).toBe(true)
    expect(m.connect).toHaveBeenCalledTimes(1)
  })

  it('reports an honest failure when the MCP server does not connect', async () => {
    const m = makeMcp()
    m.connect.mockImplementation(async () => {
      hoisted.timeline.push('connect')
      m.setStatus({ status: 'error', toolCount: 0, error: 'no display' })
    })
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    const res = await engine.ensureStarted()
    expect(res.ok).toBe(false)
    expect(res.detail).toMatch(/connect failed/i)
    expect(res.detail).toMatch(/no display/)
    expect(res.detail).toMatch(/doctor/) // points at `cua-driver doctor`
  })

  it('surfaces enabled/running/mcpConnected truthfully once started', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    await engine.ensureStarted()
    expect(engine.status()).toEqual({ enabled: true, running: true, mcpConnected: true })
  })
})

// ── Shutdown ──────────────────────────────────────────────────────────────────

describe('computer-use shutdown', () => {
  it('disconnects the server (unregistering its mcp__cua-driver__* tools)', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    await engine.ensureStarted()
    const res = await engine.shutdown()
    expect(res.ok).toBe(true)
    expect(m.disconnect).toHaveBeenCalledWith(COMPUTER_USE_MCP_ID)
    expect(res.detail).toMatch(/unregistered/i)
  })

  it('is safe to shut down when it was never running', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    const res = await engine.shutdown()
    expect(res.ok).toBe(true)
    expect(res.detail).toMatch(/was not running/i)
  })
})

// ── Lifecycle-tool wiring ─────────────────────────────────────────────────────

describe('computer-use lifecycle tools drive the engine', () => {
  it('computer_use_start runs the engine and maps ok→isError:false', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    const start = createComputerUseTools(engine)[0]
    if (!start) throw new Error('expected computer_use_start tool')
    const out = await start.run({}, new AbortController().signal)
    expect(out.isError).toBeFalsy()
    expect(m.connect).toHaveBeenCalledTimes(1)
  })

  it('computer_use_start surfaces the disabled gate as isError:true', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: false, enableShell: false }), m.mcp)
    const start = createComputerUseTools(engine)[0]
    if (!start) throw new Error('expected computer_use_start tool')
    const out = await start.run({}, new AbortController().signal)
    expect(out.isError).toBe(true)
    expect(m.connect).not.toHaveBeenCalled()
  })
})
