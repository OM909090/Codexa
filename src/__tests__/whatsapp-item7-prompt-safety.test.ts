/**
 * WhatsApp item 7 — prompt + safety consistency.
 *
 * Pins the Item 7 batch (NOT RUN — no node_modules in this extracted copy, so
 * run with `npm test` on the owner's side):
 *
 *   (a) WHATSAPP_MEMORY (full) and WHATSAPP_MEMORY_COMPACT carry the knowledge
 *       evidence paragraph / one-liner copied from the owner prompt's MEMORY
 *       block, adapted to per-chat knowledge — cite the evidence line, a stale
 *       or contradicted node is a LEAD not a fact, get_source before asserting,
 *       "updated" is not "verified".
 *   (b) The WhatsApp prompt never teaches `run_command` — full tier
 *       (toolUseText), compact tier, and the working-directory note all gate
 *       it per workspace. The runtime gate it matches: `run_command` is in
 *       WHATSAPP_WITHHELD (ToolRegistry) and absent from its `workspaces`
 *       list (ShellTools), so non-privileged WhatsApp never gets it; wa-master
 *       composes on the assistant base and keeps it.
 *   (c) Approval, stated as the runtime enforces it: WORKSPACE_AUTONOMY
 *       reads 'owner' for WhatsApp, but ApprovalService only auto-approves an
 *       OWNER-PRIVILEGED turn — a contact-driven turn is REFUSED for
 *       destructive calls. So the contact prompt carries the corrected
 *       "APPROVAL ON THIS CHANNEL" line and NO auto-approval claim, while the
 *       wa-master appendix carries the "AUTO-APPROVAL (owner-privileged)"
 *       line. The old "every tool call runs immediately" line is gone from
 *       the WhatsApp role (Telegram keeps its line — its autonomy really is
 *       owner auto-approve).
 *   (d) wa-master keeps the assistant role + device/relay/schedule/issue/
 *       launch layers AND gains the WhatsApp toolkit/scope/brevity appendix
 *       (WHATSAPP_READ_TOOLS + hard scope rule + chatBatching + brevity),
 *       with the master-console scope correction (never messages a contact
 *       directly) — and WITHOUT the WhatsApp "nothing parallel" layer, so the
 *       assistant launch layer stays authoritative.
 *   (e) The WhatsApp role states the verified media limits: video is ONE
 *       still frame, audio is transcript-only, documents are truncated
 *       excerpts (or by name only), no OCR / automatic caption. Video stays
 *       single-frame: the bridge carries no duration metadata, so a
 *       start/middle/end split cannot be aimed without inventing it.
 *   (f) `whatsapp_search_history` EXISTS as a workspace-core tool — just not
 *       in MessagingTools.ts: it lives in `createWhatsAppHistoryTools`
 *       (WhatsAppMasterTools.ts), workspaces ['whatsapp'], chat-bound. The
 *       turn header advertises it only when `historySearch` is true.
 */
import { describe, expect, it } from 'vitest'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import { createWhatsAppHistoryTools } from '../main/agent/tools/builtin/WhatsAppMasterTools'
import { buildWhatsAppTurnPrompt, type WaTurnPromptInput } from '../main/services/whatsapp/waContext'
import type { WaArchive } from '../main/services/whatsapp/waStore'
import type { WorkspaceId } from '@shared/types'

function stableFor(
  workspace: WorkspaceId,
  overrides: { compact?: boolean; ownerPrivileged?: boolean } = {}
): string {
  return composeSystemPrompt({
    workspace,
    voice: false,
    island: false,
    cwd: '/project',
    vision: 'yes',
    agentPrivateDir: '/agent/private',
    agentSharedDir: '/agent/shared',
    ...overrides
  }).stable
}

describe('item 7a — knowledge evidence in WhatsApp memory', () => {
  it('full WhatsApp memory carries the evidence paragraph, scoped to this chat', () => {
    const stable = stableFor('whatsapp')
    expect(stable).toContain('KNOWLEDGE EVIDENCE')
    expect(stable).toContain('a recalled fact from this chat carries an evidence line')
    expect(stable).toContain('stale or contradicted node is a LEAD, not a fact')
    expect(stable).toContain('get_source')
    expect(stable).toContain('"updated" is not "verified"')
  })

  it('compact WhatsApp memory carries the evidence one-liner', () => {
    const stable = stableFor('whatsapp', { compact: true })
    expect(stable).toContain('KNOWLEDGE EVIDENCE')
    expect(stable).toContain('a stale or contradicted node is a lead, not a fact')
    expect(stable).toContain('get_source')
  })
})

describe('item 7b — WhatsApp is never taught run_command', () => {
  it('the full-tier WhatsApp prompt never names run_command', () => {
    const stable = stableFor('whatsapp')
    expect(stable).not.toContain('run_command')
    expect(stable).toContain('file lookup only')
  })

  it('the compact-tier WhatsApp prompt never names run_command either', () => {
    const stable = stableFor('whatsapp', { compact: true })
    expect(stable).not.toContain('run_command')
    expect(stable).toContain('There is no shell on this channel')
  })

  it('owner surfaces still teach run_command (control: the gate is per-workspace)', () => {
    expect(stableFor('assistant')).toContain('run_command')
    expect(stableFor('code')).toContain('run_command')
    expect(stableFor('telegram')).toContain('run_command')
  })

  it('wa-master keeps run_command — it composes on the assistant base', () => {
    expect(stableFor('whatsapp', { ownerPrivileged: true })).toContain('run_command')
  })
})

describe('item 7c — approval, stated as the runtime enforces it', () => {
  it('the contact WhatsApp prompt refuses destructive calls and claims no auto-approval', () => {
    const stable = stableFor('whatsapp')
    expect(stable).toContain('APPROVAL ON THIS CHANNEL')
    expect(stable).toContain('refused outright on this channel')
    expect(stable).not.toContain('AUTO-APPROVAL')
    expect(stable).not.toContain('every tool call runs immediately')
  })

  it('telegram keeps its auto-approve line (its autonomy really is owner)', () => {
    const stable = stableFor('telegram')
    expect(stable).toContain('NO APPROVAL PROMPTS HERE: every tool call runs immediately')
  })
})

describe('item 7d — wa-master keeps assistant layers AND the WhatsApp appendix', () => {
  it('wa-master keeps the assistant role and launch/relay layers', () => {
    const stable = stableFor('whatsapp', { ownerPrivileged: true })
    expect(stable).toContain('personal desktop copilot')
    expect(stable).toContain('WHAT YOU CAN LAUNCH: a team of subagents')
    expect(stable).toContain('AGENT NETWORK (message_agent)')
  })

  it('wa-master gains the WhatsApp toolkit, scope rule, batching and brevity', () => {
    const stable = stableFor('whatsapp', { ownerPrivileged: true })
    expect(stable).toContain('WHATSAPP TOOLKIT')
    expect(stable).toContain('HARD SCOPE RULE')
    expect(stable).toContain('BREVITY IS THE JOB')
    expect(stable).toContain('DELIVER EXACTLY ONE HUMAN-LIKE FINAL ANSWER')
  })

  it('wa-master does NOT get the WhatsApp "nothing parallel" layer', () => {
    const stable = stableFor('whatsapp', { ownerPrivileged: true })
    expect(stable).not.toContain('nothing parallel')
  })

  it('wa-master states auto-approval for THIS console only, with the master scope correction', () => {
    const stable = stableFor('whatsapp', { ownerPrivileged: true })
    expect(stable).toContain('AUTO-APPROVAL (owner-privileged)')
    expect(stable).toContain('MASTER CONSOLE SCOPE')
    expect(stable).toContain('wa_master_assign_task')
  })

  it('the contact prompt gets no wa-master appendix', () => {
    const stable = stableFor('whatsapp')
    expect(stable).not.toContain('whatsapp_toolkit')
    expect(stable).not.toContain('MASTER CONSOLE SCOPE')
  })
})

describe('item 7e — media limits in the WhatsApp role', () => {
  it('states video = one still frame, audio = transcript only, no OCR/caption', () => {
    const stable = stableFor('whatsapp')
    expect(stable).toContain('MEDIA LIMITS')
    expect(stable).toContain('ONE still frame')
    expect(stable).toContain('TRANSCRIPT')
    expect(stable).toContain('truncated excerpt')
    expect(stable).toContain('no OCR')
  })

  it('does not add the media block to telegram', () => {
    expect(stableFor('telegram')).not.toContain('MEDIA LIMITS')
  })
})

describe('item 7f — whatsapp_search_history exists and advertising matches reality', () => {
  it('the history tools exist as workspace-core tools (WhatsAppMasterTools, not MessagingTools)', () => {
    const archive = { search: () => [], window: () => [] } as unknown as WaArchive
    const tools = createWhatsAppHistoryTools({ archive, ownerName: () => 'Om' })
    const search = tools.find((t) => t.name === 'whatsapp_search_history')
    const context = tools.find((t) => t.name === 'whatsapp_message_context')
    expect(search).toBeDefined()
    expect(context).toBeDefined()
    expect(search!.workspaces).toEqual(['whatsapp'])
    expect(context!.workspaces).toEqual(['whatsapp'])
  })

  it('the turn header advertises whatsapp_search_history only when historySearch is true', () => {
    const base: WaTurnPromptInput = {
      kind: 'dm',
      ownerName: 'Om',
      chatJid: '123@s.whatsapp.net',
      chatName: 'Ana',
      sender: { name: 'Ana', jid: '123@s.whatsapp.net', isOwner: false },
      text: 'as we discussed, what did we decide?',
      context: { mode: 'none', lines: [], omitted: 0, newestTs: 0 }
    }
    expect(buildWhatsAppTurnPrompt({ ...base, historySearch: true })).toContain('whatsapp_search_history')
    expect(buildWhatsAppTurnPrompt(base)).not.toContain('whatsapp_search_history')
  })
})
