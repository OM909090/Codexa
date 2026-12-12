import { basename } from 'node:path'
import { report } from '../core/ErrorReporter'
import { createLogger } from '@shared/logger'
import { escapeRegExp } from '@shared/utils'
import { isHardIsolatedWorkspace, type WorkspaceId } from '@shared/types'
import { normName } from '../db/repositories/KnowledgeRepository'
import { sourceTierOf } from './evidence'
import { detectPreferences, detectStyle, detectDecisions, detectInterests, interestLabel, type PreferenceSignal } from './UserSignals'
import { contradictedValues, slotsFor } from './slots'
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
/** Max new messages processed per session per pass. */
const MAX_MESSAGES_PER_SESSION = 300
/** Sessions with fewer than this many messages still mirror (structural) but
 *  the corpus linker only runs when there is something to scan. */
const MIN_NAME_LEN = 3
/** Contacts processed between cooperative yields in {@link KnowledgeExtractor.mirrorContacts}.
 *  `listSourceContacts()` is unbounded (a heavy WhatsApp account holds thousands),
 *  and each mirror is a synchronous SQL upsert. */
const CONTACT_YIELD_BATCH = 100
/**
 * Release the main thread back to the macrotask queue (IPC + rendering) between
 * chunks of the otherwise-synchronous better-sqlite3 backfill. `backfill()` runs
 * ~1.5s after the window appears (kg.backfill lifecycle hook); on a large first
 * pass its synchronous SQL + regex work would monopolize the main thread and
 * freeze the just-shown window until it finished (the reported boot-freeze).
 * Yielding turns one long block into short, non-janky chunks — the total work is
 * unchanged, but the event loop can service the renderer between them.
 */
const yieldToEventLoop = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve))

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
    // ── CROSS-CONTACT LEAK: no structured capture on a third-party surface ────
    //
    // `file` and `url` nodes were written with `scope: workspace` — the BARE
    // workspace string. For `whatsapp` that scope is shared by every contact:
    // `scopeVisibilityFor('whatsapp')` admits `whatsapp` and any `whatsapp#…`
    // prefix, so a file path or URL that contact A caused the agent to touch became
    // readable in contact B's conversation, and appeared in B's injected knowledge
    // block. Only PERSON nodes were correctly scoped per-JID (`whatsapp#<jid>`).
    //
    // The per-contact scope cannot be recovered here: this method receives a
    // `WorkspaceId` and a session id, and the JID lives in neither (the session id
    // is `ws:whatsapp-<uuid>`). Writing a session-derived scope would not fix it
    // either, because the visibility predicate matches the whole `whatsapp#` prefix
    // family rather than one conversation.
    //
    // So the capture is SKIPPED for third-party workspaces rather than written at a
    // scope that leaks. Nothing of the owner's is lost: these surfaces are already
    // jailed to a per-JID directory, their file activity is recorded in the session
    // transcript, and owner recall never wanted a stranger's file paths in it. This
    // removes the leak completely instead of narrowing it.
    if (isHardIsolatedWorkspace(workspace)) return false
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

  // NOTE: episode→graph mirroring (task/outcome/error nodes + NEXT/RESOLVED_BY
  // edges) was removed. It duplicated the episodes EpisodeService already stores
  // and drives the "past experience" prompt from, and none of those node types
  // were ever surfaced in contextFor — so it was write-only churn on the graph.
  // "Successes to imitate / failures to avoid" now lives solely in EpisodeService.

  // ── bounded backfill / incremental pass ─────────────────────────────────────
  /**
   * One bounded, idempotent extraction pass over the existing corpus. Mirrors
   * the owner, durable memories, WhatsApp contacts, the open project, and every
   * recent session (with an incremental message-corpus linker gated by
   * per-scope high-water marks in `kg_extract_state`). Safe to run repeatedly —
   * only new messages are processed. Returns whether anything changed.
   */
  async backfill(): Promise<boolean> {
    let changed = false
    try {
      changed = this.mirrorOwner() || changed
      changed = this.mirrorMemories() || changed
      changed = (await this.mirrorContacts()) || changed
      changed = this.ensureProjectNode() !== null || changed
      // WhatsApp corpus linker (E1 cursor repair): scan whatsapp_messages rows
      // after the stored cursor into per-contact/per-group scopes, advancing
      // the cursor to the max id seen. Runs before the session pass so contact
      // chatter lands in the graph even when its session transcript is thin.
      changed = this.mirrorWhatsAppMessages() || changed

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
        // Yield between sessions so a large first pass (up to
        // MAX_SESSIONS_PER_PASS×MAX_MESSAGES_PER_SESSION messages × matchers +
        // edge upserts, all synchronous) can't monopolize the main thread and
        // freeze the freshly-shown window — the boot-freeze fix.
        await yieldToEventLoop()
      }
      changed = this.flushInterests(interestCounts) || changed
    } catch (err) {
      // Background catch-up over existing sessions. Silent failure meant the
      // graph simply stayed behind while the app reported recall as 'enabled'.
      report({
        code: 'knowledge.backfill_failed',
        source: 'knowledge',
        severity: 'warning',
        userMessage: 'Knowledge-graph catch-up failed — older conversations may not be searchable.',
        error: err,
        recoverable: true,
        notify: false
      })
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

  private async mirrorContacts(): Promise<boolean> {
    const contacts = this.store.listSourceContacts()
    let changed = false
    let sinceYield = 0
    for (const c of contacts) {
      const name = (c.name || c.jid).trim()
      if (!name) {
        // Yield accounting still advances on skips so a long run of nameless
        // contacts can't defer the yield indefinitely.
        if (++sinceYield >= CONTACT_YIELD_BATCH) { sinceYield = 0; await yieldToEventLoop() }
        continue
      }
      // Fold in what the agent LEARNED about this contact via `remember_contact`
      // (relation / what to call them / free-form notes). Those live in the
      // identity PROFILE store, not the whatsapp_contacts table, so without this
      // they never reach the graph and the owner cannot recall "who is X". The
      // enriched node is marked owner-private, so it is recallable by the OWNER
      // (Option B cross-workspace recall) yet never surfaces in a different
      // contact's own thread.
      const profile = this.identity.getProfile(`whatsapp#${c.jid}`)
      const detail = [
        profile?.relation && `relation: ${profile.relation}`,
        profile?.callThem && `call them ${profile.callThem}`,
        profile?.notes && profile.notes
      ].filter(Boolean) as string[]
      const baseSummary = c.country ? `WhatsApp contact (${c.country})` : 'WhatsApp contact'
      this.resolveNode(
        {
          type: 'person',
          name: profile?.name?.trim() || name,
          summary: truncate(detail.length > 0 ? `${baseSummary} — ${detail.join('; ')}` : baseSummary, 200),
          scope: `whatsapp#${c.jid}`,
          // Non-private for a bare name/country node (as before); owner-private
          // once it carries learned profile detail, so only the owner recalls it.
          ownerPrivate: detail.length > 0,
          confidence: 1.0,
          props: {
            jid: c.jid,
            ...(c.phone ? { phone: c.phone } : {}),
            ...(c.country ? { country: c.country } : {}),
            ...(profile?.relation ? { relation: profile.relation } : {})
          },
          validFrom: c.lastActiveAt,
          naturalKey: { field: 'jid', value: c.jid }
        },
        { sourceKind: 'contact', sourceRef: c.jid, workspace: 'whatsapp' }
      )
      changed = true
      if (++sinceYield >= CONTACT_YIELD_BATCH) { sinceYield = 0; await yieldToEventLoop() }
    }
    return changed
  }

  /**
   * WhatsApp corpus linker (E1 cursor repair, §8).
   *
   * Scans `whatsapp_messages` rows after the `whatsapp` scope's
   * `last_wa_message_id` cursor and links contact chatter into per-JID scopes
   * (`whatsapp#<jid>` for DMs, `whatsapp#<group-jid>` for groups) — the same
   * scope family the contact person-nodes use, so recall stays per-contact.
   *
   * Repairs the dead cursor: previously nothing read this table, so the cursor
   * was carried forward unchanged forever and contact messages never reached
   * the graph through this path. Now the cursor advances to the max id seen
   * each pass (monotonic — never moves backward), making the pass idempotent
   * and restart-safe.
   *
   * Scope discipline: DM rows link under the contact's own scope (never the
   * owner graph); group rows link under the group's scope with the sender's
   * name preserved in the provenance quote. Owner-private is set on learned
   * detail so only the owner recalls it (Option B cross-workspace recall).
   */
  private mirrorWhatsAppMessages(): boolean {
    const read = this.store.whatsappMessagesAfter
    if (typeof read !== 'function') return false
    const CURSOR_SCOPE = 'whatsapp'
    const cursor = this.store.getExtractState(CURSOR_SCOPE)
    const rows = read.call(this.store, cursor.lastWaMessageId, MAX_MESSAGES_PER_SESSION)
    if (rows.length === 0) return false
    let changed = false
    let maxId = cursor.lastWaMessageId
    for (const m of rows) {
      if (m.id > maxId) maxId = m.id
      const jid = (m.jid ?? '').trim()
      const text = (m.text ?? '').trim()
      if (!jid || !text) continue
      // Broadcast/status rows never enter the graph.
      if (jid === 'status@broadcast' || jid.endsWith('@broadcast')) continue
      const group = jid.endsWith('@g.us')
      const scope = `whatsapp#${jid}`
      // Speaker: for groups, preserve the sender prefix ("Alice: …") as the
      // author; for DMs the contact owns the scope.
      let speaker = ''
      let body = text
      if (group) {
        const match = /^([^:\n]{1,40}):\s([\s\S]*)$/.exec(text)
        if (match?.[1]) {
          speaker = match[1].trim()
          body = (match[2] ?? '').trim()
        }
      }
      if (!body) continue
      // Link the message as a lightweight `utterance` node under the exact
      // contact/group scope — the per-thread recall surface. Natural-keyed on
      // the WA row id so replays reinforce instead of duplicating.
      const nodeId = this.resolveNode(
        {
          type: 'utterance',
          name: truncate(body, 80),
          summary: body.length > 80 ? truncate(body, 200) : undefined,
          scope,
          ownerPrivate: true,
          confidence: 0.55,
          props: {
            jid,
            waRowId: m.id,
            direction: m.direction,
            ...(speaker ? { speaker } : {}),
            ...(m.waId ? { waId: m.waId } : {}),
          },
          naturalKey: { field: 'waRowId', value: String(m.id) },
        },
        {
          sourceKind: 'message',
          sourceRef: m.waId ?? String(m.id),
          workspace: 'whatsapp',
          quote: truncate(body, 200),
        }
      )
      // Hang the utterance off the contact/group person node when one exists
      // (mirrorContacts ensures it), so per-contact recall traverses naturally.
      const person = this.store.findByProp('person', 'jid', jid)
      if (person) {
        this.resolveEdge(
          {
            sourceId: person.id,
            targetId: nodeId,
            rel: 'SAID',
            scope,
            ownerPrivate: true,
            confidence: 0.55,
          },
          { sourceKind: 'message', sourceRef: m.waId ?? String(m.id), workspace: 'whatsapp' }
        )
      }
      changed = true
    }
    // Advance the cursor monotonically — never backward, even when this pass
    // saw only skippable rows (otherwise a poison row would pin the cursor
    // and force a rescan of the same window on every pass).
    this.store.setExtractState(CURSOR_SCOPE, { lastMessageId: cursor.lastMessageId, lastWaMessageId: maxId })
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
      // Capture the AGENT's own decision statements (role 'assistant') in owner
      // workspaces as `decision` nodes hanging off the session — the "what was
      // decided" record for later recall. Telegram included: a decision made in
      // a Telegram thread still applies while coding. Contact chatter never is.
      if (ownerFacing && m.role === 'assistant') {
        this.captureSessionDecisions(raw, session.id, sessionNodeId, m.id, session.workspace)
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

    // Returns the resolved fact node id (or undefined when the signal was
    // skipped), so a single-valued slot can record WHICH node superseded the old
    // one instead of just deleting the old value and losing the trail.
    const link = (sig: PreferenceSignal): string | undefined => {
      // Never persist a "preference" that actually contains a secret. The
      // preference/style detectors match on free text, so a line like "always
      // use api key sk-…" would otherwise store the credential verbatim in the
      // durable, owner-private knowledge graph. Skip such signals entirely —
      // deliberate secret storage goes through the explicit `remember` tool.
      if (looksSecret(sig.quote) || looksSecret(sig.label)) {
        log.debug('skipping preference signal that looks like a secret')
        return undefined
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
      return factId
    }

    for (const sig of prefs) link(sig)

    // Communication style is a SINGLE-VALUED slot ("concise" vs "detailed" …):
    // a new statement supersedes the prior one (temporal invalidation) so the
    // JARVIS voice always reflects how the user CURRENTLY wants to be spoken to.
    for (const sig of styles) {
      // Resolve the NEW value first so the superseded node can point AT its
      // replacement (`superseded_by`), turning a bare disappearance into a
      // traceable "this became that". Safe to reorder: the prior-value lookup
      // only matches values OTHER than this one, so the node just created can
      // never be found and invalidated by its own supersession pass.
      const successorId = link(sig)
      if (successorId && sig.style) this.supersedeContradicted('fact', { style: sig.style }, successorId)
    }
  }

  /**
   * Capture the agent's own DECISION statements in an owner-workspace session
   * as `decision` nodes hanging off the session node (`DECIDED_IN` edge), so
   * later recall can answer "what did we decide about X". Assistant-role only,
   * owner workspaces only (assistant/code/telegram — the caller gates this).
   * Secrets are skipped; restating the same decision reinforces ONE node via a
   * stable natural key instead of forking duplicates.
   */
  private captureSessionDecisions(
    text: string,
    sessionId: string,
    sessionNodeId: string,
    messageId: number,
    workspace: WorkspaceId
  ): void {
    const decisions = detectDecisions(text)
    if (decisions.length === 0) return
    for (const sig of decisions) {
      if (looksSecret(sig.quote) || looksSecret(sig.label)) {
        log.debug('skipping decision signal that looks like a secret')
        continue
      }
      const decisionKey = `dec:${normName(sig.label)}`
      const decisionId = this.resolveNode(
        {
          type: 'decision',
          name: truncate(sig.label, 80),
          summary: truncate(sig.quote, 160),
          scope: 'global',
          ownerPrivate: true,
          confidence: 0.6,
          props: { decisionKey, fromSession: sessionId },
          naturalKey: { field: 'decisionKey', value: decisionKey }
        },
        { sourceKind: 'message', sourceRef: String(messageId), sessionId, workspace, quote: truncate(sig.quote, 200) }
      )
      this.resolveEdge(
        { sourceId: sessionNodeId, targetId: decisionId, rel: 'DECIDED_IN', scope: workspace, ownerPrivate: true, confidence: 0.6 },
        { sourceKind: 'message', sourceRef: String(messageId), sessionId, workspace }
      )
    }
  }

  /**
   * Invalidate every LIVE node that holds a value contradicting `props` in any
   * mutually-exclusive slot, pointing each at `successorId`.
   *
   * Exclusivity is declared as DATA in {@link SINGLE_VALUED_SLOTS} rather than
   * hand-written here, which is what makes it extensible: this used to be a loop
   * over `STYLE_VALUES` inlined in the style branch, so communication style was
   * the only contradiction the graph could resolve. Every other exclusive fact
   * was stored as if compatible with its own opposite, and both stayed live and
   * equally confident.
   */
  private supersedeContradicted(type: string, props: Record<string, unknown>, successorId: string): void {
    for (const slot of slotsFor(type, props)) {
      for (const other of contradictedValues(slot, props)) {
        const prior = this.store.findByProp(type, slot.prop, other)
        // Never let a node supersede itself — that would invalidate the value we
        // just asserted and bump its own conflict count.
        if (prior && prior.id !== successorId) this.store.invalidateNode(prior.id, successorId)
      }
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
      // `ownerPrivate` is forwarded so the store can RATCHET privacy upward.
      // The natural-key branch above deliberately matches across the privacy
      // boundary (same jid/path/url IS the same entity, so it must merge rather
      // than fork) — unlike the name-collision branch, which refuses. That made
      // the reinforce path the one place privacy could be silently lost: a
      // WhatsApp contact first mirrored with no profile detail is created
      // PUBLIC, and when a later pass re-mirrors it WITH private detail the jid
      // match short-circuits here, so the private draft never reached an
      // INSERT and the node stayed readable from external surfaces. The store
      // applies MAX(owner_private, …), so private drafts escalate and public
      // ones can never downgrade an already-private node.
      // A DIRECT OBSERVATION re-confirms the fact, so it advances `verified_at`
      // and adds a unit of corroboration. Anything softer (a passing mention in
      // chat, a re-mirror of an unchanged entity) does not: if every background
      // pass counted as verification, nothing would ever read as stale and the
      // freshness signal would be worthless. `sourceTierOf` decides — tier 0 is
      // "the agent actually saw it" (a real tool call / project path).
      const observed = source ? sourceTierOf(source.sourceKind).tier === 0 : false
      this.store.reinforceNode(match.id, {
        confidence: draft.confidence,
        summary: draft.summary,
        props: draft.props,
        ownerPrivate: draft.ownerPrivate,
        ...(observed ? { evidence: 1, verified: true } : {})
      })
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
      // Same rule as nodes: only a direct observation re-verifies a relation.
      const observed = source ? sourceTierOf(source.sourceKind).tier === 0 : false
      this.store.reinforceEdge(existing.id, observed ? { evidence: 1, verified: true } : undefined)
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
export function looksSecret(text: string): boolean {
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

/** A precompiled word-boundary matcher for a known person node. */
interface PersonMatcher {
  id: string
  ownerPrivate: boolean
  re: RegExp
}

/** Cap the number of person matchers so the linker stays bounded even with a
 *  huge contact list. */
const MAX_PERSON_MATCHERS = 300
const MAX_PERSON_REGEX_CACHE = 512
const personRegexCache = new Map<string, RegExp>()

function getPersonRegex(name: string): RegExp {
  const key = name.toLowerCase()
  const cached = personRegexCache.get(key)
  if (cached) return cached
  const re = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i')
  if (personRegexCache.size >= MAX_PERSON_REGEX_CACHE) {
    const oldest = personRegexCache.keys().next().value
    if (oldest !== undefined) personRegexCache.delete(oldest)
  }
  personRegexCache.set(key, re)
  return re
}

function buildPersonMatchers(
  persons: readonly { id: string; name: string; ownerPrivate: boolean }[]
): PersonMatcher[] {
  const out: PersonMatcher[] = []
  for (const p of persons) {
    if (p.name.length < MIN_NAME_LEN) continue
    out.push({ id: p.id, ownerPrivate: p.ownerPrivate, re: getPersonRegex(p.name) })
    if (out.length >= MAX_PERSON_MATCHERS) break
  }
  return out
}

/** Compact display for a URL node (host + short path). */
function shortUrl(url: string): string {
  try {
    const u = new URL(url)
    const path = u.pathname === '/' ? '' : u.pathname
    return `${u.host}${path}`.slice(0, 80)
  } catch (err) {
    void err
    return url.slice(0, 80)
  }
}
