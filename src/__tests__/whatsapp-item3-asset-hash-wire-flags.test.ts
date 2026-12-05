/**
 * WhatsApp follow-ups batch, item 3 — two parts (NOT RUN — no node_modules
 * in this extracted copy, so run with `npm test` on the owner's side):
 *
 * (A) `lookupAssetHash` production wiring. The hook existed on both tool
 *     factories (`createMessagingTools` / `createMediaTools`) but no
 *     production call site passed it. It is now wired in `createBackend` to
 *     `WhatsAppBridge.lookupAssetHash`, which reads the registered full-file
 *     SHA-256 from `ukg_assets` by `storage_ref` (the absolute path
 *     `fetchMedia` saved the file to). Pins, against the REAL store
 *     (node:sqlite + the `ukg_assets` columns, mirroring the shipped DDL):
 *       • a stored WhatsApp asset resolves by path to its full-file hash;
 *       • an unknown path resolves to nothing (hash check skipped);
 *       • a non-`asset:wa:` row under the same path is NOT returned — only
 *         WhatsApp inbound media carries a storage_ref that IS the saved
 *         path plus a full-file hash, so any other writer's row must never
 *         be compared against a file's full bytes (a false refusal);
 *     and, through the real bridge + the real tools:
 *       • a send whose bytes no longer match the registered hash is REFUSED
 *         (hash mismatch), in both `whatsapp_send_media` and `post_media`;
 *       • a matching hash sends, and a file with no registered hash sends
 *         (hash check skipped, the other pre-send checks still run);
 *       • the bridge lookup never throws (absent ingestion, a throwing
 *         store, a row with no hash → null).
 *
 * (B) Wire-body builder flag check (the item-4 missed-caller check). Every
 *     wire-body builder already threads the WhatsApp compaction-only flags —
 *     `fitToContext` (`preserveHistory`), `normalizeConvo` (`keepAllImages`),
 *     `buildAnthropicBody` and `buildOpenAIBody` (both flags via their build
 *     context), `ProviderService.buildBody`/`buildOpenAIBody` (via the call
 *     options), and `Orchestrator.streamTurn` (which sets them for
 *     non-privileged WhatsApp runs) — with the Orchestrator also skipping
 *     per-step windowing for those runs (pinned by
 *     `whatsapp-item4-compaction-only-context.test.ts`). No builder needed a
 *     fix. What was NOT pinned anywhere was the two WIRE builders
 *     themselves, so this file pins them directly:
 *       • with `preserveHistory`, a WhatsApp-sized over-budget history
 *         reaches the wire whole (no dropped turns, no trim notice);
 *         without it, the fitter still drops to fit;
 *       • with `keepAllImages`, every image-bearing turn keeps its images
 *         on the wire; without it, only the most recent three do.
 *     The workspace→flag decision itself (wa-master keeps normal behaviour)
 *     stays pinned by the item-4 Orchestrator tests, not duplicated here.
 *
 * Sizing note (same as item 4): the estimator counts prose at ~4 chars/token,
 * so a 40_000-char turn is ~10k tokens; six of them (~60k) over a 20k window
 * forces the fitter's hand, and assertions stay relative (counts / presence)
 * so small estimator drift cannot flip them.
 */
import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile, mkdir, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { IngestionCoordinator } from '../main/knowledge/IngestionCoordinator'
import type { DatabaseService } from '../main/core/DatabaseService'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { EventBus } from '../main/core/EventBus'
import { defaultSettings, type DeepPartialSettings, type Settings } from '../shared/settings'
import type { IChatService, IConfigService } from '../main/contracts'
import { createMessagingTools, type TelegramMediaSender, type WhatsAppMediaSender } from '../main/agent/tools/builtin/MessagingTools'
import { createMediaTools } from '../main/agent/tools/builtin/MediaTools'
import type { PathValidator } from '../main/security/PathValidator'
import { buildAnthropicBody } from '../main/provider/anthropic'
import { buildOpenAIBody } from '../main/provider/openai'
import type { ProviderSettings } from '../shared/settings'
import type { ChatMessage } from '../shared/types'

const JID = '123@s.whatsapp.net'
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0])
const SIG = new AbortController().signal
const tg = { isConnected: () => false } as unknown as TelegramMediaSender
const fakePaths = { validate: (p: string) => p } as unknown as PathValidator

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/** Prose filler of roughly `chars` characters (~chars/4 tokens). */
const filler = (chars: number): string => 'lorem ipsum dolor sit amet '.repeat(Math.ceil(chars / 27)).slice(0, chars)

// ── (A) the real store: ukg_assets by storage_ref ──────────────────────────

/**
 * Minimal tables for the in-memory store. Columns mirror the repo's own
 * statements (not a copy of the shipped DDL — the service pulls in
 * Electron's `app` for paths, so the tables are declared here the way the
 * evidence-migration test declares its schema). All three tables are
 * needed: the repository prepares statements against each of them in its
 * constructor, and a prepare against a missing table throws.
 */
const UKG_ASSETS_DDL = `
  CREATE TABLE ukg_assets (
    asset_id TEXT PRIMARY KEY,
    filename TEXT, mime TEXT, size_bytes INTEGER, content_hash TEXT NOT NULL,
    storage_ref TEXT, source_id TEXT, workspace TEXT, session_id TEXT,
    contact_id TEXT, group_id TEXT, captured_at INTEGER,
    extraction_status TEXT, ocr_text_ref TEXT, caption TEXT,
    transcript_ref TEXT, embedding_status TEXT,
    created_at INTEGER, updated_at INTEGER
  );
  CREATE TABLE ukg_sources (
    source_id TEXT PRIMARY KEY, event_id TEXT, workspace TEXT, session_id TEXT,
    conversation_id TEXT, source_channel TEXT, source_type TEXT, speaker_id TEXT,
    speaker_type TEXT, speaker_name TEXT, contact_id TEXT, group_id TEXT,
    parent_message_id TEXT, reply_to_message_id TEXT, timestamp INTEGER,
    sequence_number INTEGER, content_format TEXT, content TEXT, content_ref TEXT,
    content_hash TEXT, attachment_ids TEXT, ingestion_status TEXT,
    created_at INTEGER, updated_at INTEGER
  );
  CREATE TABLE ukg_memory_index (
    id TEXT PRIMARY KEY, scope TEXT, category TEXT, title TEXT, record_kind TEXT,
    record_ref TEXT, provenance TEXT, confidence REAL, verified_at INTEGER,
    created_at INTEGER, updated_at INTEGER
  );
`

function openIngestion(): IngestionCoordinator {
  const db = new DatabaseSync(':memory:')
  db.exec(UKG_ASSETS_DDL)
  // UnifiedSourceRepository only needs the `raw` prepare/run/get/all surface,
  // which node:sqlite provides (same shape as the context-state test).
  const svc = { raw: db } as unknown as DatabaseService
  return new IngestionCoordinator(svc)
}

describe('(A) IngestionCoordinator.getAssetByStorageRef — real store', () => {
  it('resolves a stored WhatsApp asset by its saved absolute path', () => {
    const ingestion = openIngestion()
    const storedPath = '/tmp/chat/media/MSG1_photo.jpg'
    ingestion.registerAsset({
      assetId: `asset:wa:${JID}:MSG1`,
      filename: 'MSG1_photo.jpg',
      mime: 'image/jpeg',
      sizeBytes: 1234,
      contentHash: 'fullfilehash',
      storageRef: storedPath,
      workspace: 'whatsapp',
      contactId: JID,
      capturedAt: Date.now(),
      extractionStatus: 'completed'
    })
    const row = ingestion.getAssetByStorageRef(storedPath)
    expect(row).toBeDefined()
    expect(row!.content_hash).toBe('fullfilehash')
    expect(row!.asset_id).toBe(`asset:wa:${JID}:MSG1`)
  })

  it('returns undefined for a path no asset names (hash check skipped)', () => {
    const ingestion = openIngestion()
    expect(ingestion.getAssetByStorageRef('/tmp/chat/media/never-stored.png')).toBeUndefined()
    expect(ingestion.getAssetByStorageRef('')).toBeUndefined()
  })

  it('does NOT return a non-WhatsApp row stored under the same path', () => {
    const ingestion = openIngestion()
    const sharedPath = '/tmp/shared/chart.png'
    // A chat-attachment-style row (head-sample hash, `asset:<ws>:<hash>` id)
    // that happens to name the same path must never be compared against the
    // file's full bytes — it would falsely refuse a good send.
    ingestion.registerAsset({
      assetId: 'asset:assistant:abcdef0123456789abcdef0123456789',
      filename: 'chart.png',
      mime: 'image/png',
      sizeBytes: 10,
      contentHash: 'head-sample-hash',
      storageRef: sharedPath,
      workspace: 'assistant',
      capturedAt: Date.now(),
      extractionStatus: 'unsupported'
    })
    expect(ingestion.getAssetByStorageRef(sharedPath)).toBeUndefined()
    // …while a WhatsApp row under that same path DOES resolve.
    ingestion.registerAsset({
      assetId: `asset:wa:${JID}:MSG9`,
      filename: 'chart.png',
      mime: 'image/png',
      sizeBytes: 10,
      contentHash: 'full-file-hash',
      storageRef: sharedPath,
      workspace: 'whatsapp',
      contactId: JID,
      capturedAt: Date.now(),
      extractionStatus: 'completed'
    })
    expect(ingestion.getAssetByStorageRef(sharedPath)?.content_hash).toBe('full-file-hash')
  })
})

// ── (A) the bridge lookup ──────────────────────────────────────────────────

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

/** Test-local ingestion double with real row semantics for the storage_ref read. */
function makeIngestionDouble(rows: Array<Record<string, unknown>> = []) {
  return {
    ingest: () => ({ sourceId: 'src:test', alreadyArchived: false }),
    registerAsset(asset: Record<string, unknown>): string {
      const id = String(asset.assetId ?? `asset:${rows.length}`)
      // Store the row the way the real repo returns it (snake_case columns),
      // so the storage_ref read finds it.
      rows.push({
        ...asset,
        asset_id: id,
        content_hash: asset.contentHash ?? asset.content_hash ?? null,
        storage_ref: asset.storageRef ?? asset.storage_ref ?? null
      })
      return id
    },
    getAsset: (assetId: string) => rows.find((r) => r.asset_id === assetId),
    getAssetByMessageId: (messageId: string) =>
      rows.find((r) => String(r.asset_id ?? '').endsWith(`:${messageId}`)),
    getAssetByStorageRef: (storageRef: string) => rows.find((r) => r.storage_ref === storageRef),
    listAssetsForScope: () => []
  }
}

function makeBridge(tmpRoot: string, ingestion: unknown): WhatsAppBridge {
  const chatDir = (jid: string) => join(tmpRoot, jid.replace(/[^A-Za-z0-9]/g, '_'))
  return new WhatsAppBridge(makeConfig(), {} as unknown as IChatService, new EventBus(), null, undefined, {
    chatDir,
    ingestion: ingestion as never
  })
}

describe('(A) WhatsAppBridge.lookupAssetHash', () => {
  it('returns the registered full-file hash for a stored path', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item3-'))
    try {
      const ingestion = makeIngestionDouble()
      const bridge = makeBridge(tmp, ingestion)
      const storedPath = join(tmp, 'chat', 'media', 'MSG1_photo.jpg')
      ingestion.registerAsset({
        assetId: `asset:wa:${JID}:MSG1`,
        filename: 'MSG1_photo.jpg',
        mime: 'image/jpeg',
        sizeBytes: PNG.length,
        contentHash: sha256(PNG),
        storageRef: storedPath,
        workspace: 'whatsapp',
        contactId: JID
      })
      await expect(bridge.lookupAssetHash(storedPath)).resolves.toBe(sha256(PNG))
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('returns null for an unregistered path, absent ingestion, a throwing store, or a hash-less row', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item3-'))
    try {
      const bridge = makeBridge(tmp, makeIngestionDouble())
      await expect(bridge.lookupAssetHash('/tmp/no-such-asset.png')).resolves.toBeNull()

      const noIngestion = makeBridge(tmp, undefined)
      await expect(noIngestion.lookupAssetHash('/tmp/anything.png')).resolves.toBeNull()

      const throwing = makeBridge(tmp, {
        getAssetByStorageRef: () => {
          throw new Error('store exploded')
        }
      })
      await expect(throwing.lookupAssetHash('/tmp/anything.png')).resolves.toBeNull()

      const hashless = makeBridge(
        tmp,
        makeIngestionDouble([{ asset_id: `asset:wa:${JID}:MSG2`, storage_ref: '/tmp/hashless.png' }])
      )
      await expect(hashless.lookupAssetHash('/tmp/hashless.png')).resolves.toBeNull()
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

// ── (A) end-to-end through the tools, lookup driven by the bridge ──────────

describe('(A) whatsapp_send_media refuses on a hash mismatch via the wired lookup', () => {
  function mediaToolWithBridge(tmp: string, bridge: WhatsAppBridge) {
    const calls: Array<{ jid: string; opts: { type: string; source: string } }> = []
    const wa = {
      isConnected: () => true,
      findContacts: () => [],
      async sendMessage() {
        return true
      },
      async sendMedia(jid: string, opts: { type: string; source: string }) {
        calls.push({ jid, opts })
      }
    } as unknown as WhatsAppMediaSender
    const tools = createMessagingTools(
      wa,
      tg,
      fakePaths,
      undefined,
      (ws) => join(tmp, ws ?? 'assistant'),
      (absPath) => bridge.lookupAssetHash(absPath)
    )
    return { tool: tools.find((t) => t.name === 'whatsapp_send_media')!, calls }
  }

  async function setupChatFile(tmp: string): Promise<string> {
    const chatDir = join(tmp, 'whatsapp', JID)
    await mkdir(chatDir, { recursive: true })
    const file = join(chatDir, 'photo.png')
    await writeFile(file, PNG)
    return file
  }

  it('refuses when the registered hash no longer matches the file bytes', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item3-'))
    try {
      const file = await setupChatFile(tmp)
      const ingestion = makeIngestionDouble([
        {
          asset_id: `asset:wa:${JID}:MSG1`,
          filename: 'photo.png',
          mime: 'image/png',
          sizeBytes: PNG.length,
          content_hash: 'f'.repeat(64),
          storage_ref: file,
          workspace: 'whatsapp',
          contactId: JID
        }
      ])
      const bridge = makeBridge(tmp, ingestion)
      const { tool, calls } = mediaToolWithBridge(tmp, bridge)
      const res = await tool.run(
        { type: 'image', source: 'photo.png', __workspace: 'whatsapp', __conversationId: JID },
        SIG
      )
      expect(res.isError).toBe(true)
      expect(res.text).toMatch(/hash mismatch/i)
      expect(calls).toHaveLength(0)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('sends when the registered hash matches, and when no hash is registered', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item3-'))
    try {
      const file = await setupChatFile(tmp)
      const matching = makeIngestionDouble([
        {
          asset_id: `asset:wa:${JID}:MSG1`,
          filename: 'photo.png',
          mime: 'image/png',
          sizeBytes: PNG.length,
          content_hash: sha256(PNG),
          storage_ref: file,
          workspace: 'whatsapp',
          contactId: JID
        }
      ])
      const { tool: toolMatch, calls: callsMatch } = mediaToolWithBridge(tmp, makeBridge(tmp, matching))
      const ok = await toolMatch.run(
        { type: 'image', source: 'photo.png', __workspace: 'whatsapp', __conversationId: JID },
        SIG
      )
      expect(ok.isError).toBeFalsy()
      expect(callsMatch).toHaveLength(1)

      // No registered hash (an agent-created file, a relay copy): the hash
      // check is skipped and the send proceeds on the other checks.
      const { tool: toolNull, calls: callsNull } = mediaToolWithBridge(tmp, makeBridge(tmp, makeIngestionDouble()))
      const okNull = await toolNull.run(
        { type: 'image', source: 'photo.png', __workspace: 'whatsapp', __conversationId: JID },
        SIG
      )
      expect(okNull.isError).toBeFalsy()
      expect(callsNull).toHaveLength(1)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('(A) post_media refuses on a hash mismatch via the wired lookup', () => {
  it('refuses a stored file whose bytes changed; sends when the hash matches', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item3-'))
    try {
      const png = join(tmp, 'chart.png')
      await writeFile(png, PNG)
      const makePostTool = (bridge: WhatsAppBridge) => {
        const sent: unknown[] = []
        const deps = {
          transfer: {
            materialize: async (source: string) => {
              if (source !== 'chart.png') throw new Error(`no such file: ${source}`)
              const bytes = await readFile(png)
              return { path: png, name: source, mime: 'image/png', size: bytes.length, kind: 'image' as const, captured: false }
            }
          },
          media: {
            save: (ws: string, bytes: Buffer, opts: Record<string, unknown>) => ({
              id: 'm_1',
              kind: 'image',
              path: `/tmp/${ws}/media/x.png`,
              mime: 'image/png',
              name: 'x.png',
              size: bytes.length,
              source: 'remote',
              ...opts
            }),
            fetchRemote: async () => ({ buffer: PNG, contentType: 'image/png', finalUrl: 'https://example.com/x.png', truncated: false })
          },
          wa: {
            isConnected: () => true,
            sendMedia: async (_jid: string, opts: unknown) => {
              sent.push(opts)
            }
          },
          lookupAssetHash: (absPath: string) => bridge.lookupAssetHash(absPath)
        }
        return { tool: createMediaTools(deps as never)[0]!, sent }
      }

      const stale = makeIngestionDouble([
        {
          asset_id: `asset:wa:${JID}:MSG1`,
          filename: 'chart.png',
          mime: 'image/png',
          sizeBytes: PNG.length,
          content_hash: '0'.repeat(64),
          storage_ref: png,
          workspace: 'whatsapp',
          contactId: JID
        }
      ])
      const { tool: toolStale, sent: sentStale } = makePostTool(makeBridge(tmp, stale))
      const refused = await toolStale.run({ source: 'chart.png', __workspace: 'whatsapp', __conversationId: JID }, SIG)
      expect(refused.isError).toBe(true)
      expect(refused.text).toMatch(/hash mismatch/i)
      expect(sentStale).toHaveLength(0)

      const fresh = makeIngestionDouble([
        {
          asset_id: `asset:wa:${JID}:MSG1`,
          filename: 'chart.png',
          mime: 'image/png',
          sizeBytes: PNG.length,
          content_hash: sha256(PNG),
          storage_ref: png,
          workspace: 'whatsapp',
          contactId: JID
        }
      ])
      const { tool: toolFresh, sent: sentFresh } = makePostTool(makeBridge(tmp, fresh))
      const sent = await toolFresh.run({ source: 'chart.png', __workspace: 'whatsapp', __conversationId: JID }, SIG)
      expect(sent.isError).toBeFalsy()
      expect(sentFresh).toHaveLength(1)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

// ── (B) wire-body builders thread the WhatsApp flags ────────────────────────

const testSettings = {
  type: 'custom',
  baseURL: 'https://example.com',
  apiKey: '',
  model: 'test-model',
  maxTokens: 1000,
  temperature: 0.7,
  reasoningEffort: 'off'
} as unknown as ProviderSettings

/** Six plain turns, ~10k tokens each (~60k total) — far over a 20k window. */
function bigHistory(): ChatMessage[] {
  const out: ChatMessage[] = []
  for (let i = 0; i < 6; i++) {
    out.push({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `turn ${i}: ${filler(40_000)}`
    })
  }
  return out
}

/** A valid 1×1 PNG (68 bytes): `parseDataUrl` rejects payloads under 8 bytes,
 *  so the old `IMG${i}` fixture (3 bytes decoded) produced zero image blocks. */
const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII='

/** Five image-bearing user turns, separated by assistant turns. */
function imageHistory(): ChatMessage[] {
  const out: ChatMessage[] = []
  for (let i = 0; i < 5; i++) {
    out.push({ role: 'user', content: `photo ${i}`, images: [PNG_1X1] })
    out.push({ role: 'assistant', content: `noted photo ${i}` })
  }
  return out
}

/** All text content in a built body (plain strings + text blocks), joined. */
function bodyText(body: Record<string, unknown>): string {
  const msgs = (body.messages ?? []) as Array<{ content: unknown }>
  const parts: string[] = []
  for (const m of msgs) {
    const c = m.content
    if (typeof c === 'string') parts.push(c)
    else if (Array.isArray(c)) {
      for (const b of c) {
        const t = (b as { text?: unknown }).text
        if (typeof t === 'string') parts.push(t)
      }
    }
  }
  return parts.join('\n')
}

/** Image blocks in a built body (Anthropic `{type:'image'}` / OpenAI `{type:'image_url'}`). */
function bodyImageCount(body: Record<string, unknown>): number {
  const msgs = (body.messages ?? []) as Array<{ content: unknown }>
  let n = 0
  const walk = (content: unknown): void => {
    if (!Array.isArray(content)) return
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const p = part as { type?: unknown; content?: unknown }
      if (p.type === 'image' || p.type === 'image_url') n++
      else if (p.type === 'tool_result') walk(p.content)
    }
  }
  for (const m of msgs) walk(m.content)
  return n
}

describe('(B) buildAnthropicBody threads preserveHistory / keepAllImages', () => {
  const ctx = { contextWindow: 20_000, rawContextLength: undefined as number | undefined }

  it('WITHOUT preserveHistory the fitter drops oldest turns to fit', () => {
    const body = buildAnthropicBody(bigHistory(), [], testSettings, false, ctx)
    const msgs = body.messages as unknown[]
    expect(msgs.length).toBeLessThan(6)
    // The [CONTEXT NOTICE:] manifest legitimately quotes the dropped turns'
    // opening intents (first ~240 chars), so the bare 'turn 0:' label IS in
    // the body — assert the dropped turn's full content is gone instead.
    expect(bodyText(body)).not.toContain(`turn 0: ${filler(40_000)}`)
  })

  it('WITH preserveHistory the full history reaches the wire, no trim notice', () => {
    const body = buildAnthropicBody(bigHistory(), [], testSettings, false, {
      ...ctx,
      preserveHistory: true
    })
    const msgs = body.messages as unknown[]
    expect(msgs).toHaveLength(6)
    expect(bodyText(body)).toContain('turn 0:')
    expect(bodyText(body)).not.toContain('[CONTEXT NOTICE:')
  })

  it('WITHOUT keepAllImages only the 3 most recent image turns survive', () => {
    const body = buildAnthropicBody(imageHistory(), [], testSettings, false, ctx)
    expect(bodyImageCount(body)).toBe(3)
  })

  it('WITH keepAllImages every image-bearing turn survives', () => {
    const body = buildAnthropicBody(imageHistory(), [], testSettings, false, {
      ...ctx,
      keepAllImages: true
    })
    expect(bodyImageCount(body)).toBe(5)
  })
})

describe('(B) buildOpenAIBody threads preserveHistory / keepAllImages', () => {
  const ctx = { contextWindow: 20_000, rawContextLength: undefined as number | undefined }

  it('WITHOUT preserveHistory the fitter drops oldest turns to fit', () => {
    const body = buildOpenAIBody(bigHistory(), [], testSettings, false, ctx)
    const msgs = body.messages as unknown[]
    expect(msgs.length).toBeLessThan(6)
    // The [CONTEXT NOTICE:] manifest legitimately quotes the dropped turns'
    // opening intents (first ~240 chars), so the bare 'turn 0:' label IS in
    // the body — assert the dropped turn's full content is gone instead.
    expect(bodyText(body)).not.toContain(`turn 0: ${filler(40_000)}`)
  })

  it('WITH preserveHistory the full history reaches the wire, no trim notice', () => {
    const body = buildOpenAIBody(bigHistory(), [], testSettings, false, {
      ...ctx,
      preserveHistory: true
    })
    const msgs = body.messages as unknown[]
    expect(msgs).toHaveLength(6)
    expect(bodyText(body)).toContain('turn 0:')
    expect(bodyText(body)).not.toContain('[CONTEXT NOTICE:')
  })

  it('WITHOUT keepAllImages only the 3 most recent image turns survive', () => {
    const body = buildOpenAIBody(imageHistory(), [], testSettings, false, ctx)
    expect(bodyImageCount(body)).toBe(3)
  })

  it('WITH keepAllImages every image-bearing turn survives', () => {
    const body = buildOpenAIBody(imageHistory(), [], testSettings, false, {
      ...ctx,
      keepAllImages: true
    })
    expect(bodyImageCount(body)).toBe(5)
  })
})
