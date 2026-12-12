import { describe, expect, it } from 'vitest'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import { buildCapabilityManifest, mainAssistantPrompt, workerPrompt } from '../main/live/prompts'
import { memberPrompt } from '../main/team/teamPrompts'
import { buildMasterTurnPrompt } from '../main/services/whatsapp/master/masterPrompts'
import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import type { TeamMemberView, TeamView } from '@shared/team'

describe('workspace system instructions — system principles & environment sandbox', () => {
  const EXPECTED_SANDBOX_TAG: Record<WorkspaceId, RegExp> = {
    assistant: /ENVIRONMENT SANDBOX \(Assistant\)/,
    code: /ENVIRONMENT SANDBOX \(Code\)/,
    telegram: /ENVIRONMENT SANDBOX \(Telegram/,
    whatsapp: /ENVIRONMENT SANDBOX \(WhatsApp/
  }

  for (const ws of WORKSPACE_IDS) {
    it(`${ws} carries its workspace-specific environment sandbox and system principles in full and compact tiers`, () => {
      const full = composeSystemPrompt({
        workspace: ws,
        voice: false,
        island: false,
        cwd: '/project',
        vision: 'yes',
        compact: false,
        agentPrivateDir: '/agent/private',
        agentSharedDir: '/agent/shared'
      }).stable
      const compact = composeSystemPrompt({
        workspace: ws,
        voice: false,
        island: false,
        cwd: '/project',
        vision: 'yes',
        compact: true,
        agentPrivateDir: '/agent/private',
        agentSharedDir: '/agent/shared'
      }).stable

      expect(full).toContain('inside a layered environment sandbox')
      expect(full).not.toContain('not a web chat or sandbox')
      expect(full).toMatch(EXPECTED_SANDBOX_TAG[ws])
      expect(full).toContain('SYSTEM PRINCIPLES:')
      expect(compact).toMatch(EXPECTED_SANDBOX_TAG[ws])
      expect(compact).toContain('SYSTEM PRINCIPLES:')
      expect(full.length, `${ws} full prompt must stay <= 22 KB`).toBeLessThanOrEqual(22_000)
      expect(compact.length, `${ws} compact prompt must be smaller than full`).toBeLessThan(full.length)
    })
  }

  it('whatsapp contact surface enforces strict external isolation with zero shell/browser/desktop/relay leakage', () => {
    const { stable } = composeSystemPrompt({
      workspace: 'whatsapp',
      voice: false,
      island: false,
      vision: 'no'
    })
    expect(stable).toMatch(/NO shell/i)
    expect(stable).toMatch(/NO browser\/desktop\/relays/i)
    expect(stable).not.toContain('COMPUTER / DESKTOP (Cua Driver)')
    expect(stable).not.toContain('AGENT NETWORK (message_agent)')
  })

  it('whatsapp master console carries its owner-privileged sandbox and dispatch-gate boundary', () => {
    const { stable } = composeSystemPrompt({
      workspace: 'whatsapp',
      voice: false,
      island: false,
      vision: 'yes',
      ownerPrivileged: true
    })
    expect(stable).toContain('SANDBOX (Master Console):')
    expect(stable).toContain('direct contact sends are blocked at')

    const turn = buildMasterTurnPrompt({
      ownerName: 'Owner',
      text: 'check messages from Alice',
      connection: 'connected',
      workers: 2,
      waitingApproval: 0
    })
    expect(turn).toContain('Environment sandbox:')
    expect(turn).toContain('wa_master_assign_task')
    expect(turn).toContain('codexa.db blocked')
  })

  it('live voice main assistant and background worker carry explicit sandbox and handoff principles', () => {
    const manifest = buildCapabilityManifest(
      ['read_file', 'write_file', 'run_command', 'parallel_web_search'],
      ['read_file', 'parallel_web_search']
    )
    const main = mainAssistantPrompt(manifest)
    expect(main).toContain('isolated environment sandbox with explicit grants')
    expect(main).toContain('never fabricate results')

    const worker = workerPrompt({
      ordinal: 1,
      title: 'Inspect config',
      grants: [],
      sandbox: { root: '/tmp/task-1', writeRoots: ['/tmp/task-1'], readRoots: ['/project'] },
      hasBrowser: false,
      hasComputer: false
    })
    expect(worker).toContain('YOU RUN IN AN ENVIRONMENT SANDBOX')
    expect(worker).toContain('Sensitive credential stores')
    expect(worker).toContain('Never attempt to bypass sandbox or grant boundaries')
    expect(worker).toContain('commands run and their pass/fail result')
  })

  it('team subagent prompt enforces file-ownership sandbox and complete parent handoff', () => {
    const member = {
      agentId: 'worker-1',
      name: 'Backend Worker',
      role: 'Implement API validation',
      brief: 'Harden request parsing',
      owns: ['src/api/parse.ts'],
      privateDir: '/tmp/team/worker-1',
      status: 'running',
      stage: 'implementing',
      startedAt: Date.now()
    } as unknown as TeamMemberView
    const team = {
      teamId: 'team-1',
      title: 'API Hardening',
      goal: 'Validate all inputs',
      dir: '/tmp/team',
      mode: 'default',
      status: 'active',
      createdAt: Date.now(),
      members: [member]
    } as unknown as TeamView

    const block = memberPrompt(team, member)
    expect(block).toContain('ENVIRONMENT SANDBOX & SYSTEM PRINCIPLES')
    expect(block).toContain('FINISH (COMPLETE HANDOFF)')
    expect(block).toContain('verification commands run and their real pass/fail results')

    const composed = composeSystemPrompt({
      workspace: 'code',
      voice: false,
      island: false,
      cwd: '/project',
      vision: 'yes',
      teamBlock: block,
      agentPrivateDir: '/agent/private',
      agentSharedDir: '/agent/shared'
    }).stable
    expect(composed).toContain('<safety_floor>')
    expect(composed).toContain('ENVIRONMENT SANDBOX (Code)')
    expect(composed).toContain('FINISH (COMPLETE HANDOFF)')
  })
})
