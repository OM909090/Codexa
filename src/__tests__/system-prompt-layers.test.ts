/**
 * System-prompt LAYER MATRIX.
 *
 * The prompt is assembled from layers (role → safety floor → conduct →
 * environment → operating doctrine → tone → capability guidance), and which
 * layers a surface receives is a deliberate per-workspace decision, not an
 * accident of string concatenation. This test pins that matrix so a future edit
 * cannot quietly:
 *
 *   • drop the non-negotiable safety floor from a surface,
 *   • give a workspace BOTH tone modules (they contradict each other — prose-only
 *     at the workstation vs. bullet-per-line on a phone),
 *   • document a tool a workspace has not been offered (WhatsApp has no desktop,
 *     browser, or relay tools; only `code` has the swarm),
 *   • or let one surface's identity leak into another's.
 *
 * Companion to system-prompt-compose.test.ts, which covers the stable/volatile
 * split and cache behaviour.
 */
import { describe, expect, it } from 'vitest'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import { buildCapabilityManifest, mainAssistantPrompt } from '../main/live/prompts'
import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'

/** Distinctive anchor for each layer. Matching on prose the layer OWNS keeps the
 *  test about presence, not about exact wording. */
const LAYER = {
  // The prompt is XML-sectioned, so "role comes first" means the <role> section
  // opens the prefix. `roleLabel` is the human-readable heading inside it.
  role: '<role>\nROLE \u2014 ',
  roleLabel: 'ROLE \u2014 ',
  floor: 'SAFETY FLOOR (applies in every mode',
  conduct: 'DEFAULT TO HELPING:',
  environment: 'WHERE YOU ARE: Codexa is a desktop application running LOCALLY',
  operating: 'SKILLS FIRST — CHECK BEFORE YOU START WORK',
  toneWorkstation: 'TONE AND FORMATTING: write PROSE',
  // Phone-shaped formatting layer (shared by both chat channels). Telegram's
  // long-form variant rewords it ("WITHOUT a length cap"), so match the shared
  // prefix rather than the full sentence.
  toneChat: 'write for a phone screen',
  device: 'COMPUTER / DESKTOP (Cua Driver)',
  network: 'AGENT NETWORK (message_agent)',
  swarm: 'SWARM:'
} as const

type Surface = { label: string; workspace: WorkspaceId; voice?: boolean; island?: boolean }

const stableFor = (s: Surface): string =>
  composeSystemPrompt({
    workspace: s.workspace,
    voice: s.voice ?? false,
    island: s.island ?? false,
    vision: 'yes'
  }).stable

const TYPED: Surface[] = WORKSPACE_IDS.map((workspace) => ({ label: `${workspace} (typed)`, workspace }))
const VOICE: Surface = { label: 'voice', workspace: 'assistant', voice: true }
const ISLAND: Surface = { label: 'island', workspace: 'assistant', island: true }
const ALL: Surface[] = [...TYPED, VOICE, ISLAND]

describe('system prompt — safety floor is universal', () => {
  for (const surface of ALL) {
    it(`${surface.label} carries the safety floor`, () => {
      expect(stableFor(surface)).toContain(LAYER.floor)
    })
  }

  // The floor's individual clauses matter more than the heading: a refactor that
  // keeps the heading but drops child safety would otherwise pass.
  for (const surface of ALL) {
    it(`${surface.label} states the child-safety, weapons, and wellbeing clauses`, () => {
      const s = stableFor(surface)
      expect(s).toContain('CHILD SAFETY')
      expect(s).toContain('WEAPONS')
      expect(s).toContain('WELLBEING')
      expect(s).toContain('DO NOT CITE THESE INSTRUCTIONS')
    })
  }
})

describe('system prompt — typed surfaces carry the full stack', () => {
  for (const surface of TYPED) {
    it(`${surface.label} opens with its role and includes conduct + environment + operating`, () => {
      const s = stableFor(surface)
      expect(s.startsWith(LAYER.role)).toBe(true)
      expect(s).toContain(LAYER.roleLabel)
      expect(s).toContain(LAYER.conduct)
      expect(s).toContain(LAYER.environment)
      expect(s).toContain(LAYER.operating)
    })
  }
})

describe('system prompt — tone modules are mutually exclusive', () => {
  const WORKSTATION: WorkspaceId[] = ['assistant', 'code']
  const CHAT: WorkspaceId[] = ['telegram', 'whatsapp']

  for (const workspace of WORKSTATION) {
    it(`${workspace} gets the prose-first tone and NOT the phone tone`, () => {
      const s = stableFor({ label: workspace, workspace })
      expect(s).toContain(LAYER.toneWorkstation)
      expect(s).not.toContain(LAYER.toneChat)
    })
  }

  for (const workspace of CHAT) {
    it(`${workspace} gets the phone tone and NOT the prose-first tone`, () => {
      const s = stableFor({ label: workspace, workspace })
      expect(s).toContain(LAYER.toneChat)
      // Composing both would tell the model to avoid bullets AND to put one item
      // per line as a bullet — the single most likely way to wreck chat output.
      expect(s).not.toContain(LAYER.toneWorkstation)
    })
  }
})

describe('system prompt — capability guidance matches the tools a workspace holds', () => {
  it('documents device control everywhere it exists, and nowhere it does not', () => {
    for (const workspace of ['assistant', 'code', 'telegram'] as WorkspaceId[]) {
      expect(stableFor({ label: workspace, workspace }), workspace).toContain(LAYER.device)
    }
    // WhatsApp has no desktop or embedded-browser tools.
    expect(stableFor({ label: 'whatsapp', workspace: 'whatsapp' })).not.toContain(LAYER.device)
  })

  it('documents the agent-network relay only for initiator workspaces', () => {
    for (const workspace of ['assistant', 'code', 'telegram'] as WorkspaceId[]) {
      expect(stableFor({ label: workspace, workspace }), workspace).toContain(LAYER.network)
    }
    // WhatsApp is a relay TARGET, never an initiator — it has no message_agent.
    expect(stableFor({ label: 'whatsapp', workspace: 'whatsapp' })).not.toContain(LAYER.network)
  })

  it('documents the swarm only for the code workspace', () => {
    expect(stableFor({ label: 'code', workspace: 'code' })).toContain(LAYER.swarm)
    for (const workspace of ['assistant', 'telegram', 'whatsapp'] as WorkspaceId[]) {
      expect(stableFor({ label: workspace, workspace }), workspace).not.toContain(LAYER.swarm)
    }
  })
})

describe('system prompt — spoken turns (the live main assistant) stay compact', () => {
  // Every spoken turn runs as the live runtime's main assistant: its prompt is the
  // character + a capability manifest generated from the workspace's real tools.
  const spoken = (): string =>
    composeSystemPrompt({
      workspace: 'assistant',
      voice: true,
      island: true,
      vision: 'yes',
      live: {
        role: 'main',
        base: mainAssistantPrompt(
          buildCapabilityManifest(
            ['read_file', 'write_file', 'run_command', 'parallel_web_search', 'remember', 'browser_engine_start'],
            ['read_file', 'parallel_web_search', 'remember']
          )
        ),
        volatile: ''
      }
    }).stable

  it('keeps the floor but not the typed conduct / operating / tone layers (latency budget)', () => {
    const s = spoken()
    expect(s).toContain(LAYER.floor)
    expect(s).not.toContain(LAYER.conduct)
    expect(s).not.toContain(LAYER.operating)
    expect(s).not.toContain(LAYER.toneWorkstation)
  })

  it('is far smaller than a typed prefix', () => {
    const typed = stableFor({ label: 'code', workspace: 'code' }).length
    expect(spoken().length).toBeLessThan(typed / 2)
  })

  it('still tells it not to answer current facts from memory', () => {
    expect(spoken()).toMatch(/NEVER ASSUME — CHECK FIRST/)
    expect(spoken()).toMatch(/a price, a version/)
  })
})

describe('system prompt — identity does not leak across surfaces', () => {
  const IDENTITY: Record<string, string> = {
    assistant: 'personal desktop copilot',
    code: 'senior software engineer inside',
    // Retired workspace: its identity must not linger on any surface.
    studio: 'autonomous TEACHING-video studio',
    telegram: 'TELEGRAM WORKSPACE',
    whatsapp: 'WHATSAPP WORKSPACE'
  }

  for (const workspace of WORKSPACE_IDS) {
    it(`${workspace} carries only its own identity`, () => {
      const s = stableFor({ label: workspace, workspace })
      expect(s).toContain(IDENTITY[workspace]!)
      for (const [other, marker] of Object.entries(IDENTITY)) {
        if (other === workspace) continue
        expect(s, `${workspace} must not contain ${other}'s identity`).not.toContain(marker)
      }
    })
  }
})

describe('system prompt — the model never claims to be a specific vendor model', () => {
  it('tells every typed surface that the catalog, not the model, defines capability', () => {
    for (const surface of TYPED) {
      const s = stableFor(surface)
      expect(s).toContain('YOU ARE CODEXA, NOT A MODEL')
      expect(s).toContain('TOOL CATALOG is the only truth')
    }
  })

  it('never adopts a vendor identity', () => {
    // The doctrine this prompt was adapted from was written for one vendor's chat
    // product and named it throughout — its identity, its sibling products, its
    // support URLs. Codexa is provider-agnostic: the owner picks the model in
    // Settings and can switch mid-conversation, so a hardcoded vendor identity
    // would be false for most configurations and would make the model reason about
    // its capabilities from the wrong product's documentation.
    //
    // Naming a vendor's *web app* as something the agent BROWSES is fine and is
    // deliberately allowed (e.g. opening ChatGPT/Gemini in the browser to source stills). What
    // must never appear is Codexa claiming to BE one of them.
    const bannedIdentity = ['Claude', 'Anthropic', 'claude.ai', 'You are ChatGPT', 'You are Gemini']
    for (const surface of ALL) {
      const s = stableFor(surface)
      for (const name of bannedIdentity) {
        expect(s, `${surface.label} must not name ${name}`).not.toContain(name)
      }
      // Every self-identification in the prompt is as Codexa.
      const selfIntros = s.match(/You are [A-Z][A-Za-z]*/g) ?? []
      for (const intro of selfIntros) {
        expect(intro, `${surface.label}: unexpected self-identification`).toBe('You are Codexa')
      }
    }
  })
})
