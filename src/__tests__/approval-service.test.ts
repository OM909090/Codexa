import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { ApprovalService, type ApprovalContext } from '../main/chat/ApprovalService'
import type { ToolApprovalRequest } from '@shared/ipc'
import {
  UI_APPROVAL_WORKSPACE_IDS,
  WORKSPACE_AUTONOMY,
  WORKSPACE_IDS,
  autonomyFor,
  type WorkspaceId
} from '@shared/types'
import type { IEventBus } from '../main/contracts'

/**
 * THE APPROVAL GATE HAS TO BE TESTED, BECAUSE IT IS ONE `if`
 * ─────────────────────────────────────────────────────────
 * `ApprovalService` decides whether a destructive tool runs. It had ZERO unit
 * tests — `grep 'from.*ApprovalService'` across `src/__tests__` returned nothing
 * — while carrying the single most consequential predicate in the app. The
 * original rule was:
 *
 *     const uiDriven = req.workspace === 'assistant' || req.workspace === 'code'
 *     if (!uiDriven || !req.destructive) return Promise.resolve(true)
 *
 * Read plainly: *the workspaces with no human in the loop are the only ones with
 * no gate*. `whatsapp` — whose input is an external contact's message — got
 * `run_command` and `write_file` with no prompt, and `studio` shipped an Ask/Full
 * toggle the service never consulted. A one-line edit could disable prompting
 * everywhere and nothing would have failed.
 *
 * This file pins the whole matrix: per-workspace autonomy, the Full-Access
 * interaction, abort before/while pending, supersession, unknown-key respond, and
 * the pending timeout.
 */

const flush = (): Promise<void> => new Promise((r) => setImmediate(r))

interface BusCall {
  event: string
  args: unknown[]
}

function fakeBus(): { bus: IEventBus; calls: BusCall[] } {
  const calls: BusCall[] = []
  const bus = {
    emit: (event: string, ...args: unknown[]) => {
      calls.push({ event, args })
    },
    on: () => () => {},
    removeAllListeners: () => {}
  } as unknown as IEventBus
  return { bus, calls }
}

// Owner-privileges live in ApprovalContext, not on the IPC request — the
// per-workspace matrix below probes both, so the fixture must accept both.
function req(over: Partial<ToolApprovalRequest & ApprovalContext> = {}): ToolApprovalRequest & ApprovalContext {
  return {
    taskId: 't1',
    toolId: 'call_1',
    toolName: 'run_command',
    workspace: 'assistant',
    destructive: true,
    ...over
  }
}

describe('WORKSPACE_AUTONOMY — the policy table itself', () => {
  it('assigns an autonomy to every workspace (no implicit default)', () => {
    for (const ws of WORKSPACE_IDS) {
      expect(WORKSPACE_AUTONOMY[ws], `${ws} has no declared autonomy`).toBeDefined()
    }
  })

  it('fails CLOSED for unknown, empty and non-string workspaces', () => {
    for (const bad of ['', 'nope', 'ASSISTANT', 'whatsapp ', undefined, null, 42, {}]) {
      expect(autonomyFor(bad), `autonomyFor(${String(bad)})`).toBe('deny')
    }
  })

  it('keeps the UI-approval set and the prompt-autonomy set identical', () => {
    // The composer renders an Ask/Full toggle for exactly UI_APPROVAL_WORKSPACE_IDS.
    // If a workspace has a toggle but not 'prompt' autonomy, the toggle is
    // theatre — which is precisely what happened to `studio`.
    const prompts = WORKSPACE_IDS.filter((w) => WORKSPACE_AUTONOMY[w] === 'prompt')
    expect([...prompts].sort()).toEqual([...UI_APPROVAL_WORKSPACE_IDS].sort())
  })

  it('marks whatsapp and telegram as owner (auto-approve) bridges', () => {
    // OWNER OPT-IN: the WhatsApp agent now runs autonomously like the telegram
    // bridge — destructive tools auto-approve (audit-logged) with no prompt.
    // Pinned so a change to either is caught rather than sliding through.
    expect(WORKSPACE_AUTONOMY.whatsapp).toBe('owner')
    expect(WORKSPACE_AUTONOMY.telegram).toBe('owner')
  })
})

describe('ApprovalService.request — per-workspace matrix', () => {
  it('lets a NON-destructive tool through in every workspace, without prompting', async () => {
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus)
    for (const ws of WORKSPACE_IDS) {
      await expect(svc.request(req({ workspace: ws, destructive: false, toolName: 'read_file' }))).resolves.toBe(true)
    }
    expect(calls.filter((c) => c.event === 'tool:approval-request')).toHaveLength(0)
  })

  it('auto-approves a destructive tool on the whatsapp owner bridge, with no prompt', async () => {
    // External (non-privileged) WhatsApp contacts are denied destructive tools;
    // owner-privileged WhatsApp turns (wa-master / owner relay) auto-approve
    // without a prompt (audit-logged).
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus)
    await expect(svc.request(req({ workspace: 'whatsapp' }))).resolves.toBe(false)
    await expect(svc.request(req({ workspace: 'whatsapp', ownerPrivileged: true }))).resolves.toBe(true)
    // Never asked — denied for external contacts, auto-approved on the owner branch.
    expect(calls.filter((c) => c.event === 'tool:approval-request')).toHaveLength(0)
  })

  it('auto-approves on the whatsapp owner bridge regardless of the Full-Access flag', async () => {
    // The 'owner' branch resolves before the Full-Access check for owner-privileged
    // turns, while non-privileged contacts stay denied regardless of Full-Access.
    for (const probe of [undefined, (() => false) as (w: WorkspaceId) => boolean, (() => true) as (w: WorkspaceId) => boolean]) {
      const { bus } = fakeBus()
      const svc = new ApprovalService(bus, probe)
      await expect(svc.request(req({ workspace: 'whatsapp' }))).resolves.toBe(false)
      await expect(svc.request(req({ workspace: 'whatsapp', ownerPrivileged: true }))).resolves.toBe(true)
    }
  })

  it('denies a destructive tool for an UNKNOWN workspace (injected __workspace)', async () => {
    const { bus } = fakeBus()
    const svc = new ApprovalService(bus, () => true)
    await expect(svc.request(req({ workspace: 'hacked' as WorkspaceId }))).resolves.toBe(false)
    await expect(svc.request(req({ workspace: '' as WorkspaceId }))).resolves.toBe(false)
  })

  it('auto-approves on the owner bridge (telegram) without a prompt', async () => {
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus)
    await expect(svc.request(req({ workspace: 'telegram' }))).resolves.toBe(true)
    expect(calls.filter((c) => c.event === 'tool:approval-request')).toHaveLength(0)
  })

  it('PROMPTS for a destructive tool in every UI workspace', async () => {
    for (const ws of UI_APPROVAL_WORKSPACE_IDS) {
      const { bus, calls } = fakeBus()
      const svc = new ApprovalService(bus)
      const p = svc.request(req({ workspace: ws }))
      await flush()
      const asked = calls.filter((c) => c.event === 'tool:approval-request')
      expect(asked, `${ws} should prompt`).toHaveLength(1)
      svc.respond('t1', 'call_1', true)
      await expect(p).resolves.toBe(true)
    }
  })

  it('skips the prompt in a UI workspace when Full-Access is on', async () => {
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus, (ws) => ws === 'code')
    await expect(svc.request(req({ workspace: 'code' }))).resolves.toBe(true)
    expect(calls.filter((c) => c.event === 'tool:approval-request')).toHaveLength(0)
    // ...and still prompts for a workspace the toggle is OFF for.
    const p = svc.request(req({ workspace: 'assistant' }))
    await flush()
    expect(calls.filter((c) => c.event === 'tool:approval-request')).toHaveLength(1)
    svc.respond('t1', 'call_1', false)
    await expect(p).resolves.toBe(false)
  })

  it('propagates a CANCEL as not-approved', async () => {
    const { bus } = fakeBus()
    const svc = new ApprovalService(bus)
    const p = svc.request(req())
    await flush()
    svc.respond('t1', 'call_1', false)
    await expect(p).resolves.toBe(false)
  })
})

describe('ApprovalService — abort handling', () => {
  it('denies WITHOUT prompting when the signal is already aborted', async () => {
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus)
    const ctl = new AbortController()
    ctl.abort()
    await expect(svc.request(req(), ctl.signal)).resolves.toBe(false)
    expect(calls.filter((c) => c.event === 'tool:approval-request')).toHaveLength(0)
  })

  it('does not auto-approve a SAFE tool on an already-aborted task', async () => {
    // The safe-tool fast path still has to honour the abort, or a cancelled turn
    // keeps executing its remaining reads.
    const { bus } = fakeBus()
    const svc = new ApprovalService(bus)
    const ctl = new AbortController()
    ctl.abort()
    await expect(svc.request(req({ destructive: false }), ctl.signal)).resolves.toBe(false)
  })

  it('resolves a PENDING approval as denied when the task aborts mid-wait', async () => {
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus)
    const ctl = new AbortController()
    const p = svc.request(req(), ctl.signal)
    await flush()
    ctl.abort()
    await expect(p).resolves.toBe(false)
    // The renderer is told to dismiss the now-orphaned modal.
    expect(calls.filter((c) => c.event === 'tool:approval-resolved')).toHaveLength(1)
  })

  it('emits approval-resolved at most once when abort races respond', async () => {
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus)
    const ctl = new AbortController()
    const p = svc.request(req(), ctl.signal)
    await flush()
    svc.respond('t1', 'call_1', true)
    ctl.abort()
    await expect(p).resolves.toBe(true)
    expect(calls.filter((c) => c.event === 'tool:approval-resolved')).toHaveLength(0)
  })

  it('removes the aborted approval from pending so hasPending() clears', async () => {
    // Regression: the abort handler compared the pending entry to the inner
    // `resolve` instead of the stored `settle`, so the map entry leaked and
    // `hasPending()` stayed true forever — parking every future availability
    // probe on a prompt nobody can answer.
    const { bus } = fakeBus()
    const svc = new ApprovalService(bus)
    const ctl = new AbortController()
    const p = svc.request(req(), ctl.signal)
    await flush()
    expect(svc.hasPending?.()).toBe(true)
    ctl.abort()
    await expect(p).resolves.toBe(false)
    expect(svc.hasPending?.()).toBe(false)
  })
})

describe('ApprovalService — bookkeeping', () => {
  it('supersedes a duplicate key by denying the stale promise', async () => {
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus)
    const first = svc.request(req())
    await flush()
    const second = svc.request(req())
    await flush()
    await expect(first).resolves.toBe(false)
    expect(calls.filter((c) => c.event === 'tool:approval-resolved')).toHaveLength(1)
    svc.respond('t1', 'call_1', true)
    await expect(second).resolves.toBe(true)
  })

  it('ignores respond() for a key that was never pending', () => {
    const { bus } = fakeBus()
    const svc = new ApprovalService(bus)
    // Must not throw — a late/duplicate click from the renderer is normal.
    expect(() => svc.respond('nope', 'nope', true)).not.toThrow()
  })

  it('keys pending approvals by task AND tool id, so parallel calls stay distinct', async () => {
    const { bus } = fakeBus()
    const svc = new ApprovalService(bus)
    const a = svc.request(req({ toolId: 'call_a' }))
    const b = svc.request(req({ toolId: 'call_b' }))
    await flush()
    svc.respond('t1', 'call_b', true)
    svc.respond('t1', 'call_a', false)
    await expect(a).resolves.toBe(false)
    await expect(b).resolves.toBe(true)
  })
})

describe('ApprovalService — pending timeout', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('denies an approval nobody ever answers, instead of hanging the turn', async () => {
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus)
    const p = svc.request(req())
    await Promise.resolve()
    vi.advanceTimersByTime(5 * 60_000 + 1)
    await expect(p).resolves.toBe(false)
    expect(calls.filter((c) => c.event === 'tool:approval-resolved')).toHaveLength(1)
  })

  it('does not fire the timeout once the approval is answered', async () => {
    const { bus, calls } = fakeBus()
    const svc = new ApprovalService(bus)
    const p = svc.request(req())
    await Promise.resolve()
    svc.respond('t1', 'call_1', true)
    await expect(p).resolves.toBe(true)
    vi.advanceTimersByTime(10 * 60_000)
    expect(calls.filter((c) => c.event === 'tool:approval-resolved')).toHaveLength(0)
  })
})
