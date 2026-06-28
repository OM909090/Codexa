import { ipcRenderer } from 'electron'

/**
 * Shared `safeOn` helper for both preload scripts (main + island). Caps the
 * number of listeners per channel so a misbehaving renderer can't OOM the
 * main process with runaway subscriptions (M-1).
 *
 * The original lived inline in src/preload/index.ts; extracted so the island
 * preload can use the same cap.
 */
export const MAX_LISTENERS = 50
const MAX_GLOBAL_LISTENERS = 200
let globalListenerCount = 0

export function safeOn(channel: string, handler: (...args: unknown[]) => void): void {
  if (globalListenerCount >= MAX_GLOBAL_LISTENERS) {
    // M-1: log both caps so debugging is less confusing when a renderer OOMs
    // the main process by subscribing to many channels.
    console.warn(`[codexa] Global listener cap (${MAX_GLOBAL_LISTENERS}) reached (current: ${globalListenerCount}), skipping channel ${channel}`)
    return
  }
  if (ipcRenderer.listenerCount(channel) >= MAX_LISTENERS) {
    console.warn(`[codexa] Per-channel listener cap (${MAX_LISTENERS}) reached for ${channel}, skipping`)
    return
  }
  globalListenerCount++
  ipcRenderer.on(channel, handler as Parameters<typeof ipcRenderer.on>[1])
}
