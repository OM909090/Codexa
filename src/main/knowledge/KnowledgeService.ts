import { createLogger } from '@shared/logger'
import { report } from '../core/ErrorReporter'
import type { AgentEvent, WorkspaceId } from '@shared/types'
import type { KgFilter, KgGraph, KgNode, KgNodeDetail, KgStats } from '@shared/ipc'
import type {
  IEmbeddingService,
  IEventBus,
  IIdentityService,
  IKnowledgeService,
  KnowledgePersistence
} from '../contracts'
import { KnowledgeExtractor } from './KnowledgeExtractor'
import { tokenService } from '../provider/TokenService'
import { cosine } from '../memory/embedding/vectorMath'

const log = createLogger('kg:service')

/** Debounce window after the last `done` before an idle extraction runs. */
const IDLE_DEBOUNCE_MS = 5_000
/** Node types worth pinning into the agent's system prompt (structural/noisy
 *  types like session/tool/file/url are excluded from the block, kept for UI). */
const CONTEXT_TYPES = new Set(['person', 'project', 'decision', 'fact', 'topic', 'organization', 'event'])
/** Token budget for the injected knowledge block (via the shared TokenService). */
const CONTEXT_TOKEN_BUDGET = 800
/** Weight of the LOCAL semantic-similarity term (cosine ∈ [-1,1]) blended into
 *  the otherwise-lexical context ranking. Sized so a strong match (~0.7) adds
 *  roughly one-and-a-half lexical token hits — meaningful without letting
 *  embeddings alone dominate salience/recency. Only applied when a query vector
 *  + cached node vector are both present. */
const EMBED_SCORE_WEIGHT = 12

/** Resolves the active session id for a workspace (backed by SessionService). */
type SessionLookup = (workspace: WorkspaceId) => string | undefined

/**
 * The knowledge domain's public service. It:
 *  • subscribes to the shared `agent:event` bus — capturing File/URL/Tool nodes
 *    the instant a `tool_call` fires, and scheduling a debounced, single-flight
 *    extraction pass on `done` (never in the ReAct loop);
 *  • runs a bounded catch-up backfill on boot ({@link reindexIfBehind});
 *  • serves the Knowledge page (graph / node / search / reindex); and
 *  • assembles the token-budgeted {@link contextFor} block the Orchestrator pins
 *    into the system prompt right after the identity block.
 *
 * Degrades to a safe no-op when there is no database (store === null), exactly
 * like SessionService.
 */
export class KnowledgeService implements IKnowledgeService {
  private readonly extractor: KnowledgeExtractor | null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private rerun = false
  private unsub: (() => void) | null = null

  constructor(
    private readonly store: KnowledgePersistence | null,
    private readonly bus: IEventBus,
    identity: IIdentityService,
    getProjectRoot: () => string,
    private readonly sessionLookup: SessionLookup,
    /** Optional LOCAL semantic-recall service. Absent/inert ⇒ pure lexical. */
    private readonly embeddings?: IEmbeddingService | null
  ) {
    this.extractor = store ? new KnowledgeExtractor({ store, identity, getProjectRoot }) : null
    if (!store) {
      log.warn('no database; knowledge graph disabled (empty graph)')
      return
    }
    this.unsub = this.bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent))
    // NOTE: finished tasks are NOT mirrored into the graph as task/error/outcome
    // nodes anymore. That was a second copy of data EpisodeService already owns
    // (its episodes table drives the "past experience" prompt block), and those
    // node types were never surfaced in contextFor — pure duplication + churn.
    // Experience recall now lives solely in EpisodeService; the graph keeps the
    // semantic entities (people/projects/facts/topics/…) it is actually good at.
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.unsub?.()
    this.unsub = null
  }

  // ── bus-driven triggers (off the critical path) ─────────────────────────────
  private onAgentEvent(ev: AgentEvent): void {
    if (!this.extractor) return
    if (ev.type === 'tool_call') {
      // Immediate, cheap, synchronous structured capture.
      try {
        const sessionId = this.sessionLookup(ev.workspace)
        const changed = this.extractor.captureToolCall({
          name: ev.name,
          input: ev.input,
          workspace: ev.workspace,
          sessionId
        })
        if (changed) this.scheduleChanged()
      } catch (err) {
        // Runs on EVERY tool call, so a toast here would be unusable. Reported
        // without notification: it lands in the log, the metrics counters and the
        // diagnostics drawer, where a persistent failure reads as
        // 'knowledge.capture_failed x214' instead of nothing at all.
        report({
          code: 'knowledge.capture_failed',
          source: 'knowledge',
          severity: 'warning',
          userMessage: 'A tool call could not be recorded in the knowledge graph.',
          error: err,
          recoverable: true,
          notify: false
        })
      }
    } else if (ev.type === 'done') {
      // Debounced, single-flight idle extraction for the just-finished work.
      this.scheduleExtraction()
    }
  }

  private scheduleExtraction(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      void this.runPass()
    }, IDLE_DEBOUNCE_MS)
  }

  /** Debounced `knowledge:changed` so a burst of tool calls emits once. */
  private changedTimer: ReturnType<typeof setTimeout> | null = null
  private scheduleChanged(): void {
    if (this.changedTimer) return
    this.changedTimer = setTimeout(() => {
      this.changedTimer = null
      this.bus.emit('knowledge:changed')
    }, 1_000)
  }

  /** Single-flight extraction pass; coalesces overlapping requests. */
  private async runPass(): Promise<void> {
    if (!this.extractor) return
    if (this.running) {
      this.rerun = true
      return
    }
    this.running = true
    try {
      const changed = await Promise.resolve().then(() => this.extractor!.backfill())
      if (changed) this.bus.emit('knowledge:changed')
    } catch (err) {
      report({
        code: 'knowledge.extraction_failed',
        source: 'knowledge',
        severity: 'warning',
        userMessage: 'A knowledge-graph extraction pass failed — recall may be incomplete.',
        error: err,
        recoverable: true,
        notify: false
      })
    } finally {
      this.running = false
      if (this.rerun) {
        this.rerun = false
        this.scheduleExtraction()
      }
    }
  }

  // ── lifecycle backfill ──────────────────────────────────────────────────────
  async reindexIfBehind(): Promise<void> {
    if (!this.extractor) return
    await this.runPass()
  }

  // ── IKnowledgeService (UI + agent) ──────────────────────────────────────────
  graph(filter: KgFilter): { graph: KgGraph; stats: KgStats } {
    if (!this.store) return { graph: { nodes: [], edges: [] }, stats: { nodes: 0, edges: 0, byType: {} } }
    return { graph: this.store.graph(filter), stats: this.store.stats() }
  }

  node(id: string): KgNodeDetail | null {
    if (!this.store) return null
    const node = this.store.getNode(id)
    if (!node) return null
    return {
      node,
      edges: this.store.edgesForNode(id),
      sources: this.store.sources(id),
      neighbors: this.store.neighborNodes(id)
    }
  }

  search(query: string, filter?: KgFilter): KgNode[] {
    if (!this.store) return []
    return this.store.search(query, filter ?? {})
  }

  async reindex(): Promise<KgStats> {
    if (!this.store || !this.extractor) return { nodes: 0, edges: 0, byType: {} }
    await this.runPass()
    return this.store.stats()
  }

  contextFor(scope: string, workspace: WorkspaceId, query: string, queryVector?: Float32Array): string {
    if (!this.store) return ''
    // Owner surfaces (assistant/code/telegram — all the owner) may see owner-
    // private knowledge; the external whatsapp surface (a different person)
    // must never — enforced in SQL (§8).
    const allowPrivate = workspace === 'assistant' || workspace === 'code' || workspace === 'telegram'
    // `allowPrivate` gates nodes explicitly MARKED private, but the 'global'
    // scope is the cross-workspace store of what was learned from the owner's own
    // usage — interests, projects, tooling — and most of it is not marked private
    // because on an owner surface it does not need to be. Including it for the
    // external whatsapp surface put the owner's profile into a CONTACT's system
    // prompt ("Your interests: Python, Docker…"). An external conversation sees
    // only its own workspace + thread scope; the privacy boundary is the scope
    // set, not just the private flag.
    const scopes = allowPrivate ? uniq(['global', workspace, scope]) : uniq([workspace, scope])
    // Filter to context-worthy types IN SQL so the limited window isn't
    // dominated by high-churn structural nodes (file/tool/session) that render()
    // would only discard — the reason the block used to come back near-empty on
    // an active install.
    const candidates = this.store.retrieve(scopes, allowPrivate, 48, [...CONTEXT_TYPES])
    if (candidates.length === 0) return ''

    const eligible = candidates.filter((n) => CONTEXT_TYPES.has(n.type) && !isSensitive(n) && !dupedByIdentity(n))
    if (eligible.length === 0) return ''

    // OPTIONAL local semantic layer: when the caller supplied a query vector
    // (semantic recall on + local model loaded), read the cached node vectors
    // SYNCHRONOUSLY and blend a cosine boost into the lexical score below. Absent
    // ⇒ vecByKey stays null and ranking is exactly the prior lexical behavior.
    const useEmbeddings = !!queryVector && !!this.embeddings?.enabled()
    const vecByKey = useEmbeddings ? this.embeddings!.getVectors(eligible.map((n) => `kg:${n.id}`)) : null

    // Rank: query relevance (lexical) dominates, then salience + recency, plus
    // the optional semantic term.
    const tokens = (query || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/i)
      .filter((t) => t.length >= 3)
    const now = Date.now()
    const scored = eligible
      .map((n) => {
        const hay = `${n.name} ${n.summary ?? ''}`.toLowerCase()
        const lexical = tokens.reduce((acc, t) => (hay.includes(t) ? acc + 6 : acc), 0)
        const recency = Math.max(0, 3 - (now - n.updatedAt) / (1000 * 60 * 60 * 24 * 14)) // ~2wk decay
        // Learned user preferences/strategies/interests describe HOW the user
        // wants to work — always worth pinning so the agent adapts to them.
        const userPattern = n.props?.userPattern === true || n.props?.interest === true ? 5 : 0
        let semantic = 0
        if (vecByKey && queryVector) {
          const vec = vecByKey.get(`kg:${n.id}`)
          if (vec) semantic = Math.max(0, cosine(queryVector, vec)) * EMBED_SCORE_WEIGHT
        }
        return { n, score: lexical + n.mentionCount + n.confidence * 2 + recency + userPattern + semantic }
      })
      .sort((a, b) => b.score - a.score)

    if (scored.length === 0) return ''

    // Fill/refresh the LOCAL vector cache for these candidates in the background
    // (bounded + skips unchanged text) so the semantic boost improves over the
    // next turns. Fire-and-forget — never blocks this synchronous path.
    if (useEmbeddings) {
      const missing = eligible
        .filter((n) => !vecByKey?.has(`kg:${n.id}`))
        .map((n) => ({ key: `kg:${n.id}`, scope: n.scope, text: `${n.name} ${n.summary ?? ''}`.trim() }))
      if (missing.length > 0) void this.embeddings!.cacheVectors(missing)
    }

    // Take the top seeds, then a light 1-hop expansion so relations (not just
    // isolated facts) come through — bounded + privacy-filtered.
    const chosen = new Map<string, KgNode>()
    for (const { n } of scored.slice(0, 14)) chosen.set(n.id, n)
    for (const { n } of scored.slice(0, 5)) {
      const hood = this.store.neighborhood(n.id, 1, allowPrivate)
      for (const nb of hood.nodes) {
        if (chosen.size >= 24) break
        if (!CONTEXT_TYPES.has(nb.type)) continue
        if (isSensitive(nb) || dupedByIdentity(nb)) continue
        if (!chosen.has(nb.id)) chosen.set(nb.id, nb)
      }
    }

    return this.render([...chosen.values()])
  }

  /** Deterministic, budget-capped markdown grouped by type. */
  private render(nodes: KgNode[]): string {
    // Split learned user preferences/strategies out of generic facts so the
    // agent clearly sees HOW THE USER LIKES TO WORK and can adapt (JARVIS-like).
    const isUserPattern = (n: KgNode): boolean => n.type === 'fact' && n.props?.userPattern === true
    const isInterest = (n: KgNode): boolean => n.type === 'topic' && n.props?.interest === true

    const groups: Array<{ label: string; match: (n: KgNode) => boolean }> = [
      { label: 'How you like to work (preferences)', match: isUserPattern },
      { label: 'Your interests', match: isInterest },
      { label: 'People', match: (n) => n.type === 'person' },
      { label: 'Projects', match: (n) => n.type === 'project' },
      { label: 'Organizations', match: (n) => n.type === 'organization' },
      { label: 'Recent decisions', match: (n) => n.type === 'decision' },
      { label: 'Facts you know', match: (n) => n.type === 'fact' && !isUserPattern(n) },
      { label: 'Topics', match: (n) => n.type === 'topic' && !isInterest(n) },
      { label: 'Events', match: (n) => n.type === 'event' }
    ]
    const header = '## Knowledge graph (what you know across sessions)'
    const lines: string[] = [header]
    let used = tokenService.countText(header)

    for (const g of groups) {
      const items = nodes
        .filter((n) => g.match(n))
        .sort((a, b) => b.mentionCount - a.mentionCount)
      if (items.length === 0) continue
      const rendered: string[] = []
      for (const n of items) {
        const entry = n.summary && n.summary.length <= 90 ? `${n.name} (${n.summary})` : n.name
        rendered.push(entry)
      }
      const line = `${g.label}: ${rendered.join('; ')}.`
      const cost = tokenService.countText(line)
      if (used + cost > CONTEXT_TOKEN_BUDGET) {
        // Truncate this group to fit the remaining token budget, then stop.
        const remaining = CONTEXT_TOKEN_BUDGET - used - tokenService.countText(`${g.label}: .`)
        if (remaining > 8) lines.push(`${g.label}: ${truncateList(rendered, remaining)}.`)
        break
      }
      lines.push(line)
      used += cost
    }

    return lines.length > 1 ? lines.join('\n') : ''
  }
}

function uniq(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))]
}

/** Owner-private, secret-flagged nodes never enter the prompt block. */
function isSensitive(n: KgNode): boolean {
  return n.props?.sensitive === true
}

/**
 * Nodes already injected by IdentityService (the owner person node and the
 * durable-memory mirror facts). Excluding them here removes the biggest
 * knowledge/identity overlap — the same owner + "things to remember" were being
 * pinned by both blocks every turn.
 */
function dupedByIdentity(n: KgNode): boolean {
  return n.props?.owner === true || n.props?.memoryId !== undefined
}

/** Greedily join list items while staying within a TOKEN budget. */
function truncateList(items: string[], tokenBudget: number): string {
  const out: string[] = []
  let used = 0
  for (const it of items) {
    const cost = tokenService.countText(`${it}; `)
    if (used + cost > tokenBudget) break
    out.push(it)
    used += cost
  }
  return out.join('; ')
}
