import { describe, it, expect } from 'vitest'
import { deriveFleet, type FleetEntry } from '../renderer/main/lib/deriveFleet'
import type { SessionStateEntry } from '@shared/ipc'
import { makeSessionId, WORKSPACE_IDS, type ActivitySnapshot, type WorkspaceId } from '@shared/types'

/**
 * Headless coverage for defect 1.29 / §2.29 (Domain G) — the Dashboard fleet
 * must bind to REAL session ids, never a synthesized `ws:${workspace}`
 * placeholder, and must NOT surface a cron surface (no cron data source exists).
 *
 * The fleet derivation is extracted as the pure {@link deriveFleet} selector so
 * the session-identity contract is unit-testable without React/DOM/IPC.
 *
 * Property 6 — session identity / no divergence: for every fleet entry, the id
 *   the card is keyed off SHALL equal a genuine backend session id (the one the
 *   sidebar/orchestrator use: `ws:<workspace>-<uuid>`), never a placeholder that
 *   refers to no real session.
 */

/** The exact bare placeholders the old Dashboard synthesized (defect 1.29). */
const PLACEHOLDERS = WORKSPACE_IDS.map((w) => `ws:${w}`)

function snap(partial: Partial<ActivitySnapshot> & { workspace: WorkspaceId }): ActivitySnapshot {
  return {
    workspace: partial.workspace,
    sessionId: partial.sessionId,
    status: partial.status ?? 'idle',
    title: partial.title,
    activity: partial.activity,
    channel: partial.channel,
    updatedAt: partial.updatedAt ?? 1
  }
}

function state(partial: Partial<SessionStateEntry> & { workspace: WorkspaceId; sessionId: string }): SessionStateEntry {
  return {
    sessionId: partial.sessionId,
    workspace: partial.workspace,
    status: partial.status ?? 'idle',
    title: partial.title ?? 'Session',
    toolCount: partial.toolCount ?? 0
  }
}

/** A fleet entry id is legitimate iff it is a real `ws:<workspace>-<uuid>` id. */
function assertRealId(entry: FleetEntry): void {
  // A genuine id legitimately starts with `ws:` — but must carry the
  // `-<uuid>` suffix; the bug was the BARE `ws:<workspace>` form.
  expect(entry.sessionId).not.toBe(`ws:${entry.workspace}`)
  expect(PLACEHOLDERS).not.toContain(entry.sessionId)
  expect(entry.sessionId.startsWith(`ws:${entry.workspace}-`)).toBe(true)
}

describe('deriveFleet — Dashboard fleet binds to real session ids (defect 1.29, Property 6)', () => {
  it('binds every fleet entry to a real session id from its inputs (no ws:<workspace> placeholder)', () => {
    const asst = makeSessionId('assistant', 'aaaa-1111')
    const code = makeSessionId('code', 'bbbb-2222')
    const snapshot: ActivitySnapshot[] = [
      snap({ workspace: 'assistant', sessionId: asst, status: 'running', title: 'Explain repo', activity: 'read_file' }),
      snap({ workspace: 'code', sessionId: code, status: 'idle', title: 'Fix build' })
    ]
    const sessions: SessionStateEntry[] = [
      state({ workspace: 'assistant', sessionId: asst, status: 'running', title: 'Explain repo', toolCount: 3 }),
      state({ workspace: 'code', sessionId: code, status: 'idle', title: 'Fix build', toolCount: 7 })
    ]

    const fleet = deriveFleet(snapshot, sessions)

    expect(fleet).toHaveLength(2)
    const inputIds = new Set([...sessions.map((s) => s.sessionId), asst, code])
    for (const entry of fleet) {
      assertRealId(entry)
      // Anti-fabrication: the id must be one that appeared in the inputs.
      expect(inputIds.has(entry.sessionId)).toBe(true)
    }
    // The bound id equals the genuine backend id for that workspace (no divergence).
    expect(fleet.find((f) => f.workspace === 'assistant')?.sessionId).toBe(asst)
    expect(fleet.find((f) => f.workspace === 'code')?.sessionId).toBe(code)
  })

  it('maps status/workspace/title/toolCount/activity correctly (snapshot overlays session-state)', () => {
    const asst = makeSessionId('assistant', 'aaaa-1111')
    // Session-state carries the tool count; the live snapshot is authoritative
    // for status/title/activity.
    const sessions = [state({ workspace: 'assistant', sessionId: asst, status: 'idle', title: 'Old title', toolCount: 5 })]
    const snapshot = [
      snap({ workspace: 'assistant', sessionId: asst, status: 'running', title: 'Live title', activity: 'web_search' })
    ]

    const [entry] = deriveFleet(snapshot, sessions)
    expect(entry).toBeDefined()
    expect(entry!.workspace).toBe('assistant')
    expect(entry!.sessionId).toBe(asst)
    expect(entry!.status).toBe('running') // from the live snapshot
    expect(entry!.title).toBe('Live title') // from the live snapshot
    expect(entry!.activity).toBe('web_search') // from the live snapshot
    expect(entry!.toolCount).toBe(5) // from session-state
  })

  it('an empty snapshot AND empty session list yields an empty fleet (no fabricated entries)', () => {
    expect(deriveFleet([], [])).toEqual([])
  })

  it('never fabricates an entry from a status-only signal: a leaked bare placeholder id is dropped', () => {
    // Simulate the OLD bug's input shape: a workspace known only via a
    // status-like entry whose id is the bare `ws:<workspace>` placeholder, with
    // no real id from either source. It must NOT produce a fleet card.
    const sessions = [state({ workspace: 'telegram', sessionId: 'ws:telegram', status: 'running', title: 'Chat' })]
    const snapshot = [snap({ workspace: 'telegram', status: 'running', title: 'Chat' })] // sessionId undefined

    expect(deriveFleet(snapshot, sessions)).toEqual([])
  })

  it('uses the real id when one source has it even if the other leaked a placeholder', () => {
    const real = makeSessionId('telegram', 'cccc-3333')
    const sessions = [state({ workspace: 'telegram', sessionId: 'ws:telegram', status: 'running', title: 'Chat', toolCount: 2 })]
    const snapshot = [snap({ workspace: 'telegram', sessionId: real, status: 'running', title: 'Chat', activity: 'send' })]

    const fleet = deriveFleet(snapshot, sessions)
    expect(fleet).toHaveLength(1)
    assertRealId(fleet[0]!)
    expect(fleet[0]!.sessionId).toBe(real)
  })

  it('yields a real-id entry from session-state alone when the snapshot lacks that workspace', () => {
    const code = makeSessionId('code', 'dddd-4444')
    const fleet = deriveFleet([], [state({ workspace: 'code', sessionId: code, status: 'idle', title: 'Build', toolCount: 9 })])
    expect(fleet).toHaveLength(1)
    assertRealId(fleet[0]!)
    expect(fleet[0]!.toolCount).toBe(9)
  })

  it('yields a real-id entry from a snapshot alone (toolCount defaults to 0) when session-state lacks it', () => {
    const wa = makeSessionId('whatsapp', 'eeee-5555')
    const fleet = deriveFleet([snap({ workspace: 'whatsapp', sessionId: wa, status: 'running', title: 'DM', channel: 'whatsapp' })], [])
    expect(fleet).toHaveLength(1)
    assertRealId(fleet[0]!)
    expect(fleet[0]!.toolCount).toBe(0)
  })

  it('does not surface any cron-derived entry (no cron data source): fleet ids only come from session sources', () => {
    // Guards the §2.29 "no cron surface" clause at the data level: deriveFleet's
    // only inputs are the activity snapshot + session-state, so nothing cron-like
    // can appear. There is no cron input parameter to pass.
    const asst = makeSessionId('assistant', 'ffff-6666')
    const fleet = deriveFleet(
      [snap({ workspace: 'assistant', sessionId: asst, status: 'idle', title: 'Home' })],
      [state({ workspace: 'assistant', sessionId: asst, status: 'idle', title: 'Home', toolCount: 0 })]
    )
    for (const entry of fleet) assertRealId(entry)
  })

  it('generative: across randomized inputs, no entry is ever a placeholder and empties stay empty', () => {
    let uuid = 0
    for (let iter = 0; iter < 200; iter++) {
      const snapshot: ActivitySnapshot[] = []
      const sessions: SessionStateEntry[] = []
      for (const ws of WORKSPACE_IDS) {
        // Randomly: no entry, a real-id entry, or a leaked bare-placeholder entry.
        const roll = Math.floor(Math.random() * 4)
        const real = makeSessionId(ws, `u${uuid++}`)
        if (roll === 1 || roll === 3) {
          sessions.push(state({ workspace: ws, sessionId: roll === 3 ? `ws:${ws}` : real, status: 'running', title: ws, toolCount: iter % 5 }))
        }
        if (roll === 2 || roll === 3) {
          snapshot.push(snap({ workspace: ws, sessionId: roll === 3 ? undefined : real, status: 'idle', title: ws }))
        }
      }

      const fleet = deriveFleet(snapshot, sessions)
      for (const entry of fleet) {
        // Never a bare placeholder; always a genuine id from the inputs.
        expect(PLACEHOLDERS).not.toContain(entry.sessionId)
        expect(entry.sessionId).not.toBe(`ws:${entry.workspace}`)
      }
      if (snapshot.length === 0 && sessions.every((s) => s.sessionId === `ws:${s.workspace}`)) {
        // Only placeholder/absent ids on both sides → no fabricated entries.
        expect(fleet).toEqual([])
      }
    }
  })
})
