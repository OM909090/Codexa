/**
 * Desktop control input-safety fixes.
 *
 * 1. key(combo): the model-supplied combo is validated against a structural
 *    allowlist (known modifiers + a single named/punctuation keysym per chord),
 *    session-seizing chords (super+l lock, ctrl+alt+Fn VT-switch, ctrl+alt+Del)
 *    are rejected, and the combo reaches `xdotool key` behind a `--` separator
 *    so a leading-"-" cannot be parsed as an option (arg injection).
 * 2. type(text): control chars (except tab/newline) are stripped so an embedded
 *    ESC/etc. is not emitted as a raw keypress that fires a shortcut; `--` is
 *    present so a leading-"-" is not parsed as an option. desktop_type /
 *    desktop_key sanitize control chars at the tool boundary too.
 */
import { describe, it, expect, vi } from 'vitest'
import * as childProcess from 'node:child_process'
import { DesktopController } from '../main/system/DesktopController'
import { createDesktopTools } from '../main/agent/tools/builtin/DesktopTools'
import type { IDesktopController } from '../main/contracts'

// `execFile` is a NAMED import inside DesktopController. Under ESM a module
// namespace export can't be reconfigured, so `vi.spyOn(childProcess,'execFile')`
// throws "Module namespace is not configurable". Replace the module with a mock
// whose `execFile` is a vi.fn() that each test drives via vi.mocked(...).
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFile: vi.fn() }
})

const SIGNAL = new AbortController().signal

/**
 * Capture the argv `execFile` is invoked with (and succeed) so we can assert on
 * exactly what would reach xdotool without driving a real display.
 */
function captureExecFile(): { calls: Array<{ cmd: string; args: string[] }> } {
  const calls: Array<{ cmd: string; args: string[] }> = []
  vi.mocked(childProcess.execFile).mockImplementation(
    // @ts-expect-error — matching the (cmd, args, opts, cb) overload used by the controller
    (cmd: string, args: string[], _opts: unknown, cb: (e: unknown, out: string, err: string) => void) => {
      calls.push({ cmd, args })
      cb(null, '', '')
      return {} as unknown
    }
  )
  return { calls }
}

describe('DesktopController.key — combo allowlist + arg-injection guard', () => {
  it('accepts a safe chord and passes it behind a "--" separator', async () => {
    const { calls } = captureExecFile()
    const c = new DesktopController()
    await c.key('ctrl+s')
    const keyCall = calls.find((k) => k.args[0] === 'key')!
    expect(keyCall).toBeDefined()
    expect(keyCall.args).toContain('--')
    // The combo comes AFTER the "--" separator.
    const sep = keyCall.args.indexOf('--')
    expect(keyCall.args[sep + 1]).toBe('ctrl+s')
    vi.restoreAllMocks()
  })

  it('accepts a bare named keysym and a punctuation keysym', async () => {
    const { calls } = captureExecFile()
    const c = new DesktopController()
    await c.key('Return')
    await c.key('shift+/')
    const combos = calls.filter((k) => k.args[0] === 'key').map((k) => k.args[k.args.indexOf('--') + 1])
    expect(combos).toEqual(['Return', 'shift+/'])
    vi.restoreAllMocks()
  })

  it('rejects super+l (screen lock)', async () => {
    const { calls } = captureExecFile()
    const c = new DesktopController()
    await expect(c.key('super+l')).rejects.toThrow(/lock/i)
    expect(calls.filter((k) => k.args[0] === 'key')).toHaveLength(0)
    vi.restoreAllMocks()
  })

  it('rejects ctrl+alt+F2 (VT switch) and ctrl+alt+Delete', async () => {
    captureExecFile()
    const c = new DesktopController()
    await expect(c.key('ctrl+alt+F2')).rejects.toThrow(/terminal/i)
    await expect(c.key('ctrl+alt+Delete')).rejects.toThrow(/terminate/i)
    vi.restoreAllMocks()
  })

  it('rejects an arg-injection attempt (unknown modifier / shell metachars)', async () => {
    captureExecFile()
    const c = new DesktopController()
    await expect(c.key('--badflag')).rejects.toThrow()
    await expect(c.key('ctrl+s; rm -rf /')).rejects.toThrow()
    await expect(c.key('$(reboot)')).rejects.toThrow()
    await expect(c.key('')).rejects.toThrow()
    vi.restoreAllMocks()
  })

  it('rejects an over-long combo', async () => {
    captureExecFile()
    const c = new DesktopController()
    await expect(c.key('ctrl+' + 'a'.repeat(200))).rejects.toThrow(/too long/i)
    vi.restoreAllMocks()
  })
})

describe('DesktopController.type — control-char strip + arg-injection guard', () => {
  it('strips control chars but keeps tab/newline, behind a "--" separator', async () => {
    const { calls } = captureExecFile()
    const c = new DesktopController()
    await c.type('hi\x1b[2J\tthere\n')
    const typeCall = calls.find((k) => k.args[0] === 'type')!
    expect(typeCall.args).toContain('--')
    const sep = typeCall.args.indexOf('--')
    // ESC and the C0 chars are gone; tab + newline survive.
    expect(typeCall.args[sep + 1]).toBe('hi[2J\tthere\n')
    vi.restoreAllMocks()
  })

  it('a leading "-" is passed as data (behind "--"), never as an xdotool option', async () => {
    const { calls } = captureExecFile()
    const c = new DesktopController()
    await c.type('--foo')
    const typeCall = calls.find((k) => k.args[0] === 'type')!
    const sep = typeCall.args.indexOf('--')
    expect(sep).toBeGreaterThanOrEqual(0)
    expect(typeCall.args[sep + 1]).toBe('--foo')
    vi.restoreAllMocks()
  })

  it('a control-char-only string types nothing', async () => {
    const { calls } = captureExecFile()
    const c = new DesktopController()
    await c.type('\x00\x1b\x07')
    expect(calls.filter((k) => k.args[0] === 'type')).toHaveLength(0)
    vi.restoreAllMocks()
  })
})

/** A recording controller so the tool-boundary sanitization can be asserted. */
function recordingDesktop(): IDesktopController & { typed: string[]; keys: string[] } {
  const typed: string[] = []
  const keys: string[] = []
  return {
    typed,
    keys,
    async screenshot() {
      return { dataUrl: 'data:image/png;base64,x', width: 10, height: 10 }
    },
    async click() {},
    async move() {},
    async drag() {},
    async mouseDown() {},
    async mouseUp() {},
    async cursorPosition() {
      return { x: 0, y: 0 }
    },
    async type(t) {
      typed.push(t)
    },
    async key(k) {
      keys.push(k)
    },
    async scroll() {},
    async wait() {},
    async listWindows() {
      return ''
    },
    async focusWindow() {
      return true
    },
    async activeWindow() {
      return ''
    },
    elementSourceAvailable() {
      return false
    },
    async elementTree() {
      return { available: false, elements: [], detail: 'test' }
    }
  }
}

describe('desktop_type / desktop_key — tool-boundary sanitization', () => {
  const tool = (tools: ReturnType<typeof createDesktopTools>, name: string) => {
    const t = tools.find((x) => x.name === name)
    if (!t) throw new Error(`no tool ${name}`)
    return t
  }

  it('desktop_type strips control chars before reaching the controller', async () => {
    const desktop = recordingDesktop()
    const tools = createDesktopTools(desktop)
    const res = await tool(tools, 'desktop_type').run({ text: 'a\x1bb\x07c' }, SIGNAL)
    expect(res.isError).toBeUndefined()
    expect(desktop.typed).toEqual(['abc'])
  })

  it('desktop_type rejects a control-char-only string with a clear error', async () => {
    const desktop = recordingDesktop()
    const tools = createDesktopTools(desktop)
    const res = await tool(tools, 'desktop_type').run({ text: '\x1b\x07' }, SIGNAL)
    expect(res.isError).toBe(true)
    expect(desktop.typed).toHaveLength(0)
  })

  it('desktop_key surfaces a rejected combo as a structured error (no throw)', async () => {
    // Use the REAL controller so validation runs; mock execFile so nothing real happens.
    captureExecFile()
    const controller = new DesktopController()
    const tools = createDesktopTools(controller)
    const res = await tool(tools, 'desktop_key').run({ key: 'super+l' }, SIGNAL)
    expect(res.isError).toBe(true)
    expect(res.text.toLowerCase()).toContain('lock')
    vi.restoreAllMocks()
  })

  it('desktop_key passes a safe combo through', async () => {
    const desktop = recordingDesktop()
    const tools = createDesktopTools(desktop)
    const res = await tool(tools, 'desktop_key').run({ key: 'ctrl+s' }, SIGNAL)
    expect(res.isError).toBeUndefined()
    expect(desktop.keys).toEqual(['ctrl+s'])
  })
})
