import { describe, expect, it, vi } from 'vitest'
import { ChatService } from '../main/chat/ChatService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { Orchestrator } from '../main/agent/Orchestrator'
import type { IProviderService, IToolRegistry } from '../main/contracts'
import type { AgentEvent, ChatMessage } from '@shared/types'

/**
 * What the MODEL receives for a turn whose prompt carries an envelope.
 *
 * Bridges and relays wrap what a person typed in an envelope: the WhatsApp turn
 * header (who wrote, owner or contact, the group lines since the last reply), the
 * WhatsApp master console's owner/tool block, a relay or task wrapper, a Telegram
 * style block. The conversation stores only what was typed. These tests drive the
 * real ChatService and Orchestrator and record the provider request.
 */

function recordingProvider(requests: ChatMessage[][]): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* (messages: ChatMessage[]) {
      requests.push(messages.map((m) => ({ ...m })))
      yield { type: 'text' as const, text: 'ok' }
      yield { type: 'stop' as const }
    }
  } as IProviderService
}

function noTools(): IToolRegistry {
  return { listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }
}

function harness() {
  const bus = new EventBus()
  const memory = new MemoryService(null)
  const sessions = new SessionService(null, bus, null)
  const requests: ChatMessage[][] = []
  const finished = new Set<string>()
  bus.on('agent:event', (e) => {
    const ev = e as AgentEvent & { taskId?: string }
    if ((ev.type === 'done' || ev.type === 'error') && ev.taskId) finished.add(ev.taskId)
  })
  const chat = new ChatService(new Orchestrator(recordingProvider(requests), noTools(), bus, undefined, memory), memory, sessions, bus)
  const run = async (text: string, displayText: string): Promise<ChatMessage[]> => {
    const before = requests.length
    const { taskId } = await chat.start('whatsapp', text, { conversationId: 'wa-master', displayText })
    await vi.waitFor(() => expect(finished.has(taskId)).toBe(true))
    expect(requests.length).toBe(before + 1)
    return requests[requests.length - 1]!
  }
  return { memory, run }
}

const lastUser = (msgs: ChatMessage[]): ChatMessage => [...msgs].reverse().find((m) => m.role === 'user' && !m.toolResults?.length)!

describe('the model receives the whole prompt of the current turn', () => {
  it('carries the envelope to the model, while the conversation stores what was typed', async () => {
    const h = harness()
    const envelope = "[WHATSAPP MASTER CONSOLE] Om is talking to you directly.\n\nOm's message:\nlatest from nilit classes"
    const sent = await h.run(envelope, 'latest from nilit classes')
    expect(lastUser(sent).content).toBe(envelope)
    const stored = h.memory.recall('whatsapp#wa-master').filter((m) => m.role === 'user')
    expect(stored.map((m) => m.content)).toEqual(['latest from nilit classes'])
  })

  it('a later turn gets its own envelope; earlier turns stay as they were typed', async () => {
    const h = harness()
    await h.run('[ENVELOPE 1]\nfirst question', 'first question')
    const second = await h.run('[ENVELOPE 2]\nsecond question', 'second question')
    const users = second.filter((m) => m.role === 'user' && !m.toolResults?.length).map((m) => m.content)
    expect(users).toEqual(['first question', '[ENVELOPE 2]\nsecond question'])
  })
})
