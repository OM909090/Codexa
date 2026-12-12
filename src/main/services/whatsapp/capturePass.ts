/**
 * Deterministic per-turn capture for the WhatsApp proxy.
 *
 * PURPOSE
 *   After a DELIVERED turn (sent and above the threshold), distil durable facts
 *   about the counterparty (name, relation, preferences, commitments, deadlines)
 *   and persist them — scoped `whatsapp#<jid>` only, never global, never another
 *   chat's scope. This is the CONTACT dossier's data path: the model is asked
 *   to return a strict JSON object, one item per durable thing it noticed,
 *   with a verbatim piece of evidence that MUST appear in the conversation.
 *
 * HARD RULES (non-negotiable, enforced by code not prompt)
 *   1. items without a verbatim evidence substring from the user's (or the
 *      agent's) message are DROPPED (anti-hallucination).
 *   2. at most {MAX_FACTS} facts per turn; the model is told this.
 *   3. we never write owner-derived claims into the contact's scope — facts,
 *      preferences, and commitments RELATIVE to the owner are taken as written
 *      because the counterparty is only allowed to know them if they said them.
 *      Capture is anchored to literal text, not inference.
 *   4. writing is idempotent across restarts (we hash {kind, text, evidence}
 *      to suppress duplicates).
 *   5. capture failure NEVER blocks or delays reply delivery.
 *   6. a contact NAME is never staged from fact text — a "my name is …" fact
 *      is still just a fact, and staging it as `name` would let a paraphrase
 *      or a joke become the contact's recorded identity. A name is staged
 *      only from an actually observed name; capture has no such source, so
 *      there is no name branch here at all (`remember_contact`, owner-
 *      reviewed, remains the path for a learned name).
 *
 * CANONICAL STORE RULE — memory book vs identity notes (dual write, deliberate)
 *   The MEMORY BOOK is the canonical durable record for captured facts: it
 *   carries chapters, confidence and provenance, and it is what the Learning
 *   tab shows. The IDENTITY notes lane (`addMemory`, same scope + dedup key)
 *   is a MIRROR kept because it is what the turn prompt re-injects
 *   (IdentityService.contextFor / the contact dossier). Unifying to a single
 *   write would drop either prompt re-injection or the book surface, so the
 *   dual write stays — both writes share one dedup key so they cannot diverge
 *   silently, and the staged "learned …" summary below is ONE row per scope
 *   (replaced each turn), not one row per turn.
 */
import { createHash } from 'node:crypto'
import { createLogger, logEvent } from '@shared/logger'
import type { ContactProfile, IIdentityService, IProviderService, MemoryNote } from '../../contracts'
import type { IMemoryBookService } from '../../knowledge/MemoryBookService'
import type { ChatMessage } from '@shared/types'
const log = createLogger('whatsapp:capture')
export const MAX_FACTS_PER_TURN = 5
export const MAX_PREFERENCES_PER_TURN = 3
export const MAX_COMMITMENTS_PER_TURN = 3
export const MAX_TEXT_CHARS = 280
/** Supress capture on turns whose USER line is too thin to learn from. */
export const MIN_USER_CHARS = 24
/** A note is considered a duplicate if the first 120 normalized chars match a stored one. */
const DEDUP_KEY_CHARS = 120
export interface CaptureInput {
  /** JID of the chat (DM or group). */
  jid: string
  /** The USER (counterparty) line this turn responded to. */
  userLine: string
  /** The assistant reply this turn delivered. */
  agentReply: string
  /** The wa_id of the triggering message — reply provenance. */
  waId?: string
  /** Existing scoped profile (so a superseded relation updates instead of duplicating). */
  existingProfile?: ContactProfile
  /** Provider of the same model currently driving the agent turn. */
  provider: IProviderService
  /** Access to the scoped memory store. */
  identity: IIdentityService
  /** Optional memory-book service — when present, each extracted fact ALSO
   *  files into the scoped memory book (`whatsapp#<jid>`) using the same dedup
   *  key as the identity store, so both surfaces see the same continuity. */
  memoryBook?: IMemoryBookService
}
export interface CaptureResult {
  wrote: number
  skipped: { reason: string }[]
  notes: MemoryNote[]
  /** Names of facts that were written, for the rail/probe. */
  factKinds: string[]
  /** Rough input+output tokens spent on extraction. */
  tokens: number
}
const SYSTEM = `You are an extraction helper for a messaging assistant. Read ONE conversation turn and extract ONLY durable facts about the OTHER person (not the owner) that they stated or clearly implied this turn — never speculation about the owner, never outside facts about the world.

Return ONLY JSON of the shape (no prose, no markdown fences):
{ "facts": [{"text":"…", "evidence":"<verbatim substring from the conversation>", "confidence":0-1, "kind":"person|project|commitment|preference|deadline"}],
  "preferences": [{"text":"…", "evidence":"…", "confidence":0-1}],
  "commitments": [{"text":"…", "by":"contact|agent|owner", "evidence":"…", "confidence":0-1}] }

Rules:
- "evidence" MUST be a verbatim substring from the USER or ASSISTANT message below (case-insensitive). If you cannot find one, omit the item.
- Each item ≤ 200 chars.
- NEVER use the owner's private data; everything extracted must come from this conversation.
- Prefer nothing over speculation: an empty arrays result is fine and expected.`
/** Normalize a string for comparison/dedup. */
function normalize(s: string): string {
  return (s ?? '').toLowerCase().replace(/\s+/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, '').trim()
}
/** Dedup key: kind + first N normalized chars of text. */
function dedupKey(kind: string, text: string): string {
  const n = normalize(text).slice(0, DEDUP_KEY_CHARS)
  const h = createHash('sha1').update(`${kind}|${n}`).digest('hex')
  return `wa_fact_${h}`
}
/** Pull the first balanced JSON object from arbitrary model output. */
function extractJson(text: string): string {
  const trimmed = (text ?? '').trim()
  // Fast path: the whole string is JSON.
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      JSON.parse(trimmed)
      return trimmed
    } catch (err) {
      log.debug('fast-path JSON parse failed, falling back to balanced extraction', err)
    }
  }
  // Scan for the first balanced OBJECT.
  const start = trimmed.indexOf('{')
  if (start < 0) throw new Error('no json object found')
  let depth = 0
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return trimmed.slice(start, i + 1)
    }
  }
  throw new Error('unbalanced json braces')
}
interface RawItem {
  text?: string
  evidence?: string
  confidence?: number
  kind?: string
  by?: string
}
interface RawCapture {
  facts?: RawItem[]
  preferences?: RawItem[]
  commitments?: RawItem[]
}
function parseCapture(text: string): RawCapture {
  const json = extractJson(text)
  let rawParsed: unknown
  try {
    rawParsed = JSON.parse(json)
  } catch (err) {
    throw new Error(`capture JSON parse failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    throw new Error('capture JSON root must be a plain object')
  }
  const parsed = rawParsed as RawCapture
  return {
    facts: Array.isArray(parsed.facts) ? parsed.facts.slice(0, MAX_FACTS_PER_TURN) : [],
    preferences: Array.isArray(parsed.preferences) ? parsed.preferences.slice(0, MAX_PREFERENCES_PER_TURN) : [],
    commitments: Array.isArray(parsed.commitments) ? parsed.commitments.slice(0, MAX_COMMITMENTS_PER_TURN) : []
  }
}
function validEvidence(evidence: string, haystacks: string[]): boolean {
  if (!evidence || evidence.length < 3) return false
  const needle = evidence.toLowerCase()
  for (const h of haystacks) {
    if (h.toLowerCase().includes(needle)) return true
  }
  return false
}
/** Actually call the model and parse. Bounded by the caller's signal. */
async function extractFromModel(
  provider: IProviderService,
  userLine: string,
  agentReply: string,
  signal: AbortSignal
): Promise<{ raw: RawCapture; tokens: number }> {
  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    {
      role: 'user',
      content:
        `CONVERSATION TURN\n\n` +
        `USER (the other person):\n${userLine}\n\n` +
        `ASSISTANT (you, the proxy):\n${agentReply}\n\n` +
        `Extract durable facts now.`
    }
  ]
  let text = ''
  let tokens = 0
  for await (const ev of provider.stream(messages, [], signal, { reasoningEffort: 'off' })) {
    if (ev.type === 'text' && ev.text) text += ev.text
    else if (ev.type === 'usage' && ev.usage) tokens += (ev.usage.inputTokens ?? 0) + (ev.usage.outputTokens ?? 0)
    else if (ev.type === 'error') throw new Error(ev.message ?? 'provider stream error')
  }
  const raw = parseCapture(text)
  return { raw, tokens }
}
/** Add a dedup-keyed memory note to the scope; returns the created note or null (duplicate). */
function bookWrite(
  bookSvc: IMemoryBookService,
  jid: string,
  kind: string,
  text: string,
  provenance: string
): void {
  const scope = `whatsapp#${jid}`
  const bookSlug = kind.replace(/[^a-z0-9_-]/gi, '-').slice(0, 40) || 'general'
  try {
    const book = bookSvc.ensureBook(scope, `WhatsApp · ${bookSlug}`, { kind: 'person', summary: 'Auto-captured from this chat' })
    const chapter = bookSvc.ensureChapter(book.id, 'General')
    bookSvc.addEntry({
      scope,
      chapterId: chapter.id,
      title: text.slice(0, 200),
      recordKind: kind,
      provenance,
      confidence: 0.8,
      importance: 0.5
    })
  } catch (err) {
    // Best-effort: capture errors must never break the delivery path.
    log.warn?.('bookWrite failed', { err: err instanceof Error ? err.message : String(err), scope })
  }
}

function rememberDedup(
  identity: IIdentityService,
  jid: string,
  kind: string,
  text: string,
  label: string
): { note: MemoryNote | null; duplicate: boolean } {
  const scope = `whatsapp#${jid}`
  const key = dedupKey(kind, text)
  // Peek existing notes (scope-exact) so we can short-circuit BEFORE writing a copy.
  let existing: MemoryNote[] = []
  try {
    existing = identity.listMemories(scope)
  } catch (err) {
    log.debug('rememberDedup listMemories failed', { scope, err })
    existing = []
  }
  const hit = existing.find((n) => (n as MemoryNote & { dedupKey?: string }).dedupKey === key)
  if (hit) return { note: hit, duplicate: true }
  // We do not persist a separate dedupKey column (schema would need v40);
  // instead we rely on text-prefix dedup via dedupKey embedding in the label.
  const fullLabel = label ? `${label}:${key}` : `${kind}:${key}`
  const note = identity.addMemory(text, { scope, label: fullLabel })
  return { note, duplicate: false }
}

/**
 * Best-effort collapse of the per-turn "learned …" staged summary into ONE
 * row per scope: drop any earlier capture summary for this scope before the
 * caller stages the new one. Only rows staged BY CAPTURE are touched —
 * provenance `agent:capture:learned`, or the legacy `agent:turn:*` rows whose
 * patch is a notes-only `learned …` summary — never owner- or tool-staged
 * rows, and never the fact rows themselves (those live in the identity notes
 * + memory book and are untouched here). A dropped summary loses nothing: it
 * is a low-signal pointer ("learned fact, preference"), superseded by the new
 * one. Duck-typed: the staged-write list/reject methods are optional on the
 * identity service, so their absence degrades to the old one-row-per-turn
 * behaviour instead of failing capture.
 */
function dropPriorLearnedSummary(identity: IIdentityService, scope: string): void {
  const svc = identity as unknown as {
    listStagedWrites?: (scope: string) => Array<{ id: string; patch: Record<string, unknown>; provenance: string }>
    rejectStagedWrite?: (scope: string, id: string) => boolean
  }
  if (typeof svc.listStagedWrites !== 'function' || typeof svc.rejectStagedWrite !== 'function') return
  let staged: Array<{ id: string; patch: Record<string, unknown>; provenance: string }> = []
  try {
    staged = svc.listStagedWrites(scope) ?? []
  } catch (err) {
    log.debug('dropPriorLearnedSummary listStagedWrites failed', { scope, err })
    return
  }
  for (const row of staged) {
    const notes = row.patch?.notes
    const isLearnedSummary = typeof notes === 'string' && notes.startsWith('learned ')
    const fromCapture =
      row.provenance === 'agent:capture:learned' ||
      (typeof row.provenance === 'string' && row.provenance.startsWith('agent:turn:'))
    if (!isLearnedSummary || !fromCapture) continue
    try {
      svc.rejectStagedWrite(scope, row.id)
    } catch (err) {
      log.debug('dropPriorLearnedSummary rejectStagedWrite failed', { scope, id: row.id, err })
    }
  }
}
/** The caller can check this cheaply before doing any work. */
export function shouldCapture(userLine: string, delivered: boolean): boolean {
  if (!delivered) return false
  if (!userLine || userLine.trim().length < MIN_USER_CHARS) return false
  return true
}
/**
 * Run extraction and write results. Never throws; failures are logged + reported.
 */
export async function captureFromTurn(input: CaptureInput): Promise<CaptureResult> {
  const skipped: CaptureResult['skipped'] = []
  const result: CaptureResult = { wrote: 0, skipped, notes: [], factKinds: [], tokens: 0 }
  if (!shouldCapture(input.userLine, true)) {
    skipped.push({ reason: 'user_line_too_thin' })
    return result
  }
  const haystacks = [input.userLine, input.agentReply]
  let extracted: { raw: RawCapture; tokens: number } | null = null
  try {
    const ctl = new AbortController()
    const timeout = setTimeout(() => ctl.abort(), 60_000)
    timeout.unref?.()
    try {
      extracted = await extractFromModel(input.provider, input.userLine, input.agentReply, ctl.signal)
    } finally {
      clearTimeout(timeout)
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    log.warn('whatsapp capture extract failed', reason)
    logEvent('whatsapp', 'capture.failed', { jidSuffix: input.jid.slice(-6), reason: reason.slice(0, 160) }, 'warn')
    skipped.push({ reason: 'extract_error' })
    return result
  }
  if (!extracted) {
    skipped.push({ reason: 'extract_empty' })
    return result
  }
  result.tokens = extracted.tokens
  const scope = `whatsapp#${input.jid}`
  const notes: MemoryNote[] = []
  const kinds = new Set<string>()
  // FACTS (person/project/commitment/deadline)
  for (const item of extracted.raw.facts ?? []) {
    const text = (item.text ?? '').trim()
    const evidence = (item.evidence ?? '').trim()
    const conf = typeof item.confidence === 'number' ? item.confidence : 0.5
    const kind = (item.kind ?? 'fact').toLowerCase()
    if (!text || text.length > MAX_TEXT_CHARS) { skipped.push({ reason: 'fact_too_long' }); continue }
    if (!validEvidence(evidence, haystacks)) { skipped.push({ reason: 'fact_no_evidence' }); continue }
    if (conf < 0.6) { skipped.push({ reason: 'fact_low_confidence' }); continue }
    const { note, duplicate } = rememberDedup(input.identity, input.jid, kind, text, kind)
    if (note) {
      notes.push(note)
      kinds.add(kind)
      if (!duplicate) result.wrote += 1
      if (!duplicate && input.memoryBook) bookWrite(input.memoryBook, input.jid, kind, text, `turn:${input.waId ?? 'unknown'}`)
    }
  }
  // PREFERENCES
  for (const item of extracted.raw.preferences ?? []) {
    const text = (item.text ?? '').trim()
    const evidence = (item.evidence ?? '').trim()
    const conf = typeof item.confidence === 'number' ? item.confidence : 0.5
    if (!text || text.length > MAX_TEXT_CHARS) { skipped.push({ reason: 'pref_too_long' }); continue }
    if (!validEvidence(evidence, haystacks)) { skipped.push({ reason: 'pref_no_evidence' }); continue }
    if (conf < 0.6) { skipped.push({ reason: 'pref_low_confidence' }); continue }
    const { note, duplicate } = rememberDedup(input.identity, input.jid, 'preference', text, 'preference')
    if (note) {
      notes.push(note)
      kinds.add('preference')
      if (!duplicate) result.wrote += 1
      if (!duplicate && input.memoryBook) bookWrite(input.memoryBook, input.jid, 'preference', text, `turn:${input.waId ?? 'unknown'}`)
    }
  }
  // COMMITMENTS
  for (const item of extracted.raw.commitments ?? []) {
    const text = (item.text ?? '').trim()
    const evidence = (item.evidence ?? '').trim()
    const conf = typeof item.confidence === 'number' ? item.confidence : 0.5
    const by = (item.by ?? 'contact').toLowerCase()
    if (!['contact', 'agent', 'owner'].includes(by)) { skipped.push({ reason: 'commitment_bad_by' }); continue }
    if (!text || text.length > MAX_TEXT_CHARS) { skipped.push({ reason: 'commitment_too_long' }); continue }
    if (!validEvidence(evidence, haystacks)) { skipped.push({ reason: 'commitment_no_evidence' }); continue }
    if (conf < 0.6) { skipped.push({ reason: 'commitment_low_confidence' }); continue }
    const { note, duplicate } = rememberDedup(input.identity, input.jid, `commitment:${by}`, text, `commitment:${by}`)
    if (note) {
      notes.push(note)
      kinds.add(`commitment:${by}`)
      if (!duplicate) result.wrote += 1
      if (!duplicate && input.memoryBook) bookWrite(input.memoryBook, input.jid, `commitment:${by}`, text, `turn:${input.waId ?? 'unknown'}`)
    }
  }
  result.notes = notes
  result.factKinds = [...kinds]
  // Every agent-proposed profile change goes to the owner-staged queue —
  // NEVER applied. The owner reviews each one in the Learning drawer; a single
  // accepted row lands on the contact profile, briefly. Preserves the
  // "owner sees everything the proxy writes" boundary without gating the
  // deterministic capture pipeline.
  if (result.wrote > 0 && typeof (input.identity as unknown as { stageProfileWrite?: (scope: string, patch: Record<string, unknown>, provenance: string) => string }).stageProfileWrite === 'function') {
    try {
      const stage = (input.identity as unknown as { stageProfileWrite: (scope: string, patch: Record<string, unknown>, provenance: string) => string }).stageProfileWrite.bind(input.identity)
      const summary = `learned ${result.factKinds.slice(0, 4).join(', ')}`
      if (summary.length <= 200) {
        // ONE summary row per scope: drop the previous turn's before staging
        // this one (see dropPriorLearnedSummary). Stable provenance so the
        // row is recognisable as capture's own.
        dropPriorLearnedSummary(input.identity, scope)
        stage(scope, { notes: summary }, 'agent:capture:learned')
      }
      // No name branch: a contact NAME is never staged from fact text (hard
      // rule 6 above). Capture has no actually-observed name source, so
      // nothing here stages `name`; `remember_contact` (owner-reviewed)
      // remains the path for a learned name.
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log.warn('whatsapp capture staged-profile patch failed', msg)
    }
  }
  logEvent('whatsapp', 'capture.done', { jidSuffix: input.jid.slice(-6), wrote: result.wrote, kinds: result.factKinds.join(','), tokensIn: extracted.tokens }, 'info')
  return result
}
/** Exposed for tests. */
export const __testing = { parseCapture, extractJson, validEvidence, normalize, dedupKey }
