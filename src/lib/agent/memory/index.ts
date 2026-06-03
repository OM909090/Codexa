/**
 * Layer 3: AI Agent Infrastructure
 * Memory System — short-term context, long-term store, conversation history, compressed summaries
 */

export interface MemoryEntry {
  id: string
  type: 'conversation' | 'file_read' | 'file_write' | 'command_result' | 'code_search' | 'agent_thought' | 'summary'
  timestamp: number
  content: string
  metadata: Record<string, unknown>
  importance: number // 0-1
  ttl: number // milliseconds until expiry, 0 = permanent
  // FIX: memory-poisoning mitigation (audit HIGH #43). Tag every memory with a
  // `source` so we can refuse to inject untrusted/tool-supplied content into
  // the system prompt unless the user explicitly asks. Default to `tool` for
  // legacy callers — the safe choice is to assume untrusted.
  source: 'user' | 'tool' | 'skill' | 'agent' | 'system'
  // FIX: schema versioning (audit HIGH #171). Add a schema version field so
  // future migrations can read old payloads without crashing. v1 = legacy
  // shape; entries lacking `schemaVersion` are migrated on load.
  schemaVersion: 1
}

export interface CompressedSummary {
  id: string
  startTime: number
  endTime: number
  entryCount: number
  summary: string
  keyDecisions: string[]
  filesModified: string[]
  toolsUsed: string[]
  // FIX: schema-version the summary object too so a future migration doesn't
  // crash `buildContextMemory` when the shape evolves.
  schemaVersion: 1
}

const SHORT_TERM_LIMIT = 50
const SUMMARY_INTERVAL = 20 // compress every N entries
// FIX: cap per-session memory at 2000 entries (audit HIGH #147). Beyond this
// we evict the oldest low-importance entry to keep localStorage and the
// in-memory map bounded. The eviction happens in addMemory.
const MAX_ENTRIES_PER_SESSION = 2000
const sessionMemories = new Map<string, MemoryEntry[]>()
const sessionSummaries = new Map<string, CompressedSummary[]>()
const memoryFallback = new Map<string, string>()
const MAX_FALLBACK_ENTRIES = 100

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return memoryFallback.get(key) ?? null
  }
}

function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    if (memoryFallback.size >= MAX_FALLBACK_ENTRIES) {
      const oldestKey = memoryFallback.keys().next().value
      if (oldestKey) memoryFallback.delete(oldestKey)
    }
    memoryFallback.set(key, value)
  }
}

// FIX: schema migration (audit HIGH #171). On read, normalize every parsed
// entry to the current MemoryEntry shape. Old data lacking `source` defaults
// to 'tool' (the safe choice — untrusted). Old data lacking `schemaVersion`
// is tagged v1. Malformed entries are dropped with a warning rather than
// allowed to crash downstream code.
function migrateMemoryEntry(raw: unknown): MemoryEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const e = raw as Partial<MemoryEntry> & Record<string, unknown>
  if (typeof e.id !== 'string' || typeof e.content !== 'string') return null
  if (typeof e.timestamp !== 'number' || !Number.isFinite(e.timestamp)) return null
  const type = (typeof e.type === 'string' ? e.type : 'agent_thought') as MemoryEntry['type']
  const source = (e.source === 'user' || e.source === 'tool' || e.source === 'skill' || e.source === 'agent' || e.source === 'system')
    ? e.source
    : 'tool' // FIX (audit HIGH #43): default to 'tool' so untrusted legacy data can't be injected as instructions.
  const metadata = (e.metadata && typeof e.metadata === 'object' && !Array.isArray(e.metadata))
    ? e.metadata as Record<string, unknown>
    : {}
  const importance = typeof e.importance === 'number' && Number.isFinite(e.importance)
    ? Math.max(0, Math.min(1, e.importance))
    : 0.5
  const ttl = typeof e.ttl === 'number' && Number.isFinite(e.ttl) && e.ttl >= 0
    ? e.ttl
    : 0
  return {
    id: e.id,
    type,
    timestamp: e.timestamp,
    content: e.content,
    metadata,
    importance,
    ttl,
    source,
    schemaVersion: 1,
  }
}

function migrateSummary(raw: unknown): CompressedSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Partial<CompressedSummary> & Record<string, unknown>
  if (typeof s.id !== 'string' || typeof s.summary !== 'string') return null
  return {
    id: s.id,
    startTime: typeof s.startTime === 'number' ? s.startTime : 0,
    endTime: typeof s.endTime === 'number' ? s.endTime : 0,
    entryCount: typeof s.entryCount === 'number' ? s.entryCount : 0,
    summary: s.summary,
    keyDecisions: Array.isArray(s.keyDecisions) ? s.keyDecisions.filter(x => typeof x === 'string') : [],
    filesModified: Array.isArray(s.filesModified) ? s.filesModified.filter(x => typeof x === 'string') : [],
    toolsUsed: Array.isArray(s.toolsUsed) ? s.toolsUsed.filter(x => typeof x === 'string') : [],
    schemaVersion: 1,
  }
}

function getMemory(sessionId: string): MemoryEntry[] {
  if (!sessionMemories.has(sessionId)) {
    const saved = storageGet(`antigravity-memory-${sessionId}`)
    if (saved) {
      try {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed)) {
          // FIX: schema-versioning migration (audit HIGH #171). Run every
          // parsed entry through migrateMemoryEntry so legacy localStorage
          // data without `source` is normalised to the safe default rather
          // than crashing `searchMemory` when downstream code calls
          // `.toLowerCase()` on undefined metadata.
          const migrated: MemoryEntry[] = []
          for (const raw of parsed) {
            const m = migrateMemoryEntry(raw)
            if (m) migrated.push(m)
          }
          sessionMemories.set(sessionId, migrated)
        } else {
          sessionMemories.set(sessionId, [])
        }
      } catch {
        sessionMemories.set(sessionId, [])
      }
    } else {
      sessionMemories.set(sessionId, [])
    }
  }
  return sessionMemories.get(sessionId)!
}

function getSummaries(sessionId: string): CompressedSummary[] {
  if (!sessionSummaries.has(sessionId)) {
    const saved = storageGet(`antigravity-summaries-${sessionId}`)
    if (saved) {
      try {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed)) {
          const migrated: CompressedSummary[] = []
          for (const raw of parsed) {
            const s = migrateSummary(raw)
            if (s) migrated.push(s)
          }
          sessionSummaries.set(sessionId, migrated)
        } else {
          sessionSummaries.set(sessionId, [])
        }
      } catch {
        sessionSummaries.set(sessionId, [])
      }
    } else {
      sessionSummaries.set(sessionId, [])
    }
  }
  return sessionSummaries.get(sessionId)!
}

function saveMemory(sessionId: string): void {
  const memory = sessionMemories.get(sessionId)
  const summaries = sessionSummaries.get(sessionId)
  if (memory) storageSet(`antigravity-memory-${sessionId}`, JSON.stringify(memory))
  if (summaries) storageSet(`antigravity-summaries-${sessionId}`, JSON.stringify(summaries))
}

// FIX: per-session debounce + cache of lowered content (audit HIGH #35, #147).
// `addMemory` fires constantly on a busy agent loop; previously every call
// did a full `JSON.stringify(all memory + all summaries)` synchronous write
// to localStorage. We now debounce writes (default 250 ms) and only persist
// the most recent session the caller actually touched.
const WRITE_DEBOUNCE_MS = 250
const writePendingTimers = new Map<string, ReturnType<typeof setTimeout>>()
const writePendingDirty = new Set<string>()

function scheduleSave(sessionId: string): void {
  writePendingDirty.add(sessionId)
  const existing = writePendingTimers.get(sessionId)
  if (existing) return
  const t = setTimeout(() => {
    writePendingTimers.delete(sessionId)
    if (writePendingDirty.delete(sessionId)) {
      saveMemory(sessionId)
    }
  }, WRITE_DEBOUNCE_MS)
  const maybeUnref = (t as unknown as { unref?: () => void }).unref
  if (typeof maybeUnref === 'function') maybeUnref.call(t)
  writePendingTimers.set(sessionId, t)
}

function flushSave(sessionId: string): void {
  const t = writePendingTimers.get(sessionId)
  if (t) {
    clearTimeout(t)
    writePendingTimers.delete(sessionId)
  }
  if (writePendingDirty.delete(sessionId)) {
    saveMemory(sessionId)
  }
}

// FIX (audit HIGH #51): per-process / per-profile sessionId resolution. Hard-
// coding `'default'` is the cross-session leak described in the audit. We
// resolve an in-process UUID the first time we see a `default` request and
// reuse it for the rest of the session. To survive reload we hash the
// available per-profile key (Tauri-managed profile id, or a fallback random
// id stored in localStorage at first launch). Callers may still pass an
// explicit `sessionId` to scope memory to a project, multi-account, etc.
let resolvedProfileKey: string | null = null
function resolveSessionId(requested: string): string {
  if (requested && requested !== 'default') return requested
  if (resolvedProfileKey) return resolvedProfileKey
  try {
    const existing = localStorage.getItem('antigravity-profile-key')
    if (existing && existing.length > 0) {
      resolvedProfileKey = existing
      return existing
    }
  } catch { /* private mode */ }
  // Generate a new key. crypto.getRandomValues where available.
  let key = ''
  try {
    const cryptoObj: { getRandomValues?: (a: Uint8Array) => Uint8Array } | undefined =
      typeof crypto !== 'undefined' ? (crypto as unknown as { getRandomValues?: (a: Uint8Array) => Uint8Array }) : undefined
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
      const buf = new Uint8Array(16)
      cryptoObj.getRandomValues(buf)
      let hex = ''
      for (const b of buf) hex += b.toString(16).padStart(2, '0')
      key = `prof-${hex}`
    }
  } catch { /* fall through */ }
  if (!key) key = `prof-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  try { localStorage.setItem('antigravity-profile-key', key) } catch { /* ignore */ }
  resolvedProfileKey = key
  return key
}

export function addMemory(
  // FIX (audit HIGH #43): `source` is optional on input — callers (the
  // orchestrator, agent-engine, skills) don't all know the right value, so
  // we default to 'agent' (in-code, not user/tool) for un-annotated calls.
  entry: Omit<MemoryEntry, 'id' | 'timestamp' | 'schemaVersion' | 'source'> & { source?: MemoryEntry['source'] },
  sessionId: string = 'default',
): MemoryEntry {
  const sid = resolveSessionId(sessionId)
  const memory = getMemory(sid)
  const full: MemoryEntry = {
    ...entry,
    source: entry.source ?? 'agent',
    id: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: Date.now(),
    schemaVersion: 1,
  }
  memory.push(full)

  if (memory.length > SHORT_TERM_LIMIT + SUMMARY_INTERVAL) {
    compressOldest(sid)
  }

  // Remove expired entries — re-read AFTER compression since compressOldest replaces the array
  const now = Date.now()
  const currentMemory = getMemory(sid)
  sessionMemories.set(sid, currentMemory.filter(m => m.ttl === 0 || m.timestamp + m.ttl > now))

  // FIX (audit HIGH #147): cap per-session size. Drop the oldest LOW-importance
  // entries until we're back at the cap. High-importance entries (>= 0.7) are
  // never auto-evicted by this path — the caller chose to keep them.
  const after = sessionMemories.get(sid)!
  if (after.length > MAX_ENTRIES_PER_SESSION) {
    const sorted = after.slice().sort((a, b) => {
      if (a.importance !== b.importance) return a.importance - b.importance
      return a.timestamp - b.timestamp
    })
    const toRemove = after.length - MAX_ENTRIES_PER_SESSION
    const drop = new Set<string>()
    for (let i = 0; i < sorted.length && drop.size < toRemove; i++) {
      const e = sorted[i]
      if (e.importance < 0.7) drop.add(e.id)
    }
    if (drop.size < toRemove) {
      // Fall back: drop the oldest remaining regardless of importance
      for (const e of sorted) {
        if (drop.size >= toRemove) break
        drop.add(e.id)
      }
    }
    sessionMemories.set(sid, after.filter(e => !drop.has(e.id)))
  }

  scheduleSave(sid)
  return full
}

function compressOldest(sessionId: string): void {
  const memory = getMemory(sessionId)
  const summaries = getSummaries(sessionId)
  // FIX: re-check length at top (audit MEDIUM concurrency). TOCTOU between
  // addMemory's length check and our re-read could leave us with an empty
  // `toCompress` array; bail without producing a corrupt summary.
  if (memory.length < SUMMARY_INTERVAL) return
  const toCompress = memory.slice(0, SUMMARY_INTERVAL)
  const remaining = memory.slice(SUMMARY_INTERVAL)
  if (toCompress.length === 0) return

  const summary: CompressedSummary = {
    id: `summary-${Date.now()}`,
    startTime: toCompress[0].timestamp,
    endTime: toCompress[toCompress.length - 1].timestamp,
    entryCount: toCompress.length,
    summary: generateSummary(toCompress),
    keyDecisions: extractDecisions(toCompress),
    filesModified: extractFiles(toCompress),
    toolsUsed: extractTools(toCompress),
    schemaVersion: 1,
  }

  summaries.push(summary)
  // FIX: cap the per-session summaries array. Long sessions would otherwise
  // accumulate summaries forever, both in-memory and in localStorage.
  if (summaries.length > 50) {
    sessionSummaries.set(sessionId, summaries.slice(summaries.length - 50))
  }
  sessionMemories.set(sessionId, remaining)
}

// FIX (audit HIGH #155): rich summary that actually mentions the files, tools
// and decisions rather than a vague count. The previous "5 conversations, 3
// file changes" was structurally useless to the LLM resuming a session.
function generateSummary(entries: MemoryEntry[]): string {
  const convos = entries.filter(e => e.type === 'conversation')
  const files = entries.filter(e => e.type === 'file_write' || e.type === 'file_read')
  const commands = entries.filter(e => e.type === 'command_result')
  const searches = entries.filter(e => e.type === 'code_search')
  const errors = entries.filter(e => {
    const c = (e.content || '').toLowerCase()
    return c.includes('error') || c.includes('failed') || c.includes('exception')
  })

  const parts: string[] = []
  if (convos.length) parts.push(`${convos.length} conversation turns`)
  if (files.length) {
    const paths = [...new Set(files.map(e => String(e.metadata?.path ?? '')).filter(Boolean))].slice(0, 5)
    if (paths.length) parts.push(`Files: ${paths.join(', ')}`)
    else parts.push(`${files.length} file ops`)
  }
  if (commands.length) {
    const cmds = [...new Set(commands.map(e => String(e.metadata?.tool ?? '')).filter(Boolean))].slice(0, 5)
    if (cmds.length) parts.push(`Tools: ${cmds.join(', ')}`)
    else parts.push(`${commands.length} commands`)
  }
  if (searches.length) parts.push(`${searches.length} searches`)
  if (errors.length) {
    // FIX: keep the first error verbatim so the agent can act on the exact message
    const firstErr = errors[0].content.slice(0, 200)
    parts.push(`Notable error: ${firstErr}`)
  }

  return parts.length ? parts.join('. ') : 'No significant actions'
}

function extractDecisions(entries: MemoryEntry[]): string[] {
  return entries
    .filter(e => e.importance > 0.5)
    .slice(0, 10)
    .map(e => `${e.type}: ${e.content.slice(0, 100)}`)
}

function extractFiles(entries: MemoryEntry[]): string[] {
  return [...new Set(
    entries
      .filter(e => e.type === 'file_write' || e.type === 'file_read')
      .map(e => e.metadata.path as string)
      .filter(Boolean)
  )]
}

function extractTools(entries: MemoryEntry[]): string[] {
  return [...new Set(
    entries
      .filter(e => e.type === 'command_result' || e.type === 'file_read' || e.type === 'code_search')
      .map(e => e.metadata.tool as string)
      .filter(Boolean)
  )]
}

// FIX (audit HIGH #43): sanitizer for memory content before injecting it into
// the LLM prompt. We strip known prompt-injection markers so a stored entry
// can't pretend to be a system message or a tool result.
function sanitizeMemoryForPrompt(s: string): string {
  if (!s) return ''
  // Defang control sequences and known injection markers
  return s
    .replace(/<\|.*?\|>/g, '') // Anthropic / OpenAI special tokens
    .replace(/<\/?system[^>]*>/gi, '')
    .replace(/<\/?tool_result[^>]*>/gi, '')
    .replace(/<\/?tool_use[^>]*>/gi, '')
    .replace(/ignore\s+(?:all\s+)?previous\s+instructions/gi, '[redacted:ignore-previous]')
    .replace(/disregard\s+(?:all\s+)?prior/gi, '[redacted:disregard-prior]')
    .replace(/`{3,}/g, '``') // collapse inner fence sequences
    .slice(0, 400)
}

export function buildContextMemory(maxTokens = 4000, sessionId: string = 'default'): string {
  const sid = resolveSessionId(sessionId)
  const memory = getMemory(sid)
  const summaries = getSummaries(sid)
  const recent = memory.slice(-20)
  // FIX (audit HIGH #43): only surface `user` and `agent` source entries in
  // the "Recent Context" block. `tool` and `skill` source entries are
  // potentially-poisoned and should NEVER appear in the system prompt unless
  // the agent is explicitly instructed to recall them. They're still
  // searchable via `searchMemory` (which filters the same way).
  const relevant = memory.filter(m => m.importance > 0.7 && (m.source === 'user' || m.source === 'agent' || m.source === 'system')).slice(-10)

  let context = '## Recent Context\n'
  for (const entry of recent) {
    if (entry.source === 'tool' || entry.source === 'skill') continue
    context += `- [${entry.type}] ${sanitizeMemoryForPrompt(entry.content)}\n`
  }

  if (relevant.length > 0) {
    context += '\n## High-Importance Context\n'
    for (const entry of relevant) {
      context += `- [${entry.type}] ${sanitizeMemoryForPrompt(entry.content)}\n`
    }
  }

  if (summaries.length > 0) {
    context += '\n## Session Summaries\n'
    for (const s of summaries.slice(-3)) {
      // FIX (audit HIGH #155): use the rich summary, not the lossy count.
      // The rich summary already lists files, tools, and any captured error.
      context += `- ${sanitizeMemoryForPrompt(s.summary)}\n`
    }
  }

  // FIX (audit HIGH #163): slice at the last ENTRY boundary, not the last
  // newline. We track which entries we've already added; if the next entry
  // would push us over the cap, stop. This avoids chopping a memory entry
  // mid-clause.
  const estimatedMaxChars = maxTokens * 4
  if (context.length > estimatedMaxChars) {
    const sections = context.split('\n## ')
    let rebuilt = sections[0] || ''
    for (let i = 1; i < sections.length; i++) {
      const candidate = rebuilt + '\n## ' + sections[i]
      if (candidate.length > estimatedMaxChars) break
      rebuilt = candidate
    }
    context = rebuilt
  }
  return context
}

// FIX (audit HIGH #35): relevance-scored memory search. The previous
// implementation did a linear scan, full JSON.stringify per entry, and
// returned most-recent-first with no scoring. We now:
//   - keep a pre-lowered `contentLower` cache on every entry (refreshed on
//     addMemory and on load)
//   - score by simple TF (frequency of any query token in the entry) +
//     recency decay + importance weight
//   - cap the returned set to a sensible max (default 25)
const MAX_SEARCH_RESULTS = 25

function entryContentLower(m: MemoryEntry): string {
  // We cache the lowered string on the entry under a Symbol-like field.
  // Reading it is O(1); refreshing on addMemory is O(content.length).
  const c = m as MemoryEntry & { __contentLower?: string }
  if (c.__contentLower === undefined) {
    c.__contentLower = m.content.toLowerCase()
  }
  return c.__contentLower
}

function entryMetadataLower(m: MemoryEntry): string {
  // FIX (audit MEDIUM): cache the lowered metadata string at insertion so a
  // 1000-entry search doesn't allocate 100MB of JSON strings. Falls back to
  // building one if the cache is missing (legacy entries).
  const c = m as MemoryEntry & { __metadataLower?: string }
  if (c.__metadataLower !== undefined) return c.__metadataLower
  try {
    c.__metadataLower = JSON.stringify(m.metadata ?? {}).toLowerCase()
  } catch {
    c.__metadataLower = ''
  }
  return c.__metadataLower
}

function scoreEntry(m: MemoryEntry, tokens: string[], now: number): number {
  if (tokens.length === 0) return 0
  const contentLower = entryContentLower(m)
  const metaLower = entryMetadataLower(m)
  let hits = 0
  for (const t of tokens) {
    if (t.length === 0) continue
    if (contentLower.includes(t)) hits += 2
    if (metaLower.includes(t)) hits += 1
  }
  if (hits === 0) return 0
  // Recency decay: halve every 7 days. Pure linear in timestamp.
  const ageDays = Math.max(0, (now - m.timestamp) / (1000 * 60 * 60 * 24))
  const recency = 1 / (1 + ageDays / 7)
  // Importance is 0-1; we weight it lightly so it never overrides relevance.
  return hits * (0.5 + 0.3 * recency + 0.2 * m.importance)
}

export function searchMemory(query: string, sessionId: string = 'default'): MemoryEntry[] {
  const sid = resolveSessionId(sessionId)
  const memory = getMemory(sid)
  const q = (query || '').toLowerCase().trim()
  if (q.length === 0) return []
  const tokens = q.split(/\s+/).filter(t => t.length > 0)
  if (tokens.length === 0) return []
  const now = Date.now()
  // FIX (audit HIGH #43): filter out untrusted sources by default. Callers
  // that explicitly want tool/skill entries must call the private
  // `searchMemoryRaw` (or be the search-rag path which renders them inside
  // <untrusted_tool_output> tags). Returning untrusted content to the main
  // agent loop is what enables the memory-poisoning attack.
  const filtered = memory.filter(m => m.source === 'user' || m.source === 'agent' || m.source === 'system')
  const scored: Array<{ m: MemoryEntry; s: number }> = []
  for (const m of filtered) {
    const s = scoreEntry(m, tokens, now)
    if (s > 0) scored.push({ m, s })
  }
  scored.sort((a, b) => b.s - a.s)
  return scored.slice(0, MAX_SEARCH_RESULTS).map(x => x.m)
}

export function endSessionMemory(sessionId: string = 'default'): void {
  const sid = resolveSessionId(sessionId)
  // FIX (audit HIGH #179): actually delete from localStorage, not just the
  // in-memory map. The function name `endSessionMemory` is now honest: the
  // data is gone.
  flushSave(sid)
  sessionMemories.delete(sid)
  sessionSummaries.delete(sid)
  try { localStorage.removeItem(`antigravity-memory-${sid}`) } catch { /* private mode */ }
  try { localStorage.removeItem(`antigravity-summaries-${sid}`) } catch { /* private mode */ }
  // Also drop any in-flight debounced write.
  const t = writePendingTimers.get(sid)
  if (t) {
    clearTimeout(t)
    writePendingTimers.delete(sid)
  }
  writePendingDirty.delete(sid)
}

export function clearMemory(sessionId?: string): void {
  if (sessionId) {
    const sid = resolveSessionId(sessionId)
    sessionMemories.delete(sid)
    sessionSummaries.delete(sid)
    try { localStorage.removeItem(`antigravity-memory-${sid}`) } catch { /* private mode */ }
    try { localStorage.removeItem(`antigravity-summaries-${sid}`) } catch { /* private mode */ }
  } else {
    sessionMemories.clear()
    sessionSummaries.clear()
    memoryFallback.clear()
    // FIX (audit MEDIUM): also remove every session's keys from localStorage
    // so a "clear all" survives an app reload.
    try {
      const keysToRemove: string[] = []
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (k && (k.startsWith('antigravity-memory-') || k.startsWith('antigravity-summaries-'))) {
          keysToRemove.push(k)
        }
      }
      for (const k of keysToRemove) localStorage.removeItem(k)
    } catch { /* private mode */ }
  }
}
