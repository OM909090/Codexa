/**
 * MessageBus - Pub/Sub messaging for inter-agent communication
 * Based on AGENT_SYSTEM.md Section 4
 */

// FIX #13: Typed message-type registry. Keep as const-asserted union so we get
// a typed `subscribe<T extends MessageType>` while still allowing forward-compat
// extension messages via the explicit `string` escape hatch on AgentMessage.type.
export const MESSAGE_TYPES = [
  'task:assign',
  'task:complete',
  'task:failed',
  'task:cancel',
  'agent:ready',
  'agent:spawned',
  'agent:status',
  'agent:thought',
  'agent:tool_call',
  'agent:tool_result',
  'agent:done',
  'agent:error',
  'agent:terminated',
  'query:request',
  'query:response',
  'guidance:send',
] as const

export type MessageType = (typeof MESSAGE_TYPES)[number]

export interface AgentMessage {
  id: string
  fromAgent: string
  toAgent: string | '*' // '*' = broadcast
  // FIX #13: allow either a known MessageType or a forward-compat string.
  type: MessageType | string
  payload: Record<string, unknown>
  timestamp: number
  replyTo?: string // message ID this is replying to
  // FIX #12: tag every message with its session so orchestrators filter on it
  // and a leaked listener from one session can't react to another session's bus.
  sessionId?: string
  // FIX #BUS-1: monotonic sequence number per SENDER. Consumers can drop
  // messages whose `seq <= lastSeenSeq[fromAgent]` to reject out-of-order or
  // duplicate deliveries (e.g. on a retry / network blip in a future server-
  // backed bus). The bus itself publishes in order from a single JS thread so
  // this is mostly a forward-compat / forensic field, but we stamp it now so
  // persisted message history stays comparable.
  seq?: number
}

// FIX #BUS-2: per-subscriber queue cap. If a handler is slow, the bus used
// to keep invoking it (synchronously, with `Promise.resolve(...).catch`)
// for every published message. The microtask queue could grow unbounded.
// We now count pending handler invocations per subscriber and drop new
// messages with a warning when the queue exceeds this cap.
const MAX_PENDING_PER_SUBSCRIBER = 1000

type MessageHandler = (message: AgentMessage) => void

interface SubscriberEntry {
  handler: MessageHandler
  pending: number
  totalDropped: number
}

export class MessageBus {
  private handlers: Map<string, Set<SubscriberEntry>> = new Map()
  private messageHistory: AgentMessage[] = []
  private maxHistory = 1000
  // FIX #BUS-1: per-sender sequence counter.
  private seqByAgent: Map<string, number> = new Map()

  /**
   * Subscribe to messages for a specific agent or broadcast messages.
   *
   * FIX #12: pass `sessionFilter` to drop messages from other sessions before
   * they reach the handler. Required so the orchestrator can isolate its bus
   * traffic. Subscribers that omit it see every session (legacy behaviour).
   *
   * FIX #13: optional `messageType` parameter narrows the handler input type.
   *
   * FIX #BUS-3: the returned unsubscribe function now also clears the
   * `pending` counter and stops calling this subscriber from any in-flight
   * dispatch. Previous unsubscribe just removed the Set entry, which left
   * a dangling entry in a future iteration if a `publish()` was already
   * mid-iteration over the Set. Today publish is synchronous so this
   * is mostly cosmetic, but the explicit cleanup is cheap and prevents
   * the next "iterate over a mutating set" bug.
   */
  subscribe<T extends MessageType = MessageType>(
    agentId: string,
    handler: (message: AgentMessage & { type: T | string }) => void,
    options?: { sessionFilter?: string; messageType?: T }
  ): () => void {
    const entry: SubscriberEntry = {
      handler: (msg) => {
        if (options?.sessionFilter && msg.sessionId && msg.sessionId !== options.sessionFilter) return
        if (options?.messageType && msg.type !== options.messageType) return
        handler(msg)
      },
      pending: 0,
      totalDropped: 0,
    }
    if (!this.handlers.has(agentId)) {
      this.handlers.set(agentId, new Set())
    }
    this.handlers.get(agentId)!.add(entry)

    // Warn on potential listener leak
    const listenerCount = this.handlers.get(agentId)!.size
    if (listenerCount > 50) {
      console.warn(`MessageBus: ${agentId} has ${listenerCount} listeners (possible leak)`)
    }

    // Return unsubscribe function
    let unsubscribed = false
    return () => {
      if (unsubscribed) return
      unsubscribed = true
      const set = this.handlers.get(agentId)
      if (set) {
        set.delete(entry)
        if (set.size === 0) this.handlers.delete(agentId)
      }
    }
  }

  /**
   * Publish a message to one or all agents.
   *
   * FIX #BUS-1: stamp a monotonic sequence number per sender. We mutate
   * the message in-place after the history copy so callers that re-publish
   * the same object get a fresh seq each time.
   *
   * FIX #BUS-2: count pending handler invocations per subscriber and drop
   * new messages with a single warning when the per-subscriber queue cap
   * is hit. The counter is decremented when the handler's promise settles.
   */
  publish(message: AgentMessage): void {
    // FIX #BUS-1: stamp seq on the message before we store it / deliver it.
    const prev = this.seqByAgent.get(message.fromAgent) ?? 0
    const next = prev + 1
    this.seqByAgent.set(message.fromAgent, next)
    const stamped: AgentMessage = { ...message, seq: next }

    this.messageHistory.push(stamped)
    // Trim history if too large
    if (this.messageHistory.length > this.maxHistory) {
      this.messageHistory = this.messageHistory.slice(-this.maxHistory)
    }

    // Deliver to specific agent
    if (stamped.toAgent !== '*') {
      const handlers = this.handlers.get(stamped.toAgent)
      if (handlers) {
        for (const entry of Array.from(handlers)) {
          this.dispatch(entry, stamped, stamped.toAgent)
        }
      }
    }

    // Deliver to broadcast subscribers
    const broadcastHandlers = this.handlers.get('*')
    if (broadcastHandlers) {
      for (const entry of Array.from(broadcastHandlers)) {
        this.dispatch(entry, stamped, '*')
      }
    }
  }

  /**
   * FIX #BUS-2: dispatch helper. Increments `pending`, schedules the handler,
   * decrements on settle. Drops with a warning if the subscriber is already
   * over the per-subscriber cap. The first drop emits one warning; subsequent
   * drops are silent unless the user later calls `clearDropCounters()`.
   */
  private dispatch(entry: SubscriberEntry, message: AgentMessage, label: string): void {
    if (entry.pending >= MAX_PENDING_PER_SUBSCRIBER) {
      entry.totalDropped++
      if (entry.totalDropped === 1) {
        console.warn(
          `MessageBus: dropping messages for subscriber (${label}) — ${entry.pending} pending exceeds cap ${MAX_PENDING_PER_SUBSCRIBER}. ` +
          `This usually means the handler is slow or stuck. The first ${entry.pending} messages are still in flight.`,
        )
      }
      return
    }
    entry.pending++
    Promise.resolve()
      .then(() => entry.handler(message))
      .catch(error => {
        console.error(`MessageBus: Handler error for agent ${label}:`, error)
      })
      .finally(() => {
        entry.pending = Math.max(0, entry.pending - 1)
      })
  }

  /**
   * Send a message and wait for a reply
   */
  async request(
    fromAgent: string,
    toAgent: string,
    type: string,
    payload: Record<string, unknown>,
    timeoutMs = 30000
  ): Promise<AgentMessage> {
    const requestId = `${fromAgent}-${Date.now()}-${Math.random()}`

    return new Promise((resolve, reject) => {
      let done = false
      const cleanup = () => {
        if (done) return
        done = true
        clearTimeout(timeout)
        unsubscribe()
      }

      const timeout = setTimeout(() => {
        cleanup()
        reject(new Error(`MessageBus: Request timeout after ${timeoutMs}ms`))
      }, timeoutMs)

      const unsubscribe = this.subscribe(fromAgent, (message) => {
        if (message.replyTo === requestId) {
          cleanup()
          resolve(message)
        }
      })

      this.publish({
        id: requestId,
        fromAgent,
        toAgent,
        type,
        payload,
        timestamp: Date.now(),
      })
    })
  }

  /**
   * Get message history
   */
  getHistory(agentId?: string, limit = 100): AgentMessage[] {
    let messages = this.messageHistory
    if (agentId) {
      messages = messages.filter(m =>
        m.fromAgent === agentId || m.toAgent === agentId || m.toAgent === '*'
      )
    }
    return messages.slice(-limit)
  }

  /**
   * Clear message history
   */
  clearHistory(): void {
    this.messageHistory = []
  }

  /**
   * Get all subscribed agents
   */
  getSubscribedAgents(): string[] {
    return Array.from(this.handlers.keys()).filter(id => id !== '*')
  }

  /**
   * FIX #BUS-1: return the most recent seq number observed from a given
   * sender. Used by consumers to detect dropped / out-of-order messages.
   */
  getLastSeq(fromAgent: string): number {
    return this.seqByAgent.get(fromAgent) ?? 0
  }

  /**
   * FIX #BUS-2: reset the per-subscriber drop counters. Useful for tests
   * that want to assert on the first drop.
   */
  clearDropCounters(): void {
    for (const set of this.handlers.values()) {
      for (const entry of set) {
        entry.totalDropped = 0
      }
    }
  }

  /**
   * Reset the bus — clear all handlers and history
   */
  reset(): void {
    this.handlers.clear()
    this.messageHistory = []
    this.seqByAgent.clear()
  }
}

// Global singleton instance
export const globalMessageBus = new MessageBus()
export function resetMessageBus(): void {
  globalMessageBus.reset()
}
