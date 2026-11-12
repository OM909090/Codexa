import { afterEach, describe, expect, it } from 'vitest'
import { JID_ANA, JID_BEN, makeMaster, openTempDb, type TempDb } from './whatsapp-master-fixture'

/** Real DatabaseService + SQLite on a temp file. A "restart" is closing and reopening it. */
describe('WhatsApp master — durable worker registry', () => {
  let t: TempDb | undefined
  afterEach(() => {
    t?.close()
    t = undefined
  })

  it('creates exactly one worker per chat, even when first messages arrive in a burst', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    const results = Array.from({ length: 25 }, () => master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' }))
    expect(results.filter((r) => r.created)).toHaveLength(1)
    expect(new Set(results.map((r) => r.worker.id)).size).toBe(1)
    expect(master.listWorkers()).toHaveLength(1)
  })

  it('keeps the same identity, archive coverage and last reply across an app restart', () => {
    t = openTempDb()
    const first = makeMaster(t)
    const created = first.master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' }).worker
    first.master.markHydrated(JID_ANA, 412)
    first.master.beginTurn(JID_ANA, { agentTaskId: 'task-a', inbound: 'Did we settle the invoice?', source: 'contact' })
    first.master.endTurn(JID_ANA, { decision: 'replied', response: 'Yes, settled on Monday.' })
    const home = t.home
    t.close()

    t = openTempDb(home)
    const second = makeMaster(t).master
    const again = second.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    expect(again.created).toBe(false)
    expect(again.worker.id).toBe(created.id)
    expect(again.worker.historyMessages).toBe(412)
    expect(again.worker.turns).toBe(1)
    expect(again.worker.lastResponse).toBe('Yes, settled on Monday.')
  })

  it('reports working, degraded and failed honestly, and recovers on the next good turn', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    master.ensureWorker(JID_BEN, { kind: 'dm', name: 'Ben' })
    master.markHydrated(JID_BEN, 3)
    master.beginTurn(JID_BEN, { agentTaskId: 't1', inbound: 'hi', source: 'contact' })
    expect(master.getWorker(JID_BEN)!.status).toBe('processing')
    master.endTurn(JID_BEN, { decision: 'error', error: 'model error' })
    expect(master.getWorker(JID_BEN)!.status).toBe('degraded')
    for (let i = 0; i < 2; i++) master.endTurn(JID_BEN, { decision: 'error', error: 'model error' })
    const failed = master.getWorker(JID_BEN)!
    expect(failed.status).toBe('failed')
    expect(failed.consecutiveErrors).toBe(3)
    master.endTurn(JID_BEN, { decision: 'replied', response: 'Back online' })
    const ok = master.getWorker(JID_BEN)!
    expect(ok.status).toBe('ready')
    expect(ok.consecutiveErrors).toBe(0)
    expect(ok.errorCount).toBe(3)
  })

  it('pauses and resumes durably: a paused worker stays paused after a restart', () => {
    t = openTempDb()
    makeMaster(t).master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    makeMaster(t).master.setPaused(JID_ANA, true, 'owner')
    const home = t.home
    t.close()

    t = openTempDb(home)
    const reopened = makeMaster(t).master
    expect(reopened.getWorker(JID_ANA)!.paused).toBe(true)
    expect(reopened.getWorker(JID_ANA)!.status).toBe('paused')
    reopened.setPaused(JID_ANA, false, 'owner')
    expect(reopened.getWorker(JID_ANA)!.paused).toBe(false)
  })

  it('fails work a previous run left running, rather than showing it in progress forever', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    master.ensureWorker(JID_ANA, { kind: 'dm', name: 'Ana' })
    const task = master.createTask(JID_ANA, { instruction: 'Ask Ana about the invoice' })
    master.updateTask(task.id, { status: 'running', agentTaskId: 'task-run' })
    master.beginTurn(JID_ANA, { agentTaskId: 'task-run', inbound: 'x', source: 'master' })
    const home = t.home
    t.close()

    t = openTempDb(home)
    const restarted = makeMaster(t).master
    expect(restarted.recoverInterrupted()).toBe(1)
    const after = restarted.getTask(task.id)!
    expect(after.status).toBe('failed')
    expect(after.error).toMatch(/interrupted by an app restart/)
    expect(restarted.getWorker(JID_ANA)!.status).not.toBe('processing')
  })
})
