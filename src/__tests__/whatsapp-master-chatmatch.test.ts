import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWhatsAppMasterTools } from '../main/agent/tools/builtin/WhatsAppMasterTools'
import { matchChats, normalizeChatName } from '../main/services/whatsapp/master/chatMatch'
import { buildMasterTurnPrompt } from '../main/services/whatsapp/master/masterPrompts'
import { WA_MASTER_CONVERSATION_ID, type WaWorkerTask } from '../shared/waMaster'
import { abort, archiveFile, makeArchive, makeMaster, openTempDb, type ArchiveRow, type TempDb } from './whatsapp-master-fixture'

const NIELIT = '120363000000000077@g.us'
const CPP = '120363000000000078@g.us'
const GAME = '120363000000000079@g.us'
const names = [
  { jid: NIELIT, name: 'NIELIT Data Annotation Internship Program (Venue - Utkal University)', lastAt: 1 },
  { jid: CPP, name: 'C++ Class', lastAt: 3 },
  { jid: GAME, name: 'FREE FIRE CLASS SQUAD TOURNAMENT🔥🔥', lastAt: 2 }
]

describe('finding a chat by the name the owner typed (pure)', () => {
  it('a misspelled name finds the chat as a close match, and nothing unrelated', () => {
    const m = matchChats('nilit', names)
    expect(m.map((x) => x.jid)).toEqual([NIELIT])
    expect(m[0]!.kind).toBe('partial')
    expect(m[0]!.near).toEqual([{ typed: 'nilit', found: 'nielit' }])
  })

  it('the rare word decides the order over a common one', () => {
    expect(matchChats('nilit classes', names)[0]!.jid).toBe(NIELIT)
    expect(matchChats('nilit whatsapp group', names)[0]!.jid).toBe(NIELIT)
  })

  it('styled letters and emoji are normalised before matching', () => {
    expect(normalizeChatName('𝐍𝐈𝐄𝐋𝐈𝐓 Batch 🔥')).toBe('nielit batch')
    expect(matchChats('nielit', [{ jid: NIELIT, name: '𝐍𝐈𝐄𝐋𝐈𝐓 Batch' }])[0]!.kind).toBe('contains')
  })

  it('an exact name wins; a shared first name stays ambiguous', () => {
    const people = [
      { jid: 'a@s.whatsapp.net', name: 'Ana Lopez' },
      { jid: 'b@s.whatsapp.net', name: 'Ana Smith' },
      { jid: 'c@s.whatsapp.net', name: 'Ana' }
    ]
    expect(matchChats('ana', people)[0]).toMatchObject({ jid: 'c@s.whatsapp.net', kind: 'exact' })
    expect(matchChats('ana', people.slice(0, 2)).filter((m) => m.kind === 'contains')).toHaveLength(2)
  })
})

describe('the master finds a chat by a misspelled name in the real archive', () => {
  let t: TempDb | undefined
  afterEach(() => {
    t?.close()
    t = undefined
  })

  function setup() {
    t = openTempDb()
    // 65 newer chats push the old group out of the default 60-chat listing.
    const rows: ArchiveRow[] = [
      { id: 'n1', chat: NIELIT, sender: '919000000001@s.whatsapp.net', content: 'Class shifted to Saturday 10am', at: Date.UTC(2026, 7, 19, 10) }
    ]
    const chatNames: Record<string, string> = { [NIELIT]: names[0]!.name }
    for (let i = 0; i < 65; i++) {
      const jid = `9190000${String(10_000 + i)}@s.whatsapp.net`
      rows.push({ id: `x${i}`, chat: jid, sender: jid, content: 'hello', at: Date.UTC(2026, 10, 1, 10, i) })
      chatNames[jid] = `Contact ${i}`
    }
    const archive = archiveFile(makeArchive(t.home, rows, chatNames))
    const { master } = makeMaster(t)
    const control = {
      assignWorkerTask: vi.fn(() => ({ task: { id: 'tsk' } as WaWorkerTask, done: Promise.resolve(null) })),
      cancelWorkerTask: vi.fn(() => null),
      restartWorker: vi.fn(() => null),
      setPaused: vi.fn()
    }
    const tools = createWhatsAppMasterTools({
      master,
      archive,
      control,
      resolveRecipient: async () => ({ error: 'no contact' }),
      chatName: (jid) => chatNames[jid],
      ownerName: () => 'Om'
    })
    const tool = (name: string) => tools.find((x) => x.name === name)!
    return { tool, control }
  }

  it('wa_master_chats(query) finds the old group by a misspelling and shows its latest message', async () => {
    const { tool } = setup()
    const res = await tool('wa_master_chats').run({ query: 'nilit classes', __conversationId: WA_MASTER_CONVERSATION_ID }, abort())
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain(`NIELIT Data Annotation Internship Program (Venue - Utkal University) (${NIELIT})`)
    expect(res.text).toContain('close match')
    expect(res.text).toContain('"nilit" ≈ "nielit"')
    expect(res.text).toContain('Class shifted to Saturday 10am')
  })

  it('a misspelled chat name is offered with its JID, never chosen; the JID then reads the chat', async () => {
    const { tool } = setup()
    const guess = await tool('wa_master_search').run({ chat: 'nilit', __conversationId: WA_MASTER_CONVERSATION_ID }, abort())
    expect(guess.isError).toBe(true)
    expect(guess.text).toContain('No chat is named "nilit"')
    expect(guess.text).toContain(NIELIT)
    const read = await tool('wa_master_search').run({ chat: NIELIT, __conversationId: WA_MASTER_CONVERSATION_ID }, abort())
    expect(read.text).toContain('Class shifted to Saturday 10am')
  })

  it('a task is never assigned to a guessed chat', async () => {
    const { tool, control } = setup()
    const res = await tool('wa_master_assign_task').run(
      { to: 'nilit', instruction: 'Ask when the next class is', __conversationId: WA_MASTER_CONVERSATION_ID },
      abort()
    )
    expect(res.isError).toBe(true)
    expect(res.text).toContain(NIELIT)
    expect(control.assignWorkerTask).not.toHaveBeenCalled()
  })
})

describe('the master console envelope', () => {
  it('tells the model who is writing and to look in WhatsApp before the web', () => {
    const p = buildMasterTurnPrompt({ ownerName: 'Om', text: 'latest from nilit classes', connection: 'connected', workers: 3, waitingApproval: 0 })
    expect(p).toContain('Everyone writing in this console is Om')
    expect(p).toContain('Never ask who is writing')
    expect(p).toContain('wa_master_chats(query)')
    expect(p.endsWith('latest from nilit classes')).toBe(true)
  })
})
