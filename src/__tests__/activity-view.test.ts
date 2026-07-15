import { describe, it, expect } from 'vitest'
import { deriveActivity, type ActivityView } from '../renderer/main/lib/deriveActivity'
import type { ChannelHealthMap } from '../renderer/main/hooks/useChannelHealth'
import { makeSessionId, WORKSPACE_IDS, type ActivitySnapshot, type ChannelHealth, type WorkspaceId } from '@shared/types'

/**
 * Headless coverage for defect 1.30 / §2.30 (Domain G) — the live activity view.
 * The presentation is wired in `ActivityPanel.tsx`, but the CONTRACT lives in
 * the pure {@link deriveActivity} selector so it is unit-testable without
 * React/DOM/IPC. It consumes the two live spine sources (the activity snapshot
 * ← `activity:changed`, and the channel-health map ← `channel:health`).
 *
 * Property 5 — channel health is observable: each channel's health maps to a
 *   stable label + tone, in a fixed voice → telegram → whatsapp order, and a
 *   channel that is not fully connected marks the view `degraded`.
 * Property 6 — session identity / no fabrication: only genuinely-live
 *   (running/error) sessions become rows; idle/empty inputs yield an empty view;
 *   and a bare `ws:<workspace>` placeholder NEVER leaks into `row.sessionId`
 *   (reusing `isRealSessionId`, the 8.3 invariant).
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

function ch(channel: ChannelHealth['channel'], status: ChannelHealth['status'], detail?: string, at = 1): ChannelHealth {
  return { channel, status, detail, at }
}

/** Build a ChannelHealthMap from a list (insertion order deliberately arbitrary). */
function healthMap(...entries: ChannelHealth[]): ChannelHealthMap {
  const map: ChannelHealthMap = {}
  for (const e of entries) map[e.channel] = e
  return map
}

describe('deriveActivity — live activity view-model (§2.30, Properties 5, 6)', () => {
  it('surfaces only running/error sessions as rows; idle sessions never become rows', () => {
    const asst = makeSessionId('assistant', 'a-1')
    const code = makeSessionId('code', 'c-1')
    const tg = makeSessionId('telegram', 't-1')
    const view = deriveActivity(
      [
        snap({ workspace: 'assistant', sessionId: asst, status: 'running', title: 'Explain repo', activity: 'read_file' }),
        snap({ workspace: 'code', sessionId: code, status: 'idle', title: 'Idle build' }),
        snap({ workspace: 'telegram', sessionId: tg, status: 'error', title: 'Chat', channel: 'telegram' })
      ],
      {}
    )

    // The idle 'code' session produced NO row; only running + error remain.
    expect(view.rows.map((r) => r.workspace)).toEqual(['assistant', 'telegram'])
    expect(view.rows.every((r) => r.status === 'running' || r.status === 'error')).toBe(true)
    expect(view.rows.find((r) => r.workspace === 'code')).toBeUndefined()
  })

  it('an empty snapshot AND empty health yields an empty view (no fabricated activity)', () => {
    const view = deriveActivity([], {})
    expect(view).toEqual<ActivityView>({ rows: [], channels: [], working: false, degraded: false })
  })

  it('an all-idle snapshot with no channels yields an empty view', () => {
    const view = deriveActivity(
      [
        snap({ workspace: 'assistant', sessionId: makeSessionId('assistant', 'a-1'), status: 'idle' }),
        snap({ workspace: 'code', sessionId: makeSessionId('code', 'c-1'), status: 'idle' })
      ],
      {}
    )
    expect(view.rows).toEqual([])
    expect(view.working).toBe(false)
    expect(view.degraded).toBe(false)
  })

  it('never leaks a bare ws:<workspace> placeholder into row.sessionId (real-id invariant)', () => {
    const view = deriveActivity(
      [snap({ workspace: 'assistant', sessionId: 'ws:assistant', status: 'running', title: 'Home' })],
      {}
    )
    expect(view.rows).toHaveLength(1)
    const row = view.rows[0]!
    // The placeholder is treated as "no id": sessionId is dropped and the key
    // falls back to the workspace — never the bare placeholder.
    expect(row.sessionId).toBeUndefined()
    expect(row.key).toBe('assistant')
    expect(PLACEHOLDERS).not.toContain(row.key)
  })

  it('copies a real session id and defaults title/activity/channel correctly', () => {
    const real = makeSessionId('whatsapp', 'w-9')
    const [row] = deriveActivity(
      [snap({ workspace: 'whatsapp', sessionId: real, status: 'running', channel: 'whatsapp' })],
      {}
    ).rows
    expect(row).toBeDefined()
    expect(row!.sessionId).toBe(real)
    expect(row!.key).toBe(real)
    expect(row!.title).toBe('Session') // default when snapshot carries no title
    expect(row!.activity).toBeUndefined() // absent → not fabricated
    expect(row!.channel).toBe('whatsapp')
  })

  it('maps session status → label + tone', () => {
    const view = deriveActivity(
      [
        snap({ workspace: 'assistant', sessionId: makeSessionId('assistant', 'a'), status: 'running' }),
        snap({ workspace: 'code', sessionId: makeSessionId('code', 'c'), status: 'error' })
      ],
      {}
    )
    const running = view.rows.find((r) => r.workspace === 'assistant')!
    const error = view.rows.find((r) => r.workspace === 'code')!
    expect(running.label).toBe('Working')
    expect(running.tone).toBe('active')
    expect(error.label).toBe('Error')
    expect(error.tone).toBe('error')
  })

  it('maps channel health status → label + tone (Property 5)', () => {
    const view = deriveActivity(
      [],
      healthMap(
        ch('voice', 'connected'),
        ch('telegram', 'degraded', 'high latency'),
        ch('whatsapp', 'disconnected')
      )
    )
    const byChannel = Object.fromEntries(view.channels.map((c) => [c.channel, c]))
    expect(byChannel.voice).toMatchObject({ status: 'connected', label: 'Connected', tone: 'active' })
    expect(byChannel.telegram).toMatchObject({ status: 'degraded', label: 'Degraded', tone: 'warn', detail: 'high latency' })
    expect(byChannel.whatsapp).toMatchObject({ status: 'disconnected', label: 'Disconnected', tone: 'error' })

    // Retrying maps to the warn tone + "Reconnecting" label.
    const retry = deriveActivity([], healthMap(ch('voice', 'retrying'))).channels[0]!
    expect(retry).toMatchObject({ status: 'retrying', label: 'Reconnecting', tone: 'warn' })
  })

  it('orders rows: running before error, then workspace order, then key', () => {
    // Fed in a deliberately scrambled order; two running assistant sessions test
    // the final key tie-break.
    const asstA = makeSessionId('assistant', 'a')
    const asstB = makeSessionId('assistant', 'b')
    const view = deriveActivity(
      [
        snap({ workspace: 'telegram', sessionId: makeSessionId('telegram', 't'), status: 'running' }),
        snap({ workspace: 'assistant', sessionId: makeSessionId('assistant', 'e'), status: 'error' }),
        snap({ workspace: 'code', sessionId: makeSessionId('code', 'c'), status: 'running' }),
        snap({ workspace: 'assistant', sessionId: asstB, status: 'running' }),
        snap({ workspace: 'assistant', sessionId: asstA, status: 'running' })
      ],
      {}
    )
    // running group first (assistant<code<telegram, assistant ties broken by key
    // asstA<asstB), then the error row last.
    expect(view.rows.map((r) => [r.workspace, r.status, r.key])).toEqual([
      ['assistant', 'running', asstA],
      ['assistant', 'running', asstB],
      ['code', 'running', makeSessionId('code', 'c')],
      ['telegram', 'running', makeSessionId('telegram', 't')],
      ['assistant', 'error', makeSessionId('assistant', 'e')]
    ])
  })

  it('orders channels voice → telegram → whatsapp regardless of insertion order', () => {
    // Insert in scrambled order; output must follow the canonical channel order.
    const view = deriveActivity(
      [],
      healthMap(ch('whatsapp', 'connected'), ch('voice', 'connected'), ch('telegram', 'connected'))
    )
    expect(view.channels.map((c) => c.channel)).toEqual(['voice', 'telegram', 'whatsapp'])
  })

  it('working is true iff a session is running', () => {
    const errorOnly = deriveActivity(
      [snap({ workspace: 'assistant', sessionId: makeSessionId('assistant', 'a'), status: 'error' })],
      {}
    )
    expect(errorOnly.working).toBe(false)

    const withRunning = deriveActivity(
      [
        snap({ workspace: 'assistant', sessionId: makeSessionId('assistant', 'a'), status: 'error' }),
        snap({ workspace: 'code', sessionId: makeSessionId('code', 'c'), status: 'running' })
      ],
      {}
    )
    expect(withRunning.working).toBe(true)
  })

  it('degraded is true iff a channel is not fully connected (Property 5)', () => {
    expect(deriveActivity([], healthMap(ch('voice', 'connected'), ch('telegram', 'connected'))).degraded).toBe(false)
    expect(deriveActivity([], healthMap(ch('voice', 'connected'), ch('telegram', 'degraded'))).degraded).toBe(true)
    expect(deriveActivity([], healthMap(ch('whatsapp', 'disconnected'))).degraded).toBe(true)
    expect(deriveActivity([], healthMap(ch('voice', 'retrying'))).degraded).toBe(true)
    // No channels reported at all → not degraded (nothing known to be down).
    expect(deriveActivity([], {}).degraded).toBe(false)
  })

  it('generative: no placeholder ever leaks into a row, empties stay empty, and only running/error surface', () => {
    const statuses: ActivitySnapshot['status'][] = ['idle', 'running', 'error']
    let uuid = 0
    for (let iter = 0; iter < 250; iter++) {
      const snapshot: ActivitySnapshot[] = []
      const realIds = new Set<string>()
      for (const ws of WORKSPACE_IDS) {
        const roll = Math.floor(Math.random() * 4) // 0 = none
        if (roll === 0) continue
        const status = statuses[iter % statuses.length]!
        // roll 3 leaks the bare placeholder; otherwise a real id (or none).
        const real = makeSessionId(ws, `u${uuid++}`)
        const sessionId = roll === 3 ? `ws:${ws}` : roll === 2 ? undefined : real
        if (roll === 1) realIds.add(real)
        snapshot.push(snap({ workspace: ws, sessionId, status, title: ws }))
      }
      const channels = [ch('voice', Math.random() < 0.5 ? 'connected' : 'degraded')]
      const includeChannels = iter % 2 === 0
      const view = deriveActivity(snapshot, includeChannels ? healthMap(...channels) : {})

      for (const row of view.rows) {
        // Only genuinely-live sessions ever become rows.
        expect(row.status === 'running' || row.status === 'error').toBe(true)
        // A placeholder never leaks into the id (it may be dropped to
        // undefined) nor the key.
        if (row.sessionId !== undefined) expect(PLACEHOLDERS).not.toContain(row.sessionId)
        expect(PLACEHOLDERS).not.toContain(row.key)
        // Any real id present must be one we actually fed in.
        if (row.sessionId !== undefined) expect(realIds.has(row.sessionId)).toBe(true)
        // The key is either the real id or the workspace fallback.
        expect(row.key === row.sessionId || row.key === row.workspace).toBe(true)
      }

      // No live session AND no channels → a completely empty view.
      const anyLive = snapshot.some((s) => s.status === 'running' || s.status === 'error')
      if (!anyLive && !includeChannels) {
        expect(view).toEqual<ActivityView>({ rows: [], channels: [], working: false, degraded: false })
      }
      // working/degraded stay consistent with the inputs.
      expect(view.working).toBe(view.rows.some((r) => r.status === 'running'))
      expect(view.degraded).toBe(view.channels.some((c) => c.status !== 'connected'))
    }
  })
})
