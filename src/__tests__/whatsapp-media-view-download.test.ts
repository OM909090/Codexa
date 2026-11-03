import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearWaMediaCache, getWaMedia, putWaMedia, waMediaCacheSize, waMediaKey } from '../renderer/main/lib/waMediaCache'
import { WhatsAppMcpRuntime } from '../main/services/whatsapp/waRuntime'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { EventBus } from '../main/core/EventBus'
import { defaultSettings, type DeepPartialSettings, type Settings } from '../shared/settings'
import type { IChatService, IConfigService, WhatsAppPersistence } from '../main/contracts'
import type { WhatsAppContact, WhatsAppDeadLetter, WhatsAppMessage } from '../shared/types'
import type { WaStoreMessage } from '../main/services/whatsapp/waStore'

/**
 * The WhatsApp media view used to download EVERY attachment in the open
 * conversation the moment it mounted. In a group that is hundreds of parallel
 * `whatsapp:download-media` invokes: they overrun the IPC rate limit, the
 * guard locks the whole window out for five minutes, and every attachment in
 * the view ends up showing "Couldn't load" — while the same attachments load
 * fine in a one-to-one chat, which has a handful of them.
 *
 * These tests pin the three parts of the fix: the view only auto-loads a
 * handful of the NEWEST attachments, a decoded attachment is reused instead of
 * downloaded again, and media WhatsApp has released is not re-requested.
 *
 * The renderer runs under a node test environment here (no jsdom), so the React
 * wiring is pinned by asserting against the SOURCE, while the plain modules
 * and the main-process path are tested by behaviour.
 */

const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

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
  listDeadLetters(): WhatsAppDeadLetter[] {
    return []
  }
  insertDeadLetter(_e: { jid: string; text: string; reason: string; attempts: number }): void {}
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

describe('WhatsApp media view — a group must not stampede the bridge', () => {
  beforeEach(() => {
    clearWaMediaCache()
    WhatsAppMcpRuntime.clearFailedMedia()
  })

  afterEach(() => {
    clearWaMediaCache()
    WhatsAppMcpRuntime.clearFailedMedia()
    vi.restoreAllMocks()
  })

  describe('waMediaCache — a decoded attachment is reused, not downloaded again', () => {
    const blob = (n: number): { kind: 'image'; mime: string; dataUrl: string } => ({
      kind: 'image',
      mime: 'image/jpeg',
      dataUrl: `data:image/jpeg;base64,${'A'.repeat(n)}`
    })

    it('returns a stored blob for the same chat + message', () => {
      const key = waMediaKey('120363428600872443@g.us', 'MSG_1')
      expect(getWaMedia(key)).toBeNull()
      putWaMedia(key, blob(10))
      expect(getWaMedia(key)?.dataUrl).toBe(blob(10).dataUrl)
      expect(waMediaCacheSize()).toBe(1)
    })

    it('keeps different chats and different messages apart', () => {
      putWaMedia(waMediaKey('a@g.us', 'MSG_1'), blob(10))
      putWaMedia(waMediaKey('b@g.us', 'MSG_1'), blob(20))
      expect(waMediaCacheSize()).toBe(2)
      expect(getWaMedia(waMediaKey('a@g.us', 'MSG_1'))?.dataUrl).toBe(blob(10).dataUrl)
      expect(getWaMedia(waMediaKey('b@g.us', 'MSG_1'))?.dataUrl).toBe(blob(20).dataUrl)
    })

    it('does not cache a huge blob — a video would cost tens of MB of renderer heap', () => {
      const key = waMediaKey('a@g.us', 'BIG')
      putWaMedia(key, blob(5 * 1024 * 1024))
      expect(getWaMedia(key)).toBeNull()
      expect(waMediaCacheSize()).toBe(0)
    })

    it('evicts the oldest entry once the cache is full', () => {
      for (let i = 0; i < 40; i++) putWaMedia(waMediaKey('a@g.us', `MSG_${i}`), blob(10))
      expect(waMediaCacheSize()).toBeLessThanOrEqual(24)
      expect(getWaMedia(waMediaKey('a@g.us', 'MSG_0'))).toBeNull()
      expect(getWaMedia(waMediaKey('a@g.us', 'MSG_39'))).not.toBeNull()
    })

    it('clearWaMediaCache empties it', () => {
      putWaMedia(waMediaKey('a@g.us', 'MSG_1'), blob(10))
      clearWaMediaCache()
      expect(waMediaCacheSize()).toBe(0)
      expect(getWaMedia(waMediaKey('a@g.us', 'MSG_1'))).toBeNull()
    })
  })

  describe('WhatsAppView — only a handful of attachments load themselves', () => {
    const view = src('../renderer/main/views/WhatsAppView.tsx')

    it('caps the auto-download window to a small number of attachments', () => {
      expect(view).toMatch(/const AUTO_DOWNLOAD_MEDIA = \d+/)
      const n = Number(view.match(/const AUTO_DOWNLOAD_MEDIA = (\d+)/)?.[1] ?? '0')
      expect(n).toBeGreaterThan(0)
      expect(n).toBeLessThanOrEqual(20)
    })

    it('grants the auto-download window to the NEWEST attachments (the list is oldest-first)', () => {
      // The window is collected by walking the list BACKWARDS from the end.
      expect(view).toMatch(/for \(let i = selectedMsgs\.length - 1; i >= 0 && ids\.size < AUTO_DOWNLOAD_MEDIA; i--\)/)
    })

    it('passes the decision down to each attachment row', () => {
      expect(view).toMatch(/autoDownload=\{autoDownloadIds\.has\(m\.waId\)\}/)
    })

    it('only auto-downloads when the row was marked auto-downloadable', () => {
      expect(view).toMatch(/if \(!autoDownload \|\| status !== 'idle'\) return/)
    })

    it('shows a cached attachment without touching the bridge', () => {
      expect(view).toMatch(/const hit = getWaMedia\(key\)/)
      expect(view).toMatch(/putWaMedia\(key, b\)/)
    })
  })

  describe('WhatsAppBridge.downloadMedia — media WhatsApp released is not re-requested', () => {
    const chatJid = '120363428600872443@g.us'
    const msgId = 'RELEASED_MEDIA'

    const makeBridge = (): { bridge: WhatsAppBridge; calls: string[] } => {
      const store = new FakeStore()
      const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
      const calls: string[] = []
      const b: any = bridge as any
      b.runtime = {
        isRunning: () => true,
        isMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.isMediaFailed(jid, id),
        markMediaFailed: (jid: string, id: string, r?: string) => WhatsAppMcpRuntime.markMediaFailed(jid, id, r),
        unmarkMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.unmarkMediaFailed(jid, id),
        download: async (id: string) => {
          calls.push(id)
          return `/tmp/does-not-exist/${id}.jpg`
        }
      }
      b.reader = {
        listChats: () => [],
        listMessages: () => [],
        listAllMessages: () => [],
        countMessages: () => 0,
        listOwnerMessages: () => [],
        getMessage: (): WaStoreMessage | null => null
      }
      return { bridge, calls }
    }

    it('skips the request when the bridge already reported the media as released', async () => {
      const { bridge, calls } = makeBridge()
      WhatsAppMcpRuntime.markMediaFailed(
        chatJid,
        msgId,
        'Failed to download media: failed to download media: download failed with status code 403; media retry also failed: timed out waiting for media retry'
      )

      const res = await bridge.downloadMedia(chatJid, msgId)

      expect(res).toBeNull()
      expect(calls).toEqual([])
    })

    it('still retries media that failed for a transient reason', async () => {
      const { bridge, calls } = makeBridge()
      WhatsAppMcpRuntime.markMediaFailed(chatJid, msgId, 'TimeoutError: The operation was aborted due to timeout')

      await bridge.downloadMedia(chatJid, msgId)

      expect(calls).toEqual([msgId])
    })

    it('requests media it has never seen', async () => {
      const { bridge, calls } = makeBridge()

      await bridge.downloadMedia(chatJid, 'FRESH_MEDIA')

      expect(calls).toEqual(['FRESH_MEDIA'])
    })
  })
})
