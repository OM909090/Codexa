import { createLogger } from '@shared/logger'
import type { WorkspaceId, ChatMessage } from '@shared/types'
import type {
  IWorkingMemoryService,
  IMemoryService,
  MessageRef,
} from '../contracts'
import { detectDecisions, detectPreferences, type DecisionSignal, type PreferenceSignal } from './UserSignals'
import { looksSecret } from './KnowledgeExtractor'
import type { IIngestionCoordinator } from './IngestionCoordinator'

const log = createLogger('knowledge:promotion')

/**
 * COMPACTION PROMOTION SERVICE (§7) — session notes → durable knowledge.
 *
 * Session notes are temporary working state. When context compaction fires,
 * this service runs the §7.2 lifecycle:
 *
 *   1. Archive the current notes (durable snapshot keyed by session+generation)
 *   2. Extract durable candidates (decisions, preferences) from notes + summary
 *   3. Upsert approved knowledge into the appropriate scope's graph
 *   4. Refresh the memory-book index
 *   5. Write fresh continuation notes for the continuing session
 *
 * Promotion rules (§7.3):
 *   • confirmed decisions → durable decision nodes
 *   • repeated explicit preferences → preference candidates
 *   • temporary debugging observations → episode/finding (skipped: ephemeral)
 *   • unverified assumptions → stay labeled assumptions (skipped)
 *   • secrets/credentials → NEVER promoted (looksSecret gate)
 *
 * Idempotency: keyed on (scope, digest generation). A repeated compaction at
 * the same generation is a no-op. A failed graph write preserves the archived
 * notes and marks promotion pending — never advances the watermark, never
 * loses the notes.
 */

export interface PromotionInput {
  /** Conversation key (memory scope): `workspace` or `workspace#conversation`. */
  memKey: string
  workspace: WorkspaceId
  /** Durable session id for provenance. */
  sessionId?: string
  /** Contact JID (WhatsApp DM) or group JID (WhatsApp group) for scoping. */
  contactId?: string
  groupId?: string
  /** Current working notes (pre-reset snapshot). */
  notes: string
  /** The compaction summary (LLM or deterministic digest). */
  summary: string
  /** Evicted turns (for decision extraction). */
  evicted: ChatMessage[]
  /** Digest generation — the idempotency key. */
  generation: number
  /** Watermark row (provenance anchor). */
  watermark?: MessageRef
}

export interface PromotionResult {
  /** Notes were archived (always true on success). */
  archived: boolean
  /** Archive record id (for audit). */
  archiveId?: string
  /** Decisions promoted to the graph. */
  decisionsPromoted: number
  /** Preferences promoted to the graph. */
  preferencesPromoted: number
  /** Fresh continuation notes were written. */
  notesReset: boolean
  /** Promotion is pending retry (graph write failed, notes preserved). */
  pending: boolean
  pendingReason?: string
}

interface PromotionDeps {
  ingestion: IIngestionCoordinator | null
  workingMemory: IWorkingMemoryService | null
  memory: IMemoryService | null
}

/** Max decisions/preferences promoted per compaction (bounds graph churn). */
const MAX_PROMOTIONS_PER_CYCLE = 5

export class CompactionPromotionService {
  private readonly deps: PromotionDeps
  /** (scope, generation) pairs already promoted — the idempotency guard. */
  private readonly promoted = new Map<string, number>()
  /** Pending promotions (graph write failed, retry on next compaction). */
  private readonly pending = new Map<string, PromotionInput>()

  constructor(deps: PromotionDeps) {
    this.deps = deps
  }

  /**
   * Run the §7.2 promotion lifecycle for one compaction cycle.
   * Never throws — failures degrade to pending, notes are never lost.
   */
  promote(input: PromotionInput): PromotionResult {
    // Idempotency: same scope+generation already promoted ⇒ no-op.
    if ((this.promoted.get(input.memKey) ?? -1) >= input.generation) {
      return { archived: true, decisionsPromoted: 0, preferencesPromoted: 0, notesReset: false, pending: false }
    }

    // ── 1. Archive the notes (durable snapshot) ──────────────────────────
    let archiveId: string | undefined
    try {
      archiveId = this.archiveNotes(input)
    } catch (err) {
      log.warn('promotion: notes archive failed (notes preserved in place)', err)
      return { archived: false, decisionsPromoted: 0, preferencesPromoted: 0, notesReset: false, pending: true, pendingReason: 'archive_failed' }
    }

    // ── 2+3. Extract + upsert candidates ────────────────────────────────
    let decisions = 0
    let preferences = 0
    try {
      const candidates = this.extractCandidates(input)
      for (const d of candidates.decisions.slice(0, MAX_PROMOTIONS_PER_CYCLE)) {
        this.upsertDecision(input, d)
        decisions++
      }
      for (const p of candidates.preferences.slice(0, MAX_PROMOTIONS_PER_CYCLE)) {
        this.upsertPreference(input, p)
        preferences++
      }
      // No index refresh: the memory library has no automatic writer, so there
      // is nothing to refresh. The knowledge graph keeps its own extraction.
    } catch (err) {
      // Graph write failed: notes stay archived, promotion marked pending.
      // The watermark is NOT advanced (caller-owned), fresh notes are NOT
      // written (the agent keeps working from its current notes).
      log.warn('promotion: graph upsert failed (archived, pending retry)', err)
      this.pending.set(input.memKey, input)
      return { archived: true, archiveId, decisionsPromoted: decisions, preferencesPromoted: preferences, notesReset: false, pending: true, pendingReason: 'graph_write_failed' }
    }

    // ── 5. Fresh continuation notes ─────────────────────────────────────
    let notesReset = false
    try {
      notesReset = this.writeContinuationNotes(input)
    } catch (err) {
      log.warn('promotion: continuation notes failed (prior notes preserved)', err)
    }

    this.promoted.set(input.memKey, input.generation)
    this.pending.delete(input.memKey)
    // Bound the idempotency map (one entry per live conversation).
    if (this.promoted.size > 256) {
      const oldest = this.promoted.keys().next().value as string | undefined
      if (oldest) this.promoted.delete(oldest)
    }
    return { archived: true, archiveId, decisionsPromoted: decisions, preferencesPromoted: preferences, notesReset, pending: false }
  }

  /** Retry a pending promotion (called on the next compaction for the scope). */
  retryPending(memKey: string): PromotionResult | null {
    const input = this.pending.get(memKey)
    if (!input) return null
    // Bump the key so the idempotency guard does not swallow the retry.
    this.promoted.delete(memKey)
    return this.promote({ ...input })
  }

  // ── internals ──────────────────────────────────────────────────────────

  /**
   * Archive the pre-compaction notes as a durable source event (§7.2 step 4).
   * The archive is itself a source record — provenance-preserving, replayable.
   */
  private archiveNotes(input: PromotionInput): string | undefined {
    const ingestion = this.deps.ingestion
    if (!ingestion || !input.notes.trim()) return undefined
    const result = ingestion.ingest({
      eventId: `notes-archive:${input.memKey}:g${input.generation}`,
      workspace: input.workspace,
      sessionId: input.sessionId,
      conversationId: input.memKey,
      sourceChannel: 'system',
      sourceType: 'system',
      speakerType: 'system',
      speakerName: 'compaction',
      ...(input.contactId ? { contactId: input.contactId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      timestamp: Date.now(),
      contentFormat: 'text',
      content: `[Session notes archive · scope ${input.memKey} · generation ${input.generation}]\n${input.notes}`,
    })
    return result.sourceId
  }

  private extractCandidates(input: PromotionInput): { decisions: DecisionSignal[]; preferences: PreferenceSignal[] } {
    const decisions: DecisionSignal[] = []
    const preferences: PreferenceSignal[] = []
    const seen = new Set<string>()
    const sources: string[] = []
    if (input.notes.trim()) sources.push(input.notes)
    if (input.summary.trim()) sources.push(input.summary)
    for (const m of input.evicted) {
      if (m.role === 'assistant' && m.content.trim()) sources.push(m.content)
      else if (m.role === 'user' && m.content.trim()) sources.push(m.content)
    }
    for (const text of sources) {
      for (const d of detectDecisions(text)) {
        const k = `d:${d.label.toLowerCase()}`
        if (seen.has(k) || looksSecret(d.label) || looksSecret(d.quote)) continue
        seen.add(k)
        decisions.push(d)
      }
      for (const p of detectPreferences(text)) {
        const k = `p:${p.label.toLowerCase()}`
        if (seen.has(k) || looksSecret(p.label) || looksSecret(p.quote)) continue
        seen.add(k)
        preferences.push(p)
      }
    }
    return { decisions, preferences }
  }

  private upsertDecision(input: PromotionInput, d: DecisionSignal): void {
    const ingestion = this.deps.ingestion
    if (!ingestion) return
    // The decision is archived as a source event; the KG extractor's
    // captureSessionDecisions picks it up on the next backfill pass with full
    // provenance (no duplicate extractor — one pipeline, §8 shared requirement).
    ingestion.ingest({
      eventId: `promoted-decision:${input.memKey}:g${input.generation}:${hashLabel(d.label)}`,
      workspace: input.workspace,
      sessionId: input.sessionId,
      conversationId: input.memKey,
      sourceChannel: 'system',
      sourceType: 'system',
      speakerType: 'system',
      speakerName: 'compaction-promotion',
      ...(input.contactId ? { contactId: input.contactId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      timestamp: Date.now(),
      contentFormat: 'text',
      content: `We decided: ${d.label}. Context: ${d.quote}`,
    })
    // NO library write here. Promotion archives the evidence into the ingestion
    // stream (above), which feeds the knowledge graph — the recall substrate.
    // Filing it into the memory library as well was a DETERMINISTIC write: the
    // library is curated by the agents that work with it, and a decision nobody
    // judged worth keeping does not belong there. An agent that considers this
    // durable calls `remember_fact` itself.
  }

  private upsertPreference(input: PromotionInput, p: PreferenceSignal): void {
    const ingestion = this.deps.ingestion
    if (!ingestion) return
    ingestion.ingest({
      eventId: `promoted-pref:${input.memKey}:g${input.generation}:${hashLabel(p.label)}`,
      workspace: input.workspace,
      sessionId: input.sessionId,
      conversationId: input.memKey,
      sourceChannel: 'system',
      sourceType: 'system',
      speakerType: 'system',
      speakerName: 'compaction-promotion',
      ...(input.contactId ? { contactId: input.contactId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      timestamp: Date.now(),
      contentFormat: 'text',
      content: `Preference: ${p.label}. Stated as: ${p.quote}`,
    })
    // NO library write — see upsertDecision. The evidence goes to the graph; the
    // agent decides what is worth keeping in the library.
  }

  /**
   * Write fresh continuation notes (§7.2 step 9): enough to continue the
   * current task without carrying every historical note. Preserves the task
   * state line when the notes carry one; otherwise seeds a minimal anchor.
   */
  private writeContinuationNotes(input: PromotionInput): boolean {
    const wm = this.deps.workingMemory
    if (!wm) return false
    const prior = input.notes.trim()
    if (!prior) return false
    // Carry the task-state head: first non-empty line + any explicit
    // "Current task:" / "Next:" / "Blocked:" lines (bounded).
    const lines = prior.split('\n').map((l) => l.trim()).filter(Boolean)
    const carried: string[] = []
    if (lines[0]) carried.push(lines[0])
    for (const l of lines.slice(1)) {
      if (/^(current task|next|blocked|todo|doing)\s*:/i.test(l) && carried.length < 6) carried.push(l)
    }
    const fresh =
      carried.length > 0
        ? `[Continued after compaction · gen ${input.generation} — full notes archived]\n${carried.join('\n')}`
        : `[Continued after compaction · gen ${input.generation} — prior notes archived]`
    wm.setNotes(input.memKey, fresh)
    return true
  }
}

/** Short stable hash for promotion idempotency keys (not cryptographic). */
function hashLabel(label: string): string {
  let h = 0
  for (let i = 0; i < label.length; i++) {
    h = (Math.imul(h, 31) + label.charCodeAt(i)) | 0
  }
  return Math.abs(h).toString(36)
}
