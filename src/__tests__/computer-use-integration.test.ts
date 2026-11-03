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
  writes: [] as string[],
  // Files "on disk" for the bundled-skill install: writeFileSync populates it,
  // readFileSync reads it. Keeps the install path hermetic (no real fs).
  files: new Map<string, string>()
}))

vi.mock('node:child_process', () => ({
  execFile: (
    cmd: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, stdout?: string) => void
  ) => {
    hoisted.timeline.push(`exec:${cmd}`)
    // `cua-driver --version` prints the version; the a11y steps print nothing.
    cb(null, args.includes('--version') ? 'cua-driver 0.37.0\n' : '')
  }
}))

vi.mock('node:fs', () => ({
  // A binary candidate ends in `/cua-driver`; the shim ends in `.cjs`, so this
  // only reports the binary present (never the shim path) — and only when the
  // test says it's installed.
  existsSync: (p: string) => hoisted.binaryInstalled && String(p).endsWith('cua-driver'),
  mkdirSync: () => undefined,
  readFileSync: (p: string) => {
    const v = hoisted.files.get(String(p))
    if (v === undefined) throw new Error('ENOENT')
    return v
  },
  writeFileSync: (p: string, data: string) => {
    hoisted.writes.push(String(p))
    hoisted.files.set(String(p), String(data))
  }
}))

// Imported AFTER the mocks are registered.
import {
  ComputerUseEngine,
  COMPUTER_USE_MCP_ID,
  COMPUTER_USE_MCP_WORKSPACES,
  CUA_DRIVER_INSTALL_HINT,
  versionAtLeast
} from '../main/system/ComputerUseEngine'
import {
  COMPUTER_USE_SKILL_MARKDOWN,
  COMPUTER_USE_SKILL_NAME,
  COMPUTER_USE_SKILL_SLUG,
  installComputerUseSkill
} from '../main/system/computerUseSkill'
import { createComputerUseTools } from '../main/agent/tools/builtin/ComputerUseTools'
import { toolVisibleForGroups } from '../main/agent/tools/toolGroups'
import { parseSkillDoc } from '../main/marketplace/skillDoc'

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
  hoisted.files.clear()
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
    // The 0.35+ BATCHING tools stay available: `run_steps` is declarative and
    // bounded (64 steps / 60 s), and `run_script` passes the same permission
    // checks as a direct call — the owner asked for it explicitly.
    for (const keep of ['run_steps', 'run_script', 'get_guide']) {
      expect(deny, `${keep} must stay available`).not.toContain(keep)
    }
    // Installing a driver extension is a download + self-configuration, not
    // task work — a task must not quietly add software to the owner's machine.
    expect(deny).toContain('install_extension')
    // Force-killing an app is how unsaved work disappears.
    expect(deny).toContain('kill_app')
  })

  it('enables the AT-SPI bus BEFORE spawning the server', async () => {
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    await engine.ensureStarted()
    // The version probe runs first (the tool surface depends on the release),
    // then the two a11y-enable commands, and only then the server spawn.
    expect(hoisted.timeline).toHaveLength(4)
    expect(hoisted.timeline[0]).toMatch(/^exec:.*cua-driver$/)
    expect(hoisted.timeline.slice(1)).toEqual(['exec:gsettings', 'exec:dbus-send', 'connect'])
  })

  it('names the driver version and the surface it actually has', async () => {
    // The driver's tool surface MOVES between releases (0.35 added run_steps,
    // 0.37 added get_guide and the refusal hints). The start result must tell
    // the agent which one it has, or the playbook teaches tools that do not
    // exist.
    const m = makeMcp()
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), m.mcp)
    const res = await engine.ensureStarted()
    expect(res.ok).toBe(true)
    expect(res.detail).toContain('0.37.0')
    expect(res.detail).toMatch(/run_steps/)
    expect(res.detail).toMatch(/get_guide/)
    expect(engine.driverVersion()).toBe('0.37.0')
  })

  it('does not promise batching on a driver too old to have it', async () => {
    expect(versionAtLeast('0.28.1', 0, 35)).toBe(false)
    expect(versionAtLeast('0.35.2', 0, 35)).toBe(true)
    expect(versionAtLeast('0.37.0', 0, 37)).toBe(true)
    expect(versionAtLeast('0.36.0', 0, 37)).toBe(false)
    expect(versionAtLeast('', 0, 35)).toBe(false)
    expect(versionAtLeast('not-a-version', 0, 35)).toBe(false)
  })

  it('keeps the driver REACHABLE: loading "computer" must surface its MCP tools', () => {
    // THE bug this pins: the driver exposes 36 tools, which is over the
    // domain-partition threshold, so its tools were hidden behind the
    // `mcp:cua-driver` selector. The documented flow (load the computer group
    // → computer_use_start → drive) therefore showed the agent the three
    // lifecycle tools and NOT ONE driving tool — it could start the driver and
    // then not see anything to drive it with.
    const partitioned = new Set(['cua-driver'])
    const group = new Set(['computer'])
    for (const tool of [
      'mcp__cua-driver__list_windows',
      'mcp__cua-driver__get_window_state',
      'mcp__cua-driver__click',
      'mcp__cua-driver__run_steps',
      'mcp__cua-driver__get_guide'
    ]) {
      expect(toolVisibleForGroups(tool, group, 'code', partitioned), tool).toBe(true)
    }
    // The partition's own job is untouched: blanket `mcp` must not flood.
    expect(toolVisibleForGroups('mcp__cua-driver__click', new Set(['mcp']), 'code', partitioned)).toBe(false)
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

// ── The bundled "Computer Use" playbook ───────────────────────────────────────

describe('the bundled Computer Use skill', () => {
  it('is written into the skills root so `load_skill "Computer Use"` resolves', () => {
    const res = installComputerUseSkill('/skills')
    expect(res.path).toBe(`/skills/${COMPUTER_USE_SKILL_SLUG}/SKILL.md`)
    expect(res.written).toBe(true)
    expect(hoisted.files.get(res.path)).toBe(COMPUTER_USE_SKILL_MARKDOWN)
  })

  it('is idempotent — a second install does not rewrite the file', () => {
    installComputerUseSkill('/skills')
    const again = installComputerUseSkill('/skills')
    expect(again.written).toBe(false)
  })

  it('declares the frontmatter name the model is told to load', () => {
    expect(COMPUTER_USE_SKILL_NAME).toBe('Computer Use')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/^---\n/)
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/^name: Computer Use$/m)
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/^description: .+/m)
  })

  it('fits the loader cap (a skill body is truncated past 24k chars)', () => {
    expect(COMPUTER_USE_SKILL_MARKDOWN.length).toBeLessThan(24_000)
  })
  it('names the two fields that break the call, with the driver\'s real error', () => {
    // ROOT CAUSE of the failed desktop turns in the logs: the agent called
    // get_window_state / click without the target's pid.
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('Missing required integer field: pid')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/`pid` is required/)
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/`window_id`\*{0,2} is required/)
  })

  it('teaches the NEWER driver surface (batching, guide, refusal hints)', () => {
    // 0.35+ run_steps: one call for the actions you already know.
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('run_steps')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('observe:{}')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/expect/)
    // 0.37+ get_guide + the refusal recovery fields.
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('get_guide')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('next_call')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('hint')
    // Both list_windows shapes (0.36+ `window_id=`, older `xid=`).
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('window_id=65011719')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('xid=65011719')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('pid=Some(')
  })

  it('prefers element_token over a bare element_index (and says why)', () => {
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/use `element_token`, not `element_index`/)
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/snapshot_id/)
  })

  it('carries the orientation → observe → act → verify → end loop', () => {
    for (const step of ['list_windows', 'get_window_state', 'verify_state', 'computer_use_stop']) {
      expect(COMPUTER_USE_SKILL_MARKDOWN).toContain(step)
    }
  })

  it('forbids driving the desktop from the shell (the agent really did try `import`)', () => {
    for (const bad of ['xdotool', 'wmctrl', 'scrot', 'import']) {
      expect(COMPUTER_USE_SKILL_MARKDOWN).toContain(bad)
    }
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/Never drive the desktop from the shell/)
  })

  it('keeps the no-foreground contract and the failure map', () => {
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('background_unavailable')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toContain('bring_to_front')
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/unknown is never success/i)
  })

  it('tells the model this is the owner\'s real machine', () => {
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/owner'?s REAL desktop session/i)
    expect(COMPUTER_USE_SKILL_MARKDOWN).toMatch(/Do not type credentials/i)
  })

  it('parses with the app\'s own frontmatter parser, so the index sees the right name', () => {
    // The skill is only reachable if the scanner reads `name: Computer Use`
    // out of the frontmatter — that is the key `load_skill` matches on.
    const doc = parseSkillDoc(COMPUTER_USE_SKILL_MARKDOWN)
    expect(doc.hadFrontmatter).toBe(true)
    expect(doc.name).toBe(COMPUTER_USE_SKILL_NAME)
    expect(doc.description?.length ?? 0).toBeGreaterThan(40)
    expect(doc.topics).toContain('desktop')
    expect(doc.body).toContain('# Computer Use')
  })
})

describe('the computer-use tool descriptions carry the contract', () => {
  const desc = (name: string): string => {
    const engine = new ComputerUseEngine(makeConfig({ enabled: true, enableShell: false }), makeMcp().mcp)
    const tool = createComputerUseTools(engine).find((t) => t.name === name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool.description
  }

  it('computer_use_start states the loop, the required fields and the shell ban', () => {
    const d = desc('computer_use_start')
    expect(d).toContain('list_windows')
    expect(d).toContain('get_window_state')
    expect(d).toContain('element_token')
    expect(d).toMatch(/pid is required/)
    expect(d).toContain('xdotool')
    expect(d).toContain('load_skill "Computer Use"')
    expect(d).toContain('computer_use_stop')
  })

  it('computer_use_stop says when to call it (and that it is safe when idle)', () => {
    const d = desc('computer_use_stop')
    expect(d).toMatch(/end of any machine-control task/i)
    expect(d).toMatch(/safe to call/i)
  })
})
