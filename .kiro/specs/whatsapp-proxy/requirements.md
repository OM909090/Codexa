# Requirements — WhatsApp Personal Proxy (`whatsapp-proxy`)

Owner: Om. Surface: `whatsapp` workspace (DM + groups) + its bridge, runtime, and context assembly.
Status: requirements (design follows in `design.md`; tasks in `tasks.md`).

## 0. Problem statement (verified, not hypothesized)

1. The agent starts every turn with **no per-person dossier**. `identity` profile `whatsapp#<jid>` is written only if the model calls `remember_contact`, and the WhatsApp turn prompt never tells it to. `KnowledgeExtractor` deliberately skips hard-isolated workspaces
2. `mirrorWhatsAppMessages` links messages to person *nodes* that exist; it cannot learn a fact.
3. Attribution is reconstructive: flat `[t] Name: text` lines; owner/agent disambiguated only via `origin` (bridge rows) or exact-text legacy match; group sender server guessed by probing contactMap; restart wipes the `recentSenders` ring; local table prefixes are re-parsed by regex.
4. DM "full history" seed is unbounded (`listAllMessages`) and sits **outside** the compaction seam (C1 in `AUDIT_WHATSAPP.md`).
5. Steps (tool calls) are visible only inline; no owner-only "showcase" surface in the WhatsApp pane.
6. External surface executes with no capability-level sandbox: file jail + prompt rules + (sometimes) approval. Local REST bridge unauthenticated (C3). No hard guarantee a contact turn cannot reach owner scope.

## 1. User stories

S1. As the owner, I want the proxy to know each counterpart durable facts (name, relation, register, ongoing matters, commitments) without me re-explaining them every turn — stored only in that counterpart's scope.
S2. As the owner, I want the proxy to maintain a per-person memory **book** (books/chapters/entries, with provenance), updated by the proxy itself during meaningful turns — and I want to see/edit/delete what it learned.
S3. As the owner, I want attribution in history to be correct and restart-resilient, so the proxy never confuses my words with the agent's or a member's.
S4. As the owner, I want a full-context turn for long threads **without** context-window collapse: bounded seed + transcript file + scope-exact memory book carry continuity; the session digest is the backstop.
S5. As the owner, I want an owner-only, desktop-only "steps rail" in the WhatsApp workspace: all tool calls, intermediate steps, and agent's own narration for the current turn, with a "showcase" popover that hides on click-outside. Never synced to the phone.
S6. As the owner, I want the proxy sandboxed: no reads/writes outside the per-chat folder and its own scopes; no un-allowlisted egress; no owner scope access by construction.
S7. As the owner, I want a **shared projection** of my life the proxy may read (role, language, tone, current projects, couple of preferences, calendar-ish availability), curated, read-only for the proxy, updated by me or owner workspaces — never `KG_OWNER` raw.
S8. As the owner, "forget everything about Ankit" hard-deletes that scope (book(s), entries, KG nodes, profile, chat media index? — see open question) and leaves no recoverable residue.
S9. All existing behaviour preserved unless explicitly changed: fail-closed allowlist, quarantine/pause/takeover, rate cap, watchdog, thinking indicator, NO_REPLY, group default-paused, owner `/model` `/context` commands, media prefetch, transcript writer, boot catch-up.

## 2. Functional requirements

R1 — Attribution
 a. `whatsapp_messages` gains explicit columns: `sender_jid TEXT`, `sender_name TEXT`, `author_kind TEXT` (`contact|owner|agent`). Migration adds columns; backfill from store (`origin`, `from_me`, `sender`); legacy regex path retained only for rows that cannot be classified (marked `author_kind='unknown'` and rendered as such, never silently assumed).
 b. Group member server (`@s.whatsapp.net` vs `@lid`) resolved **once at backfill/refreshGroupInfo** and persisted on the contact row (`lid` column already exists) — not guessed per turn.
 c. Rendered history lines use a stable typed legend: `[HH:MM] Name (contact|owner|agent[, for Om]): …` with unambiguous role tags; the same legend is documented in the system prompt once.
 d. `recentSenders` rehydrated from DB on boot (`wa_id → sender_jid`); bounded (e.g. 10k) LRU.

R2 — Sandbox (capability, not convention)
 a. WhatsApp agent session constructs with an explicit `CapabilityProfile` = `{scope: KG_WHATSAPP_PERSON/…|KG_WHATSAPP_GROUP/…, sharedProjection: KG_SHARED_PROXY|null, fsRoot: <chat folder>, net: [allowlisted tools], ownerScopes: never}`.
 b. Tool dispatch enforces profile: every tool declares which capabilities it needs; the dispatcher refuses (fails closed) before execution when unsatisfied. The proxy's spawn may still see read-only shared projection; never `KG_OWNER`, never other contact scopes, never `KG_WHATSAPP_GROUP` in a DM (and vice versa except the member-card projection in R5d).
 c. REST bridge auth (audit C3) — prerequisite for "no un-allowlisted egress"; implemented in the same spec.
 d. Spawn-time token exchange rather than ambient env secrets; list of tools the profile cannot invoke is printed once per session in the owner-only rail (R6) as `blocked:` entries.

R3 — Turn flow (unchanged contractions, new memory step)
 1. Inbound → gates → lane (unchanged).
 2. Assemble prompt: full history seed bounded (R4) + scope memory book TOC + contact dossier (R3a).
 3. Agent runs. Tool calls are intercepted by the **step rail** (R6).
 4. On delivered `done`: deterministic memory capture pass (R3b) and/or agent `remember_contact`/`update_contact_book` tool (R3c). Async, capped; failure isolated.

R3a — Dossier injection
 Per turn, for the current thread: identity profile fields + a capped "working dossier" (max ~400 tokens; 8 bullets) assembled from: profile store (`whatsapp#<jid>`), top-N most recent/important book entries of that scope, last commitments. Never other scopes. Rendered as fenced untrusted block, omitted-by-budget reporting unchanged.

R3b — Deterministic capture
 On delivered `done`: cheap structured extraction (small model, strict schema; evidence quotes required; hard caps: ≤5 facts, ≤3 commitments, ≤3 preferences) writes:
   - `identity.saveProfile(whatsapp#<jid>, patch)` — only changed fields
   - `MemoryLibrary` entries under book `whatsapp#<jid>` (auto-created slug `person-<jid-prefix>`) or `group-<jid>`
   - `KG` nodes scoped `whatsapp#<jid>` (same scope family as existing person nodes; confidence, provenance `turn:<wa_id>`)
 No capture on `NO_REPLY`/empty/error turns. No capture from tool *results* unless they are evidence quotes from the contact (hook only user message + agent reply).

R3c — Agent-written memory
 Mandatory self-report line at end of meaningful turns is a *prompt affordance*, not a gate (we cannot force a model to emit JSON reliably): agent calls `remember_contact({notes?, facts?, preferences?})` or `update_contact_book({book?, chapter?, entry, provenance})` — never required for undelivered turns. Agent-proposed writes are **staged** with provenance `agent:turn:<wa_id>` and surfaced to owner; high-confidence single-fact writes (e.g. new name) auto-apply; multi-field or interpretive writes queue for owner approval (see open question 1).

R4 — Context resilience
 a. DM full-history seed replaced by: seed of last `dmContextDepth` (default 40, unchanged default) **plus** budget-bound tail: total injected history tokens ≤ `historyBudget` share of the model window; remainder stays reachable via `chat-history.md` search and `mcp__whatsapp__list_messages`.
 b. `chat-history.md` remains the byte-complete fallback; agent is told to consult it for anything older (existing prompt does this).
 c. Session digest (compaction) is the backstop; after compaction the dossier re-grounds continuity.
 d. No turn may exceed the model's budget; the old `fullHistory` DM branch is removed (C2 fix).

R5 — Groups
 a. Group scope book maintained same as contact scope (`group-<jid>`), restricted to group-shared facts.
 b. Member cards injected for members active in the current window: `name · relation · how-they-write · one commitment` — max 120 tokens/member, cap 8 members, prioritized by recency.
 c. A member's DM dossier/knowledge never enters a group turn by default; owner opt-in per member (`memberCrossScope: jid[]`) reuses cards only.
 d. Group roster persisted on `refreshGroupInfo` upsert into `whatsapp_contacts` (extend with `participant_count` + `roster_json` nullable).
 e. Group book + cards are scope `whatsapp#<gjid>`; never readable in DM without owner opt-in.

R6 — Steps rail (owner-only, desktop)
 a. WhatsApp workspace renders a slim left/right rail listing the current turn's events: text snippets (agent narration), tool rows with live status, result sizes (no bodies), ok/error, retry. Aggregated `Step N / M` label; click toggles a popover ("showcase") containing full rail; click-outside or `Esc` closes.
 b. Hidden from phone link (channel-level strip in `RendererFanout`/`AgentStream` — WhatsApp-only surface), never in any tool output, never leaves desktop.
 c. Data source: existing `agent:event` stream filtered by `conversationId === jid`; no new transport.
 d. Cap 50 items/turn, oldest summarised as `+N earlier`; cleared on `done` after `done + 30s` or on navigation away.
 e. Tool bodies never included; `resultChars` only.

R7 — Forget/delete
 `forget_contact` (owner command, desktop + `/forget` owner WhatsApp command): hard delete in one transaction: `whatsapp_messages` rows for the thread, `whatsapp_contacts` row (or flag `forgotten`), `whatsapp_contacts` profile row (identity store scope `whatsapp#<jid>`), KG nodes + edges with scope `whatsapp#<jid>`, Memory library books with slug prefix `person-<jid-prefix>`/`group-<jid>`, `whatsapp_outbox`/`dead_letters` rows for jid, and chat folder media only if owner passes `media=true` (default off — media is shared with owner's files; deletion is owner's explicit call).

R8 — Audit/observability
 Every capture event logs `wa.memory_capture {jid scope, kind, count}` at info; every blocked tool logs warn; every dossier injection logs debug `dossier {jid, tokens}`; every step recorded matches `TurnProbeLog` shape (extend, not fork).

## 3. Non-functional
- No new network egress. Extraction uses the configured model on a local/small context.
- All reads/writes audited in `kg_extract_state`-style cursor (`wa_capture_cursor`) to be idempotent across restarts.
- No change to phone-side UX. Thinking bubble unchanged. NO_REPLY path unchanged.
- Backward-compatible DB: all migrations additive.

## 4. Acceptance criteria (tests to ship)
A1. `whatsapp-attribution-restart`: kill+restart between turns; sender resolution for old rows still correct for stored `wa_id`s; no regex reclassification for classified rows.
A2. `whatsapp-dossier-injected`: prompt for a second turn in a contact thread contains `name`, `relation`, ≥1 commitment extracted in first turn; exactly the contact's scope; fenced.
A3. `whatsapp-capture-scope`: capture run writes only to `whatsapp#<jid>` scope; contact B cannot observe; KG `person` node created; idempotent re-run no dupes.
A4. `whatsapp-seed-bounded`: 10k-line thread prompt ≤ configured token budget; transcript file exists and complete; compaction path triggered correctly.
A5. `whatsapp-sandbox`: proxy attempt to read `KG_OWNER` / another contact scope → tool dispatch refuses, probe logs `blocked`, contact sees generic tool error.
A6. `whatsapp-steps-rail`: rail renders ≥N events, popover shows all, click-outside closes, phone-surface payload contains no steps.
A7. `whatsapp-forget`: `forget_contact` wipes all listed stores; remaining references = zero; owner workspaces unaffected.
A8. Group: member card injection requires opt-in for DM-derived line; default card = name only.
A9. Regression: existing 100 WhatsApp tests stay green.
A10. `whatsapp-context-boundary.test.ts` extended with dossier assertions.

## 5. Out of scope (v1)
- Voice-call authority, payment/purchase authority, outbound DMs to new numbers (must go through owner approval or explicit pre-token).
- Cross-contact KG traversal (door open: `KG_PROXY` edges with explicit owner opt-in only).
- Self-improvement of the extraction prompt (log-only for now).
- Android/phone UI for the rail.

## 6. Open questions (owner to answer)
O1. Auto-apply high-confidence single-field writes, or queue everything for approval?
O2. Media delete on forget: default off, opt-in `media=true`?
O3. Shared projection: what must it contain at minimum (role, language, availability, current projects)? Who maintains it — assistant/code/telegram via a tool, or owner edits a profile screen?
O4. Dossier size cap: 8 bullets / 400 tokens OK?
