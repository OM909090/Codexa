import { afterEach, describe, expect, it } from 'vitest'
import { JID_ANA, JID_BEN, makeMaster, openTempDb, type TempDb } from './whatsapp-master-fixture'

describe('WhatsApp master — versioned instruction hierarchy', () => {
  let t: TempDb | undefined
  afterEach(() => {
    t?.close()
    t = undefined
  })

  it('numbers global and per-chat changes in separate sequences', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    const g1 = master.addInstruction({ kind: 'global' }, 'Keep replies short.')
    const w1 = master.addInstruction({ kind: 'worker', jid: JID_ANA }, 'Ana prefers Hinglish.')
    const g2 = master.addInstruction({ kind: 'global' }, 'Never promise dates.')
    expect([g1.version, w1.version, g2.version]).toEqual([1, 1, 2])
  })

  it('a global change never overwrites a chat-specific line; the chat line follows the global ones', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    master.addInstruction({ kind: 'global' }, 'Keep replies short.')
    master.addInstruction({ kind: 'worker', jid: JID_ANA }, 'Ana prefers Hinglish.')
    master.addInstruction({ kind: 'global' }, 'Never promise dates.')
    const d = master.directivesFor(JID_ANA, 'Om')
    expect(d.text).toContain('Keep replies short.')
    expect(d.text).toContain('Never promise dates.')
    expect(d.text.indexOf('Never promise dates.')).toBeLessThan(d.text.indexOf('Ana prefers Hinglish.'))
    expect(d.text).toContain('[all chats]')
    expect(d.text).toContain('[this chat]')
    expect(master.activeInstructions({ kind: 'worker', jid: JID_ANA }).map((i) => i.text)).toEqual(['Ana prefers Hinglish.'])
    expect(master.activeInstructions({ kind: 'worker', jid: JID_BEN })).toEqual([])
  })

  it('retires an instruction without deleting it, and the retirement is itself versioned', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    const w = master.addInstruction({ kind: 'worker', jid: JID_ANA }, 'Ana prefers Hinglish.')
    const retired = master.revokeInstruction(w.id, { author: 'owner', origin: 'test' })
    expect(retired).not.toBeNull()
    expect(retired!.version).toBe(2)
    expect(master.directivesFor(JID_ANA, 'Om').text).not.toContain('Hinglish')
    expect(master.instructions({ kind: 'worker', jid: JID_ANA }).some((i) => i.id === w.id)).toBe(true)
    expect(master.revokeInstruction(w.id)).toBeNull()
  })

  it('refuses a chat instruction for a chat that has no worker yet', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    expect(() => master.addInstruction({ kind: 'worker', jid: JID_BEN }, 'x')).toThrow(/No worker exists/)
  })

  it('the same directives apply after an app restart', () => {
    t = openTempDb()
    const before = makeMaster(t).master
    before.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    before.addInstruction({ kind: 'global' }, 'Keep replies short.')
    before.addInstruction({ kind: 'worker', jid: JID_ANA }, 'Ana prefers Hinglish.')
    const home = t.home
    t.close()

    t = openTempDb(home)
    const after = makeMaster(t).master
    const d = after.directivesFor(JID_ANA, 'Om')
    expect(d.text).toContain('Keep replies short.')
    expect(d.text).toContain('Ana prefers Hinglish.')
    expect(d.globalVersion).toBe(1)
    expect(d.workerVersion).toBe(1)
  })

  it('never repeats an open task inside the standing directives (a task runs once, in its own turn)', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    master.addInstruction({ kind: 'global' }, 'Keep replies short.')
    master.createTask(JID_ANA, { instruction: 'Remind Ana about the invoice on Friday' })
    expect(master.directivesFor(JID_ANA, 'Om').text).not.toContain('invoice')
  })

  it('forgetting one chat removes its worker, tasks and own lines, and nothing else', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    master.ensureWorker(JID_BEN, { kind: 'dm', name: 'Ben' })
    master.addInstruction({ kind: 'global' }, 'Keep replies short.')
    master.addInstruction({ kind: 'worker', jid: JID_ANA }, 'Ana prefers Hinglish.')
    master.addInstruction({ kind: 'worker', jid: JID_BEN }, 'Ben likes voice notes.')
    master.createTask(JID_ANA, { instruction: 'Remind Ana about the invoice on Friday' })
    master.createTask(JID_BEN, { instruction: 'Ask Ben for the photos' })

    master.forgetWorker(JID_ANA)

    expect(master.getWorker(JID_ANA)).toBeNull()
    expect(master.instructions({ kind: 'worker', jid: JID_ANA })).toEqual([])
    expect(master.listTasks({ workerJid: JID_ANA })).toEqual([])
    expect(master.getWorker(JID_BEN)).not.toBeNull()
    expect(master.activeInstructions({ kind: 'worker', jid: JID_BEN }).map((i) => i.text)).toEqual(['Ben likes voice notes.'])
    expect(master.listTasks({ workerJid: JID_BEN })).toHaveLength(1)
    expect(master.activeInstructions({ kind: 'global' }).map((i) => i.text)).toEqual(['Keep replies short.'])
  })
})
