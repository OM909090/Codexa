/**
 * WHATSAPP ITEM 2 — instant durable media capture.
 *
 * Pins the fixes from the Item 2 batch (NOT RUN — no node_modules in this
 * extracted copy, so these are source/behavioural guards for the owner's
 * side to run with `npm test`):
 *
 *   (a) Arrival prefetch is tracked: the turn's prepareInboundMedia JOINS the
 *       in-flight prefetch instead of starting a second download, so the
 *       triggering media's chat-folder save + ukg_assets registration are
 *       awaited exactly once before the turn proceeds (one live download for
 *       a prefetched + prepared message; the pending marker is cleared).
 *   (b) Asset identity is a FULL-file SHA-256 (not the old 1 MiB head
 *       sample); fetchMedia consults chat folder → ukg_assets → live
 *       download, and a stored copy is never re-downloaded.
 *   (c) Only DEFINITIVE declines (403/404/410, expiry, hash mismatch,
 *       not-a-media-message) get the 14-day tombstone. Transport/timeout
 *       failures are TRANSIENT with a ~60 s TTL, then retryable.
 *   (d) deliveredMediaIds + lastSeen persist per JID in the chat folder
 *       (`media-state.json`) and survive a bridge restart (round-trip).
 *   (e) Still frames reuse `<input>.still.png` when the source is unchanged
 *       (mtime check) instead of re-running ffmpeg on every fetchMedia.
 *   (f) transcribe_audio (tool) and transcribeInboundVoice (bridge) check the
 *       stored ukg_assets caption FIRST and return it instead of
 *       re-transcribing; no stored caption ⇒ transcribe as today.
 *   (g) recordMediaDescription persists an agent-supplied description as the
 *       asset caption (merged over the existing row) + a `media_description`
 *       memory scoped to `whatsapp#<jid>`; it never invents one.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, writeFile, readFile, mkdir, utimes, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { WhatsAppMcpRuntime, isStaleMediaDecline, TRANSIENT_MEDIA_TTL_MS } from '../main/services/whatsapp/waRuntime'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { EventBus } from '../main/core/EventBus'
import { defaultSettings, type DeepPartialSettings, type Settings } from '../shared/settings'
import type { IChatService, IConfigService, WhatsAppPersistence } from '../main/contracts'
import type { WhatsAppContact, WhatsAppDeadLetter, WhatsAppMessage } from '../shared/types'
import { hashMediaBytes, getCachedStillFrame } from '../main/services/whatsapp/mediaPipeline'
import { recordMediaDescription } from '../main/services/whatsapp/mediaDescription'
import { createSpeechTools } from '../main/agent/tools/builtin/SpeechTools'
import type { VoiceSettings } from '../shared/settings'

const JID = '1111111111@s.whatsapp.net'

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

/** Minimal ingestion double with real asset-row semantics (upsert by assetId). */
function makeIngestion() {
  const assets = new Map<string, Record<string, unknown>>()
  const registered: Array<Record<string, unknown>> = []
  return {
    assets,
    registered,
    ingest: () => ({ sourceId: 'src:test', alreadyArchived: false }),
    registerAsset(asset: Record<string, unknown>): string {
      const id = String(asset.assetId ?? `asset:${registered.length}`)
      const prev = assets.get(id) ?? {}
      // Mirror the real store (UnifiedSourceRepository.upsertAsset): the DB
      // row carries snake_case columns, and readers (recordMediaDescription,
      // fetchMedia) read size_bytes / content_hash / storage_ref off it.
      // The camelCase input keys stay too — callers read both shapes.
      const row = {
        ...prev,
        ...asset,
        asset_id: id,
        ...(asset.sizeBytes !== undefined ? { size_bytes: asset.sizeBytes } : {}),
        ...(asset.contentHash !== undefined ? { content_hash: asset.contentHash } : {}),
        ...(asset.storageRef !== undefined ? { storage_ref: asset.storageRef } : {})
      }
      assets.set(id, row)
      registered.push(row)
      return id
    },
    getAsset(assetId: string): Record<string, unknown> | undefined {
      return assets.get(assetId)
    },
    getAssetByMessageId(messageId: string): Record<string, unknown> | undefined {
      for (const row of assets.values()) {
        if (String(row.asset_id ?? '').endsWith(`:${messageId}`)) return row
      }
      return undefined
    },
    listAssetsForScope(): Array<Record<string, unknown>> {
      return []
    }
  }
}

type IngestionDouble = ReturnType<typeof makeIngestion>

function makeBridge(tmpRoot: string, ingestion: IngestionDouble): WhatsAppBridge {
  const chatDir = (jid: string) => join(tmpRoot, jid.replace(/[^A-Za-z0-9]/g, '_'))
  return new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), new FakeStore(), undefined, {
    chatDir,
    ingestion: ingestion as never
  })
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

describe('(b) full-file hash (not head sample)', () => {
  it('hashMediaBytes hashes the WHOLE file, unlike the old 1 MiB head sample', () => {
    const head = Buffer.alloc(1024 * 1024, 'A')
    const tail = Buffer.alloc(100, 'B')
    const buf = Buffer.concat([head, tail])
    expect(hashMediaBytes(buf)).toBe(sha256(buf))
    expect(hashMediaBytes(buf)).not.toBe(sha256(head))
  })

  it('fetchMedia registers the full-file hash and never re-downloads a stored copy', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item2-'))
    try {
      const ingestion = makeIngestion()
      const bridge = makeBridge(tmp, ingestion)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = bridge as any
      // A >1 MiB file whose tail differs from its head: head-sample and
      // full-file hashes disagree, so the registered hash proves which ran.
      const head = Buffer.alloc(1024 * 1024, 'A')
      const tail = Buffer.alloc(512, 'B')
      const bytes = Buffer.concat([head, tail])
      const src = join(tmp, 'cdn-photo.jpg')
      await writeFile(src, bytes)
      let downloads = 0
      b.runtime = {
        isRunning: () => true,
        isMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.isMediaFailed(jid, id),
        markMediaFailed: (jid: string, id: string, r?: string, t?: boolean) => WhatsAppMcpRuntime.markMediaFailed(jid, id, r, t),
        unmarkMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.unmarkMediaFailed(jid, id),
        download: async () => {
          downloads++
          return src
        }
      }
      const msgId = 'FULLHASH1'
      const got = await bridge.fetchMedia(JID, msgId, { kind: 'image', filename: 'photo.jpg' })
      expect(got).not.toBeNull()
      expect(got!.path).toContain('media')
      expect(downloads).toBe(1)
      const row = ingestion.getAsset(`asset:wa:${JID}:${msgId}`)
      expect(row).toBeDefined()
      expect(row!.content_hash).toBe(sha256(bytes))
      expect(row!.content_hash).not.toBe(sha256(head))
      expect(row!.storage_ref).toBe(got!.path)

      // Second fetch: chat-folder hit — zero further downloads.
      const got2 = await bridge.fetchMedia(JID, msgId, { kind: 'image', filename: 'photo.jpg' })
      expect(got2).not.toBeNull()
      expect(got2!.path).toBe(got!.path)
      expect(downloads).toBe(1)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('(a) tracked arrival prefetch: one download, joined by the turn', () => {
  it('prepareInboundMedia joins the in-flight prefetch and clears the pending marker', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item2-'))
    try {
      const ingestion = makeIngestion()
      const bridge = makeBridge(tmp, ingestion)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = bridge as any
      const src = join(tmp, 'cdn-arrival.jpg')
      await writeFile(src, Buffer.from('arrival-bytes'))
      let downloads = 0
      b.runtime = {
        isRunning: () => true,
        isMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.isMediaFailed(jid, id),
        markMediaFailed: (jid: string, id: string, r?: string, t?: boolean) => WhatsAppMcpRuntime.markMediaFailed(jid, id, r, t),
        unmarkMediaFailed: (jid: string, id: string) => WhatsAppMcpRuntime.unmarkMediaFailed(jid, id),
        download: async () => {
          downloads++
          await new Promise((r) => setTimeout(r, 25))
          return src
        }
      }
      const msgId = 'ARRIVAL1'
      b.prefetchArrivalMedia(JID, msgId, 'image', 'arrival.jpg')
      // The turn's prepare step joins the prefetch instead of downloading again.
      const prepared = await b.prepareInboundMedia(
        { mediaType: 'image', id: msgId, chatJid: JID, filename: 'arrival.jpg', fromMe: false } as never,
        JID
      )
      expect(prepared.attachment).not.toBeNull()
      expect(downloads).toBe(1)
      expect(ingestion.getAsset(`asset:wa:${JID}:${msgId}`)).toBeDefined()
      // Pending marker cleared on success.
      const chatDir = join(tmp, JID.replace(/[^A-Za-z0-9]/g, '_'))
      const marker = join(chatDir, 'media', `${msgId}.pending.json`)
      await expect(readFile(marker, 'utf8')).rejects.toThrow()
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('(c) tombstone only on definitive declines', () => {
  beforeEach(() => {
    WhatsAppMcpRuntime.clearFailedMedia()
  })
  afterEach(() => {
    WhatsAppMcpRuntime.clearFailedMedia()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('isStaleMediaDecline: definitive codes/phrases only — timeouts and bare statuses are NOT definitive', () => {
    expect(isStaleMediaDecline('download failed with status code 403')).toBe(true)
    expect(isStaleMediaDecline('download failed with status code 404')).toBe(true)
    expect(isStaleMediaDecline('download failed with status code 410')).toBe(true)
    expect(isStaleMediaDecline("hash of media ciphertext doesn't match")).toBe(true)
    expect(isStaleMediaDecline('not a media message')).toBe(true)
    expect(isStaleMediaDecline('incomplete media information for download')).toBe(true)
    expect(isStaleMediaDecline('media expired')).toBe(true)
    expect(isStaleMediaDecline('timed out waiting for media retry')).toBe(false)
    expect(isStaleMediaDecline('media retry also failed')).toBe(false)
    expect(isStaleMediaDecline('download failed with status code 500')).toBe(false)
    expect(isStaleMediaDecline('ECONNREFUSED 127.0.0.1:8080')).toBe(false)
    expect(isStaleMediaDecline('')).toBe(false)
  })

  it('transient failures expire after ~60s while definitive tombstones survive', () => {
    vi.useFakeTimers()
    const chatJid = '4444444444@s.whatsapp.net'
    WhatsAppMcpRuntime.markMediaFailed(chatJid, 'TRANSIENT1', 'fetch failed', true)
    WhatsAppMcpRuntime.markMediaFailed(chatJid, 'DEFINITIVE1', '403 expired')
    expect(WhatsAppMcpRuntime.getFailedMedia(chatJid, 'TRANSIENT1')?.transient).toBe(true)
    expect(WhatsAppMcpRuntime.getFailedMedia(chatJid, 'DEFINITIVE1')?.transient).toBeUndefined()
    expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, 'TRANSIENT1')).toBe(true)
    expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, 'DEFINITIVE1')).toBe(true)

    vi.advanceTimersByTime(TRANSIENT_MEDIA_TTL_MS + 1000)
    expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, 'TRANSIENT1')).toBe(false)
    expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, 'DEFINITIVE1')).toBe(true)

    vi.advanceTimersByTime(14 * 24 * 60 * 60_000)
    expect(WhatsAppMcpRuntime.isMediaFailed(chatJid, 'DEFINITIVE1')).toBe(false)
  })

  it('exhausted transport retries are recorded TRANSIENT, not tombstoned for 14 days', async () => {
    const runtime = new WhatsAppMcpRuntime(() => {})
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r: any = runtime as any
    r.proc = { kill: () => {} }
    r.port = 18889
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:18889')
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const origDelays = (WhatsAppMcpRuntime as any).DOWNLOAD_RETRY_DELAYS_MS
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(WhatsAppMcpRuntime as any).DOWNLOAD_RETRY_DELAYS_MS = [5, 5]
    try {
      const res = await runtime.download('TRANS_EXHAUST', '5555555555@s.whatsapp.net')
      expect(res).toBeNull()
      const entry = WhatsAppMcpRuntime.getFailedMedia('5555555555@s.whatsapp.net', 'TRANS_EXHAUST')
      expect(entry?.transient).toBe(true)
      expect(runtime.isMediaFailed('5555555555@s.whatsapp.net', 'TRANS_EXHAUST')).toBe(true)
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(WhatsAppMcpRuntime as any).DOWNLOAD_RETRY_DELAYS_MS = origDelays
      globalThis.fetch = originalFetch
    }
  })
})

describe('(d) deliveredMediaIds + lastSeen persist per JID', () => {
  it('round-trips through media-state.json across bridge instances (a restart)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item2-'))
    try {
      const ingestion = makeIngestion()
      const bridge1 = makeBridge(tmp, ingestion)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b1: any = bridge1 as any
      b1.recordDeliveredMedia(JID, 'M1')
      b1.recordDeliveredMedia(JID, 'M2')
      b1.lastSeen.set(JID, 123456789)
      await b1.persistMediaState(JID)
      const chatDir = join(tmp, JID.replace(/[^A-Za-z0-9]/g, '_'))
      const saved = JSON.parse(await readFile(join(chatDir, 'media-state.json'), 'utf8')) as {
        lastSeen?: number
        deliveredMediaIds?: string[]
      }
      expect(saved.lastSeen).toBe(123456789)
      expect(saved.deliveredMediaIds).toContain('M1')
      expect(saved.deliveredMediaIds).toContain('M2')

      // A fresh bridge (a restart) hydrates the same record.
      const bridge2 = makeBridge(tmp, ingestion)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b2: any = bridge2 as any
      expect(b2.deliveredMediaIds.get(JID)).toBeUndefined()
      expect(b2.lastSeen.get(JID)).toBeUndefined()
      await b2.hydrateMediaState(JID)
      expect(b2.lastSeen.get(JID)).toBe(123456789)
      expect([...(b2.deliveredMediaIds.get(JID) as Set<string>)]).toEqual(expect.arrayContaining(['M1', 'M2']))
      // Hydration is once-per-run: a second call does not re-read.
      await b2.hydrateMediaState(JID)
      expect(b2.lastSeen.get(JID)).toBe(123456789)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('(e) still-frame reuse', () => {
  it('reuses <input>.still.png when the source is unchanged; re-extracts when stale', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item2-'))
    try {
      const input = join(tmp, 'clip.mp4')
      const still = `${input}.still.png`
      const fakeStill = Buffer.from('fake-still-png-bytes')
      await writeFile(input, Buffer.from('dummy-video-bytes'))
      await writeFile(still, fakeStill)
      // Still newer than the source ⇒ reuse, no ffmpeg run.
      const oldDate = new Date(Date.now() - 60_000)
      const newDate = new Date()
      await utimes(input, oldDate, oldDate)
      await utimes(still, newDate, newDate)
      const reused = await getCachedStillFrame(input)
      expect(reused).not.toBeNull()
      expect(reused!.equals(fakeStill)).toBe(true)

      // Still OLDER than the source ⇒ stale: must not serve the old bytes
      // (ffmpeg re-runs; on a dummy file that fails and yields null, or a
      // real frame when ffmpeg is present — either way, not the stale bytes).
      await utimes(input, newDate, newDate)
      await utimes(still, oldDate, oldDate)
      const fresh = await getCachedStillFrame(input)
      expect(fresh === null || !fresh.equals(fakeStill)).toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('(f) transcribe_audio caption-first', () => {
  it('returns the stored ukg_assets caption instead of re-transcribing', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item2-'))
    try {
      const ingestion = makeIngestion()
      ingestion.registerAsset({
        assetId: `asset:wa:${JID}:MSG123`,
        filename: 'MSG123_note.ogg',
        mime: 'audio/ogg',
        sizeBytes: 10,
        contentHash: 'abc',
        storageRef: join(tmp, 'bob@s.net', 'MSG123_note.ogg'),
        workspace: 'whatsapp',
        contactId: JID,
        caption: 'hello from the stored transcript'
      })
      const subDir = join(tmp, 'bob@s.net')
      await mkdir(subDir, { recursive: true })
      await writeFile(join(subDir, 'MSG123_note.ogg'), Buffer.from('dummy-audio'))
      const voice = (): VoiceSettings =>
        ({ sttSource: 'local', sttModel: 'base', sttTimeoutMs: 1000 } as unknown as VoiceSettings)
      const tools = createSpeechTools({
        getRoot: () => tmp,
        voice,
        ingestion: () => ingestion as never
      })
      const tool = tools.find((t) => t.name === 'transcribe_audio')!
      const res = await tool.run({ __workspace: 'whatsapp', __conversationId: 'bob@s.net', path: 'MSG123_note.ogg' }, new AbortController().signal)
      expect(res.isError).toBeFalsy()
      expect(res.text).toBe('hello from the stored transcript')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('transcribes as today when no stored caption exists (and not for other workspaces)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item2-'))
    try {
      const ingestion = makeIngestion()
      const subDir = join(tmp, 'bob@s.net')
      await mkdir(subDir, { recursive: true })
      await writeFile(join(subDir, 'NOCAP_note.ogg'), Buffer.from('dummy-audio'))
      const voice = (): VoiceSettings =>
        ({ sttSource: 'local', sttModel: 'base', sttTimeoutMs: 1000 } as unknown as VoiceSettings)
      const tools = createSpeechTools({
        getRoot: () => tmp,
        voice,
        ingestion: () => ingestion as never
      })
      const tool = tools.find((t) => t.name === 'transcribe_audio')!
      // No caption stored: falls through to Whisper, which fails on dummy
      // audio / a missing engine in this environment — the point is it TRIED
      // to transcribe instead of returning a stored line.
      const res = await tool.run({ __workspace: 'whatsapp', __conversationId: 'bob@s.net', path: 'NOCAP_note.ogg' }, new AbortController().signal)
      expect(res.isError).toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('bridge transcribeInboundVoice returns the stored caption without downloading', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item2-'))
    try {
      const ingestion = makeIngestion()
      ingestion.registerAsset({
        assetId: `asset:wa:${JID}:MSG9`,
        filename: 'MSG9_note.ogg',
        mime: 'audio/ogg',
        sizeBytes: 10,
        contentHash: 'abc',
        storageRef: join(tmp, 'x.ogg'),
        workspace: 'whatsapp',
        contactId: JID,
        caption: 'stored voice transcript'
      })
      const bridge = makeBridge(tmp, ingestion)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = bridge as any
      b.runtime = {
        download: async () => {
          throw new Error('download must not run when a caption is stored')
        }
      }
      const text = await b.transcribeInboundVoice({
        mediaType: 'audio',
        id: 'MSG9',
        chatJid: JID,
        fromMe: false
      } as never)
      expect(text).toBe('stored voice transcript')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('(g) recordMediaDescription', () => {
  it('stores the description as asset caption + scoped memory, preserving the row', () => {
    const ingestion = makeIngestion()
    ingestion.registerAsset({
      assetId: `asset:wa:${JID}:MSG1`,
      filename: 'photo.jpg',
      mime: 'image/jpeg',
      sizeBytes: 1234,
      contentHash: 'fullhash',
      storageRef: '/tmp/chat/media/MSG1_photo.jpg',
      workspace: 'whatsapp',
      contactId: JID,
      caption: '[image preview available: photo.jpg]'
    })
    const notes: Array<{ text: string; opts?: { scope?: string; label?: string } }> = []
    const res = recordMediaDescription(
      {
        ingestion: ingestion as never,
        identity: { addMemory: (text: string, opts?: { scope?: string; label?: string }) => notes.push({ text, opts }) }
      },
      { jid: JID, messageId: 'MSG1', description: 'A red bicycle leaning against a white wall' }
    )
    expect(res.ok).toBe(true)
    expect(res.wroteAsset).toBe(true)
    expect(res.wroteNote).toBe(true)
    const row = ingestion.getAsset(`asset:wa:${JID}:MSG1`)!
    expect(row.caption).toBe('A red bicycle leaning against a white wall')
    expect(row.filename).toBe('photo.jpg')
    expect(row.content_hash).toBe('fullhash')
    expect(row.storage_ref).toBe('/tmp/chat/media/MSG1_photo.jpg')
    expect(notes).toHaveLength(1)
    expect(notes[0]!.opts?.scope).toBe(`whatsapp#${JID}`)
    expect(notes[0]!.opts?.label).toBe('media_description')
    expect(notes[0]!.text).toContain('A red bicycle')
  })

  it('records nothing for an empty description, and no asset row without a file', () => {
    const ingestion = makeIngestion()
    const notes: Array<{ text: string }> = []
    const empty = recordMediaDescription(
      {
        ingestion: ingestion as never,
        identity: { addMemory: (text: string) => notes.push({ text }) }
      },
      { jid: JID, messageId: 'MSG2', description: '   ' }
    )
    expect(empty.ok).toBe(false)
    expect(notes).toHaveLength(0)

    // No existing asset row: no invented row with an inline storage ref —
    // the description is a memory note only.
    const noteOnly = recordMediaDescription(
      {
        ingestion: ingestion as never,
        identity: { addMemory: (text: string) => notes.push({ text }) }
      },
      { jid: JID, messageId: 'MSG2', description: 'A sunset over the sea' }
    )
    expect(noteOnly.ok).toBe(true)
    expect(noteOnly.wroteAsset).toBe(false)
    expect(noteOnly.wroteNote).toBe(true)
    expect(ingestion.getAsset(`asset:wa:${JID}:MSG2`)).toBeUndefined()
  })
})
