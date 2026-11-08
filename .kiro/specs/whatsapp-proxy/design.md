# Design — WhatsApp Personal Proxy (`whatsapp-proxy`)

Implements `requirements.md`. No code before this doc is signed off.

## 1. Architecture (delta from current)

```
WhatsApp (Go bridge) ── events ──► WhatsAppBridge ──► ChatService.start('whatsapp', prompt, {conversationId: jid})
                                          │                    │
                                          │  steps rail (R6) ◄─┤ agent:event bus (tool_call / tool_result / text_delta / done)
                                          │                    ▼
                                          │            Orchestrator / ContextAssembler
                                          │             • scope-exact volatile blocks (existing)
                                          │             • + ContactDossierBlock (R3a)         ← NEW
                                          │             • + group member cards (R5b)          ← NEW
                                          │             • bounded seed (R4)                   ← CHANGED
                                          │                    │
                                          │                    ▼ tools
                                          │            CapabilityDispatcher (R2)  ── refuses owner-scope / wrong-scope / egress
                                          │                    │
                                          └── on delivered done: CapturePass (R3b) + remember_contact staging (R3c)
                                                                   │
                                                                   ▼
                                                MemoryLibrary(scope=whatsapp#<jid>) · KG(scope=whatsapp#<jid>) · Identity profile (whatsapp#<jid>)
```

## 2. Components

### 2.1 Attribution pipeline (R1)
- `DatabaseService` migration `v39` (schema value the file actually ships; the prior audit consumed v38): `ALTER TABLE whatsapp_messages ADD COLUMN sender_jid TEXT; ADD COLUMN sender_name TEXT; ADD COLUMN author_kind TEXT;`
- Backfill (one-time, guarded): join `messages` by `(jid, wa_id)` where possible; else direction + origin; else `from_me` ⇒ owner vs contact by sync order (contact = inbound). Rows that cannot be classified ⇒ `author_kind='unknown'`.
- `WaStoreMessage` extended with `senderJid?` / `authorKind` when present; `authorOfRow` collapses to: `author_kind` column > `origin` == 'agent' > `from_me` ⇒ `owner` > inbound ⇒ `contact` > else `unknown`.
- `buildTurnPrompt` uses typed `renderHistoryLine` returning role tags; legend paragraph added to the system prompt block (replace `phrases` with stable tokens `[Om]`, `[You]`, `[Name]`).
- `recentSenders`: on `start()`, `SELECT wa_id, sender FROM messages WHERE wa_id IS NOT NULL ORDER BY id DESC LIMIT 10000` → map; insert LRU (cap 10k).

### 2.2 Bounded seed + transcript contract (R4)
- Remove the DM `fullHistory` branch in `buildTurnPrompt`.
- New policy: `seedDepth = wa.dmContextDepth ?? 40` but capped by tokens: while adding lines, count with `tokenService`; stop at `min(historyBudget*0.5, 40 lines)` — the remainder is skipped with `omitted` count logged (existing `ContextSelection.omitted` field reused).
- `chat-history.md` writer unchanged (byte-complete). Prompt unchanged except: full-history claim removed; line "anything older is in chat-history.md" retained.

### 2.3 Contact dossier (R3a)
New module `src/main/services/whatsapp/contactDossier.ts`:
```ts
renderDossier(jid, opts): { text, tokens, sources: {profile: boolean, book: boolean, kg: boolean} }
```
- Inputs: `IdentityService.getProfile('whatsapp#'+jid)`; `MemoryBookService.renderIndex('whatsapp#'+jid)` filtered to top books + top 8 entries (importance × recency); last commitment lines harvested from book (`kind='commitment'`); style/voice blocks remain separate (unchanged).
- Budget default 400 tokens; over → drop lowest-importance entries, never profile.
- Output fenced `frameUntrusted('contact-dossier', …)` in volatile window; `omittedBlocks` reporting unchanged.
- Group: `renderMemberCards(gjid, activeMemberJids[])` — each card ≤ 120 tokens, name · relation · register · one commitment; skip members without profile+book material; cap 8; fenced `frameUntrusted('group-member-cards', …)`.

### 2.4 Deterministic capture (R3b)
New module `src/main/services/whatsapp/capturePass.ts`:
```ts
extractFromTurn({jid, waId, userLine, agentReply, delivered}): Promise<CaptureResult>
```
- Trigger: `deliverReply` succeeded (not `NO_REPLY`, not empty, not error).
- Inputs sent to model: user message, agent reply, existing dossier (so it can merge/supersede rather than duplicate). NOT tool bodies (only tool *names* + ok/error as context).
- Strict JSON schema (validated):
  ```json
  { "facts":[{"text":"…","evidence":"…","confidence":0-1,"kind":"person|project|commitment|preference"}],
    "preferences":[{"text":"…","evidence":"…","confidence":0-1}],
    "commitments":[{"by":"contact|agent|owner","text":"…","evidence":"…","confidence":0-1}] }
  ```
- Caps: ≤5/≤3/≤3; every item needs verbatim evidence substring present in userLine (case-insensitive) else dropped (anti-hallucination).
- Writes: identity profile patch (only `callThem|relation|language|notes` set; other keys rejected), MemoryLibrary entries (auto book `person-<slug>` / `group-<slug>`, chapter default `General`, provenance `turn:<wa_id>`, `recordKind='fact'|'commitment'|'preference'`), KG node scoped `whatsapp#<jid>` (`person` + optional `commitment`/`preference` nodes, confidence, `validFrom=now`). `kg_extract_state` cursor advances on scan id.
- Idempotency: `wa_capture_cursor` high-water on `(jid, wa_id)`; re-run on restart replays only un-cursor'd rows; duplicate entries suppressed by normalized fact hash in book.
- Failures: swallowed with `reportError(..., severity:'warning')`; never blocks reply delivery.

### 2.5 Agent-written memory (R3c)
Tools (builtin, WhatsApp tree only):
- `remember_contact({callThem?, relation?, language?, notes?})` → profile patch + `kg:person` sync; auto-apply on single-field delta with confidence from model self-check ≥0.8, else staged for approval (O1 default: stage interpretive/multi-field, auto-apply name/language).
- `update_contact_book({book?, chapter?, entry, provenance?})` → creates/updates entry in scope library; `provenance` defaults `agent:turn…`; always staged for owner review (visible in WhatsApp pane "Learning" tab; approval = apply to library; reject = discard). Rationale: agent-written prose is high-risk, book structure is low-risk.
- Both return `{staged:true|applied:true, id}`.

### 2.6 Capability dispatcher (R2)
New `src/main/agent/capabilities/CapabilityProfile.ts` + `CapabilityDispatcher` wrapping tool `execute`:
```ts
type ScopeRef = { kind: 'contact', jid } | { kind: 'group', jid }
type CapabilityProfile = {
  scope: ScopeRef
  sharedProjection: 'KG_SHARED_PROXY' | null
  fsRoot: string                       // per-chat folder, absolute, canonicalized
  netAllow: string[]                  // tool names that may egress (web_search, web_extract, browser_*, whatsapp_send_* …)
  memoryWrite: 'staged' | 'auto'      // staged (R3c) vs auto (R3b)
  blocked: string[]                   // informational, for rail
}
```
- `resolve(toolName) → decision`: `allow | deny(reason)`. Deny executes a **no-op** and returns `{error: "capability blocked: <reason>"}` to the agent — so it recovers, owner sees `blocked` in rail.
- Enforcement points: `ToolRegistry.execute` (single choke point), plus `FileTools`/`PathValidator` consult profile root, plus MCP dispatch refuses non-configured servers, plus `McpService` env already isolates (`WHATSAPP_API_BASE_URL` local).
- Hard deny list for WhatsApp regardless of config: `run_command` outside fsRoot? (allow, but cwd pinned to fsRoot and flagged), `memory_*` global ops, `message_agent`, `swarm_*`, `schedule_*`, `desktop_*`, `relay_*`. `whatsapp_send_*` allowed (is the point of the proxy) but still origin-tagged and tracked.
- Shared projection (R7 story S7): new logical scope `KG_SHARED_PROXY`; `permittedScopes` gains it for whatsapp workspace only; `sqlScopesFor` → `{scopes:['shared']}` ; `MemoryBookService.bootstrap` accepts it; maintained by owner workspaces via assistant/code/telegram tool `publish_shared_note(text)` (new tool, owner workspaces only, writes book `Shared with proxy`, provenance `owner:<ws>:<session>`); proxy reads TOC only, never writes.
- Rail exposes `capabilities: applied` line on turn start (owner-only).

### 2.7 Steps rail (R6)
- `useAgentStream` items for workspace `'whatsapp'` already exist; new component `WaStepsRail.tsx` renders them: list of `{index, name, status, ok?, chars?, images?}`, plus agent `text` chunks labeled `You`; header `Step N/M — <phase>` from `deriveAgentActivity`.
- Popover: fixed panel right side of thread, `position:fixed; z high`; `pointer-events` on backdrop dismiss; `Escape` closes; renders `≤50` items then `+N earlier`.
- `RendererFanout` passes events as today; **no `whatsapp:steps` IPC to phone** (there is none; unchanged).
- `useWhatsApp` gains `stepsFor(jid)` computed from existing stream state (no new store).

### 2.8 Forget (R7)
`IdentityService.forgetScope('whatsapp#'+jid)` + `MemoryBookService.removeScope` + `KnowledgeService.deleteScope` + SQL deletes for messages/outbox/deadLetters + optional `rm -rf <chatFolder>/media` (owner-passed). Single `forget_contact` function in bridge callable from desktop IPC `whatsapp:forget` and owner WhatsApp `/forget` command (owner-only, same `fromMe` gate).

### 2.9 Audit events
`wa.dossier_inject {tokens}`, `wa.capture {jid,facts,commitments,preferences}`, `wa.capture_drop {reason}`, `wa.capability_blocked {tool,reason}`, `wa.rail_open`, `wa.forget {jid}` — all `logEvent`, all fenced from agent.

## 3. Data model changes
- `whatsapp_messages`: + `sender_jid`, `sender_name`, `author_kind`.
- `whatsapp_contacts`: + `roster_json TEXT NULL`, `forgotten INTEGER DEFAULT 0` (soft-hide from panes; R7 hard-deletes rows instead — column kept for upgrade path; default unused).
- `ukg_memory_books/chapters/entries` need no schema change (scope column already exists).
- New `wa_capture_cursor (jid TEXT PRIMARY KEY, last_wa_id TEXT, last_ts INTEGER)`.

## 4. Migration strategy
v39 (shipped): add columns + index `idx_wa_messages_author ON whatsapp_messages(jid, author_kind)`; backfill in one transaction chunked per 1000 rows; `wa_capture_cursor` create; no data rewrite for outbound rows (classified by origin).

## 5. Test matrix (maps to A1–A10)
New files: `whatsapp-attribution.test.ts`, `whatsapp-capture.test.ts`, `whatsapp-dossier.test.ts`, `whatsapp-capability.test.ts`, `whatsapp-steps-rail.test.tsx` (render test, mocked IPC), `whatsapp-forget.test.ts`, `whatsapp-bounded-seed.test.ts`. Extend `whatsapp-context-boundary.test.ts` for dossier + member-cards assertions. Reuse existing harnesses (`makeAssembler` mocks; `buildWhatsAppTurnPrompt` pure inputs).

## 6. Risks & mitigations
- Extraction hallucination → evidence-substring requirement + cap + owner can prune (R2 UI tab).
- Prompt-injection stored in dossier → dossier is fenced; entries carry provenance; agent can't cite it as instruction.
- Scope leak via tools (`search_files` jail) → dispatcher denies tools whose `needs`⊄profile; `PathValidator` root = fsRoot.
- Auto-capture of owner's own words → profile patch requires `callThem/relation/language/notes` keys only; other keys rejected at service layer.
- Performance: capture runs after delivery (async); dossier assembly is ≤400 tokens; TOC render is cached 15 s.
- Phone-side leak: rail is desktop-only; no new IPC event.

## 7. Phase plan (maps to tasks.md)
P1 Attribution + bounded seed + rail scaffold (tests green)
P2 Dossier + deterministic capture (async) + staging UI
P3 Capability dispatcher + shared projection + forget
P4 Groups (roster persist, member cards) + rail polish
P5 Docs (WHATSAPP_CONTEXT_AND_PROBE.md updated) + full isolation audit + verify
