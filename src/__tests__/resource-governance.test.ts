import { describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { ClawHubClient } from '../main/marketplace/ClawHubClient'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { IChatService, IConfigService } from '../main/contracts'

// ── Resource governance: unbounded-growth guards ─────────────────────────────
//
// These lock in two lazy-eviction fixes that keep long-running (24/7) state from
// growing without bound:
//   1. WhatsAppBridge.takeoverUntil — owner-reply cooldown holds are now evicted
//      once they lapse (read-time), plus a bulk sweep once the map is large.
//   2. ClawHubClient.cache — the query|sort|cursor-keyed page cache now prunes
//      expired entries and enforces a hard size cap.

const JID = '15550009999@s.whatsapp.net'

/** Minimal ChatService — auto-reply is disabled in these tests so a turn never
 *  actually starts; only the eviction path at the top of process() is exercised. */
class NoopChat implements IChatService {
  async start(): Promise<{ taskId: string }> {
    return { taskId: 'noop' }
  }
  cancel(): void {}
  cancelWorkspace(): void {}
  isTaskActive(): boolean { return false }
  clearSessionMemory(): void {}
  resetConversation(): string {
    return 'noop'
  }
}

/** Config with WhatsApp auto-reply OFF: process() reaches the takeover-eviction
 *  block then returns before starting a turn — so no agent round-trip is needed. */
function makeConfig(): IConfigService {
  const settings = defaultSettings()
  settings.whatsapp = { ...settings.whatsapp, enabled: false, autoReply: false, allowedJids: [], allowAll: true }
  return {
    get: () => settings,
    redacted: () => settings,
    save: (patch: DeepPartialSettings): Settings => {
      if (patch.whatsapp) Object.assign(settings.whatsapp, patch.whatsapp)
      return settings
    },
    lastChange: () => null
  }
}

/** Drive one inbound message through the bridge's real entry point and await its
 *  per-JID lane so process() (and its eviction block) has fully run. */
async function deliver(bridge: WhatsAppBridge, jid: string): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b = bridge as any
  b.onInbound({
    type: 'message',
    id: `m-${Math.random()}`,
    chatJid: jid,
    sender: jid,
    senderUser: jid.split('@')[0],
    senderName: 'T',
    fromMe: false,
    isGroup: false,
    chatName: '',
    content: 'hi',
    timestamp: Date.now(),
    mediaType: '',
    filename: '',
    mentions: []
  })
  const lane = b.lanes.get(jid) as Promise<void> | undefined
  if (lane) await lane
}

describe('WhatsApp takeoverUntil eviction', () => {
  it('evicts a lapsed takeover hold when the JID is next processed', async () => {
    const bridge = new WhatsAppBridge(makeConfig(), new NoopChat() as unknown as IChatService, new EventBus())
    await bridge.start()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    // A hold whose cooldown already lapsed (in the past).
    b.takeoverUntil.set(JID, Date.now() - 1_000)
    expect(b.takeoverUntil.has(JID)).toBe(true)

    await deliver(bridge, JID)

    // The lapsed entry is gone — it no longer lingers until a full disconnect.
    expect(b.takeoverUntil.has(JID)).toBe(false)
    await bridge.stop()
  })

  it('keeps an ACTIVE takeover hold (does not evict a live cooldown)', async () => {
    const bridge = new WhatsAppBridge(makeConfig(), new NoopChat() as unknown as IChatService, new EventBus())
    await bridge.start()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    // A hold still in its cooldown window (far future).
    b.takeoverUntil.set(JID, Date.now() + 5 * 60_000)

    await deliver(bridge, JID)

    // Still present — an in-flight owner-takeover must not be dropped early.
    expect(b.takeoverUntil.has(JID)).toBe(true)
    await bridge.stop()
  })

  it('opportunistically sweeps ALL lapsed holds once the map grows past the bound', async () => {
    const bridge = new WhatsAppBridge(makeConfig(), new NoopChat() as unknown as IChatService, new EventBus())
    await bridge.start()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    const past = Date.now() - 1_000
    // 300 stale holds (> the 256 sweep threshold) plus one for the delivering JID.
    for (let i = 0; i < 300; i++) b.takeoverUntil.set(`sweep-${i}@s.whatsapp.net`, past)
    b.takeoverUntil.set(JID, past)
    expect(b.takeoverUntil.size).toBe(301)

    await deliver(bridge, JID)

    // Delivering evicts the JID's own entry, trips the size guard, and sweeps
    // every other lapsed hold in one pass → the map is fully drained.
    expect(b.takeoverUntil.size).toBe(0)
    await bridge.stop()
  })

  it('preserves live holds while sweeping the lapsed ones', async () => {
    const bridge = new WhatsAppBridge(makeConfig(), new NoopChat() as unknown as IChatService, new EventBus())
    await bridge.start()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    const past = Date.now() - 1_000
    const future = Date.now() + 5 * 60_000
    for (let i = 0; i < 300; i++) b.takeoverUntil.set(`stale-${i}@s.whatsapp.net`, past)
    const live = 'live-holder@s.whatsapp.net'
    b.takeoverUntil.set(live, future)
    b.takeoverUntil.set(JID, past)

    await deliver(bridge, JID)

    // Only the live cooldown survives the sweep.
    expect(b.takeoverUntil.has(live)).toBe(true)
    expect(b.takeoverUntil.get(live)).toBe(future)
    expect(b.takeoverUntil.size).toBe(1)
    await bridge.stop()
  })
})

describe('ClawHub cache bound', () => {
  const CAP = 128
  const TTL_MS = 60_000

  it('enforces a hard size cap, evicting the oldest entries first', () => {
    const client = new ClawHubClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cache = (client as any).cache as Map<string, { at: number; page: unknown }>
    const now = Date.now()
    // 150 fresh entries inserted in order key-0 … key-149.
    for (let i = 0; i < 150; i++) cache.set(`key-${i}`, { at: now, page: { items: [] } })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(client as any).evictStale()

    expect(cache.size).toBe(CAP)
    // The oldest (key-0) was evicted; the newest (key-149) survives.
    expect(cache.has('key-0')).toBe(false)
    expect(cache.has('key-149')).toBe(true)
  })

  it('prunes entries older than the TTL', () => {
    const client = new ClawHubClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cache = (client as any).cache as Map<string, { at: number; page: unknown }>
    const now = Date.now()
    // 50 expired (older than the TTL) + 10 fresh entries.
    for (let i = 0; i < 50; i++) cache.set(`old-${i}`, { at: now - (TTL_MS + 1_000), page: { items: [] } })
    for (let i = 0; i < 10; i++) cache.set(`new-${i}`, { at: now, page: { items: [] } })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(client as any).evictStale()

    // Every expired entry is dropped; the fresh ones remain.
    expect(cache.size).toBe(10)
    expect([...cache.keys()].every((k) => k.startsWith('new-'))).toBe(true)
  })
})
