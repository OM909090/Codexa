import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WhatsAppRelayGateway,
  createWaRelayTransport,
  workerInstruction,
  type RelayRunResult,
  type WaRelayTransport
} from '../main/services/whatsapp/master/relayGateway'
import { relayApprovalReason } from '../main/services/whatsapp/master/policies'
import { JID_ANA, JID_BEN, makeMaster, openTempDb, type TempDb } from './whatsapp-master-fixture'

function fakeTransport(result: RelayRunResult = { ok: true, text: 'Done.' }) {
  const assignWorker = vi.fn((_jid: string, _instruction: string, _o: { relayId: string; origin: string }) => ({
    started: Promise.resolve('agent-task-1'),
    done: Promise.resolve(result)
  }))
  const runMaster = vi.fn((_prompt: string, _o: { relayId: string; displayText: string }) => ({
    started: Promise.resolve('agent-task-m'),
    done: Promise.resolve(result)
  }))
  const transport: WaRelayTransport = { assignWorker, runMaster }
  return { transport, assignWorker, runMaster }
}

describe('WhatsApp master — relays from other workspaces', () => {
  let t: TempDb | undefined
  afterEach(() => {
    t?.close()
    t = undefined
  })

  it('a retried request returns the existing relay and is never run twice', async () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    const fake = fakeTransport()
    const gateway = new WhatsAppRelayGateway(master, fake.transport, { ownerName: () => 'Om' })
    const request = { fromWorkspace: 'code', fromTaskId: 'task-42', intent: 'Tell Ana the auth module is done' }
    const first = await gateway.submit(request)
    expect(first.kind).toBe('running')
    if (first.kind === 'running') await first.finished
    const second = await gateway.submit(request)
    expect(second.kind).toBe('duplicate')
    expect(fake.runMaster).toHaveBeenCalledTimes(1)
    expect(master.listRelays()).toHaveLength(1)
  })

  it('a request that names no chat goes to the master console, and the outcome lands on the relay', async () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    const fake = fakeTransport({ ok: true, text: 'Ana replied yes.' })
    // "invoice" is a financial word, so the default policy would hold this request.
    // This test is about routing; the approval rules have their own test below.
    const gateway = new WhatsAppRelayGateway(master, fake.transport, { ownerName: () => 'Om', approvalPolicy: () => 'never' })
    const admission = await gateway.submit({ fromWorkspace: 'assistant', intent: 'Ask Ana if she got the invoice' })
    expect(admission.kind).toBe('running')
    const done = admission.kind === 'running' ? await admission.finished : null
    expect(done!.status).toBe('completed')
    expect(done!.route).toBe('master')
    expect(done!.result).toBe('Ana replied yes.')
    expect(done!.agentTaskId).toBe('agent-task-m')
    expect(fake.runMaster).toHaveBeenCalledTimes(1)
    expect(fake.assignWorker).not.toHaveBeenCalled()
  })

  it("a request that names a chat goes to that chat's worker, and only that one", async () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    const fake = fakeTransport()
    const gateway = new WhatsAppRelayGateway(master, fake.transport, { ownerName: () => 'Om' })
    const admission = await gateway.submit({
      fromWorkspace: 'coding',
      intent: 'Tell Ana the auth module is done',
      recipientJid: JID_ANA,
      recipientName: 'Ana'
    })
    expect(admission.kind).toBe('running')
    if (admission.kind === 'running') await admission.finished
    expect(fake.assignWorker).toHaveBeenCalledWith(
      JID_ANA,
      expect.stringContaining('auth module'),
      expect.objectContaining({ origin: 'relay:coding', relayId: expect.any(String) })
    )
    expect(fake.runMaster).not.toHaveBeenCalled()
    expect(master.listRelays()[0]!.route).toBe('worker')
  })

  it('holds a sensitive request for the owner: nothing is sent until he approves it', async () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    const fake = fakeTransport()
    const gateway = new WhatsAppRelayGateway(master, fake.transport, { ownerName: () => 'Om' })
    const held = await gateway.submit({
      fromWorkspace: 'assistant',
      intent: 'Pay Ana 5000 rupees via UPI for the invoice',
      recipientJid: JID_ANA
    })
    expect(held.kind).toBe('held')
    expect(fake.assignWorker).not.toHaveBeenCalled()
    expect(master.getRelay(held.relay.id)!.status).toBe('awaiting_approval')
    const decided = await gateway.decide(held.relay.id, true)
    expect(decided!.kind).toBe('running')
    if (decided!.kind === 'running') await decided!.finished
    expect(fake.assignWorker).toHaveBeenCalledTimes(1)
    expect(master.getRelay(held.relay.id)!.status).toBe('completed')
    expect(await gateway.decide(held.relay.id, true)).toBeNull()
  })

  it('rejecting a held request cancels it for good and sends nothing', async () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    const fake = fakeTransport()
    const gateway = new WhatsAppRelayGateway(master, fake.transport, { ownerName: () => 'Om' })
    const held = await gateway.submit({ fromWorkspace: 'assistant', intent: 'Pay Ana 5000 rupees', recipientJid: JID_ANA })
    const rejected = await gateway.decide(held.relay.id, false)
    expect(rejected!.kind).toBe('failed')
    expect(master.getRelay(held.relay.id)!.status).toBe('cancelled')
    expect(fake.assignWorker).not.toHaveBeenCalled()
  })

  it('a finished relay is not reopened by a late event', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    const relay = master.admitRelay({ fromWorkspace: 'coding', instruction: 'Send Ana the update', recipientJid: JID_ANA }).relay
    master.updateRelay(relay.id, 'completed', { result: 'sent' })
    master.updateRelay(relay.id, 'processing')
    expect(master.getRelay(relay.id)!.status).toBe('completed')
  })

  it('refuses to send the same text to the same chat twice for one relay (normalized)', () => {
    t = openTempDb()
    const { master } = makeMaster(t)
    const relay = master.admitRelay({ fromWorkspace: 'coding', instruction: 'Send Ana the update', recipientJid: JID_ANA }).relay
    expect(master.noteRelaySend(relay.id, JID_ANA, 'Auth module is done').duplicate).toBe(false)
    expect(master.noteRelaySend(relay.id, JID_ANA, 'auth   module is done ').duplicate).toBe(true)
    expect(master.noteRelaySend(relay.id, JID_BEN, 'Auth module is done').duplicate).toBe(false)
    expect(master.hasRelaySend(relay.id, JID_ANA, 'Auth module is done')).toBe(true)
  })

  it('detects requests that need approval and respects the approval policy', () => {
    expect(relayApprovalReason('Pay Ana 5000 rupees via UPI')).toMatch(/financial/)
    expect(relayApprovalReason('Ask Ana to sign the NDA')).toMatch(/legal/)
    expect(relayApprovalReason('Tell Ana the meeting is at 5')).toBeUndefined()
    expect(relayApprovalReason('Tell Ana the meeting is at 5', 'always')).toMatch(/every relayed WhatsApp send/)
    expect(relayApprovalReason('Pay Ana 5000', 'never')).toBeUndefined()
  })

  it('the bridge adapter reports a completed task as ok and anything else with its reason', async () => {
    const bridge = {
      assignWorkerTask: vi.fn(() => ({
        started: Promise.resolve('a1'),
        done: Promise.resolve({ status: 'failed', error: 'chat unreachable' })
      })),
      runMasterTask: vi.fn(() => ({
        started: Promise.resolve('m1'),
        done: Promise.resolve({ status: 'done', text: 'Report' })
      }))
    }
    const transport = createWaRelayTransport(bridge as never)
    const assigned = transport.assignWorker(JID_ANA, 'x', { relayId: 'r1', origin: 'relay:coding' })
    expect(await assigned.done).toEqual({ ok: false, text: '', error: 'chat unreachable' })
    const master = transport.runMaster('p', { relayId: 'r1', displayText: 'd' })
    expect(await master.done).toEqual({ ok: true, text: 'Report' })
  })

  it('hands the worker the exact file paths to send', () => {
    const text = workerInstruction({
      instruction: 'Send the contract',
      files: [{ name: 'contract.pdf', path: '/tmp/contract.pdf' }]
    } as never)
    expect(text).toContain('/tmp/contract.pdf')
    expect(text).toContain('whatsapp_send_media')
  })
})
