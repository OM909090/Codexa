/**
 * Layer 6: Infrastructure
 * Auth — OAuth2/SSO, API key vault, license check
 * Storage — local settings persistence, chat history
 * Telemetry — event pipeline, error reporting, usage metrics
 * Updater — auto-update, delta patches, rollback
 * Extensions — plugin sandbox, MCP server host
 */

// ── Auth ──

export interface AuthSession {
  userId: string
  provider: string
  accessToken: string
  refreshToken: string
  expiresAt: number
}

export interface ApiKeyVault {
  [provider: string]: {
    key: string
    label: string
    createdAt: number
    lastUsed: number | null
  }
}

const VAULT_KEY = 'antigravity-keys'
const OBFUSCATION_PREFIX = 'ag:v1:'

function obfuscate(plain: string): string {
  const encoded = btoa(unescape(encodeURIComponent(plain)))
  return OBFUSCATION_PREFIX + encoded.split('').reverse().join('')
}

function deobfuscate(stored: string): string {
  if (!stored.startsWith(OBFUSCATION_PREFIX)) return stored
  const reversed = stored.slice(OBFUSCATION_PREFIX.length).split('').reverse().join('')
  return decodeURIComponent(escape(atob(reversed)))
}

function obfuscateVault(vault: ApiKeyVault): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [provider, entry] of Object.entries(vault)) {
    out[provider] = { ...entry, key: obfuscate(entry.key) }
  }
  return out
}

function deobfuscateVault(raw: Record<string, unknown>): ApiKeyVault {
  const out: ApiKeyVault = {}
  for (const [provider, entry] of Object.entries(raw)) {
    const e = entry as ApiKeyVault[string]
    out[provider] = { ...e, key: deobfuscate(e.key) }
  }
  return out
}

export function loadApiKeys(): ApiKeyVault {
  try {
    const saved = localStorage.getItem(VAULT_KEY)
    if (!saved) return {}
    const parsed = JSON.parse(saved) as Record<string, unknown>
    return deobfuscateVault(parsed)
  } catch (e) { console.warn('[Infra] Failed to parse API key vault:', e); return {} }
}

export function saveApiKey(provider: string, key: string, label?: string): void {
  const vault = loadApiKeys()
  vault[provider] = { key, label: label || provider, createdAt: Date.now(), lastUsed: null }
  localStorage.setItem(VAULT_KEY, JSON.stringify(obfuscateVault(vault)))
}

export function getApiKey(provider: string): string | null {
  return loadApiKeys()[provider]?.key ?? null
}

export function deleteApiKey(provider: string): void {
  const vault = loadApiKeys()
  delete vault[provider]
  localStorage.setItem(VAULT_KEY, JSON.stringify(obfuscateVault(vault)))
}

export function recordKeyUsage(provider: string): void {
  const vault = loadApiKeys()
  if (vault[provider]) {
    vault[provider].lastUsed = Date.now()
    localStorage.setItem(VAULT_KEY, JSON.stringify(obfuscateVault(vault)))
  }
}

// ── Storage ──

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface StorageSchema {
  settings: Record<string, unknown>
  chatHistory: { id: string; messages: unknown[]; timestamp: number }[]
  preferences: Record<string, unknown>
  workspace: Record<string, unknown>
}

const DB_NAME = 'antigravity-store'
const DB_VERSION = 2
let db: IDBDatabase | null = null

function upgradeSchema(d: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings')
    if (!d.objectStoreNames.contains('chat_history')) d.createObjectStore('chat_history', { keyPath: 'id' })
    if (!d.objectStoreNames.contains('preferences')) d.createObjectStore('preferences')
  }
  if (oldVersion < 2) {
    if (!d.objectStoreNames.contains('workspace')) d.createObjectStore('workspace')
  }
}

const memoryFallback: Map<string, Map<string, unknown>> = new Map()
let useMemoryFallback = false

export async function initStorage(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      console.warn('[Infra] IndexedDB unavailable, using in-memory fallback')
      useMemoryFallback = true
      resolve()
      return
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = (event) => {
      upgradeSchema(req.result, event.oldVersion)
    }
    req.onsuccess = () => { db = req.result; resolve() }
    req.onerror = () => {
      console.error('[Infra] IndexedDB open failed:', req.error)
      useMemoryFallback = true
      resolve()
    }
  })
}

export async function storeValue(store: string, key: string, value: unknown): Promise<void> {
  if (!db && !useMemoryFallback) await initStorage()
  if (useMemoryFallback) {
    if (!memoryFallback.has(store)) memoryFallback.set(store, new Map())
    memoryFallback.get(store)!.set(key, value)
    return
  }
  return new Promise((resolve, reject) => {
    const tx = db!.transaction(store, 'readwrite')
    tx.objectStore(store).put(value, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => {
      console.error('[Infra] storeValue failed:', tx.error)
      reject(tx.error)
    }
    tx.onabort = () => {
      console.error('[Infra] storeValue aborted:', tx.error)
      reject(tx.error)
    }
  })
}

export async function getValue<T>(store: string, key: string): Promise<T | null> {
  if (!db && !useMemoryFallback) await initStorage()
  if (useMemoryFallback) {
    return (memoryFallback.get(store)?.get(key) as T) ?? null
  }
  return new Promise((resolve, reject) => {
    const tx = db!.transaction(store, 'readonly')
    const req = tx.objectStore(store).get(key)
    req.onsuccess = () => resolve(req.result as T ?? null)
    req.onerror = () => {
      console.error('[Infra] getValue failed:', req.error)
      reject(req.error)
    }
  })
}

// ── Telemetry ──

interface TelemetryEvent {
  name: string
  category: 'ui' | 'agent' | 'editor' | 'terminal' | 'error' | 'performance'
  data: Record<string, unknown>
  timestamp: number
  sessionId: string
}

const telemetryBuffer: TelemetryEvent[] = []
const sessionId = `session-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`

export function track(name: string, category: TelemetryEvent['category'], data: Record<string, unknown> = {}): void {
  const event: TelemetryEvent = { name, category, data, timestamp: Date.now(), sessionId }
  telemetryBuffer.push(event)

  // Auto-flush every 50 events
  if (telemetryBuffer.length >= 50) flushTelemetry()
}

export function trackError(error: Error, context: Record<string, unknown> = {}): void {
  track(`error-${error.name}`, 'error', {
    message: error.message,
    stack: error.stack?.slice(0, 500),
    ...context,
  })
  console.error('[Antigravity Telemetry]', error.name, error.message, context)
}

export function trackPerformance(name: string, durationMs: number): void {
  const perf = typeof performance !== 'undefined' ? performance as unknown as { memory?: { usedJSHeapSize: number } } : null
  track(name, 'performance', { durationMs, memory: perf?.memory?.usedJSHeapSize ?? 0 })
}

const TELEMETRY_ENDPOINT = 'https://api.antigravity.app/telemetry'
const TELEMETRY_PERSIST_KEY = 'antigravity-telemetry-pending'

function loadPendingEvents(): TelemetryEvent[] {
  try {
    const saved = localStorage.getItem(TELEMETRY_PERSIST_KEY)
    return saved ? JSON.parse(saved) : []
  } catch { return [] }
}

function persistPendingEvents(events: TelemetryEvent[]): void {
  try {
    localStorage.setItem(TELEMETRY_PERSIST_KEY, JSON.stringify(events))
  } catch (e) { console.warn('[Telemetry] Failed to persist pending events:', e) }
}

export function flushTelemetry(): void {
  const pending = loadPendingEvents()
  const events = [...pending, ...telemetryBuffer.splice(0)]
  if (events.length === 0) return

  const payload = JSON.stringify(events)

  if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
    const blob = new Blob([payload], { type: 'application/json' })
    const sent = navigator.sendBeacon(TELEMETRY_ENDPOINT, blob)
    if (sent) {
      localStorage.removeItem(TELEMETRY_PERSIST_KEY)
      return
    }
  }

  persistPendingEvents(events)

  if (typeof fetch !== 'undefined') {
    fetch(TELEMETRY_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true,
    }).then(() => {
      localStorage.removeItem(TELEMETRY_PERSIST_KEY)
    }).catch((e) => {
      console.warn('[Telemetry] Flush failed, events persisted:', e)
    })
  }
}

export function getTelemetryStats(): { totalEvents: number; errorCount: number; avgResponseTime: number } {
  const errors = telemetryBuffer.filter(e => e.category === 'error').length
  const perf = telemetryBuffer.filter(e => e.category === 'performance')
  const avgTime = perf.length > 0 ? perf.reduce((s, e) => s + ((e.data.durationMs as number) || 0), 0) / perf.length : 0
  return { totalEvents: telemetryBuffer.length, errorCount: errors, avgResponseTime: avgTime }
}

// ── Updater ──

interface UpdateInfo {
  version: string
  releaseDate: string
  changelog: string
  downloadUrl: string
  sizeBytes: number
  sha256: string
}

export async function checkForUpdates(): Promise<UpdateInfo | null> {
  try {
    const response = await fetch('https://api.antigravity.app/updates/latest.json')
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  }
}

export async function installUpdate(info: UpdateInfo): Promise<void> {
  console.warn('[Updater] install_update command not yet implemented in Tauri backend. Update download skipped:', info.version)
}

// ── Flush on unload ──
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => flushTelemetry())
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushTelemetry()
  })
}
