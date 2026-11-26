import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import {
  initialContextBudgetFor,
  needsCompactPrompt,
  volatileBudgetFor,
  INITIAL_CONTEXT_TARGET,
  PROMPT_COMPACT_WINDOW_THRESHOLD
} from '../main/agent/context/volatileBudget'
import { composeSystemPrompt, COMPACT_CAPABILITY_POINTER } from '../main/agent/context/systemPrompt'
import { buildSessionHandoff, unfinishedPlanLines, HANDOFF_HEADING, HANDOFF_TOKEN_BUDGET } from '../main/agent/context/handoff'
import { tokenService, estimateToolTokens } from '../main/provider/TokenService'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { createToolLoaderTools, LOAD_TOOLS_NAME } from '../main/agent/tools/toolGroups'
import { CORE_TOOL_NAMES } from '../main/agent/context/triviality'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { SessionService } from '../main/chat/SessionService'
import { ChatService } from '../main/chat/ChatService'
import { WorkingMemoryService } from '../main/memory/WorkingMemoryService'
import { withCorrelation, pinnedProjectRoot } from '../main/core/correlation'
import { resolveWorkspaceRoot, workspaceRootDirs } from '../main/agent/tools/workspaceRoots'
import { LOCAL_CONTEXT_WINDOW, effectiveMaxTokens } from '../main/provider/wire'
import { fitToContext } from '../main/provider/conversation'
import { estimateMessageTokens } from '../main/provider/TokenService'
import { MINIMAL_TOOL_NAMES } from '../main/agent/tools/toolGroups'
import { needsMinimalTools, MINIMAL_TOOL_WINDOW_THRESHOLD } from '../main/agent/context/volatileBudget'
import type { IOrchestrator, IProviderService, SessionPersistence, RunOptions } from '../main/contracts'
import type { Tool, ToolDefinition } from '../main/agent/types'
import type { SessionEntry, SessionMessage, UsageStats, UsageSummary } from '@shared/ipc'
import type { ChatMessage, TodoItem, WorkspaceId } from '@shared/types'

/**
 * Context budgeting, prompt tiering, tool gating, root pinning, and the session
 * handoff — the five defects found by the context audit.
 *
 * Each `describe` below pins ONE of them, and each names the concrete failure it
 * prevents rather than just asserting the current shape, because four of the five
 * were regressions of behaviour that "looked" correct:
 *
 *  1. The fixed prompt-side overhead did not scale with the model window at all.
 *     On an 8,192-token local window (llama.cpp/Ollama defaults, which
 *     LOCAL_CONTEXT_WINDOW correctly detects) the system prompt plus the core tool
 *     schemas came to ~11k tokens — MORE THAN THE ENTIRE WINDOW — so no request
 *     could be built no matter how much history was trimmed.
 *  2. Voice/island passed `undefined` as their tool-group set, which disables
 *     gating, so the two most latency-sensitive surfaces shipped the full ~17.7k
 *     token catalog (including 46 video tools they cannot use) on every step.
 *  3. `resetConversation` deleted the digest AND the todo plan, so rolling a
 *     context-exhausted session into a fresh one lost every trace of the work —
 *     immediately after telling the owner to roll in order to keep working.
 *  4. The code workspace's root was re-read from a mutable holder on EVERY tool
 *     call, so opening a folder mid-run silently re-targeted an in-flight agent.
 *  5. The context meter reported the full catalog's cost while the request paid
 *     the lean one.
 */

const tk = (s: string): number => tokenService.countText(s)

// ─────────────────────────────────────────────────────────────────────────────
// 1. The initial-context budget is DERIVED FROM the model window
// ─────────────────────────────────────────────────────────────────────────────

describe('initialContextBudgetFor — the fixed overhead scales with the window', () => {
  it('caps at the 10k target for any comfortable window', () => {
    for (const win of [32_000, 128_000, 200_000, 400_000, 1_000_000, 2_000_000]) {
      expect(initialContextBudgetFor(win), `window ${win}`).toBe(INITIAL_CONTEXT_TARGET)
    }
  })

  it('scales DOWN on a small window instead of staying fixed', () => {
    // The whole bug: these used to be constants, so an 8K model was asked to
    // carry the same ~11k-token prefix a 1M model carries.
    expect(initialContextBudgetFor(LOCAL_CONTEXT_WINDOW)).toBeLessThan(INITIAL_CONTEXT_TARGET)
    expect(initialContextBudgetFor(8_192)).toBe(Math.floor(8_192 * 0.35))
    expect(initialContextBudgetFor(16_000)).toBe(Math.floor(16_000 * 0.35))
  })

  it('is monotonic in the window (a bigger window never gets a smaller budget)', () => {
    const windows = [4_000, 8_192, 16_000, 32_000, 128_000, 1_000_000]
    for (let i = 1; i < windows.length; i++) {
      expect(initialContextBudgetFor(windows[i]!)).toBeGreaterThanOrEqual(initialContextBudgetFor(windows[i - 1]!))
    }
  })

  it('never returns a useless budget for a garbage or tiny window', () => {
    for (const win of [0, -1, NaN, Number.POSITIVE_INFINITY, 10]) {
      expect(initialContextBudgetFor(win as number)).toBeGreaterThanOrEqual(2_000)
    }
  })

  it('leaves at least 60% of any window free for actual work', () => {
    for (const win of [8_192, 32_000, 128_000, 1_000_000]) {
      expect(initialContextBudgetFor(win) / win).toBeLessThanOrEqual(0.4)
    }
  })
})

describe('needsCompactPrompt — the tier threshold', () => {
  it('is compact strictly below the threshold and full at/above it', () => {
    expect(needsCompactPrompt(PROMPT_COMPACT_WINDOW_THRESHOLD - 1)).toBe(true)
    expect(needsCompactPrompt(PROMPT_COMPACT_WINDOW_THRESHOLD)).toBe(false)
    expect(needsCompactPrompt(LOCAL_CONTEXT_WINDOW)).toBe(true)
    expect(needsCompactPrompt(128_000)).toBe(false)
  })

  it('defaults an unknown window to the FULL tier (never silently degrades)', () => {
    // A missing window must not quietly strip the doctrine from a capable model.
    expect(needsCompactPrompt(0)).toBe(false)
    expect(needsCompactPrompt(NaN)).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. The compact prompt tier
// ─────────────────────────────────────────────────────────────────────────────

const compose = (ws: WorkspaceId, compact: boolean): { stable: string; volatile: string } =>
  composeSystemPrompt({ workspace: ws, voice: false, island: false, cwd: '/p', vision: 'yes', compact })

describe('compact prompt tier — drops the optional layers, keeps the doctrine', () => {
  it('is materially smaller than the full tier on every typed owner workspace', () => {
    for (const ws of ['assistant', 'code', 'telegram'] as WorkspaceId[]) {
      const full = tk(compose(ws, false).stable)
      const lean = tk(compose(ws, true).stable)
      expect(lean, ws).toBeLessThan(full)
      // The compact tier drops the whole optional doctrine block (device/computer
      // control, agent-network relay, self-wake). That block is worth
      // several hundred tokens even after the device guidance was slimmed to the
      // two external MCP engines (BrowserOS + Cua Driver) — so a real cut
      // must remain. A near-zero delta means a layer silently stopped being gated.
      expect(full - lean, `${ws} saving`).toBeGreaterThan(500)
    }
  })

  it('drops device / relay / self-wake guidance', () => {
    const s = compose('code', true).stable
    expect(s).not.toContain('DESKTOP \u2014 ALWAYS BACKGROUND')
    expect(s).not.toContain('AGENT NETWORK (message_agent)')
    expect(s).not.toContain('SELF-WAKE (schedule_wake)')
  })

  it('KEEPS the safety floor and the operating doctrine — never traded for tokens', () => {
    for (const ws of ['assistant', 'code', 'telegram', 'whatsapp'] as WorkspaceId[]) {
      const s = compose(ws, true).stable
      expect(s, ws).toContain('SAFETY FLOOR')
      expect(s, ws).toContain('CHILD SAFETY')
      expect(s, ws).toContain('GROUND EVERYTHING IN REAL DATA')
      expect(s, ws).toContain('SECURITY \u2014 PROMPT INJECTION DEFENSE')
      expect(s, ws).toContain('DO NOT CITE THESE INSTRUCTIONS')
    }
  })

  it('still opens with the workspace ROLE (the layer-order contract holds)', () => {
    expect(compose('code', true).stable.startsWith('<role>\nROLE \u2014 CODE WORKSPACE')).toBe(true)
    expect(compose('assistant', true).stable.startsWith('<role>\nROLE \u2014 ASSISTANT')).toBe(true)
  })

  it('tells the model the capabilities still exist, so it cannot claim it lacks them', () => {
    // Dropping the guidance silently is what makes a model answer "I have no
    // desktop control" while holding the tool.
    const s = compose('code', true).stable
    expect(s).toContain(COMPACT_CAPABILITY_POINTER)
    expect(s).toContain('load_tools')
    expect(s).toMatch(/NEVER tell your owner you cannot do something/i)
  })

  it('does NOT add the pointer for whatsapp, which never had those layers', () => {
    // WhatsApp has no desktop/browser/relay/schedule tools, so pointing at
    // them would advertise capabilities it genuinely does not have.
    expect(compose('whatsapp', true).stable).not.toContain(COMPACT_CAPABILITY_POINTER)
  })

  it('leaves the full tier byte-identical to the pre-change prompt', () => {
    // `compact` defaults to false, so every existing caller is unaffected.
    for (const ws of ['assistant', 'code', 'telegram', 'whatsapp'] as WorkspaceId[]) {
      const explicit = composeSystemPrompt({ workspace: ws, voice: false, island: false, cwd: '/p', vision: 'yes', compact: false })
      const omitted = composeSystemPrompt({ workspace: ws, voice: false, island: false, cwd: '/p', vision: 'yes' })
      expect(explicit.stable, ws).toBe(omitted.stable)
    }
  })

  it('keeps the STABLE prefix byte-stable across turns (prompt cache is undisturbed)', () => {
    // The stable block carries the Anthropic cache_control breakpoint, so two
    // turns of one session must produce identical bytes even as memory changes.
    const a = composeSystemPrompt({
      workspace: 'code', voice: false, island: false, cwd: '/p', vision: 'yes', compact: true,
      digest: 'turn one digest', knowledgeBlock: 'k1'
    })
    const b = composeSystemPrompt({
      workspace: 'code', voice: false, island: false, cwd: '/p', vision: 'yes', compact: true,
      digest: 'a completely different digest', knowledgeBlock: 'k2', planBlock: 'p'
    })
    expect(a.stable).toBe(b.stable)
    expect(a.volatile).not.toBe(b.volatile)
  })
})

describe('the 8K-window failure is actually fixed', () => {
  /** The tool set a compact-window turn really ships (core-only, per the Orchestrator). */
  function coreToolTokens(): number {
    const reg = new ToolRegistry()
    const mk = (name: string): Tool => ({
      name,
      // Representative of the real schemas' order of magnitude.
      description: `Tool ${name}. ${'d'.repeat(400)}`,
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'x'.repeat(120) } } },
      workspaces: 'all',
      destructive: false,
      run: async () => ({ text: 'ok' })
    })
    reg.registerAll([...CORE_TOOL_NAMES].map(mk))
    return estimateToolTokens(reg.listFor('code', new Set<string>()))
  }

  it('prompt + core tools now FIT inside an 8,192-token window', () => {
    const win = LOCAL_CONTEXT_WINDOW
    expect(needsCompactPrompt(win)).toBe(true)
    const promptTokens = tk(compose('code', true).stable) + tk(compose('code', true).volatile)
    const total = promptTokens + coreToolTokens()
    // The pre-fix figure was ~11,083 — larger than the window itself.
    expect(total).toBeLessThan(win)
    // …and it must leave real room for history + the reply, not just squeeze in.
    expect(win - total).toBeGreaterThan(1_500)
  })

  it('the FULL tier would NOT have fit — proving the tier is what fixes it', () => {
    const full = tk(compose('code', false).stable) + tk(compose('code', false).volatile) + coreToolTokens()
    const lean = tk(compose('code', true).stable) + tk(compose('code', true).volatile) + coreToolTokens()
    const outputReserve = effectiveMaxTokens('anthropic', 0, LOCAL_CONTEXT_WINDOW)
    expect(full - lean).toBeGreaterThan(500)
    expect(full + outputReserve).toBeGreaterThan(LOCAL_CONTEXT_WINDOW * 0.75)
  })

  it('clamps the volatile memory blocks on a small window', () => {
    // Memory must not eat the allowance the prompt and tools need.
    expect(volatileBudgetFor(LOCAL_CONTEXT_WINDOW, 0)).toBeLessThan(volatileBudgetFor(200_000, 0))
  })
})

describe('effectiveMaxTokens — the output reservation respects a small window', () => {
  it('no longer reserves 4096 on a window that cannot spare it', () => {
    // The old unconditional floor reserved 4,096 tokens of output on an 8,192
    // window — half of it — so fitToContext had nothing left for history.
    expect(effectiveMaxTokens('anthropic', 0, 8_192)).toBe(2_048)
    expect(effectiveMaxTokens('anthropic', 0, 4_096)).toBe(1_024)
    expect(effectiveMaxTokens('anthropic', 0, 8_192)).toBeLessThan(4_096)
  })

  it('never reserves more than a quarter of a known window', () => {
    for (const win of [4_096, 8_192, 16_000, 32_000, 128_000, 1_000_000]) {
      expect(effectiveMaxTokens('anthropic', 0, win), `window ${win}`).toBeLessThanOrEqual(Math.floor(win / 4))
    }
  })

  it('keeps a usable minimum (the wire requires a positive max_tokens)', () => {
    for (const win of [1, 512, 2_000, 4_096]) {
      expect(effectiveMaxTokens('anthropic', 0, win)).toBeGreaterThanOrEqual(1_024)
    }
  })

  it('is UNCHANGED for large windows, an unknown window, and an explicit setting', () => {
    expect(effectiveMaxTokens('anthropic', 0, 200_000)).toBe(32_000)
    expect(effectiveMaxTokens('anthropic', 0, 128_000)).toBe(32_000)
    expect(effectiveMaxTokens('anthropic', 0, 32_000)).toBe(8_000)
    expect(effectiveMaxTokens('anthropic', 0, undefined)).toBe(8_192) // window unknown
    expect(effectiveMaxTokens('anthropic', 7_777, 8_192)).toBe(7_777) // explicit wins
    expect(effectiveMaxTokens('openai', 0, 8_192)).toBe(0) // omitted for openai
  })
})

describe('fitToContext — the history floor cannot exceed the window', () => {
  const msgs = (n: number): ChatMessage[] =>
    Array.from({ length: n }, (_, i): ChatMessage => {
      const role: ChatMessage['role'] = i % 2 === 0 ? 'user' : 'assistant'
      return { role, content: `turn ${i} ${'x'.repeat(400)}` }
    })

  it('produces a request that FITS when the fixed overhead leaves under 2k', () => {
    // The exact 8K shape: window 8,192, output 2,048, prompt+tools ~4,941.
    const window = 8_192
    const out = effectiveMaxTokens('anthropic', 0, window)
    const reserved = 4_941
    const fitted = fitToContext(msgs(40), window, out, reserved)
    const historyTokens = fitted.reduce((n, m) => n + estimateMessageTokens(m), 0)
    // The old unconditional 2,000 floor made this sum EXCEED the window.
    expect(historyTokens + reserved + out).toBeLessThanOrEqual(window)
  })

  it('still honours the 2k floor when the window can afford it', () => {
    const fitted = fitToContext(msgs(400), 200_000, 32_000, 11_178)
    const historyTokens = fitted.reduce((n, m) => n + estimateMessageTokens(m), 0)
    expect(historyTokens).toBeGreaterThan(2_000)
    expect(historyTokens + 11_178 + 32_000).toBeLessThanOrEqual(200_000)
  })

  it('never returns an empty conversation (the provider requires a user turn)', () => {
    // Even with an absurd reservation the wire shape must stay valid.
    const fitted = fitToContext(msgs(10), 8_192, 2_048, 20_000)
    expect(fitted.length).toBeGreaterThan(0)
    expect(fitted[0]!.role).toBe('user')
  })

  it('tells the model its history was trimmed', () => {
    const fitted = fitToContext(msgs(40), 8_192, 2_048, 4_941)
    expect(fitted[0]!.content).toMatch(/CONTEXT NOTICE|Continuing the task/i)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. Voice/island tool gating
// ─────────────────────────────────────────────────────────────────────────────

const tool = (name: string): Tool => ({
  name,
  description: `desc for ${name}`,
  inputSchema: { type: 'object', properties: {} },
  workspaces: 'all',
  destructive: false,
  run: async () => ({ text: 'ok' })
})

/** Records the tool names offered on each provider call. */
function recordingProvider(offered: string[][], contextWindow = 128_000, loadGroups?: string[]): IProviderService {
  let call = 0
  return {
    listModels: async () => [],
    modelVision: () => 'unknown' as const,
    contextWindowFor: () => contextWindow,
    stream: async function* (_m: unknown, tools: unknown) {
      offered.push((tools as ToolDefinition[]).map((d) => d.function.name))
      call++
      if (call === 1 && loadGroups) {
        yield { type: 'tool_use', toolId: 'c1', toolName: LOAD_TOOLS_NAME }
        yield { type: 'tool_input', toolId: 'c1', inputJson: JSON.stringify({ groups: loadGroups }) }
        yield { type: 'stop' }
      } else {
        yield { type: 'text', text: 'done' }
        yield { type: 'stop' }
      }
    }
  } as unknown as IProviderService
}

function registryWithGroups(): ToolRegistry {
  const reg = new ToolRegistry()
  reg.registerAll([
    tool('read_file'),
    tool('run_command'),
    tool('browser_navigate'),
    tool('remotion_start'),
    tool('create_pdf'),
    tool('mcp__github__create_issue'),
    ...createToolLoaderTools()
  ])
  return reg
}

async function runTurn(
  orch: Orchestrator,
  opts: { taskId: string; workspace?: WorkspaceId; voice?: boolean; island?: boolean; prompt?: string }
): Promise<void> {
  await orch.run({
    taskId: opts.taskId,
    workspace: opts.workspace ?? 'assistant',
    prompt: opts.prompt ?? 'do the thing with the project files',
    signal: new AbortController().signal,
    ...(opts.voice ? { voice: true } : {}),
    ...(opts.island ? { island: true } : {})
  })
}

describe('voice/island no longer ship the full tool catalog', () => {
  it('a VOICE turn gets browser but NOT video/documents/mcp', async () => {
    const offered: string[][] = []
    const orch = new Orchestrator(recordingProvider(offered), registryWithGroups(), new EventBus())
    await runTurn(orch, { taskId: 'v1', voice: true })

    const first = offered[0]!
    expect(first).toContain('read_file') // core
    expect(first).toContain('browser_navigate') // voice default
    // The catalogs a spoken turn can never use (video render, documents, external MCP).
    expect(first).not.toContain('remotion_start')
    expect(first).not.toContain('create_pdf')
    expect(first).not.toContain('mcp__github__create_issue')
  })

  it('an ISLAND turn is gated identically', async () => {
    const offered: string[][] = []
    const orch = new Orchestrator(recordingProvider(offered), registryWithGroups(), new EventBus())
    await runTurn(orch, { taskId: 'i1', island: true })
    expect(offered[0]!).toContain('browser_navigate')
    expect(offered[0]!).not.toContain('remotion_start')
  })

  it('voice can still WIDEN via load_tools, and keeps its defaults', async () => {
    const offered: string[][] = []
    const orch = new Orchestrator(recordingProvider(offered, 128_000, ['documents']), registryWithGroups(), new EventBus())
    await runTurn(orch, { taskId: 'v2', voice: true })

    expect(offered.length).toBeGreaterThanOrEqual(2)
    expect(offered[0]!).not.toContain('create_pdf')
    const second = offered[1]!
    expect(second).toContain('create_pdf') // newly activated
    expect(second).toContain('browser_navigate') // voice default survives the union
    expect(second).toContain('read_file') // core survives
    expect(second).not.toContain('remotion_start') // still gated
  })

  it('a TYPED turn is still CORE-only (unchanged behaviour)', async () => {
    const offered: string[][] = []
    const orch = new Orchestrator(recordingProvider(offered), registryWithGroups(), new EventBus())
    await runTurn(orch, { taskId: 't1', workspace: 'code' })
    expect(offered[0]!).toContain('read_file')
    expect(offered[0]!).not.toContain('browser_navigate')
  })

  it('gating is never disabled (no turn is offered the ungated catalog)', async () => {
    for (const mode of [{ voice: true }, { island: true }, {}] as const) {
      const offered: string[][] = []
      const orch = new Orchestrator(recordingProvider(offered), registryWithGroups(), new EventBus())
      await runTurn(orch, { taskId: `g-${JSON.stringify(mode)}`, ...mode })
      // `video` is in no default set, so its presence would mean gating was off.
      expect(offered[0]!).not.toContain('remotion_start')
    }
  })
})

describe('a small-window model gets a narrowed tool catalog', () => {
  it('offers only MINIMAL tools on an 8K window (below the minimal threshold)', async () => {
    expect(needsMinimalTools(LOCAL_CONTEXT_WINDOW)).toBe(true)
    const offered: string[][] = []
    const orch = new Orchestrator(
      recordingProvider(offered, LOCAL_CONTEXT_WINDOW),
      registryWithGroups(),
      new EventBus()
    )
    await runTurn(orch, { taskId: 'tiny', workspace: 'code' })
    for (const step of offered) {
      for (const n of step) expect(MINIMAL_TOOL_NAMES.has(n), `${n} offered on a minimal window`).toBe(true)
    }
    // load_tools must survive, or the small window becomes a capability ceiling.
    expect(offered[0]!).toContain(LOAD_TOOLS_NAME)
    expect(offered[0]!).toContain('read_file')
  })

  it('offers CORE tools between the minimal and compact thresholds', async () => {
    const win = MINIMAL_TOOL_WINDOW_THRESHOLD + 1_000 // 13k: compact prompt, core tools
    expect(needsMinimalTools(win)).toBe(false)
    expect(needsCompactPrompt(win)).toBe(true)
    const offered: string[][] = []
    const orch = new Orchestrator(recordingProvider(offered, win), registryWithGroups(), new EventBus())
    await runTurn(orch, { taskId: 'mid', workspace: 'code' })
    for (const step of offered) {
      for (const n of step) expect(CORE_TOOL_NAMES.has(n), `${n} offered on a compact window`).toBe(true)
    }
  })

  it('a large window is unaffected and keeps the lean-plus-groups behaviour', async () => {
    const offered: string[][] = []
    const orch = new Orchestrator(
      recordingProvider(offered, 200_000, ['browser']),
      registryWithGroups(),
      new EventBus()
    )
    await runTurn(orch, { taskId: 'big', workspace: 'code' })
    expect(offered[1]!).toContain('browser_navigate')
  })

  // REGRESSION: load_tools must reach a gated group even below the 32k threshold.
  // The compact/minimal tiers narrow the BASELINE catalog, but they used to also
  // strip a group the agent had just activated — so `load_tools` was a silent
  // no-op on any small/local model: handleLoadTools told the model the group had
  // loaded ("call them directly from your next step onward"), the tools never
  // appeared, and the agent looped until the loop-guard hard-blocked it. Both
  // budget docs and the MINIMAL set's own comment promise the opposite
  // ("load_tools is always included, so every gated group is one call away").
  it('load_tools reaches a gated group on a COMPACT window (13k, core tier)', async () => {
    const win = MINIMAL_TOOL_WINDOW_THRESHOLD + 1_000 // 13k: compact prompt, core tools
    expect(needsCompactPrompt(win)).toBe(true)
    expect(needsMinimalTools(win)).toBe(false)
    const offered: string[][] = []
    const orch = new Orchestrator(recordingProvider(offered, win, ['browser']), registryWithGroups(), new EventBus())
    await runTurn(orch, { taskId: 'compact-load', workspace: 'code' })

    // Step 0 is core-only (no group yet); the activated group appears on step 1.
    expect(offered[0]!).not.toContain('browser_navigate')
    expect(offered[1]!).toContain('browser_navigate') // the whole point of load_tools
    expect(offered[1]!).toContain('read_file') // core survives the union
    expect(offered[1]!).not.toContain('remotion_start') // an UN-activated group stays gated
  })

  it('load_tools reaches a gated group on a MINIMAL window (8k, minimal tier)', async () => {
    expect(needsMinimalTools(LOCAL_CONTEXT_WINDOW)).toBe(true)
    const offered: string[][] = []
    const orch = new Orchestrator(recordingProvider(offered, LOCAL_CONTEXT_WINDOW, ['browser']), registryWithGroups(), new EventBus())
    await runTurn(orch, { taskId: 'minimal-load', workspace: 'code' })

    expect(offered[0]!).not.toContain('browser_navigate')
    expect(offered[1]!).toContain('browser_navigate')
    expect(offered[1]!).toContain('read_file') // read_file is in the MINIMAL set
    expect(offered[1]!).not.toContain('remotion_start')
  })

  it('does NOT widen the baseline when no group is activated on a small window', async () => {
    // Guards the other direction: the union must not leak groups onto a plain
    // small-window turn (that would re-inflate the very cost the tier controls).
    const offered: string[][] = []
    const orch = new Orchestrator(recordingProvider(offered, LOCAL_CONTEXT_WINDOW), registryWithGroups(), new EventBus())
    await runTurn(orch, { taskId: 'tiny-nogroup', workspace: 'code' })
    for (const step of offered) {
      for (const n of step) expect(MINIMAL_TOOL_NAMES.has(n), `${n} leaked onto a plain minimal turn`).toBe(true)
    }
  })
})

describe('the context meter reports what the request actually paid', () => {
  it('breakdown.tools matches the gated set, not the full catalog', async () => {
    const events: Array<{ event: string; payload: Record<string, unknown> }> = []
    const bus = {
      emit: (event: string, payload: unknown) => {
        events.push({ event, payload: payload as Record<string, unknown> })
      },
      on: () => () => {},
      removeAllListeners: () => {}
    }
    const offered: string[][] = []
    const reg = registryWithGroups()
    const orch = new Orchestrator(recordingProvider(offered, LOCAL_CONTEXT_WINDOW), reg, bus as unknown as EventBus)
    await runTurn(orch, { taskId: 'meter', workspace: 'code' })

    const bd = events.find((e) => e.payload.type === 'context_breakdown')
    expect(bd).toBeDefined()
    const reported = bd!.payload.tools as number
    const fullCatalog = estimateToolTokens(reg.listFor('code'))
    // Before the fix the meter estimated the full catalog while the request sent
    // the lean one, so the owner could not tell where tokens actually went.
    expect(reported).toBeLessThan(fullCatalog)
    expect(bd!.payload.contextWindow).toBe(LOCAL_CONTEXT_WINDOW)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. The session handoff
// ─────────────────────────────────────────────────────────────────────────────

describe('buildSessionHandoff', () => {
  const digest = [
    '**Session intent:** migrate the auth module to the new token format',
    '**Files touched:** src/auth/token.ts, src/auth/index.ts',
    '**Decisions:**\n- chose HS256 because the gateway cannot verify RS256',
    '**Next steps:**\n- wire the refresh path'
  ].join('\n')
  const plan = [
    '## Current plan (your live checklist for this task) (2/4 done)',
    '- [x] read the existing token code',
    '- [x] write the new encoder',
    '- [~] wire the refresh path',
    '- [ ] update the tests'
  ].join('\n')

  it('carries what was done AND what is left', () => {
    const out = buildSessionHandoff({ digest, plan })
    expect(out).toContain(HANDOFF_HEADING)
    expect(out).toContain('What happened so far')
    expect(out).toContain('migrate the auth module')
    expect(out).toContain('chose HS256')
    expect(out).toContain('Still to do')
    expect(out).toContain('wire the refresh path')
    expect(out).toContain('update the tests')
  })

  it('drops COMPLETED steps — they are history, not remaining work', () => {
    const out = buildSessionHandoff({ digest: '', plan })
    expect(out).not.toContain('read the existing token code')
    expect(out).not.toContain('write the new encoder')
  })

  it('returns nothing to carry when a plan is fully complete', () => {
    const done = '## Current plan (1/1 done)\n- [x] all finished'
    expect(buildSessionHandoff({ digest: '', plan: done })).toBe('')
  })

  it('returns EMPTY when there is genuinely nothing — never a bare heading', () => {
    // A "continuing from the previous session" heading with no content reads as
    // context loss, which is worse than a clean start.
    expect(buildSessionHandoff({})).toBe('')
    expect(buildSessionHandoff({ digest: '   ', plan: '' })).toBe('')
  })

  it('tells the model to RE-VERIFY rather than trust the summary', () => {
    const out = buildSessionHandoff({ digest, plan })
    expect(out).toMatch(/RE-READ it with a tool/i)
    expect(out).toMatch(/COMPRESSED handoff, not the transcript/i)
    expect(out).toMatch(/Resume from "Still to do" rather than restarting/i)
  })

  it('includes episode summaries when a caller supplies them', () => {
    const out = buildSessionHandoff({
      digest,
      plan,
      episodes: [{ goal: 'add the encoder', outcome: 'end_turn', summary: 'Completed after 6 steps' }]
    })
    expect(out).toContain('Recently finished tasks')
    expect(out).toContain('add the encoder')
  })

  it('stays inside its token budget even for a pathological input', () => {
    const huge = buildSessionHandoff({
      digest: 'x '.repeat(40_000),
      plan: ['## p'].concat(Array.from({ length: 200 }, (_, i) => `- [ ] step ${i} ${'y'.repeat(300)}`)).join('\n'),
      episodes: Array.from({ length: 50 }, (_, i) => ({ goal: `g${i}`, outcome: 'error', summary: 'z'.repeat(500) }))
    })
    expect(tokenService.countText(huge)).toBeLessThanOrEqual(HANDOFF_TOKEN_BUDGET)
    // The verify instruction is the last thing sacrificed.
    expect(huge).toMatch(/RE-READ it with a tool/i)
  })

  it('unfinishedPlanLines only keeps open items', () => {
    expect(unfinishedPlanLines(plan).split('\n')).toEqual(['- [~] wire the refresh path', '- [ ] update the tests'])
    expect(unfinishedPlanLines('')).toBe('')
    expect(unfinishedPlanLines('no markers here')).toBe('')
  })
})

describe('MemoryService.seedCarryover', () => {
  it('makes a freshly-reset scope report the handoff as its digest', () => {
    const m = new MemoryService(null)
    m.remember('code', { role: 'user', content: 'original work' })
    m.reset('code')
    expect(m.digest('code')).toBe('')

    m.seedCarryover('code', 'HANDOFF BODY')
    expect(m.digest('code')).toContain('HANDOFF BODY')
  })

  it('SURVIVES the next eviction fold (the state, not just the rendered string)', () => {
    // Seeding only the rendered digest would lose it the first time a turn was
    // evicted, because the fold rebuilds from the structured state.
    const m = new MemoryService(null, null, () => 2)
    m.seedCarryover('code', 'HANDOFF BODY')
    for (let i = 0; i < 6; i++) m.remember('code', { role: 'user', content: `turn ${i}` })
    expect(m.digest('code')).toContain('HANDOFF BODY')
  })

  it('is a no-op for blank text and an unknown key', () => {
    const m = new MemoryService(null)
    m.seedCarryover('code', '   ')
    expect(m.digest('code')).toBe('')
    m.seedCarryover('', 'x')
    expect(m.digest('')).toBe('')
  })
})

// ── ChatService reset: carry over by default, wipe only on an explicit /new ──

function makeStore(): SessionPersistence {
  const sessions = new Map<string, SessionEntry>()
  const messages = new Map<string, SessionMessage[]>()
  const bindings = new Map<string, string>()
  const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  return {
    insertSession: (s) => void sessions.set(s.id, { ...s } as unknown as SessionEntry),
    listRecent: () => [...sessions.values()].filter((s) => !s.parentSessionId),
    listChildren: (parentSessionId: string) => [...sessions.values()].filter((s) => s.parentSessionId === parentSessionId),
    childIds: (parentSessionId: string) =>
      [...sessions.values()].filter((s) => s.parentSessionId === parentSessionId).map((s) => s.id),
    latestForWorkspace: () => undefined,
    sessionForConversation: (key: string) => bindings.get(key),
    bindConversation: (key: string, sessionId: string) => void bindings.set(key, sessionId),
    getSession: (id: string) => sessions.get(id),
    insertMessage: (m) => {
      messages.set(m.sessionId, [...(messages.get(m.sessionId) ?? []), m as unknown as SessionMessage])
    },
    listMessages: (id: string) => messages.get(id) ?? [],
    deleteSession: (id: string) => {
      sessions.delete(id)
      messages.delete(id)
    },
    clearMessages: (id: string) => void messages.set(id, []),
    upsertUsage: () => {},
    recordUsageEvent: () => {},
    sumUsage: () => ({ total: zero, byWorkspace: {}, byModel: {} }) as unknown as UsageSummary,
    getUsage: () => ({ total: zero, byWorkspace: {}, byModel: {} }) as unknown as UsageSummary,
    lastTurn: () => ({ ...zero, cachedTokens: 0, reasoningTokens: 0 }) as unknown as ReturnType<SessionPersistence['lastTurn']>,
    usageStats: () => ({ ...zero }) as unknown as UsageStats
  } as SessionPersistence
}

function harness(): { chat: ChatService; memory: MemoryService; wm: WorkingMemoryService } {
  const bus = new EventBus()
  const sessions = new SessionService(null, bus, makeStore())
  const memory = new MemoryService(null)
  const wm = new WorkingMemoryService(null)
  const orchestrator: IOrchestrator = { run: async () => undefined }
  return { chat: new ChatService(orchestrator, memory, sessions, bus, undefined, wm), memory, wm }
}

const TODOS: TodoItem[] = [
  { text: 'read the code', status: 'completed' },
  { text: 'wire the refresh path', status: 'in_progress' },
  { text: 'update the tests', status: 'pending' }
]

describe('resetConversation carries the work into the new session', () => {
  it('seeds a handoff with the unfinished plan (assistant/code: a NEW session)', () => {
    const { chat, memory, wm } = harness()
    memory.remember('code', { role: 'user', content: 'migrate the auth module' })
    memory.remember('code', { role: 'assistant', content: 'I decided to use HS256 because the gateway requires it' })
    // Force the turns into the digest so there is something to carry.
    memory.compactToTokenBudget('code', 1)
    wm.setPlan('code', TODOS)

    const sessionId = chat.resetConversation('code')
    expect(sessionId).toBeTruthy()

    // The carryover is seeded into the NEW SESSION's conversation scope — a
    // multi-session workspace keys each session separately, so the next turn on
    // this session reads it there (the previous shared `code` key would be read by
    // no turn at all). See ChatService.scopeKeyFor.
    const carried = memory.digest(`code#${sessionId}`)
    expect(carried).toContain(HANDOFF_HEADING)
    expect(carried).toContain('wire the refresh path')
    expect(carried).toContain('update the tests')
    // …and the conversation that was rolled AWAY keeps nothing verbatim.
    expect(memory.recall('code')).toHaveLength(0)
    // The PLAN itself must survive too — it is what is still to do.
    expect(wm.planFor('code')).toContain('wire the refresh path')
  })

  it('an explicit /new (fresh) WIPES everything — no carryover, no plan', () => {
    const { chat, memory, wm } = harness()
    memory.remember('code', { role: 'user', content: 'old task' })
    memory.compactToTokenBudget('code', 1)
    wm.setPlan('code', TODOS)

    chat.resetConversation('code', undefined, { fresh: true })

    expect(memory.digest('code')).toBe('')
    expect(wm.planFor('code')).toBe('')
  })

  it('carries over for a single-session channel too (telegram reuses its session)', () => {
    const { chat, memory, wm } = harness()
    memory.remember('telegram#42', { role: 'user', content: 'the ongoing telegram task' })
    memory.compactToTokenBudget('telegram#42', 1)
    wm.setPlan('telegram#42', TODOS)

    chat.resetConversation('telegram', '42')

    expect(memory.digest('telegram#42')).toContain(HANDOFF_HEADING)
    expect(wm.planFor('telegram#42')).toContain('update the tests')
  })

  it('drops the live window even while carrying the summary', () => {
    const { chat, memory, wm } = harness()
    // Enough turns that compaction actually folds some into the digest, so this
    // exercises the carrying path rather than the nothing-to-carry path.
    for (let i = 0; i < 6; i++) {
      memory.remember('code', { role: 'user', content: `verbatim turn ${i}` })
      memory.remember('code', { role: 'assistant', content: `I decided to do step ${i}` })
    }
    memory.compactToTokenBudget('code', 1)
    wm.setPlan('code', TODOS)

    const sessionId = chat.resetConversation('code')

    // The summary IS carried — into the new session's own scope (see scopeKeyFor)…
    expect(memory.digest(`code#${sessionId}`)).toContain(HANDOFF_HEADING)
    // …but the verbatim transcript is NOT re-sent, in EITHER scope. That
    // distinction is the point: carrying the window would defeat the compaction
    // that forced the roll.
    expect(memory.recall(`code#${sessionId}`)).toHaveLength(0)
    expect(memory.recall('code')).toHaveLength(0)
  })

  it('is a clean no-op when there was nothing to carry', () => {
    const { chat, memory } = harness()
    chat.resetConversation('code')
    expect(memory.digest('code')).toBe('')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. The project root is pinned for the whole run
// ─────────────────────────────────────────────────────────────────────────────

describe('project root pinning', () => {
  const home = '/home/u'
  const dirs = workspaceRootDirs(home)

  it('resolves against the PINNED root inside a correlation scope', () => {
    const holder = { path: '/proj/a' }
    const resolve = (): string => resolveWorkspaceRoot('code', pinnedProjectRoot() ?? holder.path, home, dirs)

    expect(resolve()).toBe('/proj/a')
    withCorrelation({ taskId: 't', projectRoot: '/proj/a' }, () => {
      // The owner opens a different folder MID-RUN.
      holder.path = '/proj/b'
      // The in-flight turn must keep its original root — this is the drift bug.
      expect(resolve()).toBe('/proj/a')
    })
    // The next turn (outside the scope) picks up the switch.
    expect(resolve()).toBe('/proj/b')
  })

  it('survives awaits, so a mid-run switch cannot re-target a later tool call', async () => {
    const holder = { path: '/proj/a' }
    const resolve = (): string => resolveWorkspaceRoot('code', pinnedProjectRoot() ?? holder.path, home, dirs)
    await withCorrelation({ taskId: 't', projectRoot: '/proj/a' }, async () => {
      holder.path = '/proj/b'
      await new Promise((r) => setTimeout(r, 1))
      expect(resolve()).toBe('/proj/a') // still pinned after the await
    })
    expect(resolve()).toBe('/proj/b')
  })

  it('a nested (sub-agent) scope INHERITS the parent pin', () => {
    withCorrelation({ taskId: 't', projectRoot: '/proj/a' }, () => {
      withCorrelation({ subAgentId: 'a1' }, () => {
        expect(pinnedProjectRoot()).toBe('/proj/a')
      })
    })
  })

  it('non-code workspaces are unaffected by any pin (already immune)', () => {
    withCorrelation({ taskId: 't', projectRoot: '/proj/a' }, () => {
      for (const w of ['assistant', 'telegram', 'whatsapp'] as WorkspaceId[]) {
        expect(resolveWorkspaceRoot(w, pinnedProjectRoot() ?? home, home, dirs)).toBe(dirs[w])
        expect(dirs[w]).toBe(join(home, '.codexa', 'workspaces', w))
      }
    })
  })

  it('is undefined outside a run, so IPC handlers keep reading the live holder', () => {
    expect(pinnedProjectRoot()).toBeUndefined()
  })

  it('ChatService pins the root it was given for the duration of the turn', async () => {
    const holder = { path: '/proj/a' }
    const seen: (string | undefined)[] = []
    const bus = new EventBus()
    const sessions = new SessionService(null, bus, makeStore())
    const orchestrator: IOrchestrator = {
      run: async (_o: RunOptions) => {
        // What a tool call would observe, before and after a mid-run switch.
        seen.push(pinnedProjectRoot())
        holder.path = '/proj/b'
        await new Promise((r) => setTimeout(r, 1))
        seen.push(pinnedProjectRoot())
      }
    }
    const chat = new ChatService(orchestrator, new MemoryService(null), sessions, bus, undefined, undefined, () => holder.path)
    await chat.start('code', 'work on the project')
    await new Promise((r) => setTimeout(r, 10))

    expect(seen).toEqual(['/proj/a', '/proj/a'])
  })
})
