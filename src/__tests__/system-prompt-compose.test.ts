/**
 * Property 1 — Bug Condition (EXPLORATION test, task 1).
 *
 * System-prompt guidance duplication (bugfix.md §1.1 / §2.1).
 *
 * ┌─ WHY THIS TEST FAILS TODAY (that failure is the SUCCESS condition) ────────┐
 * │ Every turn, `Orchestrator.run()` builds a per-turn `capabilityNote` whose  │
 * │ no-vision branch (Orchestrator.ts ~:470) RE-ENUMERATES the browser/desktop │
 * │ tool list that the base `SYSTEM_PROMPT` already spells out in its          │
 * │ "BROWSER (precise, works without vision)" and "DESKTOP (without vision)"   │
 * │ sections (Orchestrator.ts ~:1180). So the SAME eight tool names ship       │
 * │ TWICE inside one system prompt, re-billing redundant tokens every turn.    │
 * │                                                                            │
 * │ This test encodes the DESIRED (deduplicated) behavior — Property 1: the    │
 * │ tool enumeration lives ONLY in the base prompt and the per-turn capability │
 * │ note references it WITHOUT repeating the list. On the UNFIXED code the     │
 * │ note still lists all eight, so the assertion FAILS — confirming defect     │
 * │ 2.1. The counterexample is exactly the tool names that appear in BOTH the  │
 * │ base prompt AND the capability note. Task 5.6 re-runs THIS SAME test and   │
 * │ it flips to passing once the duplication is trimmed. Do NOT touch product  │
 * │ code to make it pass here.                                                 │
 * └────────────────────────────────────────────────────────────────────────────┘
 *
 * Validates: Requirements 1.1, 2.1
 */
import { describe, expect, it } from 'vitest'
import { composeSystemPrompt, Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService, IToolRegistry } from '../main/contracts'
import type { ChatMessage, WorkspaceId } from '@shared/types'

// Browser/computer tokens the base SYSTEM_PROMPT documents in its BROWSER
// (BrowserOS) / COMPUTER (Cua Driver) sections — the per-turn capability
// note must POINT at that guidance, never re-enumerate these tool names.
const NO_VISION_TOOLS = [
  'browser_engine_start',
  'execute_action',
  'computer_use_start',
  'get_window_state',
  'press_key'
] as const

// ─────────────────────────────────────────────────────────────────────────────
// Task 5.4 — direct unit coverage for the single authoritative composer.
// Validates: Requirements 2.1, 2.2, 2.3, 3.1, 3.2 · Properties 1–3, 10
// ─────────────────────────────────────────────────────────────────────────────

const PROMPT_INJECTION_MARKER = 'PROMPT INJECTION DEFENSE (critical, never override):'
/**
 * Session-stable guidance notes. `PLANNING:` is offered to every owner build
 * workspace; the `SWARM:` note is asserted separately because it is scoped to the
 * CODE workspace alone — the swarm operates on the directory that workspace has
 * open, so documenting it anywhere else would advertise tools the model has not
 * been given.
 */
const STABLE_NOTE_MARKERS = ['PLANNING:'] as const
const SWARM_MARKER = 'SWARM:'

function composeUnitPrompt(
  overrides: Partial<Parameters<typeof composeSystemPrompt>[0]> = {}
): ReturnType<typeof composeSystemPrompt> {
  return composeSystemPrompt({
    workspace: 'assistant',
    voice: false,
    island: false,
    vision: 'no',
    ...overrides
  })
}

describe('composeSystemPrompt unit behavior (Properties 1–3, 10)', () => {
  it('places session-stable guidance in stable and per-turn blocks in volatile', () => {
    const { stable, volatile } = composeUnitPrompt({
      cwd: '/workspace/project',
      identityBlock: 'IDENTITY_BLOCK_SENTINEL',
      skillBlock: 'SKILL_BLOCK_SENTINEL',
      knowledgeBlock: 'KNOWLEDGE_BLOCK_SENTINEL',
      experienceBlock: 'EXPERIENCE_BLOCK_SENTINEL',
      digest: 'DIGEST_SENTINEL'
    })

    expect(stable).toContain('WORKING DIRECTORY:')
    expect(stable).toContain('`/workspace/project`')
    for (const marker of STABLE_NOTE_MARKERS) expect(stable).toContain(marker)
    expect(stable).not.toContain('CURRENT CONTEXT:')

    for (const marker of [
      'IDENTITY_BLOCK_SENTINEL',
      'SKILL_BLOCK_SENTINEL',
      'KNOWLEDGE_BLOCK_SENTINEL',
      'EXPERIENCE_BLOCK_SENTINEL',
      'DIGEST_SENTINEL'
    ]) {
      expect(stable).not.toContain(marker)
      expect(volatile).toContain(marker)
    }
    expect(volatile).toContain('CURRENT CONTEXT:')
    expect(volatile).toContain('## Earlier in this session (older context)')
    expect(volatile).not.toContain('WORKING DIRECTORY:')
    for (const marker of STABLE_NOTE_MARKERS) expect(volatile).not.toContain(marker)
  })

  it('keeps stable bytes unchanged when only volatile inputs change', () => {
    const first = composeUnitPrompt({
      cwd: '/workspace/project',
      vision: 'no',
      identityBlock: 'identity-one',
      digest: 'digest-one'
    })
    const second = composeUnitPrompt({
      cwd: '/workspace/project',
      vision: 'yes',
      identityBlock: 'identity-two',
      digest: 'digest-two'
    })

    expect(second.stable).toBe(first.stable)
    expect(second.volatile).not.toBe(first.volatile)
  })

  it('keeps browser/desktop enumeration in the stable base and out of the capability note', () => {
    const { stable, volatile } = composeUnitPrompt({ vision: 'no' })

    for (const tool of NO_VISION_TOOLS) {
      expect(stable, `stable base should document ${tool}`).toContain(tool)
      expect(volatile, `volatile capability note should not repeat ${tool}`).not.toContain(tool)
    }
    // Asserted by INTENT rather than exact phrasing: the note must POINT AT the
    // base browser/desktop guidance (instead of re-enumerating those tools, which
    // is what the loop above guards) and must still permit capture-to-send.
    // Pinning the literal sentence made this fail on a pure re-wording — the note
    // was reworded to stop asserting "the model has NO vision / cannot see", an
    // identity claim derived from provider metadata that is often inferred or stale.
    expect(volatile).toMatch(/base BROWSER and DESKTOP guidance/i)
    expect(volatile).toMatch(/screenshot to SEND/i)
  })

  const noteCases: Array<{
    workspace: WorkspaceId
    island: boolean
    enabled: boolean
  }> = [
    { workspace: 'assistant', island: false, enabled: true },
    { workspace: 'code', island: false, enabled: true },
    { workspace: 'telegram', island: false, enabled: false },
    { workspace: 'whatsapp', island: false, enabled: false },
    { workspace: 'assistant', island: true, enabled: false },
    { workspace: 'code', island: true, enabled: false },
    { workspace: 'telegram', island: true, enabled: false },
    { workspace: 'whatsapp', island: true, enabled: false }
  ]

  for (const { workspace, island, enabled } of noteCases) {
    it(`${enabled ? 'enables' : 'omits'} planning notes for ${workspace} island=${island}`, () => {
      const { stable, volatile } = composeUnitPrompt({ workspace, island })

      for (const marker of STABLE_NOTE_MARKERS) {
        if (enabled) expect(stable).toContain(marker)
        else expect(stable).not.toContain(marker)
        expect(volatile).not.toContain(marker)
      }
    })
  }

  // The swarm is a CODE-workspace capability: its tools are registered with
  // `workspaces: ['code']`, so its guidance must appear there and only there.
  // Describing it on a surface that cannot call `swarm_dispatch` would tell the
  // model to use a tool it has not been offered.
  const swarmCases: Array<{ workspace: WorkspaceId; voice?: boolean; island?: boolean; enabled: boolean }> = [
    { workspace: 'code', enabled: true },
    { workspace: 'assistant', enabled: false },
    { workspace: 'telegram', enabled: false },
    { workspace: 'whatsapp', enabled: false },
    { workspace: 'code', island: true, enabled: false },
    { workspace: 'code', voice: true, enabled: false }
  ]

  for (const { workspace, voice, island, enabled } of swarmCases) {
    const label = `${workspace}${voice ? ' voice' : ''}${island ? ' island' : ''}`
    it(`${enabled ? 'documents' : 'omits'} the swarm for ${label}`, () => {
      const { stable, volatile } = composeUnitPrompt({
        workspace,
        ...(voice !== undefined ? { voice } : {}),
        ...(island !== undefined ? { island } : {})
      })
      if (enabled) {
        expect(stable).toContain(SWARM_MARKER)
        expect(stable).toContain('swarm_dispatch')
      } else {
        expect(stable).not.toContain(SWARM_MARKER)
      }
      expect(volatile).not.toContain(SWARM_MARKER)
    })
  }

  // Agent-network relay guidance (message_agent) — exposed ONLY to the
  // owner-trusted initiator workspaces that actually have the tool
  // (assistant/code/telegram, typed). WhatsApp is a relay TARGET (no tool), and
  // island/voice keep their standalone prompts clean.
  const NETWORK_MARKER = 'AGENT NETWORK (message_agent)'
  const networkCases: Array<{ workspace: WorkspaceId; island: boolean; enabled: boolean }> = [
    { workspace: 'assistant', island: false, enabled: true },
    { workspace: 'code', island: false, enabled: true },
    { workspace: 'telegram', island: false, enabled: true },
    { workspace: 'whatsapp', island: false, enabled: false },
    { workspace: 'assistant', island: true, enabled: false },
    { workspace: 'telegram', island: true, enabled: false }
  ]
  for (const { workspace, island, enabled } of networkCases) {
    it(`${enabled ? 'exposes' : 'omits'} the message_agent network guidance for ${workspace} island=${island}`, () => {
      const { stable, volatile } = composeUnitPrompt({ workspace, island })
      if (enabled) expect(stable).toContain(NETWORK_MARKER)
      else expect(stable).not.toContain(NETWORK_MARKER)
      // It is stable-prefix guidance — never duplicated into the volatile suffix.
      expect(volatile).not.toContain(NETWORK_MARKER)
    })
  }

  it('omits the message_agent network guidance from voice turns', () => {
    const { stable } = composeUnitPrompt({ workspace: 'assistant', voice: true })
    expect(stable).not.toContain(NETWORK_MARKER)
  })

  it('retains prompt-injection defense in every typed workspace stable base', () => {
    const workspaces: WorkspaceId[] = ['assistant', 'code', 'telegram', 'whatsapp']
    for (const workspace of workspaces) {
      const { stable } = composeUnitPrompt({ workspace, island: false, voice: false })
      expect(stable, `${workspace} must retain prompt-injection guidance`).toContain(PROMPT_INJECTION_MARKER)
    }
  })
})

/** A no-vision provider that captures the system prompt `Orchestrator.run()`
 *  assembled (the first arg to `stream`), then ends the turn cleanly (text +
 *  stop, no tool calls). `modelVision: 'no'` selects the no-vision capability
 *  note branch under test. */
function capturingProvider(sink: { messages: ChatMessage[] | null }): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* (messages: ChatMessage[]) {
      if (!sink.messages) sink.messages = messages
      yield { type: 'text' as const, text: 'ok' }
      yield { type: 'stop' as const }
    }
  } as IProviderService
}

/** A tool registry that offers/executes nothing — the turn ends before any
 *  tool dispatch. */
function noTools(): IToolRegistry {
  return { listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }
}

/** Drive the REAL prompt-assembly path in `Orchestrator.run()` for a no-vision
 *  assistant turn and return the composed system-prompt text (all system
 *  messages joined — robust to a future stable/volatile split). */
async function composeAssistantSystemPrompt(): Promise<string> {
  const sink: { messages: ChatMessage[] | null } = { messages: null }
  const orch = new Orchestrator(capturingProvider(sink), noTools(), new EventBus())
  await orch.run({
    taskId: 't1',
    workspace: 'assistant',
    prompt: 'hi',
    signal: new AbortController().signal
  })
  const system = (sink.messages ?? []).filter((m) => m.role === 'system').map((m) => m.content)
  expect(system.length, 'run() must send at least one system message').toBeGreaterThan(0)
  return system.join('\n\n')
}

/** Split the composed system prompt into the base region (everything before the
 *  per-turn capability note) and the capability-note paragraph itself. The note
 *  is a single `\n\n`-delimited paragraph beginning at the stable
 *  "CURRENT CONTEXT:" anchor, so it isolates cleanly in both the current
 *  single-message layout and any future stable/volatile split. */
function splitBaseAndCapabilityNote(sys: string): { base: string; capabilityNote: string } {
  const start = sys.indexOf('CURRENT CONTEXT:')
  expect(start, 'per-turn capability note (CURRENT CONTEXT:) must be present').toBeGreaterThanOrEqual(0)
  const rel = sys.indexOf('\n\n', start)
  const end = rel === -1 ? sys.length : rel
  return { base: sys.slice(0, start), capabilityNote: sys.slice(start, end) }
}

describe('System-prompt guidance dedup (Property 1 — bug condition, expected to FAIL today)', () => {
  it('does not re-enumerate the browser/desktop tool list in the per-turn capability note', async () => {
    const sys = await composeAssistantSystemPrompt()
    const { base, capabilityNote } = splitBaseAndCapabilityNote(sys)

    // The base SYSTEM_PROMPT is the canonical home for the no-vision tool
    // guidance — every tool name must appear there (holds now and after fix).
    for (const tool of NO_VISION_TOOLS) {
      expect(base, `base prompt should document ${tool}`).toContain(tool)
    }

    // DESIRED (fixed) behavior — Property 1: the capability note points at the
    // base guidance WITHOUT repeating the tool list. FAILS today because the
    // no-vision branch re-lists all eight. `duplicated` IS the counterexample:
    // the tool names shipped twice in one system prompt.
    const duplicated = NO_VISION_TOOLS.filter((tool) => capabilityNote.includes(tool))
    expect(duplicated, 'tool names duplicated in the capability note').toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Property 10 — Preservation baseline (task 3). OBSERVATION-FIRST.
//
// These assertions capture the CURRENT (unfixed) behavior of the per-workspace
// prompt selection and MUST PASS today. They must ALSO still pass after Fix
// 2.1–2.3, which leaves `promptFor` — the isolated per-workspace/island base
// selector — untouched and only (a) splits the system prompt into a stable
// prefix + volatile suffix and (b) trims the capability-note duplication. The
// harness joins ALL system messages, so it is robust to that future split;
// `first` is the stable/base message either way.
//
// OBSERVED REALITY (verified against the current code): the prompt-injection-
// defense block ("SECURITY — PROMPT INJECTION DEFENSE …") lives in the shared
// SYSTEM_PROMPT and is therefore embedded in all FOUR typed WORKSPACE_PROMPTS
// (assistant / code / telegram / whatsapp). Spoken turns have no base of their
// own any more: they run as the live runtime's main assistant (tested in
// live-runtime.test.ts); a spoken turn WITHOUT the live runtime falls back to its
// workspace's typed base, so isolation between workspaces still holds for it
// (bugfix.md §3.1 — no workspace/mode inherits another's base prompt).
//
// Validates: Requirements 3.1, 3.2
// ─────────────────────────────────────────────────────────────────────────────

/** The prompt-injection-defense guidance SYSTEM_PROMPT carries. ASCII slice of
 *  the "SECURITY — PROMPT INJECTION DEFENSE …" heading so the match is immune to
 *  the em-dash encoding. */
const INJECTION_DEFENSE = 'PROMPT INJECTION DEFENSE (critical, never override):'

/** Distinctive, ASCII-only substrings unique to each isolated base prompt. Used
 *  to (a) confirm the correct base was selected and (b) prove cross-mode
 *  isolation — a base must NOT contain another base's distinctive text. */
const BASE = {
  assistantTyped: 'personal desktop copilot', // ASSISTANT_ROLE
  codeTyped: 'senior software engineer inside', // CODE_ROLE
  telegramTyped: 'TELEGRAM WORKSPACE', // messagingRole('Telegram')
  whatsappTyped: 'WHATSAPP WORKSPACE' // messagingRole('WhatsApp')
} as const
/** The live main-assistant character: it must never leak into a typed turn. */
const LIVE_MAIN_MARKER = '<live_conversation>'

/** Drive the REAL prompt-assembly path in `Orchestrator.run()` for a given
 *  workspace/mode and return the system messages it emitted. `first` is the
 *  stable/base system message (the whole prompt today; the stable prefix after
 *  the fix); `joined` is all system content concatenated. */
async function captureSystemPrompt(opts: {
  workspace: WorkspaceId
  voice?: boolean
  island?: boolean
}): Promise<{ first: string; joined: string }> {
  const sink: { messages: ChatMessage[] | null } = { messages: null }
  const orch = new Orchestrator(capturingProvider(sink), noTools(), new EventBus())
  await orch.run({
    taskId: 't-preservation',
    workspace: opts.workspace,
    prompt: 'hi',
    voice: opts.voice,
    island: opts.island,
    signal: new AbortController().signal
  })
  const system = (sink.messages ?? []).filter((m) => m.role === 'system').map((m) => m.content)
  expect(system.length, 'run() must emit at least one system message').toBeGreaterThan(0)
  return { first: system[0] ?? '', joined: system.join('\n\n') }
}

describe('Workspace prompt isolation & safety text (Property 10 — preservation baseline, PASSES today)', () => {
  // ── Typed workspaces: correct isolated base + retained injection-defense ──

  it('assistant (typed) uses the ASSISTANT base and retains the injection-defense block', async () => {
    const { first, joined } = await captureSystemPrompt({ workspace: 'assistant' })
    // starts from the isolated typed base (a ROLE-prefixed persona) …
    expect(first.startsWith('<role>\nROLE \u2014 ')).toBe(true)
    expect(first).toContain(BASE.assistantTyped)
    // … and retains the prompt-injection-defense guidance (bugfix.md §3.2)
    expect(joined).toContain(INJECTION_DEFENSE)
    // isolation: no other workspace's base persona leaked in (bugfix.md §3.1)
    expect(joined).not.toContain(BASE.codeTyped)
    expect(joined).not.toContain(BASE.telegramTyped)
    expect(joined).not.toContain(BASE.whatsappTyped)
  })

  it('code (typed) uses the CODE base and retains the injection-defense block', async () => {
    const { first, joined } = await captureSystemPrompt({ workspace: 'code' })
    expect(first.startsWith('<role>\nROLE \u2014 ')).toBe(true)
    expect(first).toContain(BASE.codeTyped)
    expect(joined).toContain(INJECTION_DEFENSE)
    expect(joined).not.toContain(BASE.assistantTyped)
    expect(joined).not.toContain(BASE.telegramTyped)
    expect(joined).not.toContain(BASE.whatsappTyped)
  })

  it('telegram (typed) uses the TELEGRAM base and retains the injection-defense block', async () => {
    const { first, joined } = await captureSystemPrompt({ workspace: 'telegram' })
    expect(first.startsWith('<role>\nROLE \u2014 ')).toBe(true)
    expect(first).toContain(BASE.telegramTyped)
    expect(joined).toContain(INJECTION_DEFENSE)
    // the sibling messaging channel's base must NOT bleed across
    expect(joined).not.toContain(BASE.whatsappTyped)
    expect(joined).not.toContain(BASE.assistantTyped)
    expect(joined).not.toContain(BASE.codeTyped)
  })

  it('whatsapp (typed) uses the WHATSAPP base and retains the injection-defense block', async () => {
    const { first, joined } = await captureSystemPrompt({ workspace: 'whatsapp' })
    expect(first.startsWith('<role>\nROLE \u2014 ')).toBe(true)
    expect(first).toContain(BASE.whatsappTyped)
    expect(joined).toContain(INJECTION_DEFENSE)
    expect(joined).not.toContain(BASE.telegramTyped)
    expect(joined).not.toContain(BASE.assistantTyped)
    expect(joined).not.toContain(BASE.codeTyped)
  })

  // ── Spoken turns without the live runtime: the workspace's OWN typed base ──
  it('a spoken assistant turn falls back to the assistant base — never another workspace, never the live prompt', async () => {
    const { first, joined } = await captureSystemPrompt({ workspace: 'assistant', voice: true })
    expect(first).toContain(BASE.assistantTyped)
    expect(joined).toContain(INJECTION_DEFENSE)
    expect(joined).not.toContain(BASE.codeTyped)
    expect(joined).not.toContain(LIVE_MAIN_MARKER)
  })
  it('a spoken code turn falls back to the code base', async () => {
    const { first, joined } = await captureSystemPrompt({ workspace: 'code', voice: true })
    expect(first).toContain(BASE.codeTyped)
    expect(joined).not.toContain(BASE.assistantTyped)
    expect(joined).not.toContain(LIVE_MAIN_MARKER)
  })
  it('an island turn falls back to its workspace base too', async () => {
    const { first, joined } = await captureSystemPrompt({ workspace: 'assistant', island: true })
    expect(first).toContain(BASE.assistantTyped)
    expect(joined).not.toContain(BASE.codeTyped)
    expect(joined).not.toContain(LIVE_MAIN_MARKER)
  })
})
