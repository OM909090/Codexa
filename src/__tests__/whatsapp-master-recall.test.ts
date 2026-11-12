/**
 * Conversation continuity across an application restart. The archive, the
 * worker, its instructions and the history tools are all reopened from disk; no
 * in-memory state from the first run is reused.
 */
process.env.TZ = 'UTC'

import { afterEach, describe, expect, it } from 'vitest'
import { createWhatsAppHistoryTools } from '../main/agent/tools/builtin/WhatsAppMasterTools'
import { abort, archiveFile, JID_ANA, JID_BEN, makeArchive, makeMaster, openTempDb, type TempDb } from './whatsapp-master-fixture'

describe('complete conversation recall survives an application restart', () => {
  let t: TempDb | undefined
  afterEach(() => {
    t?.close()
    t = undefined
  })

  it('after a restart, the worker finds an earlier decision by its words and date, with context', async () => {
    t = openTempDb()
    const day = (n: number, h: number): number => Date.UTC(2026, 0, n, h)
    const rows = [
      { id: 'm1', chat: JID_ANA, sender: JID_ANA, content: 'Can we launch the website before the fair?', at: day(3, 9) },
      { id: 'm2', chat: JID_ANA, sender: 'me', content: 'Yes. We decided to launch the website on 14 March.', at: day(3, 10), fromMe: true, origin: 'owner' },
      { id: 'm3', chat: JID_ANA, sender: JID_ANA, content: 'Great, I will tell the venue.', at: day(4, 9) },
      { id: 'm4', chat: JID_BEN, sender: JID_BEN, content: 'Ben: the launch party is on 20 March', at: day(3, 11) },
      { id: 'm5', chat: JID_ANA, sender: JID_ANA, content: 'Still on for the launch?', at: day(12, 18) }
    ]
    const file = makeArchive(t.home, rows, { [JID_ANA]: 'Ana', [JID_BEN]: 'Ben' })

    // Session one: the worker exists, has archive coverage, a reply, and an instruction.
    const first = makeMaster(t).master
    first.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    first.markHydrated(JID_ANA, 4)
    first.beginTurn(JID_ANA, { agentTaskId: 'task-1', inbound: 'Still on for the launch?', source: 'contact' })
    first.endTurn(JID_ANA, { decision: 'replied', response: 'Yes, still on.' })
    first.addInstruction({ kind: 'worker', jid: JID_ANA }, 'Ana likes short answers.')
    const home = t.home
    t.close()

    // Session two: a new process, a new database connection, a new archive reader.
    t = openTempDb(home)
    const restarted = makeMaster(t).master
    const archive = archiveFile(file)
    const tools = createWhatsAppHistoryTools({ archive, ownerName: () => 'Om' })
    const search = tools.find((x) => x.name === 'whatsapp_search_history')!
    const hit = await search.run({ query: 'launch', __conversationId: JID_ANA }, abort())
    expect(hit.isError).toBeFalsy()
    expect(hit.text).toContain('14 March')
    expect(hit.text).toContain('id m2')
    expect(hit.text).not.toContain('launch party')

    const dated = await search.run({ query: 'launch', from: '2026-01-03', to: '2026-01-03', __conversationId: JID_ANA }, abort())
    expect(dated.text).toContain('14 March')
    expect(dated.text).not.toContain('Still on for the launch')

    const context = tools.find((x) => x.name === 'whatsapp_message_context')!
    const around = await context.run({ message_id: 'm2', before: 1, after: 1, __conversationId: JID_ANA }, abort())
    expect(around.text).toContain('Can we launch the website')
    expect(around.text).toContain('venue')

    const w = restarted.getWorker(JID_ANA)!
    expect(w.historyMessages).toBe(4)
    expect(w.turns).toBe(1)
    expect(w.lastResponse).toBe('Yes, still on.')
    expect(restarted.activeInstructions({ kind: 'worker', jid: JID_ANA }).map((i) => i.text)).toEqual(['Ana likes short answers.'])
  })

  it('a message written after the restart is found by the same worker, and nothing leaks from the other chat', async () => {
    t = openTempDb()
    const file = makeArchive(t.home, [{ id: 'x1', chat: JID_ANA, sender: JID_ANA, content: 'Old note', at: Date.UTC(2026, 0, 1, 9) }], {
      [JID_ANA]: 'Ana'
    })
    const home = t.home
    t.close()

    t = openTempDb(home)
    makeArchive(home, [
      { id: 'x1', chat: JID_ANA, sender: JID_ANA, content: 'Old note', at: Date.UTC(2026, 0, 1, 9) },
      { id: 'x2', chat: JID_ANA, sender: JID_ANA, content: 'Invoice 77 attached', at: Date.UTC(2026, 0, 20, 9), mediaType: 'document', filename: 'invoice-77.pdf' },
      { id: 'y1', chat: JID_BEN, sender: JID_BEN, content: 'Invoice 77 is mine', at: Date.UTC(2026, 0, 20, 10) }
    ], { [JID_ANA]: 'Ana', [JID_BEN]: 'Ben' })
    const search = createWhatsAppHistoryTools({ archive: archiveFile(file), ownerName: () => 'Om' }).find(
      (x) => x.name === 'whatsapp_search_history'
    )!
    const res = await search.run({ query: 'invoice', __conversationId: JID_ANA }, abort())
    expect(res.text).toContain('invoice-77.pdf')
    expect(res.text).not.toContain('Invoice 77 is mine')
  })
})
