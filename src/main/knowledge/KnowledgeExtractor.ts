import { basename } from 'node:path'
import { createLogger } from '@shared/logger'
import type { WorkspaceId } from '@shared/types'
import type { Episode } from '@shared/ipc'
import { normName } from '../db/repositories/KnowledgeRepository'
import { detectPreferences, detectStyle, detectInterests, interestLabel, STYLE_VALUES, type PreferenceSignal } from './UserSignals'
import type {
  IIdentityService,
  KgNodeDraft,
  KgEdgeDraft,
  KgSourceDraft,
  KgSourceSession,
  KnowledgePersistence
} from '../contracts'

const log = createLogger('kg:extract')

/** Max sessions scanned per backfill pass (bounded so boot stays snappy). */
const MAX_SESSIONS_PER_PASS = 60
/** Upper bound on the in-memory task-chaining LRU (one entry per scope). */
const MAX_TASK_SCOPES = 500
/** Max new messages processed per session per pass. */
const MAX_MESSAGES_PER_SESSION = 300
/** Sessions with fewer than this many messages still mirror (structural) but
 *  the corpus linker only runs when there is something to scan. */
const MIN_NAME_LEN = 3

interface Deps {
  store: KnowledgePersistence
  identity: IIdentityService
  getProjectRoot: () => string
}

/**
 * Heuristic, no-LLM knowledge extraction + entity resolution. Turns the data
 * the app already stores (owner profile, durable memories, WhatsApp contacts,
 * sessions, message corpus, tool calls, the open project) into typed graph
 * nodes/edges — for free, always on. Designed so an LLM extractor could be
 * layered on later (see KG-PLAN §4.5) without touching this class.
 *
 * Everything here runs OFF the ReAct critical path: tool-call capture is a cheap
 * synchronous upsert triggered by the bus, and {@link backfill} runs debounced
 * on the `done` signal and once on boot.
 */
export class KnowledgeExtractor {
  private readonly store: KnowledgePersistence
  private readonly identity: IIdentityService
  private readonly getProjectRoot: () => string

  constructor(deps: Deps) {
    this.store = deps.store
    this.identity = deps.identity
    this.getProjectRoot = deps.getProjectRoot
  }

  // ── immediate capture (tool_call) ───────────────────────────────────────────
  /**
   * Capture File / URL / Tool nodes and TOUCHED / VISITED edges from a tool
   * call, the instant it happens. Pure structured data — no LLM. `changed` lets
   * the service decide whether to emit `knowledge:changed`.
   */
  captureToolCall(opts: {
    name: string
    input: Record<string, unknown>
    workspace: WorkspaceId
    sessionId?: string
  }): boolean {
    const { name, input, workspace, sessionId } = opts
    if (!sessionId) return false
    let changed = false

    const sessionNodeId = this.ensureSessionNodeById(sessionId, workspace)
    if (!sessionNodeId) return false

    const projectId = this.ensureProjectNode()

    const path = typeof input.path === 'string' ? input.path.trim() : ''
    const url = typeof input.url === 'string' ? input.url.trim() : ''

    if (path) {
      const label = basename(path) || path
      const fileId = this.resolveNode(
        {
          type: 'file',
          name: label,
          scope: workspace,
          ownerPrivate: false,
          confidence: 1.0,
          props: { path },
          naturalKey: { field: 'path', value: path }
        },
        { sourceKind: 'tool_call', sourceRef: name, sessionId, workspace, quote: path }
      )
      this.resolveEdge(
        { sourceId: sessionNodeId, targetId: fileId, rel: 'TOUCHED', scope: workspace, ownerPrivate: false },
        { sourceKind: 'tool_call', sourceRef: name, sessionId, workspace }
      )
      const root = this.getProjectRoot()
      if (projectId && root && path.startsWith(root)) {
        this.resolveEdge(
          { sourceId: fileId, targetId: projectId, rel: 'PART_OF', scope: 'global', ownerPrivate: false },
          { sourceKind: 'project', sourceRef: root, sessionId, workspace }
        )
      }
      changed = true
    }

    if (url && /^https?:\/\//i.test(url)) {
      const urlId = this.resolveNode(
        {
          type: 'url',
          name: shortUrl(url),
          scope: workspace,
          ownerPrivate: false,
          confidence: 1.0,
          props: { url },
          naturalKey: { field: 'url', value: url }
        },
        { sourceKind: 'tool_call', sourceRef: name, sessionId, workspace, quote: url }
      )
      this.resolveEdge(
        { sourceId: sessionNodeId, targetId: urlId, rel: 'VISITED', scope: workspace, ownerPrivate: false },
        { sourceKind: 'tool_call', sourceRef: name, sessionId, workspace }
      )
      changed = true
    }

    if (name) {
      const toolId = this.resolveNode(
        {
          type: 'tool',
          name,
          scope: 'global',
          ownerPrivate: false,
          confidence: 1.0,
          props: { tool: name },
          naturalKey: { field: 'tool', value: name }
        },
        { sourceKind: 'tool_call', sourceRef: name, sessionId, workspace }
      )
      this.resolveEdge(
        { sourceId: sessionNodeId, targetId: toolId, rel: 'MENTIONS', scope: workspace, ownerPrivate: false },
        { sourceKind: 'tool_call', sourceRef: name, sessionId, workspace }
      )
      changed = true
    }

    return changed
  }

  // ── episode enrichment (task / error / outcome graph) ───────────────────────
  /** Last recorded task node per scope, to chain tasks with NEXT edges. */
  private readonly lastTaskByScope = new Map<string, string>()

  /**
   * Turn a finished {@link Episode} into graph structure (off the ReAct loop):
   * a `task` node linked to the files it TOUCHED, the session it OCCURRED_IN,
   * the `outcome` it PRODUCED, `error` nodes via FAILED_WITH (CAUSED by the
   * failing tool), chained NEXT to the previous task, and — for a success —
   * a RESOLVED_BY edge back from any earlier failed task on the same files.
   * Dedupes by episode id so re-processing is idempotent.
   */
  recordEpisode(ep: Episode): boolean {
    try {
      const scope = ep.scope || ep.workspace
      const fileBasenames = ep.filesTouched.map((p) => basename(p) || p)
      const taskId = this.resolveNode(
        {
          type: 'task',
          name: truncate(ep.goal || 'Task', 80),
          summary: ep.summary || undefined,
          scope,
          ownerPrivate: false,
          confidence: 1.0,
          props: {
            episodeId: ep.id,
            outcome: ep.outcome,
            stepCount: ep.stepCount,
            files: fileBasenames.slice(0, 40),
            ...(ep.sessionId ? { sessionId: ep.sessionId } : {})
          },
          validFrom: ep.startedAt,
          naturalKey: { field: 'episodeId', value: ep.id }
        },
        { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace, quote: ep.summary }
      )

      // Outcome node (global, shared across tasks): task PRODUCED outcome.
      const outcomeId = this.resolveNode(
        {
          type: 'outcome',
          name: ep.outcome,
          scope: 'global',
          ownerPrivate: false,
          confidence: 1.0,
          props: { outcome: ep.outcome },
          naturalKey: { field: 'outcome', value: ep.outcome }
        },
        { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace }
      )
      this.resolveEdge(
        { sourceId: taskId, targetId: outcomeId, rel: 'PRODUCED', scope, ownerPrivate: false },
        { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace }
      )

      // Session it occurred in.
      if (ep.sessionId) {
        const sessionNodeId = this.ensureSessionNodeById(ep.sessionId, ep.workspace)
        if (sessionNodeId) {
          this.resolveEdge(
            { sourceId: taskId, targetId: sessionNodeId, rel: 'OCCURRED_IN', scope, ownerPrivate: false },
            { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace }
          )
        }
      }

      // Files it touched.
      for (const path of ep.filesTouched.slice(0, 40)) {
        const fileId = this.resolveNode(
          {
            type: 'file',
            name: basename(path) || path,
            scope: ep.workspace,
            ownerPrivate: false,
            confidence: 1.0,
            props: { path },
            naturalKey: { field: 'path', value: path }
          },
          { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace, quote: path }
        )
        this.resolveEdge(
          { sourceId: taskId, targetId: fileId, rel: 'TOUCHED', scope: ep.workspace, ownerPrivate: false },
          { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace }
        )
      }

      // Errors it hit → error nodes (FAILED_WITH), CAUSED by the failing tool.
      for (const err of ep.errors.slice(0, 12)) {
        const msg = truncate(err.message, 80)
        if (!msg) continue
        const errorId = this.resolveNode(
          {
            type: 'error',
            name: msg,
            summary: err.message.length > 80 ? truncate(err.message, 200) : undefined,
            scope: ep.workspace,
            ownerPrivate: false,
            confidence: 0.9,
            props: { ...(err.tool ? { tool: err.tool } : {}) }
          },
          { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace, quote: truncate(err.message, 200) }
        )
        this.resolveEdge(
          { sourceId: taskId, targetId: errorId, rel: 'FAILED_WITH', scope, ownerPrivate: false },
          { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace }
        )
        if (err.tool) {
          const toolId = this.resolveNode(
            {
              type: 'tool',
              name: err.tool,
              scope: 'global',
              ownerPrivate: false,
              confidence: 1.0,
              props: { tool: err.tool },
              naturalKey: { field: 'tool', value: err.tool }
            },
            { sourceKind: 'tool_call', sourceRef: err.tool, sessionId: ep.sessionId, workspace: ep.workspace }
          )
          this.resolveEdge(
            { sourceId: toolId, targetId: errorId, rel: 'CAUSED', scope: ep.workspace, ownerPrivate: false, confidence: 0.8 },
            { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace }
          )
        }
      }

      // Chain to the previous task in this scope (temporal order).
      const prev = this.lastTaskByScope.get(scope)
      if (prev && prev !== taskId) {
        this.resolveEdge(
          { sourceId: prev, targetId: taskId, rel: 'NEXT', scope, ownerPrivate: false, confidence: 0.8 },
          { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace }
        )
      }
      // Re-insert (delete first) so the map behaves as an LRU and bound it — one
      // entry per scope (workspace or workspace#contact) would otherwise grow
      // without limit over a long-lived process with many contacts.
      this.lastTaskByScope.delete(scope)
      this.lastTaskByScope.set(scope, taskId)
      if (this.lastTaskByScope.size > MAX_TASK_SCOPES) {
        const oldest = this.lastTaskByScope.keys().next().value
        if (oldest !== undefined) this.lastTaskByScope.delete(oldest)
      }

      // A success plausibly RESOLVED an earlier failed task on the same files.
      if (ep.outcome === 'end_turn' && fileBasenames.length > 0) {
        this.linkResolutions(taskId, scope, ep, fileBasenames)
      }

      return true
    } catch (err) {
      log.error('recordEpisode failed', err)
      return false
    }
  }

  /** Add earlier-failed-task → RESOLVED_BY → this-success edges (file overlap). */
  private linkResolutions(successTaskId: string, scope: string, ep: Episode, fileBasenames: string[]): void {
    const files = new Set(fileBasenames)
    const scopes = uniqueScopes(scope, ep.workspace)
    const recent = this.store.recentTaskNodes(scopes, 40)
    for (const node of recent) {
      if (node.id === successTaskId) continue
      const outcome = node.props?.outcome
      if (outcome !== 'error' && outcome !== 'max_steps') continue
      const nodeFiles = Array.isArray(node.props?.files) ? (node.props.files as unknown[]).filter((f): f is string => typeof f === 'string') : []
      if (!nodeFiles.some((f) => files.has(f))) continue
      this.resolveEdge(
        { sourceId: node.id, targetId: successTaskId, rel: 'RESOLVED_BY', scope, ownerPrivate: false, confidence: 0.7 },
        { sourceKind: 'session', sourceRef: ep.id, sessionId: ep.sessionId, workspace: ep.workspace }
      )
    }
  }

  // ── bounded backfill / incremental pass ─────────────────────────────────────
  /**
   * One bounded, idempotent extraction pass over the existing corpus. Mirrors
   * the owner, durable memories, WhatsApp contacts, the open project, and every
   * recent session (with an incremental message-corpus linker gated by
   * per-scope high-water marks in `kg_extract_state`). Safe to run repeatedly —
   * only new messages are processed. Returns whether anything changed.
   */
  backfill(): boolean {
    let changed = false
    try {
      changed = this.mirrorOwner() || changed
      changed = this.mirrorMemories() || changed
      changed = this.mirrorContacts() || changed
      changed = this.ensureProjectNode() !== null || changed

      // Interest counts accumulate across ALL scanned sessions this pass, so a
      // topic the user keeps returning to becomes a salient INTEREST edge.
      const interestCounts = new Map<string, number>()
      const sessions = this.store.listSessions(MAX_SESSIONS_PER_PASS)
      // Precompile bounded, word-boundary person matchers ONCE per pass (not per
      // message): substring matching flagged "Ana" inside "banana", and the
      // person set (every WhatsApp contact) is unbounded → O(messages×persons).
      const personMatchers = buildPersonMatchers(this.store.personNodes())
      for (const session of sessions) {
        changed = this.mirrorSession(session, personMatchers, interestCounts) || changed
      }
      changed = this.flushInterests(interestCounts) || changed
    } catch (err) {
      log.error('backfill pass failed', err)
    }
    return changed
  }

  // ── heuristic extractors ────────────────────────────────────────────────────
  private mirrorOwner(): boolean {
    return this.ensureOwnerNode() !== null
  }

  /**
   * Ensure the single Owner (Person) node exists — the graph's ego/root node —
   * and return its id so user-pattern edges (PREFERS / INTERESTED_IN) can hang
   * off it. Returns null only when no owner is configured yet.
   */
  private ensureOwnerNode(): string | null {
    const owner = this.identity.getOwner()
    const name = (owner.name || owner.callMe || '').trim()
    if (!name) return null
    const summaryParts: string[] = []
    if (owner.callMe && owner.callMe !== owner.name) summaryParts.push(`prefers "${owner.callMe}"`)
    if (owner.about) summaryParts.push(owner.about)
    return this.resolveNode(
      {
        type: 'person',
        name,
        summary: summaryParts.join(' — ') || 'Your owner',
        scope: 'global',
        ownerPrivate: true,
        confidence: 1.0,
        props: { owner: true },
        naturalKey: { field: 'owner', value: 'true' }
      },
      { sourceKind: 'owner', sourceRef: 'owner.json' }
    )
  }

  private mirrorMemories(): boolean {
    const notes = this.identity.listMemories()
    let changed = false
    for (const note of notes) {
      const text = note.text.trim()
      if (!text) continue
      const label = (note.label ?? '').toLowerCase()
      const type = label === 'decision' ? 'decision' : 'fact'
      // Check the label AND the actual text — a secret stored via the
      // `remember` tool with no matching label (e.g. "my openrouter key is
      // sk-or-v1-…") must not be copied verbatim into the node's name/summary
      // or kg_node_sources.quote, where it would later be re-surfaced directly
      // into the LLM system prompt by KnowledgeService.contextFor().
      const sensitive = /secret|credential|password|token|api[_-]?key/.test(label) || looksSecret(text)
      this.resolveNode(
        {
          type,
          name: sensitive ? '[redacted secret]' : truncate(text, 80),
          summary: sensitive ? undefined : (text.length > 80 ? text : undefined),
          scope: note.scope?.trim() || 'global',
          ownerPrivate: true,
          confidence: 1.0,
          props: { memoryId: note.id, ...(label ? { label } : {}), ...(sensitive ? { sensitive: true } : {}) },
          naturalKey: { field: 'memoryId', value: note.id }
        },
        { sourceKind: 'memory', sourceRef: note.id, quote: sensitive ? undefined : truncate(text, 200) }
      )
      changed = true
    }
    return changed
  }

  private mirrorContacts(): boolean {
    const contacts = this.store.listSourceContacts()
    let changed = false
    for (const c of contacts) {
      const name = (c.name || c.jid).trim()
      if (!name) continue
      this.resolveNode(
        {
          type: 'person',
          name,
          summary: c.country ? `WhatsApp contact (${c.country})` : 'WhatsApp contact',
          scope: `whatsapp#${c.jid}`,
          ownerPrivate: false,
          confidence: 1.0,
          props: { jid: c.jid, ...(c.phone ? { phone: c.phone } : {}), ...(c.country ? { country: c.country } : {}) },
          validFrom: c.lastActiveAt,
          naturalKey: { field: 'jid', value: c.jid }
        },
        { sourceKind: 'contact', sourceRef: c.jid, workspace: 'whatsapp' }
      )
      changed = true
    }
    return changed
  }

  private mirrorSession(
    session: KgSourceSession,
    personMatchers: readonly PersonMatcher[],
    interestCounts?: Map<string, number>
  ): boolean {
    const sessionNodeId = this.ensureSessionNode(session)
    if (!sessionNodeId) return false
    // Only report a real change (new topic or new messages processed) so we
    // don't fire `knowledge:changed` on every idle pass that touches nothing.
    let changed = false

    // Session title → topic (assistant/code only, so contact chatter never
    // seeds a shared/global topic — keeps per-contact separation, §8).
    const title = session.title.trim()
    if (title && title !== 'New session' && title.length >= 4 && (session.workspace === 'assistant' || session.workspace === 'code')) {
      const topicId = this.resolveNode(
        {
          type: 'topic',
          name: truncate(title, 60),
          scope: 'global',
          ownerPrivate: false,
          confidence: 0.5
        },
        { sourceKind: 'session', sourceRef: session.id, sessionId: session.id, workspace: session.workspace }
      )
      this.resolveEdge(
        { sourceId: sessionNodeId, targetId: topicId, rel: 'MENTIONS', scope: session.workspace, ownerPrivate: false, confidence: 0.6 },
        { sourceKind: 'session', sourceRef: session.id, sessionId: session.id, workspace: session.workspace }
      )
      changed = true
    }

    // Incremental message-corpus linker: only new messages since the cursor.
    const cursor = this.store.getExtractState(session.id)
    const messages = this.store.messagesForSessionAfter(session.id, cursor.lastMessageId, MAX_MESSAGES_PER_SESSION)
    if (messages.length === 0) return changed
    changed = true

    let maxId = cursor.lastMessageId
    // Owner messages in owner-facing workspaces are the material we learn the
    // USER from (preferences, strategies, interests). Contact chatter never is.
    const ownerFacing = session.workspace === 'assistant' || session.workspace === 'code'
    for (const m of messages) {
      if (m.id > maxId) maxId = m.id
      const raw = m.content || ''
      if (!raw) continue
      for (const pm of personMatchers) {
        // Word-boundary, case-insensitive match on the ORIGINAL text (no
        // substring false-positives like "Ana" ⊂ "banana").
        if (!pm.re.test(raw)) continue
        this.resolveEdge(
          {
            sourceId: sessionNodeId,
            targetId: pm.id,
            rel: 'MENTIONS',
            scope: session.workspace,
            ownerPrivate: pm.ownerPrivate,
            confidence: 0.6
          },
          { sourceKind: 'message', sourceRef: String(m.id), sessionId: session.id, workspace: session.workspace }
        )
      }
      // Learn the user from THEIR messages (role 'user') in owner workspaces.
      if (ownerFacing && m.role === 'user') {
        this.captureUserPreferences(raw, session.id, m.id, session.workspace)
        if (interestCounts) {
          for (const term of detectInterests(raw)) {
            interestCounts.set(term, (interestCounts.get(term) ?? 0) + 1)
          }
        }
      }
    }
    this.store.setExtractState(session.id, { lastMessageId: maxId, lastWaMessageId: cursor.lastWaMessageId })
    return changed
  }

  /**
   * Turn explicit "I use / I prefer / always … / never …" statements in an
   * owner message into durable `preference` facts linked from the owner with a
   * PREFERS edge, so later tasks can honor how the user likes to work.
   */
  private captureUserPreferences(text: string, sessionId: string, messageId: number, workspace: WorkspaceId): void {
    const prefs = detectPreferences(text)
    const styles = detectStyle(text)
    if (prefs.length === 0 && styles.length === 0) return
    const ownerId = this.ensureOwnerNode()

    const link = (sig: PreferenceSignal): void => {
      // Never persist a "preference" that actually contains a secret. The
      // preference/style detectors match on free text, so a line like "always
      // use api key sk-…" would otherwise store the credential verbatim in the
      // durable, owner-private knowledge graph. Skip such signals entirely —
      // deliberate secret storage goes through the explicit `remember` tool.
      if (looksSecret(sig.quote) || looksSecret(sig.label)) {
        log.debug('skipping preference signal that looks like a secret')
        return
      }
      // Stable natural key so restating the same preference reinforces ONE node
      // instead of relying on a normalized-name collision (which the previous
      // key-less draft did, letting slight wording changes create duplicates).
      // Style facts key on the single-valued slot; other preferences on the
      // normalized label. Stored in props so findByProp can match it later.
      const prefKey = sig.style ? `style:${sig.style}` : `pref:${normName(sig.label)}`
      const factId = this.resolveNode(
        {
          type: 'fact',
          name: truncate(sig.label, 80),
          summary: sig.quote !== sig.label ? truncate(sig.quote, 160) : undefined,
          scope: 'global',
          ownerPrivate: true,
          confidence: 0.65,
          props: { label: sig.kind, userPattern: true, prefKey, ...(sig.style ? { style: sig.style } : {}) },
          naturalKey: { field: 'prefKey', value: prefKey }
        },
        { sourceKind: 'message', sourceRef: String(messageId), sessionId, workspace, quote: truncate(sig.quote, 200) }
      )
      if (ownerId) {
        this.resolveEdge(
          { sourceId: ownerId, targetId: factId, rel: 'PREFERS', scope: 'global', ownerPrivate: true, confidence: 0.65 },
          { sourceKind: 'message', sourceRef: String(messageId), sessionId, workspace }
        )
      }
    }

    for (const sig of prefs) link(sig)

    // Communication style is a SINGLE-VALUED slot ("concise" vs "detailed" …):
    // a new statement supersedes the prior one (temporal invalidation) so the
    // JARVIS voice always reflects how the user CURRENTLY wants to be spoken to.
    for (const sig of styles) {
      if (sig.style) {
        for (const other of STYLE_VALUES) {
          if (other === sig.style) continue
          const prior = this.store.findByProp('fact', 'style', other)
          if (prior) this.store.invalidateNode(prior.id)
        }
      }
      link(sig)
    }
  }

  /**
   * After scanning a pass, persist the interests the user mentioned repeatedly
   * as `topic` nodes with an INTERESTED_IN edge from the owner. Only terms seen
   * at least twice in the pass are kept, so a one-off mention isn't an interest.
   */
  private flushInterests(counts: Map<string, number>): boolean {
    if (counts.size === 0) return false
    const ownerId = this.ensureOwnerNode()
    if (!ownerId) return false
    let changed = false
    for (const [term, count] of counts) {
      if (count < 2) continue
      const topicId = this.resolveNode(
        {
          type: 'topic',
          name: interestLabel(term),
          summary: 'An interest of yours',
          scope: 'global',
          ownerPrivate: false,
          confidence: Math.min(0.9, 0.5 + count * 0.05),
          props: { interest: true, interestTerm: term, mentions: count },
          // Dedup on the term itself: the previous key used field 'interest'
          // whose stored value is the boolean `true`, so it never matched and
          // dedup silently relied on the name fallback.
          naturalKey: { field: 'interestTerm', value: term }
        },
        { sourceKind: 'message', sourceRef: `interest:${term}` }
      )
      this.resolveEdge(
        { sourceId: ownerId, targetId: topicId, rel: 'INTERESTED_IN', scope: 'global', ownerPrivate: true, confidence: 0.7 },
        { sourceKind: 'message', sourceRef: `interest:${term}` }
      )
      changed = true
    }
    return changed
  }

  private ensureProjectNode(): string | null {
    const root = this.getProjectRoot()
    if (!root) return null
    const name = basename(root) || root
    return this.resolveNode(
      {
        type: 'project',
        name,
        summary: root,
        scope: 'global',
        ownerPrivate: false,
        confidence: 1.0,
        props: { path: root },
        naturalKey: { field: 'path', value: root }
      },
      { sourceKind: 'project', sourceRef: root }
    )
  }

  private ensureSessionNode(session: KgSourceSession): string {
    return this.resolveNode(
      {
        type: 'session',
        name: session.title.trim() || 'Session',
        scope: session.workspace,
        ownerPrivate: false,
        confidence: 1.0,
        props: { sessionId: session.id, workspace: session.workspace },
        validFrom: session.createdAt,
        naturalKey: { field: 'sessionId', value: session.id }
      },
      { sourceKind: 'session', sourceRef: session.id, sessionId: session.id, workspace: session.workspace }
    )
  }

  private ensureSessionNodeById(sessionId: string, workspace: WorkspaceId): string | null {
    const existing = this.store.findByProp('session', 'sessionId', sessionId)
    if (existing) return existing.id
    // Fall back to the sessions table for the title.
    const row = this.store.listSessions(500).find((s) => s.id === sessionId)
    if (!row) {
      // Create a minimal session node so tool-call edges still have an anchor.
      return this.resolveNode(
        {
          type: 'session',
          name: 'Session',
          scope: workspace,
          ownerPrivate: false,
          confidence: 1.0,
          props: { sessionId, workspace },
          naturalKey: { field: 'sessionId', value: sessionId }
        },
        { sourceKind: 'session', sourceRef: sessionId, sessionId, workspace }
      )
    }
    return this.ensureSessionNode(row)
  }

  // ── entity resolution ───────────────────────────────────────────────────────
  /**
   * Resolve a node draft against existing nodes and either reinforce the match
   * (++mention_count, add provenance) or insert a new node. Exact natural-key
   * match first (jid/path/url/session/owner), then normalized-name+type within
   * the same scope-or-global. Never merges across a privacy boundary. Returns
   * the resolved node id and records provenance.
   */
  private resolveNode(draft: KgNodeDraft, source?: Omit<KgSourceDraft, 'nodeId' | 'edgeId'>): string {
    let match = draft.naturalKey
      ? this.store.findByProp(draft.type, draft.naturalKey.field, draft.naturalKey.value)
      : undefined
    if (!match) {
      match = this.store.findByNormName(draft.type, normName(draft.name), draft.scope)
      // Guard the privacy boundary: don't fold a private draft into a public
      // node (or vice-versa) via a name collision.
      if (match && match.ownerPrivate !== draft.ownerPrivate) match = undefined
    }

    if (match) {
      this.store.reinforceNode(match.id, { confidence: draft.confidence, summary: draft.summary, props: draft.props })
      if (source) this.store.addSource({ ...source, nodeId: match.id })
      return match.id
    }
    const id = this.store.insertNode(draft)
    if (source) this.store.addSource({ ...source, nodeId: id })
    return id
  }

  /** Resolve an edge draft: reinforce (weight++) an existing live edge or insert. */
  private resolveEdge(draft: KgEdgeDraft, source?: Omit<KgSourceDraft, 'nodeId' | 'edgeId'>): string {
    const existing = this.store.findEdge(draft.sourceId, draft.targetId, draft.rel)
    if (existing) {
      this.store.reinforceEdge(existing.id)
      return existing.id
    }
    const id = this.store.insertEdge(draft)
    if (source) this.store.addSource({ ...source, edgeId: id })
    return id
  }
}

function truncate(s: string, max: number): string {
  const clean = s.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

/**
 * Heuristic: does this text look like it carries a secret/credential? Used to
 * keep credentials out of the durable, auto-extracted knowledge graph (explicit
 * `remember` is the sanctioned path for storing secrets). Matches common
 * key/token shapes plus phrases that name a credential near a value.
 */
function looksSecret(text: string): boolean {
  const t = text ?? ''
  // Known token prefixes (OpenAI/OpenRouter, GitHub, Slack, AWS, Google, …).
  if (/\b(sk-[a-z0-9-]{16,}|gh[pousr]_[a-z0-9]{20,}|xox[baprs]-[a-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/i.test(t)) {
    return true
  }
  // "<credential-word> ... = / : <longish value>" — password/secret/token/key.
  if (/\b(password|passwd|secret|api[_\s-]?key|access[_\s-]?token|bearer|private[_\s-]?key)\b[\s:=]+\S{6,}/i.test(t)) {
    return true
  }
  return false
}

/** Scopes to search for prior tasks: the exact scope plus the workspace. */
function uniqueScopes(scope: string, workspace: WorkspaceId): string[] {
  return [...new Set([scope, workspace].filter(Boolean))]
}

/** A precompiled word-boundary matcher for a known person node. */
interface PersonMatcher {
  id: string
  ownerPrivate: boolean
  re: RegExp
}

/** Cap the number of person matchers so the linker stays bounded even with a
 *  huge contact list. */
const MAX_PERSON_MATCHERS = 300

function buildPersonMatchers(
  persons: readonly { id: string; name: string; ownerPrivate: boolean }[]
): PersonMatcher[] {
  const out: PersonMatcher[] = []
  for (const p of persons) {
    if (p.name.length < MIN_NAME_LEN) continue
    out.push({ id: p.id, ownerPrivate: p.ownerPrivate, re: new RegExp(`\\b${escapeRegExp(p.name)}\\b`, 'i') })
    if (out.length >= MAX_PERSON_MATCHERS) break
  }
  return out
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Compact display for a URL node (host + short path). */
function shortUrl(url: string): string {
  try {
    const u = new URL(url)
    const path = u.pathname === '/' ? '' : u.pathname
    return `${u.host}${path}`.slice(0, 80)
  } catch {
    return url.slice(0, 80)
  }
}
