/**
 * Domain H · §2.31 / §2.32 / §2.5 · Property 21 (Bug Condition) + Property 22 (Preservation).
 *
 * Desktop pointer tools must FAIL LOUD (structured `requires_vision` error) when
 * the active model has no vision AND no element-coordinate source — never a
 * false "Clicked at (x,y)" success (bugfix.md §2.31/§2.32).
 *
 * ┌─ WHY THE BUG-CONDITION TESTS FAIL TODAY (that failure is the SUCCESS case) ─┐
 * │ `createDesktopTools(desktop)` wires `desktop_click`/`desktop_move`/          │
 * │ `desktop_drag`/`desktop_scroll` straight to the X11 `DesktopController`.     │
 * │ They call `desktop.click(...)` and return `"Clicked at (0.500, 0.500)."`     │
 * │ REGARDLESS of whether the model can actually see the screen — vision gating  │
 * │ is only a prompt note in the Orchestrator, not a hard guard at the tool.     │
 * │ So a text-only model "clicks" blind and gets a false success (defect 2.31).  │
 * │                                                                              │
 * │ These tests assert the DESIRED behavior (Property 21): a structured          │
 * │ `{ isError: true, code: 'requires_vision' }` and NO controller call. They    │
 * │ FAIL today because the tool returns the false success and DOES drive the     │
 * │ real machine. The task-9.1 fix makes them PASS. Do NOT touch product code    │
 * │ to make the RED go green before the fix step.                                │
 * └──────────────────────────────────────────────────────────────────────────────┘
 *
 * Preservation (Property 22): when the model HAS vision (`'yes'`), or an
 * element-coordinate source exists, or vision is `'unknown'`, the pointer tools
 * execute EXACTLY as today and return the same success result. This proves the
 * guard blocks ONLY the non-vision-AND-no-coordinate case. (The full
 * property-based preservation sweep is task 9.4.)
 *
 * Validates: Requirements 2.31, 2.32, 2.5
 */
import { describe, it, expect } from 'vitest'
import { createDesktopTools, type DesktopToolsDeps } from '../main/agent/tools/builtin/DesktopTools'
import { Orchestrator } from '../main/agent/Orchestrator'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { EventBus } from '../main/core/EventBus'
import { DesktopController, type DesktopA11yBridge } from '../main/system/DesktopController'
import type {
  DesktopElement,
  DesktopShot,
  IDesktopController,
  IProviderService,
  ProviderStreamEvent
} from '../main/contracts'
import type { Tool } from '../main/agent/types'
import type { AgentEvent, ToolFailure } from '@shared/types'

type Call = { method: string; args: unknown[] }

/**
 * A fake `IDesktopController` that RECORDS every call and drives nothing real.
 * `opts` lets a test simulate the non-vision element-coordinate source (§2.32):
 * `elementSource` toggles availability and `elements` is the fake enumeration.
 * The two element methods are intentionally NOT recorded in `calls` so existing
 * pointer/gating assertions on `calls` are unaffected.
 */
function recordingDesktop(opts?: {
  elementSource?: boolean
  elements?: DesktopElement[]
}): IDesktopController & { calls: Call[] } {
  const calls: Call[] = []
  const rec = (method: string, ...args: unknown[]): void => {
    calls.push({ method, args })
  }
  return {
    calls,
    async screenshot(): Promise<DesktopShot> {
      rec('screenshot')
      return { dataUrl: 'data:image/png;base64,iVBORw0KGgo=', width: 1920, height: 1080 }
    },
    async click(nx, ny, opts) {
      rec('click', nx, ny, opts)
    },
    async move(nx, ny) {
      rec('move', nx, ny)
    },
    async drag(fromNx, fromNy, toNx, toNy, opts) {
      rec('drag', fromNx, fromNy, toNx, toNy, opts)
    },
    async mouseDown(button) {
      rec('mouseDown', button)
    },
    async mouseUp(button) {
      rec('mouseUp', button)
    },
    async cursorPosition() {
      rec('cursorPosition')
      return { x: 0.1, y: 0.2 }
    },
    async type(text) {
      rec('type', text)
    },
    async key(combo) {
      rec('key', combo)
    },
    async scroll(nx, ny, amount) {
      rec('scroll', nx, ny, amount)
    },
    async wait(ms) {
      rec('wait', ms)
    },
    async listWindows() {
      rec('listWindows')
      return '• Terminal'
    },
    async focusWindow(query) {
      rec('focusWindow', query)
      return true
    },
    async activeWindow() {
      rec('activeWindow')
      return 'Terminal'
    },
    elementSourceAvailable() {
      return opts?.elementSource === true
    },
    async elementTree() {
      return opts?.elementSource === true
        ? { available: true, elements: opts?.elements ?? [] }
        : { available: false, elements: [], detail: 'fake: no bridge' }
    }
  }
}

const SIGNAL = new AbortController().signal

/** The four coordinate-driven pointer tools gated by the requires-vision guard. */
const POINTER_TOOLS = ['desktop_click', 'desktop_move', 'desktop_drag', 'desktop_scroll'] as const
type PointerTool = (typeof POINTER_TOOLS)[number]

/** A valid input for each pointer tool. */
function inputFor(name: PointerTool): Record<string, unknown> {
  switch (name) {
    case 'desktop_click':
      return { x: 0.5, y: 0.5 }
    case 'desktop_move':
      return { x: 0.4, y: 0.6 }
    case 'desktop_drag':
      return { fromX: 0.1, fromY: 0.1, toX: 0.9, toY: 0.9 }
    case 'desktop_scroll':
      return { x: 0.5, y: 0.5, amount: 3 }
  }
}

/** The success text each pointer tool returns when it actually executes today. */
function successTextFor(name: PointerTool): string {
  switch (name) {
    case 'desktop_click':
      return 'Clicked at (0.500, 0.500).'
    case 'desktop_move':
      return 'Moved.'
    case 'desktop_drag':
      return 'Dragged from (0.100, 0.100) to (0.900, 0.900).'
    case 'desktop_scroll':
      return 'Scrolled.'
  }
}

function tool(tools: Tool[], name: string): Tool {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`tool "${name}" not registered`)
  return t
}

function build(desktop: IDesktopController, deps: DesktopToolsDeps): Tool[] {
  return createDesktopTools(desktop, deps)
}

// ── Property 21 · Bug Condition — non-vision + no element source → fail loud ──
describe('desktop pointer tools require vision (Property 21 — bug condition)', () => {
  for (const name of POINTER_TOOLS) {
    it(`${name} returns a structured requires_vision error and does NOT drive the machine`, async () => {
      const desktop = recordingDesktop()
      const tools = build(desktop, { modelVision: () => 'no' })
      const result = await tool(tools, name).run(inputFor(name), SIGNAL)

      // DESIRED (fixed) behavior — Property 21. FAILS on unfixed code, which
      // returns the false success (e.g. { text: 'Clicked at (0.500, 0.500).' })
      // and DOES call the controller.
      expect(result).toMatchObject({ isError: true, code: 'requires_vision' })
      // A clear, actionable message (mentions vision / element-coordinate source).
      expect(result.text.toLowerCase()).toContain('vision')
      // Never a false success string.
      expect(result.text).not.toContain('Clicked at')
      // The controller was NEVER invoked — no blind action on the real machine.
      expect(desktop.calls).toHaveLength(0)
    })
  }

  it('gates even when an element-coordinate source getter exists but reports none available', async () => {
    const desktop = recordingDesktop()
    const tools = build(desktop, { modelVision: () => 'no', hasElementCoordinateSource: () => false })
    const result = await tool(tools, 'desktop_click').run({ x: 0.2, y: 0.3 }, SIGNAL)
    expect(result).toMatchObject({ isError: true, code: 'requires_vision' })
    expect(desktop.calls).toHaveLength(0)
  })
})

// ── Property 22 · Preservation — vision-capable / unknown / element source ────
describe('desktop pointer tools execute unchanged when capable (Property 22 — preservation)', () => {
  it('vision = "yes" → each pointer tool executes and returns the same success result as today', async () => {
    for (const name of POINTER_TOOLS) {
      const desktop = recordingDesktop()
      const tools = build(desktop, { modelVision: () => 'yes' })
      const result = await tool(tools, name).run(inputFor(name), SIGNAL)
      expect(result.isError).toBeUndefined()
      expect(result.code).toBeUndefined()
      expect(result.text).toBe(successTextFor(name))
      // The controller WAS driven exactly once (the tool acted for real).
      expect(desktop.calls.length).toBeGreaterThanOrEqual(1)
    }
  })

  it('vision = "unknown" does NOT gate a capable model (matches Orchestrator: only "no" is no-vision)', async () => {
    const desktop = recordingDesktop()
    const tools = build(desktop, { modelVision: () => 'unknown' })
    const result = await tool(tools, 'desktop_click').run({ x: 0.5, y: 0.5 }, SIGNAL)
    expect(result.isError).toBeUndefined()
    expect(result.text).toBe('Clicked at (0.500, 0.500).')
    expect(desktop.calls).toHaveLength(1)
  })

  it('vision = "no" BUT an element-coordinate source IS available → executes (guard relaxed)', async () => {
    const desktop = recordingDesktop()
    const tools = build(desktop, { modelVision: () => 'no', hasElementCoordinateSource: () => true })
    const result = await tool(tools, 'desktop_click').run({ x: 0.5, y: 0.5 }, SIGNAL)
    expect(result.isError).toBeUndefined()
    expect(result.text).toBe('Clicked at (0.500, 0.500).')
    expect(desktop.calls).toHaveLength(1)
  })

  it('no vision getter provided at all → back-compat, executes exactly as before', async () => {
    const desktop = recordingDesktop()
    const tools = build(desktop, {})
    const result = await tool(tools, 'desktop_click').run({ x: 0.5, y: 0.5 }, SIGNAL)
    expect(result.isError).toBeUndefined()
    expect(result.text).toBe('Clicked at (0.500, 0.500).')
    expect(desktop.calls).toHaveLength(1)
  })

  it('non-pointer / orientation tools are NEVER gated, even with no vision', async () => {
    const desktop = recordingDesktop()
    const tools = build(desktop, { modelVision: () => 'no' })

    // Orientation + non-coordinate tools stay fully usable without vision.
    const windows = await tool(tools, 'desktop_list_windows').run({}, SIGNAL)
    expect(windows.isError).toBeUndefined()
    const active = await tool(tools, 'desktop_active_window').run({}, SIGNAL)
    expect(active.isError).toBeUndefined()
    const focus = await tool(tools, 'desktop_focus_window').run({ name: 'Terminal' }, SIGNAL)
    expect(focus.isError).toBeUndefined()
    const typed = await tool(tools, 'desktop_type').run({ text: 'hello' }, SIGNAL)
    expect(typed.isError).toBeUndefined()
    const key = await tool(tools, 'desktop_key').run({ key: 'Return' }, SIGNAL)
    expect(key.isError).toBeUndefined()
    const shot = await tool(tools, 'desktop_screenshot').run({}, SIGNAL)
    expect(shot.isError).toBeUndefined()

    // All of them reached the controller (none were blocked by the guard).
    expect(desktop.calls.map((c) => c.method)).toEqual(
      expect.arrayContaining(['listWindows', 'activeWindow', 'focusWindow', 'type', 'key', 'screenshot'])
    )
  })
})

// ── §2.5 · the structured error flows through the existing tool:failed path ───
// The Orchestrator surfaces the requires_vision error over the SAME `tool:failed`
// spine as any other tool failure (because it returns `isError: true`) — no new
// mechanism. This proves the Domain-A §2.5 routing for the desktop case.
function scriptedProvider(turns: ProviderStreamEvent[][]): IProviderService {
  let idx = 0
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: (): AsyncIterable<ProviderStreamEvent> => {
      const seq = turns[idx] ?? [{ type: 'stop' as const }]
      idx += 1
      return (async function* () {
        for (const e of seq) yield e
      })()
    }
  } as IProviderService
}

describe('desktop requires_vision surfaces via tool:failed (§2.5 / Property 21)', () => {
  it('a gated desktop_click emits exactly one tool:failed and never drives the machine', async () => {
    const bus = new EventBus()
    const agentEvents: AgentEvent[] = []
    const toolFailures: ToolFailure[] = []
    bus.on('agent:event', (e: unknown) => agentEvents.push(e as AgentEvent))
    bus.on('tool:failed', (f: unknown) => toolFailures.push(f as ToolFailure))

    const desktop = recordingDesktop()
    const registry = new ToolRegistry()
    // No-vision model + no element source → the pointer tools are gated.
    registry.registerAll(createDesktopTools(desktop, { modelVision: () => 'no' }))

    const provider = scriptedProvider([
      // Turn 0: the model tries to click blind.
      [
        { type: 'tool_use', toolId: 'call_1', toolName: 'desktop_click' },
        { type: 'tool_input', toolId: 'call_1', inputJson: '{"x":0.5,"y":0.5}' },
        { type: 'stop' }
      ],
      // Turn 1: finish.
      [{ type: 'text', text: 'ok' }, { type: 'stop' }]
    ])

    const orch = new Orchestrator(provider, registry, bus)
    await orch.run({ taskId: 't1', workspace: 'assistant', prompt: 'click something', signal: new AbortController().signal })

    // Exactly one global tool:failed for the refused click (Property 3 / §2.5).
    expect(toolFailures).toHaveLength(1)
    expect(toolFailures[0]!.name).toBe('desktop_click')
    expect(toolFailures[0]!.taskId).toBe('t1')

    // The inline tool_result row is present and flagged as an error.
    const errorRow = agentEvents.find(
      (e): e is Extract<AgentEvent, { type: 'tool_result' }> => e.type === 'tool_result' && e.isError === true
    )
    expect(errorRow).toBeDefined()
    expect(errorRow?.toolId).toBe('call_1')

    // The controller was NEVER touched — the machine did not move.
    expect(desktop.calls).toHaveLength(0)
  })
})

// ── Property-based (seeded mulberry32; fast-check not installed) ──────────────
// Blankets the coordinate domain: for ANY normalized point, a non-vision model
// with no element source gates ALL four pointer tools (never touches the
// controller); a vision model always executes them. Same seed → reproducible.
function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('desktop requires-vision guard — property-based (Properties 21 & 22)', () => {
  it('P21 — non-vision + no source gates every pointer action for any coordinates', async () => {
    const rng = makeRng(0x5e51ba)
    for (let i = 0; i < 200; i++) {
      const name = POINTER_TOOLS[Math.floor(rng() * POINTER_TOOLS.length)]!
      const desktop = recordingDesktop()
      const tools = build(desktop, { modelVision: () => 'no' })
      const input =
        name === 'desktop_drag'
          ? { fromX: rng(), fromY: rng(), toX: rng(), toY: rng() }
          : name === 'desktop_scroll'
            ? { x: rng(), y: rng(), amount: Math.floor(rng() * 10) - 5 }
            : { x: rng(), y: rng() }
      const result = await tool(tools, name).run(input, SIGNAL)
      expect(result.isError).toBe(true)
      expect(result.code).toBe('requires_vision')
      expect(desktop.calls).toHaveLength(0)
    }
  })

  it('P22 — a vision model executes every pointer action for any coordinates', async () => {
    const rng = makeRng(0xa11ce)
    for (let i = 0; i < 200; i++) {
      const name = POINTER_TOOLS[Math.floor(rng() * POINTER_TOOLS.length)]!
      const desktop = recordingDesktop()
      const tools = build(desktop, { modelVision: () => 'yes' })
      const input =
        name === 'desktop_drag'
          ? { fromX: rng(), fromY: rng(), toX: rng(), toY: rng() }
          : name === 'desktop_scroll'
            ? { x: rng(), y: rng(), amount: Math.floor(rng() * 10) - 5 }
            : { x: rng(), y: rng() }
      const result = await tool(tools, name).run(input, SIGNAL)
      expect(result.isError).toBeUndefined()
      expect(result.code).toBeUndefined()
      expect(desktop.calls.length).toBeGreaterThanOrEqual(1)
    }
  })
})

// ── §2.32 · Task 9.2 — non-vision desktop element-tree orientation path ───────
// `desktop_snapshot` exposes the accessibility/element tree so a text-only model
// can orient WITHOUT a screenshot (the desktop analogue of `browser_snapshot`),
// and — when that source is available — it is the element-coordinate source that
// relaxes the requires-vision pointer guard from Task 9.1. The tool itself is
// NEVER gated (a no-vision model must be able to call it to orient).
describe('desktop_snapshot orientation path (Property 21 — §2.32, Task 9.2)', () => {
  const FAKE_ELEMENTS: DesktopElement[] = [
    { ref: 0, role: 'button', label: 'Save', center: { x: 0.5, y: 0.1 } },
    {
      ref: 1,
      role: 'text',
      label: 'Search',
      center: { x: 0.2, y: 0.3 },
      bounds: { x: 0.1, y: 0.25, width: 0.2, height: 0.05 }
    }
  ]

  it('lists the enumerated elements (#ref <role> label @ (x,y)) when a source is available', async () => {
    const desktop = recordingDesktop({ elementSource: true, elements: FAKE_ELEMENTS })
    const tools = build(desktop, {
      modelVision: () => 'no',
      hasElementCoordinateSource: () => desktop.elementSourceAvailable()
    })
    const result = await tool(tools, 'desktop_snapshot').run({}, SIGNAL)

    // A graceful, non-error element map — the expected shape given the fake tree.
    expect(result.isError).toBeUndefined()
    expect(result.code).toBeUndefined()
    expect(result.text).toContain('#0')
    expect(result.text).toContain('button')
    expect(result.text).toContain('Save')
    expect(result.text).toContain('#1')
    expect(result.text).toContain('Search')
    expect(result.text).toContain('(0.500, 0.100)')
  })

  it('is NEVER gated and returns a graceful "unavailable" note (no throw) when the a11y read is unavailable', async () => {
    const desktop = recordingDesktop({ elementSource: false })
    const tools = build(desktop, { modelVision: () => 'no' })
    const result = await tool(tools, 'desktop_snapshot').run({}, SIGNAL)

    // Not a requires_vision error — a plain, actionable note, never a throw.
    expect(result.isError).toBeUndefined()
    expect(result.code).toBeUndefined()
    expect(result.text.toLowerCase()).toContain('unavailable')
  })

  it('wiring: an available element source (bound to the controller) relaxes the pointer guard', async () => {
    const desktop = recordingDesktop({ elementSource: true, elements: FAKE_ELEMENTS })
    const tools = build(desktop, {
      modelVision: () => 'no',
      hasElementCoordinateSource: () => desktop.elementSourceAvailable()
    })
    const result = await tool(tools, 'desktop_click').run({ x: 0.5, y: 0.1 }, SIGNAL)
    // Guard relaxed: the no-vision model now has a non-vision orientation path.
    expect(result.isError).toBeUndefined()
    expect(result.text).toBe('Clicked at (0.500, 0.100).')
    expect(desktop.calls.filter((c) => c.method === 'click')).toHaveLength(1)
  })

  it('wiring: an unavailable element source (bound to the controller) keeps pointer tools gated', async () => {
    const desktop = recordingDesktop({ elementSource: false })
    const tools = build(desktop, {
      modelVision: () => 'no',
      hasElementCoordinateSource: () => desktop.elementSourceAvailable()
    })
    const result = await tool(tools, 'desktop_click').run({ x: 0.5, y: 0.1 }, SIGNAL)
    expect(result).toMatchObject({ isError: true, code: 'requires_vision' })
    expect(desktop.calls).toHaveLength(0)
  })
})

// ── §2.32 · Task 9.2 — the real DesktopController element read is CI-safe ─────
// Proves the seam never assumes a live X session: with no bridge (the
// headless/CI condition) the read reports unavailable + empty and NEVER throws;
// a bridge that throws is caught; an available bridge's elements are surfaced.
describe('DesktopController element source is headless/CI-safe (§2.32 / Requirement 3.17)', () => {
  it('default controller (no bridge) reports unavailable + empty tree without throwing', async () => {
    const controller = new DesktopController()
    expect(controller.elementSourceAvailable()).toBe(false)
    const tree = await controller.elementTree()
    expect(tree.available).toBe(false)
    expect(tree.elements).toEqual([])
  })

  it('a bridge whose enumerate() throws is caught → graceful unavailable (no throw)', async () => {
    const throwing: DesktopA11yBridge = {
      available: () => true,
      enumerate: async () => {
        throw new Error('at-spi exploded')
      }
    }
    const controller = new DesktopController(throwing)
    const tree = await controller.elementTree()
    expect(tree.available).toBe(false)
    expect(tree.elements).toEqual([])
  })

  it('an available bridge with fake elements is surfaced by the controller', async () => {
    const bridge: DesktopA11yBridge = {
      available: () => true,
      enumerate: async () => [{ ref: 0, role: 'button', label: 'OK', center: { x: 0.5, y: 0.5 } }]
    }
    const controller = new DesktopController(bridge)
    expect(controller.elementSourceAvailable()).toBe(true)
    const tree = await controller.elementTree()
    expect(tree.available).toBe(true)
    expect(tree.elements).toHaveLength(1)
    expect(tree.elements[0]!.label).toBe('OK')
  })
})

// ── Property 22 · Preservation — STRENGTHENED property sweep (task 9.4) ───────
// Formalizes the vision-path preservation across EVERY "capable" configuration
// under which the requires-vision pointer guard must stay RELAXED:
//   • vision = 'yes'                          — a vision-capable model
//   • vision = 'unknown'                      — an unlisted model (never falsely gated)
//   • vision = 'no' + element-coordinate src  — non-vision, but an a11y source is present
// For RANDOM pointer actions across ALL FOUR tools (desktop_click / desktop_move
// / desktop_drag / desktop_scroll) with random normalized coordinates, each tool
// MUST execute, return the SAME success result string as today, and drive the
// controller EXACTLY ONCE — proving the guard blocks ONLY the
// non-vision-AND-no-source case (the P21 loop above covers that blocked case).
// This is the preservation half of Property 22 for the desktop path.

/** The controller method each pointer tool drives exactly once when it executes. */
function pointerMethod(name: PointerTool): 'click' | 'move' | 'drag' | 'scroll' {
  switch (name) {
    case 'desktop_click':
      return 'click'
    case 'desktop_move':
      return 'move'
    case 'desktop_drag':
      return 'drag'
    case 'desktop_scroll':
      return 'scroll'
  }
}

/** A random, valid input for a pointer tool (normalized coords in [0,1]). */
function randomPointerInput(name: PointerTool, rng: () => number): Record<string, number> {
  switch (name) {
    case 'desktop_drag':
      return { fromX: rng(), fromY: rng(), toX: rng(), toY: rng() }
    case 'desktop_scroll':
      return { x: rng(), y: rng(), amount: Math.floor(rng() * 21) - 10 }
    case 'desktop_click':
    case 'desktop_move':
      return { x: rng(), y: rng() }
  }
}

/** The EXACT success string each pointer tool returns TODAY for a given input. */
function expectedSuccess(name: PointerTool, input: Record<string, number>): string {
  switch (name) {
    case 'desktop_click':
      return `Clicked at (${input.x!.toFixed(3)}, ${input.y!.toFixed(3)}).`
    case 'desktop_move':
      return 'Moved.'
    case 'desktop_drag':
      return `Dragged from (${input.fromX!.toFixed(3)}, ${input.fromY!.toFixed(3)}) to (${input.toX!.toFixed(3)}, ${input.toY!.toFixed(3)}).`
    case 'desktop_scroll':
      return 'Scrolled.'
  }
}

/**
 * The "capable" configurations under which the guard stays relaxed. Each builds
 * deps for a FRESH recording controller; the element-source config binds its
 * getter to that controller's a11y availability (the real wiring from task 9.2),
 * so `'no'`+source exercises exactly how the Orchestrator will wire it.
 */
interface CapableConfig {
  label: string
  seed: number
  elementSource: boolean
  makeDeps: (desktop: ReturnType<typeof recordingDesktop>) => DesktopToolsDeps
}
const CAPABLE_CONFIGS: CapableConfig[] = [
  { label: "vision='yes'", seed: 0xa11ce, elementSource: false, makeDeps: () => ({ modelVision: () => 'yes' }) },
  { label: "vision='unknown'", seed: 0xb0b, elementSource: false, makeDeps: () => ({ modelVision: () => 'unknown' }) },
  {
    label: "vision='no' + element-coordinate source",
    seed: 0xc0de,
    elementSource: true,
    makeDeps: (desktop) => ({
      modelVision: () => 'no',
      hasElementCoordinateSource: () => desktop.elementSourceAvailable()
    })
  }
]

describe('desktop vision-path preservation — strengthened sweep (Property 22, task 9.4)', () => {
  for (const cfg of CAPABLE_CONFIGS) {
    it(`${cfg.label} → every pointer action executes, returns the same success string, and drives the controller once`, async () => {
      const rng = makeRng(cfg.seed)
      for (let i = 0; i < 200; i++) {
        const name = POINTER_TOOLS[Math.floor(rng() * POINTER_TOOLS.length)]!
        const desktop = recordingDesktop(cfg.elementSource ? { elementSource: true } : undefined)
        const tools = build(desktop, cfg.makeDeps(desktop))
        const input = randomPointerInput(name, rng)
        const result = await tool(tools, name).run(input, SIGNAL)

        // Preserved: NOT gated — identical success result as today (¬C(X)).
        expect(result.isError).toBeUndefined()
        expect(result.code).toBeUndefined()
        expect(result.text).toBe(expectedSuccess(name, input))

        // Preserved: the controller was driven EXACTLY once, via the matching method.
        expect(desktop.calls).toHaveLength(1)
        expect(desktop.calls[0]!.method).toBe(pointerMethod(name))
      }
    })
  }
})
