// src/agent/core/MessageBus.ts
// Pub/sub message bus for agent-to-agent communication
// Supports: direct message, broadcast, request/reply pattern

import { EventEmitter } from 'eventemitter3'
import { AgentMessage, MessageType } from '../types'
import { v4 as uuid } from 'uuid'

interface PendingReply {
  resolve: (message: AgentMessage) => void
  reject: (reason: Error) => void
  timeoutHandle: ReturnType<typeof setTimeout>
}

export class MessageBus extends EventEmitter {
  private subscriptions = new Map<string, Set<(msg: AgentMessage) => void>>()
  private pendingReplies = new Map<string, PendingReply>()
  private messageLog: AgentMessage[] = []
  private readonly MAX_LOG_SIZE = 1000

  subscribe(agentId: string, handler: (msg: AgentMessage) => void): () => void {
    let set = this.subscriptions.get(agentId)
    if (!set) {
      set = new Set()
      this.subscriptions.set(agentId, set)
    }
    set.add(handler)
    return () => {
      set!.delete(handler)
      if (set!.size === 0) this.subscriptions.delete(agentId)
    }
  }

  publish(message: AgentMessage): void {
    this.messageLog.push(message)
    if (this.messageLog.length > this.MAX_LOG_SIZE) {
      this.messageLog.splice(0, this.messageLog.length - this.MAX_LOG_SIZE)
    }
    this.emit('message', message)

    if (message.toAgentId === 'broadcast') {
      for (const [agentId, handlers] of this.subscriptions) {
        if (agentId !== message.fromAgentId) {
          for (const handler of handlers) {
            this.deliverSafe(handler, message)
          }
        }
      }
    } else {
      const handlers = this.subscriptions.get(message.toAgentId)
      if (handlers) {
        for (const handler of handlers) {
          this.deliverSafe(handler, message)
        }
      }
    }

    if (message.replyToMessageId && this.pendingReplies.has(message.replyToMessageId)) {
      const pending = this.pendingReplies.get(message.replyToMessageId)!
      clearTimeout(pending.timeoutHandle)
      this.pendingReplies.delete(message.replyToMessageId)
      pending.resolve(message)
    }
  }

  send(
    fromAgentId: string,
    toAgentId: string | 'broadcast',
    type: MessageType,
    payload: unknown,
    conversationId: string,
    replyToMessageId?: string,
  ): AgentMessage {
    const message: AgentMessage = {
      id: uuid(),
      type,
      fromAgentId,
      toAgentId,
      conversationId,
      payload,
      timestamp: Date.now(),
      replyToMessageId,
    }
    this.publish(message)
    return message
  }

  async request(
    fromAgentId: string,
    toAgentId: string,
    type: MessageType,
    payload: unknown,
    conversationId: string,
    timeoutMs = 60_000,
  ): Promise<AgentMessage> {
    const message = this.send(fromAgentId, toAgentId, type, payload, conversationId)
    return new Promise<AgentMessage>((resolve, reject) => {
      const timeoutHandle = setTimeout(() => {
        if (this.pendingReplies.has(message.id)) {
          this.pendingReplies.delete(message.id)
          reject(new Error(`Request ${message.id} timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)
      this.pendingReplies.set(message.id, { resolve, reject, timeoutHandle })
    })
  }

  broadcast(fromAgentId: string, topic: string, data: unknown, conversationId: string): void {
    this.send(fromAgentId, 'broadcast', 'broadcast', { topic, data }, conversationId)
  }

  getMessageLog(conversationId?: string): AgentMessage[] {
    if (conversationId) {
      return this.messageLog.filter((m) => m.conversationId === conversationId)
    }
    return [...this.messageLog]
  }

  getActiveSubscribers(): string[] {
    return Array.from(this.subscriptions.keys())
      .filter((id) => (this.subscriptions.get(id)?.size ?? 0) > 0)
  }

  clearLog(): void {
    this.messageLog = []
  }

  private deliverSafe(handler: (msg: AgentMessage) => void, message: AgentMessage): void {
    try {
      handler(message)
    } catch (err) {
      this.emit('handler_error', { message, error: err })
    }
  }
}
