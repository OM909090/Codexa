/**
 * WHATSAPP ITEM 2 (g) — media-description wiring.
 *
 * Pins the `remember_media_description` tool (NOT RUN — no node_modules in
 * this extracted copy, so these are source/behavioural guards for the owner's
 * side to run with `npm test`):
 *
 *   (a) The tool exists, is scoped to the `whatsapp` workspace only
 *       (gateway-only, like every other whatsapp_* tool), is non-destructive,
 *       and is CORE — `toolGroupOf` returns null for it, so it is always
 *       offered on a WhatsApp turn with no `load_tools` round-trip.
 *   (b) Calling it after viewing media persists the agent-supplied
 *       description through the REAL `recordMediaDescription` helper: asset
 *       caption merged over the existing row (filename / hash / storage ref
 *       preserved) + a `media_description` memory scoped to
 *       `whatsapp#<jid>`.
 *   (c) Chat-scoping is structural: the JID always comes from the calling
 *       conversation (`__conversationId`), never from an argument — a worker
 *       cannot describe media in another chat, and a stray `to` is ignored.
 *   (d) `media_kind` is an optional label only; omitting it still records.
 *   (e) No asset row yet ⇒ memory note only, never an invented asset row.
 *   (f) Empty description / missing message_id / no conversation ⇒ a clean
 *       error and nothing written. A sender without `recordMediaDescription`
 *       ⇒ "not available", not a crash.
 *   (g) The tool's description forbids inventing what was not seen — the
 *       anti-hallucination contract for a tool whose whole input is
 *       model-written text.
 *
 * Deliberately NOT covered here: the capture pass files NO media
 * description (see `capturePass.ts` / the bridge's MEDIA DESCRIPTION HOOK
 * POINT comment) — the reply text is not a description, and the capture
 * input carries no media message id, so there is nothing honest for it to
 * file. That is a design decision, not a gap in this file.
 */
import { describe, it, expect } from 'vitest'
import {
  createMessagingTools,
  type WhatsAppMediaSender,
  type TelegramMediaSender
} from '../main/agent/tools/builtin/MessagingTools'
import { recordMediaDescription } from '../main/services/whatsapp/mediaDescription'
import { toolGroupOf, isCoreTool } from '../main/agent/tools/toolGroups'
import type { PathValidator } from '../main/security/PathValidator'

const JID = '1111111111@s.whatsapp.net'
const GROUP_JID = '120363012345678@g.us'

/** Minimal ingestion double with real asset-row semantics (upsert by assetId). */
function makeIngestion() {
  const assets = new Map<string, Record<string, unknown>>()
  return {
    assets,
    registerAsset(asset: Record<string, unknown>): string {
      const id = String(asset.assetId ?? `asset:${assets.size}`)
      const prev = assets.get(id) ?? {}
      // Mirror the real store (UnifiedSourceRepository.upsertAsset): the DB
      // row carries snake_case columns, and readers (recordMediaDescription)
      // read size_bytes / content_hash / storage_ref off it. The camelCase
      // input keys stay too — callers read both shapes.
      const row = {
        ...prev,
        ...asset,
        asset_id: id,
        ...(asset.sizeBytes !== undefined ? { size_bytes: asset.sizeBytes } : {}),
        ...(asset.contentHash !== undefined ? { content_hash: asset.contentHash } : {}),
        ...(asset.storageRef !== undefined ? { storage_ref: asset.storageRef } : {})
      }
      assets.set(id, row)
      return id
    },
    getAsset(assetId: string): Record<string, unknown> | undefined {
      return assets.get(assetId)
    }
  }
}

type IngestionDouble = ReturnType<typeof makeIngestion>

interface Note {
  text: string
  opts?: { scope?: string; label?: string }
}

/** Fake WhatsApp sender whose recordMediaDescription delegates to the REAL helper. */
function makeWa(ingestion: IngestionDouble, notes: Note[]): WhatsAppMediaSender {
  return {
    isConnected: () => true,
    sendMedia: async () => {},
    sendMessage: async () => true,
    findContacts: () => [],
    recordMediaDescription: (jid: string, messageId: string, description: string) =>
      recordMediaDescription(
        {
          ingestion: ingestion as never,
          identity: {
            addMemory: (text: string, opts?: { scope?: string; label?: string }) => {
              notes.push({ text, opts })
              return { id: `n-${notes.length}`, text }
            }
          }
        },
        // Like the real bridge: a @g.us chat is a group (groupId), anything
        // else is a contact (contactId) — recordMediaDescription keys the
        // merge on this, so a group write must not land as a contact row.
        { jid, messageId, description, isGroup: jid.endsWith('@g.us') }
      )
  } as unknown as WhatsAppMediaSender
}

function makeTools(wa: WhatsAppMediaSender) {
  const tg = {} as unknown as TelegramMediaSender
  const paths = {} as unknown as PathValidator
  const tools = createMessagingTools(wa, tg, paths)
  const tool = tools.find((t) => t.name === 'remember_media_description')!
  return { tools, tool }
}

function seedAsset(ingestion: IngestionDouble, jid: string, messageId: string, group = false) {
  ingestion.registerAsset({
    assetId: `asset:wa:${jid}:${messageId}`,
    filename: 'photo.jpg',
    mime: 'image/jpeg',
    sizeBytes: 1234,
    contentHash: 'fullhash',
    storageRef: '/tmp/chat/media/photo.jpg',
    workspace: 'whatsapp',
    ...(group ? { groupId: jid } : { contactId: jid }),
    caption: '[image preview available: photo.jpg]'
  })
}

describe('remember_media_description — registration + scoping', () => {
  it('exists, is whatsapp-only, non-destructive, and CORE (no lazy group)', () => {
    const { tool } = makeTools(makeWa(makeIngestion(), []))
    expect(tool).toBeTruthy()
    expect(tool.workspaces).toEqual(['whatsapp'])
    expect(tool.destructive).toBe(false)
    expect(toolGroupOf('remember_media_description')).toBeNull()
    expect(isCoreTool('remember_media_description')).toBe(true)
  })

  it('requires message_id + description; media_kind is optional', () => {
    const { tool } = makeTools(makeWa(makeIngestion(), []))
    const required = (tool.inputSchema as { required?: string[] }).required ?? []
    expect(required).toContain('message_id')
    expect(required).toContain('description')
    expect(required).not.toContain('media_kind')
    const props = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
    expect(props.media_kind).toBeTruthy()
  })

  it('never appears on assistant/code/telegram (gateway-only routing)', () => {
    const { tools } = makeTools(makeWa(makeIngestion(), []))
    const tool = tools.find((t) => t.name === 'remember_media_description')!
    for (const ws of ['assistant', 'code', 'telegram'] as const) {
      expect((tool.workspaces as readonly string[]).includes(ws)).toBe(false)
    }
  })

  it('tells the agent to describe only what it actually saw', () => {
    const { tool } = makeTools(makeWa(makeIngestion(), []))
    expect(tool.description).toContain('never guess')
    expect(tool.description).toContain('whatsapp_get_media')
  })
})

describe('remember_media_description — records through the real helper', () => {
  it('saves the description as asset caption + scoped media_description memory', async () => {
    const ingestion = makeIngestion()
    const notes: Note[] = []
    const { tool } = makeTools(makeWa(ingestion, notes))
    seedAsset(ingestion, JID, 'MSG1')
    const res = await tool.run({
      __workspace: 'whatsapp',
      __conversationId: JID,
      message_id: 'MSG1',
      description: 'A red bicycle leaning against a white wall',
      media_kind: 'image'
    }, new AbortController().signal)
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('Saved as the media\u2019s caption')
    expect(res.text).toContain('media_description memory')
    const row = ingestion.getAsset(`asset:wa:${JID}:MSG1`)!
    expect(row.caption).toBe('A red bicycle leaning against a white wall')
    // Merge, not clobber: the fetch path's row survives intact.
    expect(row.filename).toBe('photo.jpg')
    expect(row.content_hash).toBe('fullhash')
    expect(row.storage_ref).toBe('/tmp/chat/media/photo.jpg')
    expect(notes).toHaveLength(1)
    expect(notes[0]!.opts?.scope).toBe(`whatsapp#${JID}`)
    expect(notes[0]!.opts?.label).toBe('media_description')
    expect(notes[0]!.text).toContain('A red bicycle')
  })

  it('records fine with media_kind omitted', async () => {
    const ingestion = makeIngestion()
    const notes: Note[] = []
    const { tool } = makeTools(makeWa(ingestion, notes))
    seedAsset(ingestion, JID, 'MSG2')
    const res = await tool.run({
      __workspace: 'whatsapp',
      __conversationId: JID,
      message_id: 'MSG2',
      description: 'A sunset over the sea'
    }, new AbortController().signal)
    expect(res.isError).toBeFalsy()
    expect(ingestion.getAsset(`asset:wa:${JID}:MSG2`)!.caption).toBe('A sunset over the sea')
    expect(notes).toHaveLength(1)
  })

  it('files a memory note only when no asset row exists (never invents a row)', async () => {
    const ingestion = makeIngestion()
    const notes: Note[] = []
    const { tool } = makeTools(makeWa(ingestion, notes))
    const res = await tool.run({
      __workspace: 'whatsapp',
      __conversationId: JID,
      message_id: 'MSG9',
      description: 'A dog catching a frisbee'
    }, new AbortController().signal)
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('kept as a memory note only')
    expect(ingestion.getAsset(`asset:wa:${JID}:MSG9`)).toBeUndefined()
    expect(notes).toHaveLength(1)
    expect(notes[0]!.opts?.scope).toBe(`whatsapp#${JID}`)
  })

  it('records under the group scope for a @g.us chat', async () => {
    const ingestion = makeIngestion()
    const notes: Note[] = []
    const { tool } = makeTools(makeWa(ingestion, notes))
    seedAsset(ingestion, GROUP_JID, 'G1', true)
    const res = await tool.run({
      __workspace: 'whatsapp',
      __conversationId: GROUP_JID,
      message_id: 'G1',
      description: 'The team whiteboard with the launch plan'
    }, new AbortController().signal)
    expect(res.isError).toBeFalsy()
    const row = ingestion.getAsset(`asset:wa:${GROUP_JID}:G1`)!
    expect(row.groupId).toBe(GROUP_JID)
    expect(row.contactId).toBeUndefined()
    expect(notes[0]!.opts?.scope).toBe(`whatsapp#${GROUP_JID}`)
  })
})

describe('remember_media_description — scoping + failure modes', () => {
  it('a stray `to` argument cannot move the write to another chat', async () => {
    const ingestion = makeIngestion()
    const notes: Note[] = []
    const { tool } = makeTools(makeWa(ingestion, notes))
    seedAsset(ingestion, JID, 'MSG1')
    const other = '9999999999@s.whatsapp.net'
    const res = await tool.run({
      __workspace: 'whatsapp',
      __conversationId: JID,
      // There is no `to` param: this must be ignored, not honoured.
      to: other,
      message_id: 'MSG1',
      description: 'A red bicycle leaning against a white wall'
    }, new AbortController().signal)
    expect(res.isError).toBeFalsy()
    expect(notes[0]!.opts?.scope).toBe(`whatsapp#${JID}`)
    expect(ingestion.getAsset(`asset:wa:${other}:MSG1`)).toBeUndefined()
  })

  it('rejects an empty description, a missing message_id, and a missing conversation', async () => {
    const ingestion = makeIngestion()
    const notes: Note[] = []
    const { tool } = makeTools(makeWa(ingestion, notes))
    seedAsset(ingestion, JID, 'MSG1')
    const empty = await tool.run({
      __workspace: 'whatsapp',
      __conversationId: JID,
      message_id: 'MSG1',
      description: '   '
    }, new AbortController().signal)
    expect(empty.isError).toBe(true)
    const noId = await tool.run({
      __workspace: 'whatsapp',
      __conversationId: JID,
      description: 'A red bicycle'
    }, new AbortController().signal)
    expect(noId.isError).toBe(true)
    const noChat = await tool.run({
      __workspace: 'whatsapp',
      message_id: 'MSG1',
      description: 'A red bicycle'
    }, new AbortController().signal)
    expect(noChat.isError).toBe(true)
    // Nothing was written by any of the three.
    expect(ingestion.getAsset(`asset:wa:${JID}:MSG1`)!.caption).toBe('[image preview available: photo.jpg]')
    expect(notes).toHaveLength(0)
  })

  it('reports cleanly when the sender has no recordMediaDescription', async () => {
    const bare = { isConnected: () => true, sendMedia: async () => {}, sendMessage: async () => true, findContacts: () => [] } as unknown as WhatsAppMediaSender
    const { tool } = makeTools(bare)
    const res = await tool.run({
      __workspace: 'whatsapp',
      __conversationId: JID,
      message_id: 'MSG1',
      description: 'A red bicycle'
    }, new AbortController().signal)
    expect(res.isError).toBe(true)
    expect(res.text).toContain('not available')
  })
})
