import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  clipText,
  connectionLabel,
  connectionTone,
  eventLabel,
  filterWorkers,
  matchesFilter,
  relayLabel,
  workerLabel,
  workerTone
} from '../renderer/main/lib/waMasterView'
import type { WaWorker } from '../shared/waMaster'

const src = (rel: string): string => readFileSync(join(process.cwd(), 'src', rel), 'utf8')

function worker(over: Partial<WaWorker>): WaWorker {
  return {
    id: 'wkr_x',
    jid: '15550000001@s.whatsapp.net',
    kind: 'dm',
    displayName: 'Ana',
    status: 'ready',
    statusDetail: '',
    paused: false,
    createdAt: 1,
    updatedAt: 1,
    historyMessages: 0,
    turns: 0,
    errorCount: 0,
    consecutiveErrors: 0,
    globalVersionSeen: 0,
    ...over
  }
}

describe('master panel view model', () => {
  it('a paused worker reads as paused whatever its last state was', () => {
    expect(workerLabel({ status: 'processing', paused: true })).toBe('Paused')
    expect(workerTone({ status: 'processing', paused: true })).toBe('muted')
  })

  it('failed and degraded workers are on the attention filter', () => {
    const failed = worker({ status: 'failed' })
    const degraded = worker({ status: 'degraded' })
    const ready = worker({ status: 'ready' })
    expect(matchesFilter(failed, 'attention')).toBe(true)
    expect(matchesFilter(degraded, 'attention')).toBe(true)
    expect(matchesFilter(ready, 'attention')).toBe(false)
    expect(workerTone(failed)).toBe('bad')
  })

  it('filters by name or number and puts the most recently active first', () => {
    const list = [
      worker({ id: 'a', displayName: 'Ana', jid: '1@s.whatsapp.net', lastActiveAt: 100 }),
      worker({ id: 'b', displayName: 'Ben', jid: '2@s.whatsapp.net', lastActiveAt: 300 }),
      worker({ id: 'c', displayName: 'Anil', jid: '3@s.whatsapp.net', lastActiveAt: 200 })
    ]
    expect(filterWorkers(list, 'an', 'all').map((w) => w.id)).toEqual(['c', 'a'])
    expect(filterWorkers(list, '2@s', 'all').map((w) => w.id)).toEqual(['b'])
    expect(filterWorkers(list, '', 'all').map((w) => w.id)).toEqual(['b', 'c', 'a'])
  })

  it('an unproven connection is never labelled healthy', () => {
    expect(connectionLabel('unproven', 'connected')).not.toMatch(/Healthy/)
    expect(connectionTone('unproven')).toBe('muted')
    expect(connectionLabel('healthy', 'connected')).toBe('Healthy')
    expect(connectionLabel('stalled', 'connecting')).toMatch(/restarting/)
  })

  it('relay and event labels are human words, with a readable fallback', () => {
    expect(relayLabel('awaiting_approval')).toBe('Awaiting approval')
    expect(eventLabel('approval_requested')).toBe('Approval requested')
    expect(eventLabel('something_new')).toBe('something new')
  })

  it('clips long text for list rows', () => {
    expect(clipText('a   b\n c', 10)).toBe('a b c')
    expect(clipText('x'.repeat(200), 20).length).toBe(21)
  })
})

describe('the master is wired end to end', () => {
  it('the WhatsApp view mounts the master panel and the owner composer', () => {
    const view = src('renderer/main/views/WhatsAppView.tsx')
    expect(view).toContain("import { WhatsAppMaster } from './WhatsAppMaster'")
    expect(view).toContain('<WhatsAppMaster masterTasks={masterTasks} />')
    expect(view).toContain('<WaOwnerComposer')
    expect(view).toContain('WA_MASTER_CONVERSATION_ID')
  })

  it('the owner composer offers the agent tag through the shared rule', () => {
    const composer = src('renderer/main/components/WaOwnerComposer.tsx')
    expect(composer).toContain('agentMentionSuggestions(jid, kind, agentTag, token.fragment)')
  })

  it('every panel action has an IPC channel, a preload method and a main-process handler', () => {
    const channels = ['snapshot', 'worker', 'instruct', 'revoke', 'assign', 'cancel-task', 'control', 'decide-reply', 'decide-relay', 'archive', 'chat']
    const shared = src('shared/ipc.ts')
    const preload = src('preload/index.ts')
    const handlers = src('main/backend/ipc.ts')
    for (const c of channels) {
      expect(shared, c).toContain(`'whatsapp:master:${c}'`)
    }
    expect(shared).toContain("'whatsapp:owner-send'")
    expect(preload).toContain('whatsappMasterSnapshot: () => invoke(IPC.whatsappMasterSnapshot)')
    expect(preload).toContain('onWhatsAppMaster: (cb) => on(IPC.whatsappMasterChanged')
    expect(handlers).toContain('handle(IPC.whatsappMasterDecideRelay')
    expect(handlers).toContain('handle(IPC.whatsappOwnerSend')
  })

  it('master state changes are pushed to the renderer', () => {
    expect(src('main/core/RendererFanout.ts')).toContain("['whatsapp:master', IPC.whatsappMasterChanged]")
    expect(src('shared/events.ts')).toContain("'whatsapp:master':")
  })

  it('the container builds the master, its gateway, and its tools only when a database exists', () => {
    const backend = src('main/backend/createBackend.ts')
    expect(backend).toContain('const waMaster = db')
    expect(backend).toContain('waMaster ?? undefined')
    expect(backend).toContain('createWhatsAppMasterTools({')
    expect(backend).toContain('createWhatsAppHistoryTools({')
    expect(backend).toContain('waRelayGateway ?? undefined')
  })

  it('a timeline task knows its conversation, so the master console can be separated from chats', () => {
    expect(src('renderer/main/hooks/useAgentStream.ts')).toContain('if (e.conversationId) task.conversationId = e.conversationId')
    expect(src('main/agent/Orchestrator.ts')).toContain("conversationId: memKey.slice(memKey.indexOf('#') + 1)")
  })
})
