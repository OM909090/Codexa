import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchDecision } from '../main/agent/capabilities/whatsappDispatch'
import { createWhatsAppHistoryTools, createWhatsAppMasterTools } from '../main/agent/tools/builtin/WhatsAppMasterTools'
import { createMessagingTools } from '../main/agent/tools/builtin/MessagingTools'
import type { IChatService } from '../main/contracts'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { WhatsAppStoreReader } from '../main/services/whatsapp/waStore'
import { WA_MASTER_CONVERSATION_ID, type WaWorkerTask } from '../shared/waMaster'
import {
  abort,
  archiveFile,
  FakeChat,
  GROUP_JID,
  JID_ANA,
  JID_BEN,
  makeArchive,
  makeConfig,
  makeMaster,
  openTempDb,
  type TempDb
} from './whatsapp-master-fixture'

describe('dispatch gate — who may call what (pure table)', () => {
  it('the master console cannot message or react to a contact directly', () => {
    expect(dispatchDecision('whatsapp_send_message', 'whatsapp', WA_MASTER_CONVERSATION_ID).ok).toBe(false)
    expect(dispatchDecision('whatsapp_send_media', 'whatsapp', WA_MASTER_CONVERSATION_ID).ok).toBe(false)
    expect(dispatchDecision('whatsapp_react', 'whatsapp', WA_MASTER_CONVERSATION_ID).ok).toBe(false)
    expect(dispatchDecision('wa_master_assign_task', 'whatsapp', WA_MASTER_CONVERSATION_ID).ok).toBe(true)
  })

  it("a chat's worker cannot reach the master console or other contacts", () => {
    expect(dispatchDecision('wa_master_instruct', 'whatsapp', JID_ANA).ok).toBe(false)
    expect(dispatchDecision('wa_master_search', 'whatsapp', JID_ANA).ok).toBe(false)
    expect(dispatchDecision('whatsapp_find_contact', 'whatsapp', JID_ANA).ok).toBe(false)
    expect(dispatchDecision('mcp__whatsapp__search_contacts', 'whatsapp', JID_ANA).ok).toBe(false)
    expect(dispatchDecision('mcp__whatsapp__list_chats', 'whatsapp', JID_ANA).ok).toBe(false)
    expect(dispatchDecision('whatsapp_send_status', 'whatsapp', JID_ANA).ok).toBe(false)
  })

  it("a worker's scoped reads must name its own chat, and must name one at all", () => {
    expect(dispatchDecision('mcp__whatsapp__list_messages', 'whatsapp', JID_ANA, { chat_jid: JID_ANA }).ok).toBe(true)
    expect(dispatchDecision('mcp__whatsapp__list_messages', 'whatsapp', JID_ANA, { chat_jid: JID_BEN }).ok).toBe(false)
    expect(dispatchDecision('mcp__whatsapp__list_messages', 'whatsapp', JID_ANA, {}).ok).toBe(false)
    expect(dispatchDecision('mcp__whatsapp__download_media', 'whatsapp', JID_ANA, {}).ok).toBe(false)
    // Naming its own chat is not enough: the MCP download resolves ids without the chat.
    expect(dispatchDecision('mcp__whatsapp__download_media', 'whatsapp', JID_ANA, { chat_jid: JID_ANA }).ok).toBe(false)
    expect(dispatchDecision('whatsapp_group_info', 'whatsapp', JID_ANA, { to: GROUP_JID }).ok).toBe(false)
    // The builtin group-info tool defaults to the current chat, so no target is fine.
    expect(dispatchDecision('whatsapp_group_info', 'whatsapp', GROUP_JID, {}).ok).toBe(true)
  })

  it('the relay lane is not chat-scoped, but the master tools are never offered there', () => {
    expect(dispatchDecision('whatsapp_send_message', 'whatsapp', 'relay', { to: JID_BEN }).ok).toBe(true)
    expect(dispatchDecision('wa_master_search', 'whatsapp', 'relay').ok).toBe(false)
  })

  it('globally withheld families stay withheld in every WhatsApp conversation', () => {
    for (const conv of [JID_ANA, WA_MASTER_CONVERSATION_ID, 'relay']) {
      expect(dispatchDecision('swarm_spawn', 'whatsapp', conv).ok).toBe(false)
      expect(dispatchDecision('send_file', 'whatsapp', conv).ok).toBe(false)
      expect(dispatchDecision('delete_contact_data', 'whatsapp', conv).ok).toBe(false)
    }
  })

  it('does not govern other workspaces (their own approval model applies)', () => {
    expect(dispatchDecision('whatsapp_send_message', 'assistant', JID_ANA).ok).toBe(true)
  })
})

describe('chat-bound tools and archive scope (real SQLite archive)', () => {
  let t: TempDb | undefined
  afterEach(() => {
    t?.close()
    t = undefined
  })

  function archiveFor(home: string) {
    const file = makeArchive(
      home,
      [
        { id: 'a1', chat: JID_ANA, sender: JID_ANA, content: 'We agreed the contract is signed on Friday', at: Date.UTC(2026, 0, 5, 10) },
        { id: 'a2', chat: JID_ANA, sender: 'me', content: 'Thanks, filing it now', at: Date.UTC(2026, 0, 5, 11), fromMe: true, origin: 'owner' },
        { id: 'b1', chat: JID_BEN, sender: JID_BEN, content: 'Ben: the contract is still a draft', at: Date.UTC(2026, 0, 6, 10) }
      ],
      { [JID_ANA]: 'Ana', [JID_BEN]: 'Ben' }
    )
    return archiveFile(file)
  }

  it("a worker searches only its own chat, even when another chat holds the same words", async () => {
    t = openTempDb()
    const archive = archiveFor(t.home)
    const search = createWhatsAppHistoryTools({ archive, ownerName: () => 'Om' }).find((x) => x.name === 'whatsapp_search_history')!
    const res = await search.run({ query: 'contract', __conversationId: JID_ANA }, abort())
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('signed on Friday')
    expect(res.text).not.toContain('still a draft')
  })

  it("a worker cannot open another chat's message by its id", async () => {
    t = openTempDb()
    const archive = archiveFor(t.home)
    const context = createWhatsAppHistoryTools({ archive, ownerName: () => 'Om' }).find((x) => x.name === 'whatsapp_message_context')!
    expect((await context.run({ message_id: 'b1', __conversationId: JID_ANA }, abort())).text).toMatch(/not in this chat/)
    expect((await context.run({ message_id: 'a1', __conversationId: JID_ANA }, abort())).text).toContain('signed on Friday')
  })

  it('the history tools refuse outside a chat (in the master console)', async () => {
    t = openTempDb()
    const archive = archiveFor(t.home)
    const search = createWhatsAppHistoryTools({ archive, ownerName: () => 'Om' }).find((x) => x.name === 'whatsapp_search_history')!
    const res = await search.run({ query: 'contract', __conversationId: WA_MASTER_CONVERSATION_ID }, abort())
    expect(res.isError).toBe(true)
  })

  it('the master console searches every chat and names the chat of each hit', async () => {
    t = openTempDb()
    const archive = archiveFor(t.home)
    const { master } = makeMaster(t)
    const search = createWhatsAppMasterTools({
      master,
      archive,
      control: fakeControl(),
      resolveRecipient: async () => ({ error: 'no match' }),
      chatName: () => undefined,
      ownerName: () => 'Om'
    }).find((x) => x.name === 'wa_master_search')!
    const res = await search.run({ query: 'contract', __conversationId: WA_MASTER_CONVERSATION_ID }, abort())
    expect(res.text).toContain('signed on Friday')
    expect(res.text).toContain('still a draft')
    expect(res.text).toContain('Ana')
    expect(res.text).toContain('Ben')
  })

  it('every master tool refuses outside the master console', async () => {
    t = openTempDb()
    const archive = archiveFor(t.home)
    const { master } = makeMaster(t)
    const tools = createWhatsAppMasterTools({
      master,
      archive,
      control: fakeControl(),
      resolveRecipient: async () => ({ error: 'no match' }),
      chatName: () => undefined,
      ownerName: () => 'Om'
    })
    for (const name of [
      'wa_master_search',
      'wa_master_message_context',
      'wa_master_chats',
      'wa_master_workers',
      'wa_master_worker',
      'wa_master_instruct',
      'wa_master_assign_task',
      'wa_master_worker_control'
    ]) {
      const res = await tools.find((x) => x.name === name)!.run(
        {
          __conversationId: JID_ANA,
          query: 'x',
          to: 'Ana',
          text: 'x',
          instruction: 'x',
          action: 'pause',
          chat_jid: JID_ANA,
          message_id: 'a1'
        },
        abort()
      )
      expect(res.isError, name).toBe(true)
    }
  })

  it('assigning a task returns the worker report, and the task is scoped to that chat', async () => {
    t = openTempDb()
    const archive = archiveFor(t.home)
    const { master } = makeMaster(t)
    master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    const control = fakeControl()
    const assign = createWhatsAppMasterTools({
      master,
      archive,
      control,
      resolveRecipient: async () => ({ error: 'no match' }),
      chatName: () => 'Ana',
      ownerName: () => 'Om'
    }).find((x) => x.name === 'wa_master_assign_task')!
    const res = await assign.run(
      {
        __conversationId: WA_MASTER_CONVERSATION_ID,
        to: 'Ana',
        instruction: 'Ask whether she reviewed the document',
        wait_seconds: 1
      },
      abort()
    )
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('Ana replied: reviewed it.')
    expect(control.assignWorkerTask).toHaveBeenCalledWith(
      JID_ANA,
      'Ask whether she reviewed the document',
      expect.objectContaining({ origin: 'master-console' })
    )
  })

  it('an ambiguous chat name is refused, never guessed', async () => {
    t = openTempDb()
    const archive = archiveFor(t.home)
    const { master } = makeMaster(t)
    master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana Lopez' })
    master.ensureWorker(JID_BEN, { kind: 'dm', name: 'Ana Smith' })
    const control = fakeControl()
    const assign = createWhatsAppMasterTools({
      master,
      archive,
      control,
      resolveRecipient: async () => ({ error: 'no match' }),
      chatName: () => undefined,
      ownerName: () => 'Om'
    }).find((x) => x.name === 'wa_master_assign_task')!
    const res = await assign.run({ __conversationId: WA_MASTER_CONVERSATION_ID, to: 'Ana', instruction: 'x' }, abort())
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/matches 2 chats/)
    expect(control.assignWorkerTask).not.toHaveBeenCalled()
  })

  it("a worker's send can only target its own chat; another contact is refused before anything is sent", async () => {
    const sent: string[] = []
    const wa = {
      isConnected: () => true,
      sendMedia: vi.fn(),
      sendMessage: vi.fn(async (jid: string, text: string) => {
        sent.push(`${jid}:${text}`)
        return true
      }),
      findContacts: (q: string) => (q.toLowerCase().includes('ben') ? [{ jid: JID_BEN, name: 'Ben' }] : []),
      currentChatId: () => null
    }
    const tools = createMessagingTools(wa as never, {} as never, {} as never)
    const send = tools.find((x) => x.name === 'whatsapp_send_message')!
    const denied = await send.run({ message: 'hi', to: 'Ben', __conversationId: JID_ANA }, abort())
    expect(denied.isError).toBe(true)
    expect(denied.text).toMatch(/only write to its own chat/)
    expect(sent).toEqual([])
    const ok = await send.run({ message: 'Ana, the invoice is settled', __conversationId: JID_ANA }, abort())
    expect(ok.isError).toBeFalsy()
    expect(sent).toEqual([`${JID_ANA}:Ana, the invoice is settled`])
  })

  it('a relayed task that already sent the same message does not send it again', async () => {
    const wa = {
      isConnected: () => true,
      sendMedia: vi.fn(),
      sendMessage: vi.fn(async () => true),
      findContacts: () => [],
      currentChatId: () => null,
      relaySendDuplicate: vi.fn(() => true),
      recordRelaySend: vi.fn()
    }
    const send = createMessagingTools(wa as never, {} as never, {} as never).find((x) => x.name === 'whatsapp_send_message')!
    const res = await send.run({ message: 'Auth module is done', to: JID_ANA, __conversationId: JID_ANA, __taskId: 'task-9' }, abort())
    expect(res.text).toMatch(/not sent again/)
    expect(wa.sendMessage).not.toHaveBeenCalled()
  })

  it("a worker cannot fetch another chat's media by its message id (the Go side resolves ids without the chat)", async () => {
    t = openTempDb()
    const file = makeArchive(
      t.home,
      [
        { id: 'p1', chat: JID_ANA, sender: JID_ANA, content: '', at: Date.UTC(2026, 0, 5, 10), mediaType: 'image', filename: 'ana.jpg' },
        { id: 'p2', chat: JID_BEN, sender: JID_BEN, content: '', at: Date.UTC(2026, 0, 5, 11), mediaType: 'image', filename: 'ben.jpg' }
      ],
      { [JID_ANA]: 'Ana', [JID_BEN]: 'Ben' }
    )
    const { master, bus } = makeMaster(t)
    const bridge = new WhatsAppBridge(makeConfig(), new FakeChat(bus) as unknown as IChatService, bus, undefined, undefined, { master })
    // The Go download process is replaced by a stub; everything the bridge does with the store is real.
    const photo = join(t.home, 'ana.jpg')
    writeFileSync(photo, Buffer.from([0xff, 0xd8, 0xff]))
    const download = vi.fn(async () => photo)
    const live = bridge as unknown as {
      statusValue: string
      reader: WhatsAppStoreReader | null
      runtime: { download: typeof download; isRunning: () => boolean; isMediaFailed: () => boolean } | null
    }
    live.statusValue = 'connected'
    live.reader = new WhatsAppStoreReader(file)
    live.runtime = { download, isRunning: () => true, isMediaFailed: () => false }
    const get = createMessagingTools(bridge as never, {} as never, {} as never).find((x) => x.name === 'whatsapp_get_media')!

    const foreign = await get.run({ message_id: 'p2', __conversationId: JID_ANA }, abort())
    expect(foreign.isError).toBe(true)
    expect(foreign.text).toMatch(/not a media message in this chat/)
    expect(download).not.toHaveBeenCalled()

    const own = await get.run({ message_id: 'p1', __conversationId: JID_ANA }, abort())
    expect(own.isError).toBeFalsy()
    // An explicit chat-scoped fetch bypasses the failed-download cache (forceFetch).
    expect(download).toHaveBeenCalledWith('p1', JID_ANA, true)
  })
})

function fakeControl() {
  const task = { id: 'tsk_1', status: 'pending' } as WaWorkerTask
  return {
    assignWorkerTask: vi.fn(() => ({
      task,
      done: Promise.resolve({ ...task, status: 'completed', result: 'Ana replied: reviewed it.' } as WaWorkerTask)
    })),
    cancelWorkerTask: vi.fn(() => null),
    restartWorker: vi.fn(() => null),
    setPaused: vi.fn()
  }
}
