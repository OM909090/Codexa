import type { Episode, KgNode } from '@shared/ipc'
import { isOwnerWorkspace, type WorkspaceId } from '@shared/types'
import type {
  IEpisodeService,
  IKnowledgeGateway,
  IKnowledgeService,
  IProfileService,
  IRecipeService,
  RecallItem,
  RecallOptions,
  RecallResult,
  RecallStore
} from '../contracts'
import { createLogger } from '@shared/logger'
import { evidenceParts } from './evidence'
import { lexicalScore, rankFused, type FusableItem, type FusionWeights } from './fuse'
import { sqlScopesFor } from './scopeResolver'

const log = createLogger('knowledge:gateway')

/**
 * THE KNOWLEDGE GATEWAY — one door over four memory tiers.
 *
 * ── What was wrong ───────────────────────────────────────────────────────────
 * Codexa had four persistent memory stores and only ONE of them was searchable:
 *
 *   • knowledge graph  → `search_knowledge` (agent can PULL)
 *   • episodic memory  → `experienceFor()`  (PUSH-only: injected or invisible)
 *   • procedural recipes → `contextFor()`   (PUSH-only)
 *   • long-term profile → `contextFor()`    (PUSH-only)
 *
 * The three push-only tiers rendered themselves into the system prompt and were
 * otherwise unreachable. If a recipe or a past failure did not survive that
 * turn's token budget, it may as well not have existed — the agent had no way to
 * ask for it. Worse, each store ranked its own rows on its own private scale
 * (use-count here, lexical hits there, recency elsewhere), so even if the agent
 * could have read all four it had no basis for deciding which answer to believe.
 *
 * ── What this does ───────────────────────────────────────────────────────────
 * `recall()` fans out to every store, converts each hit into a common candidate
 * shape, and scores them all with the SHARED fused scorer (`fuse.ts`). Because
 * every signal there is normalized to [0,1] before weighting, a recipe, an
 * episode, a profile entry and a graph node land on ONE comparable scale — which
 * is the whole reason cross-store ranking and dedup are possible.
 *
 * ── Boundaries ───────────────────────────────────────────────────────────────
 * The gateway is NOT a new trust boundary and deliberately does not implement
 * one. Scope and privacy enforcement stays exactly where it already lived — in
 * each store's own query path:
 *
 *   • knowledge → `searchSemantic({ workspace, scope, allowPrivate })` applies
 *     the scope gate in SQL, unchanged.
 *   • experience → episodes are read PER WORKSPACE; an external surface is
 *     additionally narrowed to its own conversation scope, mirroring the graph's
 *     external rule (own workspace + own thread, never a sibling contact).
 *   • recipe / profile → owner-only stores (both persist under `scope: 'global'`
 *     and their `contextFor` already refuses non-owner surfaces), so the gateway
 *     refuses them for an external surface rather than filtering afterwards.
 *
 * An unresolvable workspace fails CLOSED (treated as external), matching
 * `KnowledgeTools.allowsPrivate`.
 *
 * ── Known limitation (documented on purpose) ──────────────────────────────────
 * Relevance drives the ranking. The knowledge leg reads per-candidate relevance
 * from `searchSemanticScored` (the greater of lexical overlap and cosine), which
 * becomes the dominant `semantic` term; the other three legs fetch by
 * frequency/recency and never saw the query, so a candidate from them earns a
 * slot ONLY if it is lexically relevant. Before this, no cosine was available, so
 * the semantic term was zeroed and cross-store ordering fell back to
 * lexical+frequency — which is why "what do you remember about X" returned the
 * most-USED commands and structural nodes (cd ×349, run_command ×944) instead of
 * anything about X. Frequency is now a minor tiebreak among relevant items, not a
 * substitute for relevance.
 */

/** Per-store candidate pool, before fusion trims it to `limit`. */
const CANDIDATES_PER_STORE = 24
const DEFAULT_LIMIT = 8
const MAX_LIMIT = 20

/**
 * Relevance-primary weights for cross-store ranking.
 *
 * `semantic` here is fed the per-candidate query-relevance (from
 * `searchSemanticScored` for graph nodes, lexical overlap for the other tiers),
 * so together with `lexical` the QUERY controls ~0.64 of the score. `salience`
 * (frequency) is deliberately tiny — a frequently-used item is a weak positive,
 * never enough to outrank a genuinely relevant one. This is the correction for
 * recall surfacing "most-used" instead of "most-relevant"; the old weights zeroed
 * semantic (no cosine was available) and let frequency/confidence dominate.
 */
const GATEWAY_WEIGHTS: FusionWeights = {
  lexical: 0.18,
  semantic: 0.46,
  graph: 0,
  confidence: 0.12,
  recency: 0.08,
  salience: 0.06,
  pattern: 0.1
}

/**
 * A task record's usefulness halves in about six weeks — far faster than the
 * `event: 365` node half-life it would otherwise inherit, which would rank a
 * three-month-old run as though it were fresh.
 */
const EPISODE_HALF_LIFE_DAYS = 45

/**
 * Confidence for DIRECTLY-OBSERVED memory (a task the runtime executed, a recipe
 * the owner wrote, a command the runtime watched run). These are tier-0 facts
 * about our own history: the RECORD is trustworthy even when what it records is a
 * failure. An episode's outcome is reported as evidence, not discounted as
 * confidence — conflating the two would make the agent doubt that a failure ever
 * happened, which is precisely the memory worth keeping.
 */
const OBSERVED_CONFIDENCE = 0.9

/** Recipe/profile entries describe how the owner works — the graph's own
 *  `userPattern` half-life (180d) and pattern signal apply. */
const OWNER_PATTERN_PROPS = { userPattern: true } as const

interface Candidate extends FusableItem {
  store: RecallStore
  ref: string
  kind?: string
  evidence: string
  followable: boolean
  /** Query-relevance in [0,1] (fed to the ranker as the semantic term). Set by
   *  the knowledge leg from `searchSemanticScored`, and for the other legs from
   *  lexical overlap in `recall`. Undefined = no relevance signal (a legacy
   *  knowledge double without the scored method) → ranked without a semantic term. */
  relevance?: number
}

/** Plain-language label for an episode outcome (the raw tokens are internal). */
function outcomeLabel(outcome: Episode['outcome']): string {
  switch (outcome) {
    case 'end_turn':
      return 'completed'
    case 'error':
      return 'FAILED'
    case 'max_steps':
      return 'hit step limit'
    case 'cancelled':
      return 'cancelled'
    default:
      return String(outcome)
  }
}

/**
 * Dedup key: the item's name reduced to bare alphanumerics. The same fact
 * routinely exists in two tiers — an episode "set up kokoro voice" and a graph
 * node `kokoro voice` — and returning both spends the agent's attention twice on
 * one piece of information.
 */
function signature(name: string): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** `(a · b · c)`, or '' when there is nothing worth annotating. */
function wrap(parts: string[]): string {
  return parts.length > 0 ? `(${parts.join(' · ')})` : ''
}

/**
 * Translate a gateway scope into the SQL scope the KG service expects
 * (`whatsapp#<jid>`). A scope already in SQL form passes through unchanged;
 * a LOGICAL scope (`KG_WHATSAPP_PERSON/<jid>`, as MemoryTools.resolveScope
 * produces) is mapped via {@link sqlScopesFor}. An unmappable value passes
 * through untouched — it matches nothing, which fails CLOSED rather than
 * silently rewriting the query to a scope the caller never asked for.
 */
function toKgScope(scope: string): string {
  if (scope.startsWith('whatsapp#')) return scope
  const mapped = sqlScopesFor(scope)
  return mapped.scopes[0] ?? scope
}

export class KnowledgeGateway implements IKnowledgeGateway {
  constructor(
    private readonly knowledge: IKnowledgeService | null,
    private readonly episodes: IEpisodeService | null,
    private readonly recipes: IRecipeService | null,
    private readonly profile: IProfileService | null
  ) {}

  async recall(query: string, opts: RecallOptions = {}): Promise<RecallResult> {
    const q = (query ?? '').trim()
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(opts.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT))
    if (!q) return { query: q, items: [], emptyStores: [], unavailableStores: [] }

    const workspace = opts.workspace
    // Unresolvable workspace ⇒ external. Same fail-closed rule as the KG tools.
    const owner = isOwnerWorkspace(String(workspace ?? ''))
    const wanted = new Set<RecallStore>(opts.stores ?? ['knowledge', 'experience', 'recipe', 'profile'])

    const candidates: Candidate[] = []
    const empty: RecallStore[] = []
    const unavailable: RecallStore[] = []

    // Each leg is independently guarded: one store being unwired or throwing must
    // never take down recall from the others (partial memory beats no memory).
    const legs: Array<[RecallStore, () => Promise<Candidate[]> | Candidate[], boolean]> = [
      ['knowledge', () => this.knowledgeLeg(q, owner, opts), this.knowledge !== null],
      ['experience', () => this.experienceLeg(owner, workspace, opts.scope), this.episodes !== null],
      // Owner-only stores: reported UNAVAILABLE (not empty) for an external
      // surface, because "not readable by you" is not "nothing there".
      ['recipe', () => this.recipeLeg(), this.recipes !== null && owner],
      ['profile', () => this.profileLeg(), this.profile !== null && owner]
    ]

    for (const [store, run, available] of legs) {
      if (!wanted.has(store)) continue
      if (!available) {
        unavailable.push(store)
        continue
      }
      try {
        const got = await run()
        if (got.length === 0) empty.push(store)
        else candidates.push(...got)
      } catch (err) {
        // A store that errored was NOT successfully consulted — say so loudly
        // AND report it as unavailable, so a persistently broken tier shows up in
        // the logs instead of silently degrading recall forever.
        log.warn(`recall leg failed: ${store}`, err)
        unavailable.push(store)
      }
    }

    // Attach query-relevance to the legs that fetched WITHOUT consulting the
    // query (experience/recipe/profile select by recency/frequency). Knowledge
    // candidates already carry theirs from `searchSemanticScored`.
    for (const c of candidates) {
      if (c.store !== 'knowledge') c.relevance = lexicalScore(c.name, c.summary, q)
    }
    // RELEVANCE GATE. A non-knowledge candidate with zero lexical overlap is
    // frequency noise, not a match — the `cd ×349` / `npm run deploy ×9` rows that
    // used to dominate recall. Drop them so "most-used" can never masquerade as
    // "most-relevant". Knowledge hits already cleared the service's own relevance
    // floor (lexical OR cosine ≥ threshold), so they are kept and ranked on their
    // carried relevance; frequency only breaks ties among genuinely relevant items.
    const gated = candidates.filter((c) => c.store === 'knowledge' || (c.relevance ?? 0) > 0)
    const ranked = rankFused(gated, q, (c) => c.relevance, { weights: GATEWAY_WEIGHTS })
    const items = dedup(ranked).slice(0, limit)
    // A store whose candidates all lost to better matches is not "empty" — it was
    // consulted and outranked. Only report stores that genuinely returned nothing.
    return { query: q, items, emptyStores: empty, unavailableStores: unavailable }
  }

  private async knowledgeLeg(query: string, owner: boolean, opts: RecallOptions): Promise<Candidate[]> {
    const svc = this.knowledge
    if (!svc) return []
    const scope = (opts.scope ?? '').trim()
    // The scope arriving here is the LOGICAL scope MemoryTools.resolveScope
    // produced (`KG_WHATSAPP_PERSON/<jid>`), but the KG service keys nodes by
    // the SQL scope (`whatsapp#<jid>`) — a logical scope matches NO node, so
    // per-contact graph recall silently returned nothing for WhatsApp. An
    // already-SQL scope passes through unchanged; owner callers are untouched
    // (their search is cross-workspace and ignores `scope`).
    const kgScope = !owner && scope ? toKgScope(scope) : scope
    const searchOpts = {
      limit: CANDIDATES_PER_STORE,
      allowPrivate: owner,
      ...(opts.workspace ? { workspace: opts.workspace } : {}),
      ...(kgScope ? { scope: kgScope } : {}),
      ...(opts.types && opts.types.length > 0 ? { types: opts.types } : {})
    }
    // Prefer the SCORED search so each node carries its query-relevance for the
    // cross-store rank. Fall back to node-only search (relevance stays undefined,
    // ranked exactly as before) for a store/double that predates the scored form.
    let hits: Array<{ node: KgNode; relevance?: number }>
    if (typeof svc.searchSemanticScored === 'function') {
      hits = await svc.searchSemanticScored(query, searchOpts)
    } else if (typeof svc.searchSemantic === 'function') {
      hits = (await svc.searchSemantic(query, searchOpts)).map((node) => ({ node }))
    } else {
      hits = svc
        .search(query, {
          includePrivate: owner,
          limit: CANDIDATES_PER_STORE,
          ...(opts.types && opts.types.length > 0 ? { types: opts.types } : {})
        })
        .map((node) => ({ node }))
    }
    return (
      hits
        // Defensive second pass, mirroring KnowledgeTools: the service already
        // gates these, and a double that doesn't must not become a leak.
        .filter(({ node: n }) => (owner || !n.ownerPrivate) && n.props?.sensitive !== true)
        .map(({ node: n, relevance }) => ({
          store: 'knowledge' as const,
          ref: n.id,
          name: n.name,
          summary: n.summary,
          confidence: n.confidence,
          verifiedAt: n.verifiedAt,
          updatedAt: n.updatedAt,
          type: n.type,
          kind: n.type,
          props: n.props,
          mentionCount: n.mentionCount,
          relevance,
          evidence: wrap([`id: ${n.id}`, ...evidenceParts(n)]),
          followable: true
        }))
    )
  }

  private experienceLeg(owner: boolean, workspace: WorkspaceId | undefined, scope?: string): Candidate[] {
    const svc = this.episodes
    if (!svc) return []
    // Owner surfaces recall across every workspace (matching the graph's owner
    // rule — "what have I done about X" spans surfaces). An external surface gets
    // its OWN workspace only, then its own conversation scope only, so one
    // contact can never read another contact's history.
    let eps: Episode[]
    if (owner) {
      eps = svc.recent(undefined, CANDIDATES_PER_STORE)
    } else if (workspace) {
      const thread = (scope ?? '').trim()
      eps = svc
        .recent(workspace, CANDIDATES_PER_STORE)
        .filter((ep) => (thread ? ep.scope === thread : ep.scope === workspace))
    } else {
      // No workspace and not owner ⇒ nothing may be read.
      eps = []
    }
    return eps.map((ep) => {
      // One object drives BOTH the ranking signals and the rendered evidence, so
      // "ranks as stale" and "reads as stale" cannot disagree.
      const facts = {
        type: 'event',
        props: { halfLifeDays: EPISODE_HALF_LIFE_DAYS },
        updatedAt: ep.endedAt || ep.createdAt,
        confidence: OBSERVED_CONFIDENCE,
        mentionCount: 1
      }
      return {
        store: 'experience' as const,
        ref: ep.id,
        name: ep.goal,
        summary: ep.summary,
        ...facts,
        evidence: wrap(['episode', outcomeLabel(ep.outcome), ...evidenceParts(facts)]),
        followable: false
      }
    })
  }

  private recipeLeg(): Candidate[] {
    const svc = this.recipes
    if (!svc) return []
    // Bounded read of the whole (small) recipe set, ranked by the fused scorer
    // rather than `list({ query })`'s whole-string substring filter — per-token
    // matching is what makes the score comparable to the other stores'.
    return svc.list({ limit: CANDIDATES_PER_STORE }).map((r) => ({
      store: 'recipe' as const,
      ref: r.name,
      name: r.name,
      summary: r.description || (r.tags.length > 0 ? r.tags.join(', ') : undefined),
      type: 'fact',
      props: OWNER_PATTERN_PROPS,
      confidence: OBSERVED_CONFIDENCE,
      mentionCount: r.useCount,
      // No timestamp on a RecipeSummary; omitting `updatedAt` makes `signalsFor`
      // treat it as current, which is right for a procedure the owner authored
      // (it is a stored instruction, not an observation that decays).
      evidence: wrap([`recipe · ${r.steps} steps`, ...(r.useCount > 0 ? [`used \u00d7${r.useCount}`] : [])]),
      followable: false
    }))
  }

  private profileLeg(): Candidate[] {
    const svc = this.profile
    if (!svc || typeof svc.entries !== 'function') return []
    const rows = [
      ...svc.entries('command', CANDIDATES_PER_STORE / 2),
      ...svc.entries('coding_style', CANDIDATES_PER_STORE / 2)
    ]
    return rows.map((e) => ({
      store: 'profile' as const,
      ref: e.text,
      name: e.text,
      kind: e.kind,
      summary: e.kind === 'command' ? 'frequently used command' : 'coding-style preference',
      type: 'fact',
      props: OWNER_PATTERN_PROPS,
      confidence: OBSERVED_CONFIDENCE,
      mentionCount: e.count,
      evidence: wrap([e.kind === 'command' ? 'command' : 'coding style', ...(e.count > 1 ? [`\u00d7${e.count}`] : [])]),
      followable: false
    }))
  }
}

/**
 * Collapse duplicates by {@link signature}, keeping the HIGHEST-scoring copy and
 * recording which other stores also held it. `alsoIn` is not decoration: an item
 * corroborated by two independent tiers is better evidence than one that appears
 * once, and the agent can see that directly.
 */
function dedup(ranked: Array<{ item: Candidate; score: number }>): RecallItem[] {
  const byKey = new Map<string, RecallItem>()
  const out: RecallItem[] = []
  for (const { item, score } of ranked) {
    const key = signature(item.name)
    const existing = key ? byKey.get(key) : undefined
    if (existing) {
      if (existing.store !== item.store) {
        const also = existing.alsoIn ?? []
        if (!also.includes(item.store)) existing.alsoIn = [...also, item.store]
      }
      continue
    }
    const entry: RecallItem = {
      store: item.store,
      ref: item.ref,
      name: item.name,
      ...(item.summary ? { summary: item.summary } : {}),
      ...(item.kind ? { kind: item.kind } : {}),
      score,
      evidence: item.evidence,
      followable: item.followable
    }
    if (key) byKey.set(key, entry)
    out.push(entry)
  }
  return out
}
