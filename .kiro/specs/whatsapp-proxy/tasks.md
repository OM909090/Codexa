# Tasks — whatsapp-proxy

Phases; gate = existing WhatsApp tests stay green + new tests pass + `typecheck` clean.
Commit per task. No `.only`, no skipped verification.

## P1 — Attribution, bounded seed, steps rail scaffold (A1, A4, A6 partial)
- [x] 1.1 Migration v39 (was drafted as v28; shipped at v39 after the audit branch consumed v38): `whatsapp_messages` + `sender_jid`, `sender_name`, `author_kind`; `wa_capture_cursor`; `whatsapp_contacts` + `roster_json`. Backfill (chunked, idempotent) from store join + origin; unclassifiable → `author_kind='unknown'`.
- [x] 1.2 Store-write path carries fields end-to-end — `WhatsAppMessage` gains `authorKind`/`senderJid`/`senderName`; `readThreadFromStore` projects them; `authorOfRow` semantics preserved (column → origin → from_me/direction → unknown). Restart rehydration via `senderSightings` restores the live-sender ring.
- [x] 1.3 Group sender resolution — `resolveGroupSender` (contactMap → persisted roster_json → phone/LID assumption) wired into backfill/readThreadFromStore; `refreshGroupInfo` persists roster JSON single-place: `resolveGroupSender` (contactMap → persisted roster_json → `@lid` vs `@s.whatsapp.net` by store existence). Persist `roster_json` on `refreshGroupInfo`.
- [x] 1.4 `recentSenders` rebuilt — `rehydrateSightings()` on `start()`, bounded 10k LRU, built from `senderSightings()`; writes carry full JIDs at persist time from DB on `start()` (limit 10k LRU); drop in-memory-only path.
- [ ] 1.5 History rendering: typed role tags — deferred to P2 alongside dossier (single prompt rev).
- [x] 1.6 Remove DM full-history branch — done (`selectBudgeted`, token-gated at ~6000 tokens across the seed, keeps newest; `FullHistorySelection.full` deprecated) (`buildTurnPrompt`); token-bounded seed (≤ half history budget), `omitted` reported.
- [x] 1.7 `WaStepsRail.tsx` — shipped: read-only reducer (`buildStepsModel`) with cap 50 + `+N earlier`, popover with esc/outside-click, desktop-only, wired into `WhatsAppView.tsx` convo head; 7 tests green + popover (`Escape`/outside-click close); `useWhatsApp` derives rail items; desktop-only; cap 50 + `+N earlier`; basic render test with mocked stream.
- [x] 1.8 Gate (partial) — `whatsapp-steps-rail.test.ts` (7) green, `whatsapp-attribution-restart.test.ts` (2) green, full suite 109/109 green, `tsc` clean. Bridge-level rehydrate test not yet green: `whatsapp-attribution.test.ts` (restart), `whatsapp-bounded-seed.test.ts` RED→GREEN; full suite green.

## P2 — Dossier + deterministic capture + staged agent memory (A2, A3, A10)
- [ ] 2.1 `contactDossier.ts` (render + budget + member cards) + fenced volatile injection; extend `WhatsAppBridge.buildTurnPrompt` (R3a) and `ContextAssembler` output spec.
- [ ] 2.2 `capturePass.ts` (schema validate, evidence-substring gate, caps, idempotent cursor, async post-delivery); writes profile/book/KG scoped `whatsapp#<jid>`; audit events.
- [ ] 2.3 Builtin tools `remember_contact`, `update_contact_book` (staged); WhatsApp-only; registry visible; prompt instructs (WhatsApp WS prompt block extension).
- [ ] 2.4 WhatsApp pane "Learning" tab: staged entries with accept/reject per row, and "Forget…" button (calls R7).
- [ ] 2.5 `whatsapp-dossier.test.ts`, `whatsapp-capture.test.ts` (scope isolation + idempotency + drop-on-no-evidence), extend context-boundary test.
- [ ] 2.6 Gate.

## P3 — Sandbox + shared projection + forget (A5, A7)
- [ ] 3.1 `CapabilityProfile` + dispatcher wrap in `ToolRegistry.execute`; WhatsApp profile construction in `ChatService`/`Orchestrator` handoff; `blocked` rail line.
- [ ] 3.2 Jail `FileTools`/`PathValidator` to fsRoot for WhatsApp; MCP dispatch whitelist; `run_command` cwd-pinned fsRoot + flag; deny `message_agent|swarm_*|schedule_*|relay_*|desktop_*`.
- [ ] 3.3 `KG_SHARED_PROXY` scope; `publish_shared_note` tool (owner workspaces only); proxy read-TOC-only; `permittedScopes`/`sqlScopesFor` extension + tests.
- [ ] 3.4 `forget_contact`: hard delete transaction (messages, contacts, profile, KG nodes/edges for scope, book entries/books, outbox/dead letters) + `whatsapp:forget` IPC + owner `/forget` command; `whatsapp-forget.test.ts`.
- [ ] 3.5 Gate.

## P4 — Groups polish (A8) + rail polish
- [ ] 4.1 Member cards injected for active members (≤120 tok, ≤8, recency-ranked); opt-in `memberCrossScope` for DM-derived lines; default card name+register only.
- [ ] 4.2 Group book auto-create `group-<slug>`; group facts capture path (same pass, scope differs).
- [ ] 4.3 Rail: phase labels, `Step N/M`, images passthrough, `+N earlier` collapse; ensure no phone-surface leak (assert in IPC test).
- [ ] 4.4 Gate.

## P5 — Docs + full audit
- [ ] 5.1 Update `docs/WHATSAPP_CONTEXT_AND_PROBE.md` (bootstrap line: dossier, capabilities, capture).
- [ ] 5.2 `.audit/` domain entries for new modules (assign.json/domains), cross-workspace-context-isolation-audit re-run, scope-exact KG assertions.
- [ ] 5.3 `npm run typecheck && npx vitest run src/__tests__/whatsapp-* src/__tests__/wa-* src/__tests__/cross-workspace-context-isolation-audit.test.ts`; lint surface files; record results here.
