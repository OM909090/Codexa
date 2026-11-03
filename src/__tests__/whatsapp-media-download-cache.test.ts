import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { WhatsAppMcpRuntime, isStaleMediaDecline } from '../main/services/whatsapp/waRuntime'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { EventBus } from '../main/core/EventBus'
import { defaultSettings, type DeepPartialSettings, type Settings } from '../shared/settings'
import type { IChatService, IConfigService, WhatsAppPersistence } from '../main/contracts'
import type { WhatsAppContact, WhatsAppDeadLetter, WhatsAppMessage } from '../shared/types'
import type { WaStoreMessage } from '../main/services/whatsapp/waStore'

class FakeStore implements WhatsAppPersistence {
  readonly contacts = new Map<string, WhatsAppContact>()
  readonly msgs: WhatsAppMessage[] = []
  private readonly waIds = new Set<string>()

  upsertContact(c: WhatsAppContact): void {
    this.contacts.set(c.jid, { ...c })
  }
  listContacts(): WhatsAppContact[] {
    return [...this.contacts.values()].map((c) => ({ ...c }))
  }
  insertMessage(m: WhatsAppMessage, waId?: string | null): boolean {
    if (waId) {
      const key = `${m.jid}|${waId}`
      if (this.waIds.has(key)) return false
      this.waIds.add(key)
    }
    this.msgs.push({ ...m })
    return true
  }
  listMessages(jid: string): WhatsAppMessage[] {
    return this.msgs.filter((m) => m.jid === jid)
  }
  historyAnchors(): Array<{ jid: string; waId: string; fromMe: boolean; createdAt: number; count: number }> {
    return []
  }
  listOutbound(): Array<{ jid: string; texts: string[] }> {
    return []
  }
  replaceOutbound(): void {}
  insertDeadLetter(_e: { jid: string; text: string; reason: string; attempts: number }): void {}
  listDeadLetters(): WhatsAppDeadLetter[] {
    return []
  }
  clearAll(): void {
    this.contacts.clear()
    this.msgs.length = 0
    this.waIds.clear()
  }
}

function makeConfig(): IConfigService {
  const settings = defaultSettings()
  settings.whatsapp = { ...settings.whatsapp, enabled: false, autoReply: true, allowedJids: [], allowAll: true }
  return {
    get: () => settings,
    redacted: () => settings,
    save: (p: DeepPartialSettings): Settings => {
      if (p.whatsapp) Object.assign(settings.whatsapp, p.whatsapp)
      return settings
    },
    lastChange: () => null
  }
}

const noopChat = {} as unknown as IChatService

interface FakeChatRow {
  jid: string
  name: string
  lastMessageTime: number
}

function fakeReader(rows: FakeChatRow[], msgsByChat: Record<string, WaStoreMessage[]>): {
  listChats: (opts?: { withMessagesOnly?: boolean }) => FakeChatRow[]
  listMessages: (jid: string, limit?: number) => WaStoreMessage[]
  listAllMessages: (jid: string) => WaStoreMessage[]
  countMessages: (jid: string) => number
  listOwnerMessages: (limit: number, chatJid?: string) => WaStoreMessage[]
  getMessage: (chatJid: string, id: string) => WaStoreMessage | null
} {
  return {
    listChats: () => rows.map((r) => ({ ...r })),
    listMessages: (jid: string, limit = 200) => (msgsByChat[jid] ?? []).slice(-limit),
    listAllMessages: (jid: string) => [...(msgsByChat[jid] ?? [])],
    countMessages: (jid: string) => (msgsByChat[jid] ?? []).length,
    listOwnerMessages: () => [],
    getMessage: () => null
  }
}

describe('WhatsApp media download failure cache & bridge stall mitigation', () => {
  beforeEach(() => {
    WhatsAppMcpRuntime.clearFailedMedia()
  })

  afterEach(() => {
    WhatsAppMcpRuntime.clearFailedMedia()
    vi.restoreAllMocks()
  })

  describe('WaRuntime - isStaleMediaDecline helper', () => {
    it('detects CDN 403, 410, hash mismatch, incomplete info, and retry timeouts as stale media', () => {
      expect(
        isStaleMediaDecline(
          'Failed to download media: failed to download media: download failed with status code 403; media retry also failed: timed out waiting for media retry'
        )
      ).toBe(true)
      expect(
        isStaleMediaDecline(
          'Failed to download media: failed to download media: download failed with status code 410; media retry also failed: timed out waiting for media retry'
        )
      ).toBe(true)
      expect(
        isStaleMediaDecline(
          "Failed to download media: failed to download media from last host: hash of media ciphertext doesn't match..."
        )
      ).toBe(true)
      expect(isStaleMediaDecline('Failed to download media: incomplete media information for download')).toBe(true)
      expect(isStaleMediaDecline('Failed to download media: download failed with status code 404')).toBe(true)
      expect(isStaleMediaDecline('not a media message')).toBe(true)
      expect(isStaleMediaDecline('unsupported media type: application/unknown')).toBe(true)
    })

    it('returns false for unrelated errors or empty strings', () => {
      expect(isStaleMediaDecline('')).toBe(false)
      expect(isStaleMediaDecline('ECONNREFUSED 127.0.0.1:8080')).toBe(false)
      expect(isStaleMediaDecline('database locked')).toBe(false)
    })
  })

  describe('WaRuntime - Negative cache / tombstone', () => {
    it('records and checks failed media IDs', () => {
      const chatJid = '1234567890@s.whatsapp.net'
      const msgId = 'MSG_FAIL_001'

      expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, msgId)).toBe(false)

      WhatsAppMcpRuntime.markMediaFailed(chatJid, msgId, 'HTTP 403 expired')

      expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, msgId)).toBe(true)
      const detail = WhatsAppMcpRuntime.getFailedMedia(chatJid, msgId)
      expect(detail).toBeDefined()
      expect(detail?.reason).toBe('HTTP 403 expired')
      expect(detail?.failedAt).toBeGreaterThan(0)
    })

    it('normalizes JIDs so device suffixes and casing match the tombstone', () => {
      const baseJid = '1234567890@s.whatsapp.net'
      const deviceJid = '1234567890:0@s.whatsapp.net'
      const msgId = 'MSG_FAIL_002'

      WhatsAppMcpRuntime.markMediaFailed(deviceJid, msgId, 'hash mismatch')

      expect(WhatsAppMcpRuntime.isMediaFailed(baseJid, msgId)).toBe(true)
      expect(WhatsAppMcpRuntime.isMediaFailed(deviceJid, msgId)).toBe(true)
      expect(WhatsAppMcpRuntime.isMediaFailed(baseJid.toUpperCase(), msgId)).toBe(true)
    })

    it('allows unmarking failed media and clearing the cache', () => {
      const chatJid = '1234567890@s.whatsapp.net'
      const msgId = 'MSG_FAIL_003'

      WhatsAppMcpRuntime.markMediaFailed(chatJid, msgId, '410 Gone')
      expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, msgId)).toBe(true)

      WhatsAppMcpRuntime.unmarkMediaFailed(chatJid, msgId)
      expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, msgId)).toBe(false)

      WhatsAppMcpRuntime.markMediaFailed(chatJid, msgId, '410 Gone')
      WhatsAppMcpRuntime.clearFailedMedia()
      expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, msgId)).toBe(false)
    })
  })

  describe('WaRuntime.download - avoiding repeat requests for tombstoned media', () => {
    it('tombstones media when bridge returns 403/410/hash mismatch and never re-requests it', async () => {
      const runtime = new WhatsAppMcpRuntime(() => {})
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r: any = runtime as any
      r.proc = { kill: () => {} }
      r.port = 18888

      let fetchCount = 0
      const originalFetch = globalThis.fetch
      globalThis.fetch = vi.fn(async () => {
        fetchCount++
        return {
          ok: false,
          status: 500,
          json: async () => ({
            success: false,
            message:
              'Failed to download media: failed to download media: download failed with status code 403; media retry also failed: timed out waiting for media retry'
          })
        } as unknown as Response
      })

      try {
        const chatJid = '1234567890@s.whatsapp.net'
        const msgId = 'EXPIRED_MSG_1'

        // First attempt calls the bridge
        const res1 = await runtime.download(msgId, chatJid)
        expect(res1).toBeNull()
        expect(fetchCount).toBe(1)
        expect(runtime.isMediaFailed(chatJid, msgId)).toBe(true)

        // Subsequent attempts must hit the tombstone immediately — ZERO extra fetches!
        const res2 = await runtime.download(msgId, chatJid)
        expect(res2).toBeNull()
        expect(fetchCount).toBe(1)

        const res3 = await runtime.download(msgId, chatJid)
        expect(res3).toBeNull()
        expect(fetchCount).toBe(1)

        // Force retry should bypass tombstone and attempt download
        await runtime.download(msgId, chatJid, true)
        expect(fetchCount).toBe(2)
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    it('tombstones media when retries are exhausted after repeated transport failures', async () => {
      const runtime = new WhatsAppMcpRuntime(() => {})
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r: any = runtime as any
      r.proc = { kill: () => {} }
      r.port = 18888

      let fetchCount = 0
      const originalFetch = globalThis.fetch
      globalThis.fetch = vi.fn(async () => {
        fetchCount++
        throw new Error('connect ECONNREFUSED 127.0.0.1:18888')
      })

      // Speed up retry delays for test
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const origDelays = (WhatsAppMcpRuntime as any).DOWNLOAD_RETRY_DELAYS_MS
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(WhatsAppMcpRuntime as any).DOWNLOAD_RETRY_DELAYS_MS = [5, 5]

      try {
        const chatJid = '9999999999@s.whatsapp.net'
        const msgId = 'TRANS_FAIL_MSG'

        const res1 = await runtime.download(msgId, chatJid)
        expect(res1).toBeNull()
        expect(fetchCount).toBe(3) // 3 retry attempts
        expect(runtime.isMediaFailed(chatJid, msgId)).toBe(true)

        // Now tombstoned: next call must not retry
        const res2 = await runtime.download(msgId, chatJid)
        expect(res2).toBeNull()
        expect(fetchCount).toBe(3) // unchanged!
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(WhatsAppMcpRuntime as any).DOWNLOAD_RETRY_DELAYS_MS = origDelays
        globalThis.fetch = originalFetch
      }
    })
  })

  describe('WhatsAppBridge - media sweep & fetchMedia protections', () => {
    it('fetchMedia skips tombstoned media before calling runtime.download', async () => {
      const store = new FakeStore()
      const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = bridge as any

      let runtimeDownloadCalls = 0
      b.runtime = {
        isRunning: () => true,
        isMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.isMediaFailed(jid, id),
        markMediaFailed: (jid: string, id: string, r?: string) => WhatsAppMcpRuntime.markMediaFailed(jid, id, r),
        unmarkMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.unmarkMediaFailed(jid, id),
        download: async () => {
          runtimeDownloadCalls++
          return null
        }
      }

      const chatJid = '1111111111@s.whatsapp.net'
      const msgId = 'DEAD_MEDIA_1'

      // Pre-mark as failed in tombstone
      bridge.markMediaFailed(chatJid, msgId, '403 Forbidden')
      expect(bridge.isMediaFailed(chatJid, msgId)).toBe(true)

      // fetchMedia should check tombstone and return null without calling runtime.download
      const res = await bridge.fetchMedia(chatJid, msgId, { kind: 'image' })
      expect(res).toBeNull()
      expect(runtimeDownloadCalls).toBe(0)

      // When force: true is passed, it should call runtime.download
      await bridge.fetchMedia(chatJid, msgId, { kind: 'image', force: true })
      expect(runtimeDownloadCalls).toBe(1)
    })

    it('sweepRecentMedia skips media older than 7 days', async () => {
      const store = new FakeStore()
      const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = bridge as any

      const chatJid = '2222222222@s.whatsapp.net'
      const now = Date.now()
      const eightDaysAgo = now - 8 * 24 * 60 * 60_000
      const oneHourAgo = now - 60 * 60_000

      const rows: FakeChatRow[] = [{ jid: chatJid, name: 'Test Chat', lastMessageTime: oneHourAgo }]
      const msgs: WaStoreMessage[] = [
        {
          id: 'OLD_MEDIA',
          sender: 'peer',
          content: '',
          fromMe: false,
          timestamp: eightDaysAgo,
          mediaType: 'image',
          filename: 'old.jpg',
          origin: ''
        },
        {
          id: 'NEW_MEDIA',
          sender: 'peer',
          content: '',
          fromMe: false,
          timestamp: oneHourAgo,
          mediaType: 'image',
          filename: 'new.jpg',
          origin: ''
        }
      ]

      b.reader = fakeReader(rows, { [chatJid]: msgs })
      b.statusValue = 'connected'

      const downloadedIds: string[] = []
      b.runtime = {
        isRunning: () => true,
        isMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.isMediaFailed(jid, id),
        markMediaFailed: (jid: string, id: string, r?: string) => WhatsAppMcpRuntime.markMediaFailed(jid, id, r),
        unmarkMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.unmarkMediaFailed(jid, id),
        download: async (id: string) => {
          downloadedIds.push(id)
          return `/tmp/mock/${id}.jpg`
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (b as any).sweepRecentMedia()

      expect(downloadedIds).not.toContain('OLD_MEDIA')
      expect(downloadedIds).toContain('NEW_MEDIA')
    })

    it('sweepRecentMedia skips tombstoned media without attempting download', async () => {
      const store = new FakeStore()
      const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = bridge as any

      const chatJid = '3333333333@s.whatsapp.net'
      const now = Date.now()

      const rows: FakeChatRow[] = [{ jid: chatJid, name: 'Test Chat', lastMessageTime: now }]
      const msgs: WaStoreMessage[] = [
        {
          id: 'FAILED_ALREADY',
          sender: 'peer',
          content: '',
          fromMe: false,
          timestamp: now - 1000,
          mediaType: 'image',
          filename: 'dead.jpg',
          origin: ''
        },
        {
          id: 'GOOD_MEDIA',
          sender: 'peer',
          content: '',
          fromMe: false,
          timestamp: now - 500,
          mediaType: 'image',
          filename: 'alive.jpg',
          origin: ''
        }
      ]

      b.reader = fakeReader(rows, { [chatJid]: msgs })
      b.statusValue = 'connected'

      // Pre-tombstone the dead media
      WhatsAppMcpRuntime.markMediaFailed(chatJid, 'FAILED_ALREADY', '403 Forbidden')

      const downloadedIds: string[] = []
      b.runtime = {
        isRunning: () => true,
        isMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.isMediaFailed(jid, id),
        markMediaFailed: (jid: string, id: string, r?: string) => WhatsAppMcpRuntime.markMediaFailed(jid, id, r),
        unmarkMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.unmarkMediaFailed(jid, id),
        download: async (id: string) => {
          downloadedIds.push(id)
          return `/tmp/mock/${id}.jpg`
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (b as any).sweepRecentMedia()

      expect(downloadedIds).not.toContain('FAILED_ALREADY')
      expect(downloadedIds).toContain('GOOD_MEDIA')
    })

    it('sweepRecentMedia stops sweeping a chat after consecutive failures to avoid bridge stalls', async () => {
      const store = new FakeStore()
      const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = bridge as any

      const chatJid1 = 'chat1@s.whatsapp.net'
      const chatJid2 = 'chat2@s.whatsapp.net'
      const now = Date.now()

      const rows: FakeChatRow[] = [
        { jid: chatJid1, name: 'Stalled Chat', lastMessageTime: now },
        { jid: chatJid2, name: 'Healthy Chat', lastMessageTime: now }
      ]

      // Chat 1 has 5 media messages; all fail
      const chat1Msgs: WaStoreMessage[] = [1, 2, 3, 4, 5].map((i) => ({
        id: `STALL_${i}`,
        sender: 'peer',
        content: '',
        fromMe: false,
        timestamp: now - i * 1000,
        mediaType: 'image',
        filename: `img${i}.jpg`,
        origin: ''
      }))

      // Chat 2 has 1 healthy media message
      const chat2Msgs: WaStoreMessage[] = [
        {
          id: 'HEALTHY_1',
          sender: 'peer',
          content: '',
          fromMe: false,
          timestamp: now - 1000,
          mediaType: 'image',
          filename: 'healthy.jpg',
          origin: ''
        }
      ]

      b.reader = fakeReader(rows, { [chatJid1]: chat1Msgs, [chatJid2]: chat2Msgs })
      b.statusValue = 'connected'

      const attemptedIds: string[] = []
      b.runtime = {
        isRunning: () => true,
        isMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.isMediaFailed(jid, id),
        markMediaFailed: (jid: string, id: string, r?: string) => WhatsAppMcpRuntime.markMediaFailed(jid, id, r),
        unmarkMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.unmarkMediaFailed(jid, id),
        download: async (id: string, jid: string) => {
          attemptedIds.push(id)
          if (jid === chatJid1) {
            // Fails in chat 1
            WhatsAppMcpRuntime.markMediaFailed(jid, id, 'timeout')
            return null
          }
          return `/tmp/mock/${id}.jpg`
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (b as any).sweepRecentMedia()

      // In chat 1, MAX_SWEEP_CONSECUTIVE_FAILURES is 2, so it should stop after STALL_1 and STALL_2!
      // STALL_3, STALL_4, STALL_5 must NOT be attempted!
      expect(attemptedIds).toContain('STALL_1')
      expect(attemptedIds).toContain('STALL_2')
      expect(attemptedIds).not.toContain('STALL_3')
      expect(attemptedIds).not.toContain('STALL_4')
      expect(attemptedIds).not.toContain('STALL_5')

      // But chat 2 should still be processed
      expect(attemptedIds).toContain('HEALTHY_1')
    })
  })
})
