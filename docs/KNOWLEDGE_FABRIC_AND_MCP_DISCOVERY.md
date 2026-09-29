# Codexa — Knowledge Fabric & MCP Capability Discovery

**Status:** design spec, code-grounded. Audit performed 2026-09-05 against `main` @ `8963ecb7`.
**Scope:** evolve the existing memory/knowledge/embedding/context stack into one evidence-grounded retrieval fabric, and add a controlled MCP capability-discovery subsystem.

> **Companion:** [`CODEXA_ARCHITECTURE.md`](./CODEXA_ARCHITECTURE.md) is the file-level architecture map. This document only covers the knowledge + capability-discovery subsystems.

---

## 0. Executive summary

The audit changed the plan in two material ways.

**1. The provenance layer already exists.** The proposal assumed provenance and confidence had to be added. They are already in the schema: `kg_nodes` and `kg_edges` both carry `confidence REAL`, `scope`, `owner_private`, `valid_from`, `valid_to`, `invalidated_at`, `mention_count`; and `kg_node_sources` is a real provenance table recording `source_kind`, `source_ref`, `session_id`, `workspace`, and a verbatim `quote` across seven source kinds. Codexa is much closer to the target than the proposal assumed.

The actual defect is different, and more interesting: **the evidence fields are written but not trustworthy, and never reach the model.** Confidence only ever ratchets upward. Edge confidence is never updated after insert. `valid_to` is declared on both tables and never written by any code path. There is no `verified_at` at all, and `updated_at` cannot substitute because it refreshes even on a byte-identical re-mirror. Provenance can only be read for nodes, never edges, and the agent-facing renderer emits `[type] name — summary (id)` with **no confidence, no source, no date**. So the agent literally cannot answer "why do I believe this?" even though the database knows.

That reframes the work: this is not "add provenance", it is **"make the existing evidence trustworthy, then surface it"** — a smaller, lower-risk change than a new memory system, and it validates the instinct to evolve rather than bolt on.

**2. MCP capability discovery is mostly a wiring problem, not a build problem.** Runtime MCP registration already works end to end (`MarketplaceService.addMcpServer` → `connectRecord` → `McpService.connect`), both transports are supported, the launch-spec security gate is enforced at a single chokepoint, and the skills marketplace already implements a complete discover→install→register→use pipeline that is a near-exact structural template. What is genuinely missing is a registry client, an inspect-without-activating path, integrity verification, a risk score, a health gate, and an agent-facing tool. Notably, **no agent tool can add an MCP server today**, which means the approval path for MCP is currently unreachable.

One real bug surfaced during the audit and should be fixed regardless of whether the rest of this spec is built: see §3.6 (`studio` privacy inconsistency).

---

## 1. Target architecture

```
                          CODEXA AGENT
                               │
                    ┌──────────▼───────────┐
                    │   KNOWLEDGE GATEWAY  │  ← single retrieval door (new)
                    │  recall() · verify() │
                    └──────────┬───────────┘
        ┌──────────────┬───────┼────────┬──────────────┐
        ▼              ▼       ▼        ▼              ▼
   Semantic       Knowledge  Episodic  Profile     Procedural
   (vectors)        Graph     (T3)      (T2)      (recipes T4)
        └──────────────┴───────┼────────┴──────────────┘
                               ▼
                    NORMALIZED FUSED CANDIDATES
                 (score in [0,1] per signal, deduped)
                               ▼
                      EVIDENCE DECORATION
              confidence · sources · verified_at · conflicts
                               ▼
                     Context / Evidence block
                               ▼
                          LLM / AGENT
                               │
        ┌──────────────────────┼──────────────────────┐
        ▼                      ▼                      ▼
     Tools            MCP CAPABILITY DISCOVERY    Web/Search
                               │
                    DISCOVER → INSPECT → VERIFY
                    → RANK → APPROVE → INSTALL
                    → HEALTH → REGISTER → USE → OBSERVE
```

The gateway is deliberately a **thin façade over the existing services**, not a replacement. Each store keeps its own schema, writer, and lifecycle; the gateway owns only (a) fan-out, (b) score normalization, (c) dedup, and (d) evidence decoration.

### 1.1 The knowledge contract

Every fact the agent recalls must be able to answer seven questions. Current state:

| Question | Field | Today |
|---|---|---|
| WHAT do I know? | `name`, `summary`, `props` | ✅ exists |
| WHY do I know it? | `kg_node_sources.source_kind` + `quote` | ⚠️ stored, node-only read, never shown to model |
| WHERE did it come from? | `source_ref` (file path / message id / jid) | ⚠️ stored, never shown |
| WHEN was it last verified? | `verified_at` | ❌ **missing** |
| HOW confident am I? | `confidence` | ⚠️ exists but ratchet-only, never decays |
| IS it still valid? | `valid_to`, `invalidated_at` | ⚠️ `invalidated_at` used once; `valid_to` never written |
| WHAT contradicts it? | supersession link | ❌ **missing** |

---

## 2. Audit: evidence table

All rows verified by reading the code, not inferred.

### 2.1 What already exists (keep, do not rebuild)

| Capability | Where |
|---|---|
| Confidence column on nodes **and** edges | `kg_nodes.confidence`, `kg_edges.confidence` (`DatabaseService.ts` L465/L483) |
| Bitemporal columns | `valid_from`, `valid_to`, `invalidated_at` on both tables |
| Provenance table w/ verbatim quote | `kg_node_sources` (7 kinds: `tool_call`, `project`, `owner`, `memory`, `contact`, `session`, `message`) |
| Dedup / entity resolution | `KnowledgeExtractor.resolveNode` → natural key (`findByProp`) → `findByNormName` |
| Temporal supersession primitive | `KnowledgeRepository.invalidateNode()` — keeps history + sources, filters from reads |
| Multi-hop traversal | `neighborhood()` recursive CTE, depth ≤ 3, `LIMIT 120` |
| Hybrid lexical+semantic recall | `searchSemantic()`: FTS5 ∪ salience pool → local embed → fused rank → relevance floor |
| Local, offline embeddings | `bge-small-en-v1.5`, 384-dim, Python child, `text_hash` skip-unchanged |
| Incremental extraction | `kg_extract_state.last_message_id` per session |
| Scope isolation, fail-closed | `scopeClause()` returns `'0'` when a restriction is requested but unsatisfiable |
| One-directional owner widening | `OWNER_EXTERNAL_RECALL_PREFIXES = ['whatsapp#']` — owner reads contacts, never the reverse |
| Privacy ratchet | `owner_private = MAX(owner_private, @ownerPrivate)` — monotonic, cannot downgrade |
| Per-turn budget + honest omission | `volatileBudget` priority ladder + `omittedBlocks` told to the model |

That last group matters: the security model here is genuinely good, and the fabric must not regress it.

### 2.2 What is missing or broken

| # | Defect | Evidence | Impact |
|---|---|---|---|
| K1 | ~~Confidence never decreases or decays~~ **FIXED (Phase 2)** | `confidence = MAX(confidence, @confidence)` | A wrong high-confidence fact is permanent until manually invalidated |
| K2 | ~~Edge confidence never updated~~ **FIXED (Phase 2)** | `reinforceEdgeStmt` only does `weight = weight + 1.0` | Relationship trust is unmeasurable |
| K3 | ~~No `verified_at`~~ **FIXED (Phase 2)** | no such column | Cannot answer "is this still current?" — the core ask |
| K4 | ~~`updated_at` unusable as verification~~ **FIXED (Phase 2)** — `verified_at` now separate | refreshes unconditionally on re-mirror | Recency ranking is polluted by background passes |
| K5 | ~~`valid_to` never written~~ **FIXED (Phase 2)** | literal `NULL` in both inserts, no `UPDATE` anywhere | Bitemporal validity is scaffolding only |
| K6 | Edge provenance unreadable | `sourcesStmt` is `WHERE node_id = ?` | Edge sources written but no read path |
| K7 | ~~Evidence never reaches the model~~ **FIXED (Phase 1)** | was `renderNode()` = `[type] name — summary (id)` | Agent now sees confidence, staleness, corroboration and provenance |
| K8 | ~~Contradiction handling is one hardcoded case~~ **FIXED (Phase 4)** — `SINGLE_VALUED_SLOTS` registry + `conflict_count` now written | communication style only; sole `invalidateNode` caller | Conflicting facts silently coexist |
| K9 | ~~Props conflicts silently lost~~ **FIXED (Phase 4)** — bounded `props._superseded` trail | `{...prev, ...next}` last-writer-wins | No conflict record |
| K10 | ~~Two incompatible rankers in sequence~~ **FIXED (Phase 3)** | `rankKgNodes` (repo) then `rankNodes` (service) | Same query double-ranked on different scales |
| K11 | ~~`mentionCount` unbounded in score~~ **FIXED (Phase 3)** — log-normalized | `lexical + n.mentionCount + …` | A 200-mention node swamps lexical (≤48) and semantic (≤12) |
| K12 | ~~No cross-store fusion~~ **FIXED (Phase 3)** — `KnowledgeGateway.recall()` | each service called separately in `ContextAssembler` | Same fact injected twice (KG + digest); no shared normalization |
| K13 | ~~Only the KG is searchable by the agent~~ **FIXED (Phase 3)** — `recall` tool | `KnowledgeTools` = 2 tools | Episodes, profile, recipes, digest unreachable on demand |
| K14 | ~~Semantic is a re-ranker, not a retriever~~ **FIXED (Phase 3)** — vector-first branch | no ANN; cosine over a lexically-chosen pool | A purely semantic match outside the salience window is unreachable |
| K15 | ~~`embeddings.scope` never queried~~ **FIXED (Phase 3)** | `getMany` filters `model` + `key` only | Vector isolation depends on caller discipline |
| K16 | ~~`studio` privacy inconsistency~~ **FIXED (Phase 0)** | see §3.6 | Was a real bug; now one shared predicate |
| K17 | `last_wa_message_id` dead | read + written back unchanged | WhatsApp extraction never advances that cursor |

| # | MCP gap | Evidence |
|---|---|---|
| M1 | ~~No registry client~~ **FIXED (Phase 5)** — `mcpRegistryClient` + `mcp_registry` cache | `MCP_CATALOG` is a static hand-curated array |
| M2 | ~~`connect()` conflates inspect + activate~~ **FIXED (Phase 5)** — shared `openClient`, public `probe()` | registration loop runs inside `connect()` |
| M3 | ~~No integrity verification~~ **FIXED (Phase 6)** — pinned version + `toolSurfaceHash` + typosquat + status re-check | no checksum/signature/pinning; `npx -y <pkg>` = latest at spawn |
| M4 | ~~No risk/quality scoring~~ **FIXED (Phase 5)** — `mcpRisk.ts`, bands + hard blocks | GitHub stars only, and only for skills |
| M5 | ~~No health check / reconnect / backoff~~ **FIXED (Phase 6)** — `health()` + `auditInstalled()` breaker | `onGone` is reactive + terminal |
| M6 | ~~No persisted observability~~ **FIXED (Phase 6)** — health/provenance columns on `marketplace` | `callCount`/`lastCallAt` are in-memory rate counters, lost on restart |
| M7 | ~~No agent-facing MCP install tool~~ **FIXED (Phase 6)** — 3 owner-only tools, approval-gated | approval path for MCP is unreachable |
| M8 | ~~No auth headers for remote MCP~~ **FIXED (Phase 6)** — `sanitizeMcpHeaders` (CRLF-safe) | `new Http(mcpUrl)` only |
| M9 | ~~No per-tool allow/deny inside a server~~ **FIXED (Phase 6)** — `toolAllow`/`toolDeny` at the registration seam | registration is all-or-nothing |

---

## 3. Knowledge Fabric design

### 3.1 Schema migration (additive only)

Use the established `addColumnIfMissing()` primitive (precedent: `DatabaseService.ts` L644). No table rebuilds, no data loss, old rows read as sensible defaults.

```sql
-- kg_nodes / kg_edges: make evidence trustworthy
ALTER TABLE kg_nodes ADD COLUMN verified_at     INTEGER;  -- last time re-confirmed against a source
ALTER TABLE kg_nodes ADD COLUMN evidence_count  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE kg_nodes ADD COLUMN superseded_by   TEXT;     -- → kg_nodes.id (what replaced this)
ALTER TABLE kg_nodes ADD COLUMN conflict_count  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE kg_edges ADD COLUMN verified_at     INTEGER;
ALTER TABLE kg_edges ADD COLUMN evidence_count  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE kg_edges ADD COLUMN superseded_by   TEXT;

-- provenance: make source quality first-class
ALTER TABLE kg_node_sources ADD COLUMN source_tier INTEGER NOT NULL DEFAULT 2;  -- see §3.2
ALTER TABLE kg_node_sources ADD COLUMN verified_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_kg_nodes_verified ON kg_nodes (verified_at);
CREATE INDEX IF NOT EXISTS idx_kg_nodes_superseded ON kg_nodes (superseded_by)
  WHERE superseded_by IS NOT NULL;
```

Backfill on migration: `verified_at = updated_at`, `evidence_count = (SELECT COUNT(*) FROM kg_node_sources WHERE node_id = kg_nodes.id)`. Both are cheap one-time passes and strictly better than the current implicit assumption.

### 3.2 Source tiers (the basis of confidence)

Confidence must be **derived from evidence**, not a hardcoded literal. Tier the seven existing `source_kind` values by how directly they establish a fact:

| Tier | Weight | Source kinds | Rationale |
|---|---|---|---|
| 0 — Direct observation | 1.00 | `tool_call`, `project` | The agent saw it (a real file read, a real path) |
| 1 — Owner assertion | 0.95 | `owner`, `memory` | The owner stated it explicitly |
| 2 — Conversational inference | 0.60 | `message`, `session` | Inferred from dialogue; may be casual or hypothetical |
| 3 — Third-party assertion | 0.40 | `contact` | A contact said it; not owner-verified |

Confidence becomes a function of evidence rather than a stored literal:

```
confidence = clamp01(
    max_tier_weight
  * corroboration(evidence_count)     // 1 + 0.15·ln(n)   → diminishing returns
  * recency_factor(verified_at)       // see §3.3
  * (1 - 0.25 · conflict_ratio)       // unresolved contradictions reduce trust
)
```

`max_tier_weight` (not sum) is deliberate: ten casual mentions must not outrank one direct file read. Corroboration is logarithmic so a re-mirror loop cannot inflate trust.

### 3.3 Decay and re-verification

Replace the MAX ratchet with a policy that can move in both directions.

```
recency_factor(verified_at, kind):
    age_days = (now - verified_at) / 86400e3
    half_life = HALF_LIFE[kind]          // per fact class, below
    return 0.5 ** (age_days / half_life)
```

| Fact class | Half-life | Why |
|---|---|---|
| Config / endpoint / path (`file`, `url`, `tool`) | 14 days | Rots fast — this is exactly the "old configuration file" case |
| Project structure | 60 days | Moves with refactors |
| Preference / `userPattern` | 180 days | Stable but not permanent |
| Person / organization identity | 365 days | Rarely changes |
| Decision (historical record) | ∞ (no decay) | A past decision stays true as a *historical fact* |

Crucially, **decay lowers confidence, it does not delete**. A decayed fact still surfaces, but the agent is told it is stale so it can re-verify — which is precisely the reasoning the proposal asked for:

> "I know Codexa uses BrowserOS, but this came from an old config file. Let me verify before acting."

To make that actionable, add one write path the agent can call: `verify_knowledge(id, outcome)`. On `confirmed` it sets `verified_at = now` and appends a tier-0 source; on `refuted` it invalidates the node and links `superseded_by`. That closes the loop from *recall* → *check* → *update*, which today does not exist at all (the agent cannot write to the KG).

### 3.4 Contradiction handling

Generalize the single hardcoded case into a **single-valued slot registry**:

```ts
// A fact class where a NEW assertion supersedes the OLD one.
const SINGLE_VALUED_SLOTS: Record<string, (props) => string | null> = {
  'fact:style':      (p) => p.style ? 'communication_style' : null,   // existing case
  'fact:endpoint':   (p) => p.service ? `endpoint:${p.service}` : null,
  'fact:preference': (p) => p.prefKey ? `pref:${p.prefKey}` : null,
  'fact:version':    (p) => p.pkg ? `version:${p.pkg}` : null
}
```

On reinforce, if the incoming draft occupies an already-filled slot with a *different* value:
1. `superseded_by` on the old node → new node id.
2. `valid_to = now` on the old node (finally giving the column meaning).
3. `invalidated_at = now` (existing primitive, already filtered from reads).
4. `conflict_count++` on the new node — so a slot that flip-flops signals instability rather than false certainty.

For non-single-valued props, replace silent last-writer-wins with a recorded conflict: keep the newer value, increment `conflict_count`, and store the displaced value under `props._superseded[key]` so it remains auditable.

### 3.5 Unified retrieval — normalized fusion

Fix K10/K11 (two rankers, unbounded terms) by normalizing **every signal into [0,1]** before weighting. One scorer, used by both push (`contextFor`) and pull (`recall`), so the pinned block and the searchable index can never disagree.

```
score = w_lex  · lexical_norm        // BM25/FTS rank → [0,1], or token-hit ratio
      + w_sem  · max(0, cosine)      // already [0,1]
      + w_grph · graph_proximity     // 1/(1+hops) from a seed, or degree percentile
      + w_conf · confidence          // §3.2, already [0,1]
      + w_rec  · recency_norm        // exp decay → [0,1]
      + w_use  · salience_norm       // log(1+mention_count)/log(1+max) → [0,1]

defaults: w_lex .30  w_sem .25  w_grph .10  w_conf .15  w_rec .10  w_use .10
```

Two properties this buys, both absent today:
- **Comparable across stores.** A KG node, an episode, and a recipe produce scores on the same scale, so cross-store fusion and dedup become possible (fixes K12).
- **Bounded.** No single term can dominate; `log`-normalizing `mention_count` fixes K11 directly.

Keep the existing asymmetry — it is correct and deliberate: `recall` (pull) applies a relevance floor so an unrelated query honestly returns nothing; `contextFor` (push) applies none because it wants salient fillers.

For K14 (semantic can only re-rank), the fix is a **separate vector-first candidate branch** unioned into the pool, rather than an ANN index. With realistic local graph sizes (thousands of nodes, 384-dim) a full scan over `embeddings` filtered by `scope` is milliseconds, and it makes a keyword-free semantic match reachable. This also finally gives `embeddings.scope` a purpose (fixes K15) — and the scope filter must be applied there, or the vector branch would become a way around `scopeClause`.

### 3.6 Fix first: the `studio` privacy inconsistency (K16)

Verified by direct read, independent of everything else in this spec:

- `OWNER_WORKSPACE_SCOPES = ['assistant', 'code', 'studio', 'telegram']` — so `isOwnerWorkspace('studio')` is **true**, and studio receives cross-workspace `searchSemantic` widening *including* the `whatsapp#` contact prefixes.
- But `KnowledgeService.contextFor` computes `allowPrivate = workspace === 'assistant' || workspace === 'code' || workspace === 'telegram'`, and `KnowledgeTools.allowsPrivate()` hardcodes the same three.

So `studio` is simultaneously trusted enough to read across every owner workspace and every WhatsApp contact scope, yet not trusted enough to read owner-private nodes. Whichever is intended, the current split is incoherent, and the duplication across five call sites is the root cause.

**Fix:** derive every gate from one exported predicate (`isOwnerWorkspace`) and delete the four hardcoded lists — `contextFor`, `KnowledgeTools.allowsPrivate`, `LongTermProfileService.ownerFacing`, `RecipeService.ownerFacing`. This is a small, self-contained change and should land regardless of the rest of the spec.

### 3.7 Surfacing evidence to the model (K7)

The highest-value/lowest-cost change in this document. `renderNode` gains a compact evidence suffix:

```
- [fact] BrowserOS MCP endpoint = 127.0.0.1:9200  (id: a1b2…)
  conf 0.62 ↓stale · seen 3× · src: file src/main/browser/BrowserOsEngine.ts · verified 12d ago
```

Roughly 20 extra tokens per node, and it is what converts the KG from storage into grounding: the agent can now prefer a fresh tier-0 fact over a stale tier-2 one, cite its source, and decide to re-verify. Gate the detail level so a large result set stays affordable, and never render source quotes on an external surface (`node()` already zeroes `sources` there — preserve that).

### 3.8 The Knowledge Gateway

```ts
interface IKnowledgeGateway {
  recall(query: string, opts: RecallOptions): Promise<RecallResult>
  verify(id: string, outcome: 'confirmed' | 'refuted', evidence?: SourceRef): Promise<void>
  contextFor(scope: string, workspace: WorkspaceId, prompt: string, qv?: Float32Array): Promise<string>
}

interface RecallResult {
  items: Array<{
    kind: 'kg' | 'episode' | 'recipe' | 'profile' | 'digest'
    id: string
    text: string
    score: number                 // fused, [0,1]
    confidence: number
    verifiedAt?: number
    stale: boolean
    sources: Array<{ kind: string; ref: string; tier: number }>
    conflicts?: number
  }>
  /** Stores that were queried but returned nothing — honesty, not silence. */
  emptyStores: string[]
}
```

`recall()` fans out to all five stores in parallel, normalizes, dedups (same fact from KG + digest collapses, highest score wins, sources merge), and returns evidence-decorated items. This fixes K13: one tool reaches everything, replacing the current KG-only `search_knowledge`.

**Scope enforcement stays where it is** — inside each store's SQL. The gateway must not become a new, weaker boundary; it passes the caller's workspace down and each store applies its existing fail-closed clause. Any new store added to the fan-out must prove it has a scope gate before it joins.

---

## 4. MCP Capability Discovery

### 4.1 Pipeline

```
Agent needs a capability
        │
        ▼
Does Codexa already have it?  ── yes ──→ use existing tool
        │ no
        ▼
DISCOVER   official MCP Registry (+ GitHub search, reusing skillSources pattern)
        ▼
INSPECT    probe() — connect in a throwaway client, list tools, CLOSE. No registration.
        ▼
VERIFY     package identity, publisher, version pinning, typosquat, launch-spec validation
        ▼
RANK       capability match × risk score (§4.4)
        ▼
ASK        owner approval with the full launch spec + tool inventory rendered
        ▼
INSTALL    persist to `marketplace`, pinned version
        ▼
HEALTH     post-connect smoke check; quarantine on failure
        ▼
REGISTER   namespaced mcp__<id>__* into ToolRegistry (existing path)
        ▼
USE        lazy `mcp` tool group (existing)
        ▼
OBSERVE    persisted success/failure/latency; auto-quarantine on degradation
```

### 4.2 Registry client (M1)

Verified live API — target it exactly:

- Base `https://registry.modelcontextprotocol.io`
- `GET /v0.1/servers` — cursor pagination (`limit`, `cursor` → `nextCursor`), plus `updated_since` (RFC 3339) for incremental sync
- `GET /v0.1/servers/{serverName}/versions`
- `GET /v0.1/servers/{serverName}/versions/{version}` — `latest` supported

Three operational facts from the official aggregator guidance drive the design:
1. **No uptime or durability guarantees** → Codexa must cache locally and keep working offline. Sync hourly at most, via `updated_since`.
2. **`status` is mutable** (`deprecated`, `deleted`) → re-check it. `deleted` signals spam/malware/illegal, so a locally-cached server whose status flips to `deleted` must be **disabled and quarantined**, not silently kept.
3. **The registry is in preview** → treat the schema as unstable; parse defensively and never fail the agent turn on a shape change.

New `src/main/marketplace/mcpRegistryClient.ts`, modeled on `skillSources.discoverSkillRepos`, and it **must** route through `safeFetch` (DNS-pinned, fail-closed) rather than bare `fetch`. Note `ClawHubClient` deliberately bypasses SafeFetch as a fixed trusted host; that exemption should not be extended here, because registry content is attacker-influenced (anyone can publish).

Cache in a new `mcp_registry` table (id, name, version, status, packages_json, remotes_json, description, publisher, updated_at, synced_at, risk_json) so discovery is instant and offline-capable.

### 4.3 Inspect without activating (M2)

The single most important safety change. Today `connect()` registers tools as part of connecting, so there is no way to look at a server without arming it.

The seam is clean: in `McpService.connect()`, between the `client.listTools()` block and the `this.tools.register(this.makeTool(...))` loop. Add:

```ts
probe(spec: McpConnectSpec): Promise<{ tools: ProbedTool[]; error?: string }>
```

It reuses `loadSdk()`, both transports, `McpCommandValidator`, `scrubSecretEnv`, and the existing 30s timeouts — then **always** `client.close()` in a `finally`, and never touches `ToolRegistry`. Refactor `connect()` to call `probe()` internally so there is one code path and it cannot drift.

This is what makes informed consent possible: the approval prompt can list the real tools a server exposes, and the risk scorer can count destructive ones, *before* anything is registered.

### 4.4 Risk scoring (M4)

Keep **relevance** and **risk** strictly separate — a highly relevant server can be unacceptably risky, and averaging the two hides exactly that. Reuse `skillIndex.scoreSkill` for relevance; add a new `mcpRisk.ts` for risk.

| Dimension | Signal | Weight |
|---|---|---|
| Source authenticity | official registry ≫ GitHub search ≫ raw URL | 0.20 |
| Publisher verification | registry package verification, npm publisher match | 0.15 |
| Permission breadth | env keys requested; any denied by `McpCommandValidator` | 0.15 |
| Tool surface risk | destructive:non-destructive ratio from `probe()` annotations | 0.15 |
| Maintenance | last release / repo `pushed_at` | 0.10 |
| Version hygiene | pinned semver vs floating `latest` | 0.10 |
| Transport | loopback stdio ≫ https remote ≫ non-https (refuse) | 0.05 |
| Adoption | downloads / stars | 0.05 |
| License | OSI-recognized present | 0.05 |

Output a **band**, not a bare number, because the band drives policy:

- `trusted` (≥0.75) — eligible for approval, defaults shown
- `caution` (0.45–0.75) — approval requires the risk reasons displayed
- `untrusted` (<0.45) — blocked from agent-initiated install; owner may still add manually via Settings

Hard blocks regardless of score: launch spec rejected by `McpCommandValidator`; non-https non-loopback remote; registry `status = deleted`; typosquat match against a known-package list.

### 4.5 Verification (M3)

`npx -y <pkg>` resolving whatever is latest at spawn time is the weakest link — the approved artifact is not the executed artifact. Minimum viable integrity:

1. **Pin the version at approval.** Persist `pkg@x.y.z` from the registry, never a floating tag. What the owner approved is what runs.
2. **Record what was approved.** Store `probe()`'s tool inventory hash. If the tool surface changes on a later connect, re-prompt instead of silently gaining tools — this is the MCP analogue of a permission change.
3. **Typosquat check** on the package name against the curated `MCP_CATALOG` plus registry-known names (edit distance ≤ 2 with a different publisher ⇒ block).
4. **Registry status re-check** before each boot reconnect.

Full signature verification is out of scope until the registry's attestation story is stable (it is in preview); pinning plus surface-hashing captures most of the value now.

### 4.6 Health + observability (M5, M6)

Add to `marketplace` (additive columns, mirroring the `body` precedent) or a sibling `mcp_health` table for anything hot, since `MarketplaceRepository.list()` is a per-turn path:

`health_state` (`ok` | `degraded` | `quarantined`), `last_ok_at`, `last_error`, `error_count`, `call_count`, `p50_latency_ms`, `tool_surface_hash`, `risk_score`, `pinned_version`.

- **Health gate at install:** `addMcpServer` currently fires `connectRecord()` unawaited (`void … .catch()`). The install path must **await** it and run a smoke check (`probe` succeeded + ≥1 tool) before reporting success. Today a failed install still reports as installed.
- **Reconnect with backoff** in `onGone()` — the only place a dead server is detected. Exponential, capped, then `quarantined`.
- **Circuit breaker:** N consecutive failures ⇒ quarantine + unregister tools, so the agent stops being offered tools that always fail.

### 4.7 Agent surface (M7)

New `src/main/agent/tools/builtin/McpDiscoveryTools.ts`, modeled 1:1 on `SkillDiscoveryTools.ts`:

| Tool | Kind | Notes |
|---|---|---|
| `discover_mcp_servers(capability)` | read, `parallelSafe` | Registry + cache search; returns ranked candidates with risk band |
| `inspect_mcp_server(name)` | read | `probe()` — real tool list, permissions, risk reasons. No registration |
| `install_mcp_server(name, version?)` | **destructive**, `longRunning` | `approvalReason` renders command/args/env-keys/url + tool count + risk band |

Scope to `OWNER_WORKSPACES = ['assistant', 'code']` exactly as skill discovery does — a WhatsApp contact or Telegram message must never be able to steer the agent into installing a server. Approval then flows through the existing `Orchestrator` → `ApprovalService` path with **no orchestrator change**.

One caveat worth stating plainly: `ApprovalService` auto-approves everything on `telegram`/`whatsapp`, so restricting these tools to owner workspaces is not cosmetic — it is the only thing standing between a relayed message and an MCP install.

Also add the capability-gap trigger to the prompt: before telling the owner it lacks a capability, the agent should check `load_tools`, then `discover_mcp_servers`. This mirrors the existing "ASSUME NOTHING IS MISSING UNTIL YOU LOOK" doctrine.

---

## 5. Security invariants (must hold)

1. **The gateway is not a new boundary.** Scope/privacy stay enforced in each store's SQL, fail-closed. The gateway passes the caller's workspace down and adds nothing permissive.
2. **The vector branch is scope-gated.** A semantic-first candidate path must filter `embeddings.scope`, or it becomes a way around `scopeClause`.
3. **Evidence rendering respects surfaces.** Source quotes cite real conversations; never render them off-surface. `node()`'s `sources: []` for external callers stays.
4. **Discovered content is untrusted data.** Registry descriptions and MCP tool descriptions are attacker-influenced. Keep `sanitizeInputSchema` + `boundMcpToolDescription`, and apply the same untrusted-data framing skills already use.
5. **No agent-initiated install without owner approval.** Owner workspaces only; `destructive: true`; informed consent showing launch spec + tool inventory.
6. **Approved artifact = executed artifact.** Pin versions; re-prompt when the tool surface hash changes.
7. **Fail closed on registry uncertainty.** Registry unreachable ⇒ serve cache read-only, never widen. `status = deleted` ⇒ quarantine.

---

## 6. Phased plan

Ordered by value-per-risk. Each phase is independently shippable and independently verifiable.

### Phase 0 — Fix the confirmed bug ✅ DONE
- `OWNER_WORKSPACE_IDS` + `isOwnerWorkspace()` added to `src/shared/types.ts` as the single definition; all four duplicated lists now derive from it (K16).
- `studio` resolved as an OWNER surface — consistent with every other capability gate (it already holds `COMPUTER_USE_MCP_WORKSPACES` desktop control, the browser, the agent relay and `schedule_wake`, all strictly more powerful than an owner-private memory read).
- A **fifth** duplication surfaced during the work: `RecipeService.ownerFacing` including `studio` meant studio was shown a block whose heading names `run_recipe`, while `RecipeTools` still registered that tool for three workspaces only — the "never document a tool a workspace was not offered" rule. `RecipeTools` now uses the same shared constant.
- *Verified:* `src/__tests__/owner-workspace-boundary.test.ts` (8 tests) asserts every gate agrees across all five workspaces, that `whatsapp` never qualifies, that unresolvable input fails closed, and — as anti-drift — that no gate re-hardcodes its own list.

### Phase 1 — Make evidence visible ✅ DONE (no schema change)
- New pure module `src/main/knowledge/evidence.ts`: source tiers (§3.2), per-type staleness half-lives (§3.3), and compact rendering.
- `search_knowledge` now returns `(id: … · conf 0.65 · stale 18d · ×3)`; `knowledge_neighbors` adds an `evidence:` line naming sources and how direct each was. Both tool descriptions updated so the model knows what the annotations mean, plus a conditional note telling it to treat a `stale` entry as a lead and re-check it.
- Token-disciplined: a fresh, confident, single-mention node renders exactly as before (no annotations).
- Provenance in `knowledge_neighbors` costs **no extra query** — `node()` already loaded it — and is still `[]` on external surfaces by design.
- *Verified:* `src/__tests__/knowledge-evidence.test.ts` (23 tests) covering tier ordering, unknown-kind failing toward less trust, decisions never going stale, preferences being long-lived, and the exact BrowserOS scenario. Existing `knowledge-tools` assertions were relaxed from `(id: x)` to `id: x` — they were over-coupled to the closing paren while their intent (presence by id) still holds.

> **Honesty constraint carried by the code:** there is still no `verified_at` column, so Phase 1 renders `updated`/age, never "verified", and staleness is PRESENTATIONAL only — it does not modify stored confidence. Phase 2 adds the column and the write-side decay.

### Phase 2 — Trustworthy confidence ✅ DONE
- **Additive migration + backfill** (`DatabaseService`): `verified_at`, `evidence_count`, `superseded_by` on `kg_nodes`/`kg_edges`; `conflict_count` on nodes; `source_tier` + `verified_at` on `kg_node_sources`; two partial indexes. Backfills `verified_at = updated_at` and `evidence_count` from existing provenance rows, so pre-migration facts do not all read as never-verified.
- **Ratchet removed (K1):** `confidence = MAX(confidence, @confidence)` → `COALESCE(@confidence, confidence)`. Confidence can now move DOWN, and `NULL` means "no opinion, leave it alone" (passing 0 would have erased it on every summary-only touch).
- **Real `verified_at` (K3, K4):** advances ONLY on a reinforcement that is both substantive *and* flagged `verified`. The extractor sets that flag only for tier-0 direct observations (`sourceTierOf(kind).tier === 0`), so a background re-mirror can no longer make a stale fact look fresh.
- **Edge confidence (K2):** `reinforceEdge` now accrues `evidence_count`, `verified_at` and `confidence` instead of only `weight`.
- **`valid_to` finally written (K5):** supersession sets `invalidated_at` + `valid_to` + `superseded_by`, so a retired fact records *when* it stopped being true and *what* replaced it. The communication-style contradiction case now resolves the successor first and links to it.
- **Evidence-derived confidence** (`evidence.ts`): `deriveConfidence = tierWeight × corroboration(1+0.15·ln n) × recencyFactor(0.5^(age/halfLife)) × conflictPenalty`, clamped to [0.05, 1] — never 0, so a decayed fact stays recallable as a lead.
- **`verify_knowledge` tool:** owner-only, `destructive` (approval-gated), `confirmed` stamps verification + records the check as tier-1 provenance and recomputes confidence; `refuted` supersedes. This is the write half that closes recall → check → update.
- *Verified:* `knowledge-confidence.test.ts` (18 tests — decay curves, log-damped corroboration, "one observation beats twenty mentions", ratchet-removal, clamping, verified-vs-updated labelling) and `knowledge-evidence-migration.test.ts` (9 tests against a real `node:sqlite` DB populated in the PRE-migration shape: column addition, **row/value preservation**, both backfills, conservative `source_tier` default, **idempotency**, and the new supersession + downward-confidence writes).

> `better-sqlite3` is compiled for Electron's ABI and cannot load under vitest, so the migration test runs the same SQL against Node's built-in `node:sqlite`. It protects the SQL, which is what can destroy data.

### Phase 3 — Unified retrieval ✅ DONE

**Done — one normalized scorer (K10, K11).** New pure `src/main/knowledge/fuse.ts`. Every signal is normalized to [0,1] *before* weighting, so the weights alone decide importance and a score is directly interpretable:

```
lexical .30 · semantic .25 · confidence .15 · graph .10 · recency .10 · salience .10 · pattern .08
```

- `KnowledgeService.rankNodes` now delegates to it, so push (`contextFor`) and pull (`searchSemantic`) can never disagree about "best".
- **K11 fixed:** `mentionCount` was entering the sum RAW (a 200-mention node scored 200, an order of magnitude above every other signal combined). It is now `log1p(n)/log1p(50)`, so repetition saturates instead of dominating.
- Lexical is a *ratio* of query tokens matched, so short and long queries are comparable.
- Recency reuses the SAME half-life curve as staleness, so "looks stale" and "ranks lower" are the same function by construction.
- Ties break deterministically by name — an unstable sort would reshuffle equal-scoring nodes between turns and bust the cached prompt prefix.

**Done — scope-gated vector-first branch (K14, K15).** `EmbeddingRepository.allForScopes` + `EmbeddingService.scopedVectors` + a new stage 2b in `searchSemantic`. Semantic recall was a *re-ranker* over a pool the lexical/salience layer had already chosen, so an item matching the query's meaning while sharing none of its words was unreachable. Cosine can now nominate its own candidates (bounded to 24, floor `SEMANTIC_MATCH_FLOOR`). This also finally gives `embeddings.scope` a purpose — and the filter is **mandatory**, because without it the branch would read vectors for every workspace out of one shared table and become a way around the SQL scope gate. Empty scope request ⇒ returns nothing (fails closed). Stale vectors cannot resurrect a superseded node (liveness + privacy re-checked on hydrate). The query is embedded **once** per search and reused by the ranking stage.

*Verified:* `knowledge-fusion.test.ts` (17 tests) plus all 118 existing knowledge tests.

**Two design flaws my own tests caught, worth recording:**
1. The exact-name bonus was **dead code**: added *after* the ratio, it only applied when the ratio had already saturated at 1.0 and clamped straight back — so an exact title match ranked identically to a substring match. Fixed by reserving headroom (`ratio × (1−bonus) + bonus`).
2. Dropping the old flat `+5` preference bonus in favour of the 180-day half-life was **wrong**: half-life governs the decay *rate*, not the baseline, so two equally-fresh nodes score identically and learned preferences silently lost their pinning. Restored as a normalized `pattern` signal (weight .08) — small enough that a genuinely relevant match still wins.

**Done — the cross-store gateway (K12, K13).** New `src/main/knowledge/KnowledgeGateway.ts` + `recall` agent tool (`RecallTools.ts`), registered in `createBackend` after all four stores exist.

Three of the four memory tiers were **push-only**: episodes, recipes and the profile rendered a block into the system prompt and were otherwise unreachable. Anything that missed the turn's token budget may as well not have existed — the agent had no way to ask for it. `recall()` fans out to all four, maps each hit into one candidate shape, and scores them with the shared fused scorer, so a recipe, an episode, a profile entry and a graph node land on one comparable scale.

- **`LongTermProfileService.entries()`** added (optional on `IProfileService`) — the profile was the one tier that could be injected but never *read* structurally.
- **Dedup** collapses the same item held by two tiers (`Kokoro Setup` node + `kokoro-setup` recipe) and records the loser in `alsoIn`, so corroboration across independent tiers is visible rather than spending the agent's attention twice.
- **`emptyStores` vs `unavailableStores`** are reported separately, because "I looked and found nothing" and "I could not look" must never be conflated — the first is evidence of absence, the second is absence of evidence. A store that *throws* is reported unavailable (and logged), never as empty.
- **The gateway is not a new trust boundary.** Scope/privacy enforcement stays in each store's own query path: the graph applies its SQL scope gate unchanged; episodes are read per-workspace and an external surface is further narrowed to its own conversation scope; recipes and the profile are owner-only stores, so an external surface never reads them at all rather than filtering afterwards. An unresolvable workspace fails **closed**.
- **`props.halfLifeDays` override** added to `halfLifeDaysFor`, so an episode decays on a 45-day curve instead of inheriting `event: 365` and looking fresh at three months. `evidenceParts` was widened from `KgNode` to the evidence fields it actually reads, so non-graph candidates render age/staleness through the *same* code path (two renderers would drift invisibly).
- `recall` is core/always-offered (`toolGroupOf` returns null ⇒ not lazily grouped) and added to the swarm `knowledge` capability, so subagents reach all of memory rather than a third of it. `search_knowledge` is unchanged and still the right call for typed graph nodes with followable ids.

**Known limitation, recorded deliberately:** the gateway has no per-candidate cosine (`searchSemantic` returns nodes, not similarities), so the `semantic` weight is dropped here and cross-store ordering is lexical + metadata. Semantic search still does real work — it is what puts a lexically-dissimilar node into the candidate pool at all, and the graph leg is asked for ~3× the final limit so such a node can still make the cut. Exposing cosines from `searchSemantic` would restore the term with no other change.

*Verified:* `knowledge-gateway.test.ts` (17 tests) — cross-store fan-out, comparable-scale ordering, dedup + corroboration, empty-vs-unavailable, external surface denied owner-only stores and sibling-contact episodes, unresolved workspace fails closed, legacy profile without `entries` tolerated.

### Phase 4 — Contradiction handling ✅ DONE
Single-valued slot registry; supersession links; conflict counting (K8, K9). New pure `src/main/knowledge/slots.ts`.

**K8 — exclusivity is now data, not control flow.** `SINGLE_VALUED_SLOTS` declares which props are mutually exclusive; `KnowledgeExtractor.supersedeContradicted()` consults it. Before, the extractor looped over `STYLE_VALUES` inline, so communication style was the *only* contradiction the graph could resolve — every other exclusive fact was stored as though compatible with its own opposite, and both stayed live and equally confident. Adding a slot is now a one-line registry entry. Entries are kept deliberately narrow: a wrong entry *deletes* knowledge, so "these could both be true" means it does not belong.

**K8 — `conflict_count` is finally written.** The column shipped in Phase 2 and was read by `confidenceFor`, but **nothing ever incremented it**, so a slot that flip-flopped weekly scored exactly as confidently as a fact asserted once and never contradicted. `invalidateNode` now carries the outgoing node's count forward onto its replacement and adds the swap (`MAX(COALESCE(conflict_count,0), @priorCount) + 1`). Instability rides on the **live** value — that is the value whose trustworthiness is in question — and `MAX` means an A→B→A→B flip-flop keeps climbing instead of resetting each time a value returns.

**K9 — displaced prop values are recorded, not erased.** `reinforceNode`'s `{...prev, ...next}` was last-writer-wins with no audit trail: a new value for an existing key destroyed the old one, so the agent could not answer "what contradicts this?" because the contradiction had been destroyed on write. `mergeProps` keeps a bounded per-key trail under `props._superseded`. Bounded on both axes (8 keys, 3 values each) so a node reinforced thousands of times cannot inflate its own row; **idempotent**, so a background re-mirror neither churns history nor gets miscounted as a substantive mention; counter props (`mentions`, `count`, …) are excluded because a tick is not a contradiction.

**Contradictions are now VISIBLE.** `evidenceParts` renders `conflicted ×N` from the *stronger* of the two signals (slot-level `conflict_count`, prop-level displacement trail) — never their sum. This is the "WHAT CONTRADICTS IT?" line of the evidence question set, which previously had no answer at all. A never-contradicted fact still renders nothing.

Also corrected a false claim in `confidenceFor`'s own doc comment, which asserted it was "the single entry point the repository uses on write" — the repository never calls it; only `verify()` does. Extraction-time confidence still comes from the extractor's per-signal constants, and consolidating that is named as future work rather than described as done.

*Verified:* `knowledge-contradiction.test.ts` (20 tests) — registry shape and matching, contradicted-value selection, displacement recording/idempotence/bounds/flip-flop/corrupt-blob tolerance, and the `conflicted ×N` rendering. `knowledge-evidence-migration.test.ts` grew to 12 with three `conflict_count` SQL tests (carry-forward, climbing flip-flop, legacy zero start).

### Phase 5 — MCP discovery, read-only ✅ DONE

**M2 — inspect without activating.** The single most important safety change, and the one everything else rests on. `McpService.connect()` registered tools *as part of* connecting, so there was no way to look at a server without arming it: the decision to inspect and the decision to trust were the same action, which made informed consent impossible — the approval prompt could not name the tools being approved.

The transport build + handshake + `listTools()` + cap now live in one private `openClient()`, and both `probe()` and `connect()` go through it, so validation, SSRF gating, env scrubbing, timeouts and schema sanitization **cannot drift** between the path that inspects and the path that arms. `probe()` touches neither `this.servers` nor `this.tools` (a probe never appears in `list()` and never counts against `MAX_SERVERS`) and always closes in a `finally`.

`connect()`'s race semantics were preserved rather than reimplemented: an `Abandoned` sentinel is thrown from `openClient` when the injected liveness check fails after either await, and `connect()` treats it as a quiet return — so an uninstall racing the handshake still cannot resurrect a removed server, and a stale attempt can no longer stamp an error onto the live record.

Also extracted `isDestructiveDef` as the ONE fail-closed destructiveness rule, shared by `probe()` and the live tool wrapper — so the destructiveness the approval prompt *shows* is the destructiveness that gets *enforced*. Two copies would eventually disagree, silently in the under-prompting direction.

**M1 — registry client + offline cache.** New `src/main/marketplace/mcpRegistryClient.ts` over `safeFetch` (DNS-pinned, private-IP-refusing, fail-closed). `ClawHubClient`'s SafeFetch exemption was deliberately **not** extended: registry content is attacker-influenced because anyone can publish. Three operational facts drove the design and each is now enforced in code, not merely noted:
1. *No uptime guarantee* → every function returns `{ …, error }` instead of throwing, and `mcp_registry` + `mcp_registry_sync` (schema v29) make discovery cache-first and offline-capable. A registry outage reads as "I could not look", never as "no such server exists".
2. *`status` is mutable* → stored, re-read every sync, and `deleted` (the registry's spam/malware signal) **quarantines an already-installed server** rather than letting it keep running because it was fine at approval time.
3. *Preview schema* → `parseRegistryServers` is total: any unexpected shape yields fewer entries, never an exception inside an agent turn. It accepts the envelope form, the bare-descriptor form and snake_case, bounds every string and array, and takes only env-var **names** (never publisher-supplied values).

`launchSpecFor` derives a **pinned** `pkg@x.y.z` spec and **refuses** anything that cannot be pinned. `npx -y <pkg>` resolving whatever is newest at spawn time is the weakest link in the whole chain — it means the artifact the owner reviewed is not necessarily the artifact that runs, which would make the approval meaningless.

**M4 — risk scoring, separate from relevance.** New `src/main/marketplace/mcpRisk.ts`, weights summing to 1.0. Relevance reuses the existing `skillIndex.scoreSkill` (a registry entry is projected onto `SkillEntry`) rather than growing a second bespoke ranker. The two scores are **never blended**: a highly relevant server can be unacceptable, and averaging would hide exactly the case where risk must stay legible. Output is a *band*, because the band is what drives policy. Hard blocks (`deleted`, validator-rejected launch, non-https non-loopback remote, typosquat via bounded edit distance against a *different* publisher) are returned as a `blocked` reason, **not** as lost points — a high score must never be able to outvote them. "Not inspected yet" costs points, so skipping the probe can never look safer than doing it.

*Verified:* `mcp-registry-client.test.ts` (21), `mcp-risk.test.ts` (33), `mcp-probe-hardening.test.ts` (20), `mcp-registry-migration.test.ts` (9).

### Phase 6 — MCP install, gated ✅ DONE

New `McpDiscoveryService` owns the pipeline, and it is deliberately **not** `MarketplaceService.addMcpServer` — that path persists `enabled: true` and then fire-and-forget connects (`void this.connectRecord(...).catch(...)`), so a server that failed to start still reported as installed. `install()` instead: re-fetches to pin → validates the launch spec **before** persisting (a rejected command is never written to the registry at all) → refuses on any hard block → requires a prior probe → persists **disabled** → connects (awaited) → **health-checks** → and only then enables. A failure rolls back completely; there are no half-installed servers.

**M3 — approved artifact = executed artifact.** Version pinned at approval; `toolSurfaceHash` (sorted `name:destructive` pairs, sha256 truncated to 16 hex) recorded alongside the risk score and band. `health()` recomputes that digest from the *same* rule `probe()` used — two hashing paths would produce phantom drift on every boot — and `auditInstalled()` quarantines a server whose surface no longer matches what the owner agreed to. That is the MCP analogue of an app silently expanding its permissions, and it was previously undetectable.

**M5 + M6 — health, backoff, breaker, persistence.** `callCount`/`lastCallAt` were in-memory only, so every observation of how a server actually behaves was lost on restart: a server that failed every call for a week looked identical at boot to one never touched. Health state, consecutive-error count, latency and approval provenance are now columns on `marketplace` (mirroring the `body` precedent). `auditInstalled()` is the *active* check — `onclose`/`onerror` only fire when a server dies **noisily**, and a wedged server stays `connected` with tools the agent keeps calling and keeps failing. Escalation is `ok → degraded → quarantined` at 3 consecutive failures, with reconnect backoff in between and the breaker staying open afterwards.

**M7 — agent surface.** `discover_mcp_servers` (read, `parallelSafe`), `inspect_mcp_server` (read, registers nothing), `install_mcp_server` (`destructive`, `longRunning`), all scoped to `['assistant','code']`. That restriction is load-bearing, not cosmetic: `ApprovalService` prompts only on those two surfaces and **auto-approves** on `telegram`/`whatsapp`, so offering these tools on a relayed surface would let a contact's message walk the agent through an install with no human in the loop. `approvalReason` renders the concrete command, the requested secrets, the real tool count with its destructive share, and the risk band — all read from the cached probe, which is why splitting probe from connect was the prerequisite. An inspection expires after 30 minutes, so stale consent is not permanent consent.

Routed into the lazy `mcp` tool group (three tools with long descriptions, relevant only at a real capability gap) with a matching system-prompt trigger: `load_tools` first, then `discover_mcp_servers`, and never claim a capability is impossible without having looked.

**M8 + M9 — no longer deferred.** `headers` on the connect spec (validated by `sanitizeMcpHeaders`: RFC 7230 token names, bounded values, **CRLF and NUL rejected** — an unvalidated header value carrying `\r\n` is a request-splitting primitive) and `toolAllow`/`toolDeny` enforced at the registration seam, the only place it *can* be enforced. Registration was previously all-or-nothing, so accepting a server for one wanted read tool also armed every destructive tool beside it. `record.toolCount` now counts what was **registered**, not what was offered — reporting the offered count would tell the UI and the health gate that tools exist which the agent cannot call.

*Verified:* `mcp-discovery-pipeline.test.ts` (29) — every test asserts something that must be impossible: install without inspect, install of a deleted / typosquatting / validator-rejected / untrusted server, success reported without a health check, a half-installed record left behind, a probe appearing as a connected server, a rewound sync high-water mark, and surface drift going unnoticed.

**One design flaw the tests caught, worth recording:** the surface-drift check silently did nothing, because the test fake modelled health and approval provenance as two independent maps while the real schema keeps them as columns on the same `marketplace` row. The production read was correct; the fake was under-modelling, and it hid the feature entirely. Also removed a self-comparing dead check (`inspection.surfaceHash !== inspection.surfaceHash`) that *looked* like drift detection at install time but could never fire — drift belongs at reconnect, not at install, where the inspection **is** the approval basis.

### Phase 6b — Adversarial hardening ✅ DONE

A second pass over Phases 5–6 from the attacker's side: a hostile registry publisher, a prompt-injected agent, and a hand-edited database. Six real gaps, none of them theoretical.

**A package coordinate could become a runner FLAG (supply chain).** `McpCommandValidator` blocks shell metacharacters, eval/debug/experimental flags, traversal and credential URLs — but it has no notion that a particular argv slot is supposed to hold a package *name*. A publisher controls `identifier` and `version` verbatim, so an identifier beginning with `-` landed in the option position of `npx`/`uvx`, reaching a space of installer flags the validator has no opinion about (`--userconfig`, `--registry`, …). Enumerating dangerous flags is a losing game; validating the SHAPE of a package coordinate is not. `launchSpecFor` now applies npm and PEP 508 name grammars plus a strict version grammar, and refuses anything else. A test asserts every accepted coordinate still passes the real validator.

**Publisher-declared arguments could redirect where code is fetched from.** `packageArguments` were forwarded verbatim. An `INSTALLER_FLAG_RE` now refuses `--registry`, `--index-url`, `--extra-index-url`, `--find-links`, `--userconfig`, `--node-options`, `--trusted-host`, `--with`, `--from` and friends outright — these have no legitimate place in a *server's* argv, and several of them are supply-chain redirects that would silently void the pinned-version guarantee. Also made explicit (with a test) that `runtimeArguments` are **never** applied: they land *before* the package name, which is precisely the runner's own option position.

**Quarantine could be undone by a toggle.** The largest hole. `MarketplaceService.setEnabled(id, true)` was an unconditional re-arm, so a server quarantined for failing every health check, for being DELETED upstream, or for **changing its tool surface after approval** came straight back with one click and no re-review — silently voiding "approved artifact = executed artifact", since the thing being re-enabled was no longer the thing agreed to. An injected `canEnableMcp` veto (wired lazily at the composition root from persisted health, so the marketplace keeps no discovery dependency) now refuses it, reports it, and is re-applied in `initEnabled` as defense in depth against a row where the disable and quarantine writes diverged. Recovery is deliberately remove-and-reinstall, the only path that re-probes and re-asks.

**The typosquat corpus was attacker-controlled.** It was every cached registry name — and anyone can publish into that mirror. That broke the check in both directions: an attacker's own entry became an "anchor", and a spray of near-miss names would flag *legitimate* servers as squatting them, a denial of service on discovery driven entirely by the attacker's uploads. The corpus is now trust anchors only: the curated catalog plus what the owner has already installed and approved. Two tests pin both directions.

**Status re-check was only half-wired.** M3 item 4 asked for a re-check before each boot reconnect, but it only ran on the sync path — which sees only entries the registry reported as *changed*, so a status flip that did not bump `updated_at` was never noticed. `auditInstalled()` now re-reads the mirror per install, with no extra network call.

**Resource and integrity guards.** `probe()` spawns a child process and is agent-callable, so it now has its own budget (10/min) separate from the tool-call limiters — `parallelSafe: false` stops same-turn concurrency but says nothing about a loop across turns. The inspection cache is bounded (32, expired-pruned, oldest-evicted) because each entry holds a whole tool inventory. `auditInstalled` and `install` are coalesced: overlapping audits each read the same prior `errorCount` and wrote `+1`, so one failure could trip the breaker early, and concurrent installs of one name would mint two records — two child processes, double the tools, one of them invisible to the UI. Header sanitization now refuses framing and hop-by-hop headers (`host`, `content-length`, `transfer-encoding`, …) that are the transport's to own, and builds into a null-prototype bag because `__proto__` matches the RFC 7230 token grammar. `mergeProps` likewise refuses `__proto__`/`constructor`/`prototype` keys and switched from `in` to `hasOwnProperty` — `'toString' in {}` is true through the prototype chain and would have read as a displaced stored value that was never stored.

*Verified:* `mcp-hardening.test.ts` (24) plus 7 more in `mcp-discovery-pipeline.test.ts`.

### Deferred
- Registry signature attestation — blocked on the registry leaving preview. Pinning plus surface-hashing captures most of the value now.
- No test harness exists for `McpService` itself (the MCP SDK is `require`d at runtime and there is no client double in the repo), so the probe budget is verified by reading rather than by test. Introducing an injectable `loadSdk` would fix this and is the prerequisite for testing `probe`/`connect`/`health` directly.
- A real credential store for MCP secrets. `headers`/`env` are validated and never populated from registry-declared values, but the owner still supplies secrets as plaintext env; `install_mcp_server` deliberately cannot set them at all.
- GitHub MCP registry as a second discovery source (open question 4).
- Per-candidate cosine from `searchSemantic`, which would restore the `semantic` weight in the cross-store gateway (Phase 3's recorded limitation).
- `last_wa_message_id` (K17) — small, unrelated; fold into any WhatsApp work.

---

## 7. What this deliberately does not do

- **No new memory system.** Every store keeps its schema and writer. The gateway is a façade.
- **No ANN index.** A scope-filtered full scan is sufficient at local scale; revisit only if the graph reaches ~10⁵ nodes.
- **No LLM-based extraction.** Extraction stays deterministic; the fabric changes how knowledge is *scored and surfaced*, not how it is *derived*.
- **No relaxation of the existing privacy model.** WhatsApp stays isolated; the owner's one-directional widening stays one-directional.
- **No blind installs.** Ever.

---

## 8. Open questions for the owner

1. **`studio` trust level** — should it read owner-private knowledge (like assistant/code/telegram), or stay excluded? It currently gets cross-workspace *widening* without private *access*, which is incoherent either way. Blocks Phase 0.
2. **Decay half-lives** (§3.3) are first-principles estimates, not measured. Worth tuning against real recall behaviour after Phase 2.
3. **Risk threshold for agent-initiated install** — is `trusted` (≥0.75) the right bar, or should every MCP install be owner-initiated in Settings, with the agent only ever *recommending*? The stricter option is defensible given MCP servers execute arbitrary code.
4. **GitHub MCP registry** — worth adding as a second discovery source in Phase 5, or is the official registry plus the existing GitHub repo search enough?
