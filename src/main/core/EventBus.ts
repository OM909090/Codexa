import { EventEmitter } from 'node:events'
import { createLogger } from '@shared/logger'
import type { IEventBus } from '../contracts'

const log = createLogger('eventbus')

/**
 * Generic, string-keyed pub/sub spine backed by Node's EventEmitter.
 *
 * `on` returns an unsubscribe function so callers never have to hold onto the
 * original listener reference to clean up. The default max-listeners cap is
 * lifted because many domains subscribe to the same renderer-facing events.
 *
 * `emit` is ISOLATED (bugfix.md §2.8): a subscriber that throws is caught and
 * logged per-listener so it never aborts delivery to the remaining
 * subscribers. Node's raw `EventEmitter.emit` is synchronous and unguarded —
 * one bad listener (e.g. `webContents.send` on a crashed frame in
 * `RendererFanout.broadcast`, or a throwing `WhatsAppBridge.onAgentEvent`)
 * would otherwise skip every listener after it and break agent-event fanout.
 */
export class EventBus implements IEventBus {
  private readonly emitter = new EventEmitter()

  constructor() {
    // Many domains legitimately listen on the same event, so lift the default
    // cap — but keep a finite high ceiling so a genuine listener LEAK (e.g. a
    // service re-subscribing on every reconfigure without unsubscribing) still
    // trips the MaxListenersExceededWarning instead of being masked forever.
    this.emitter.setMaxListeners(200)
  }

  emit<K extends string>(event: K, ...args: unknown[]): void {
    // Snapshot the listeners so an `off()` called from inside a handler can't
    // mutate the set mid-iteration, and wrap each in try/catch so one throwing
    // subscriber can't stop the rest from receiving the event.
    const listeners = this.emitter.listeners(event) as Array<(...a: unknown[]) => void>
    for (const listener of listeners) {
      try {
        listener(...args)
      } catch (err) {
        // SILENT-OK (Wave 2.2): log-only ON PURPOSE. `reportError` emits
        // `app:error` back through THIS method, so a subscriber that throws on
        // every event — including the `app:error` subscribers themselves — would
        // recurse until the stack blew. The bus is the one place the fail-loud
        // spine cannot use itself, so the file log is the honest ceiling here.
        log.error(`listener for "${event}" threw (isolated):`, err)
      }
    }
  }

  on<K extends string>(event: K, fn: (...args: unknown[]) => void): () => void {
    this.emitter.on(event, fn)
    return () => {
      this.emitter.off(event, fn)
    }
  }
  listenerCount<K extends string>(event: K): number {
    return this.emitter.listenerCount(event)
  }

  removeAllListeners(): void {
    this.emitter.removeAllListeners()
  }
}
