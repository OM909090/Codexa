# Agent core migration tracker

Statuses refer to the named slice, not to the entire product. **Local** means implemented and exercised in local tests. **Partial** means relevant enforcement exists, but the stronger property remains unproved or incomplete.

| Area | Change and compatibility | Evidence | Status / remaining work |
|---|---|---|---|
| Discovery | Static AST graph plus manual production entrypoint map. No directory rewrite. | `agent-core-inventory.mjs`, discovery and audit reports | Local; dynamic catalogs require a running host |
| Canonical runtime | Keep one orchestrator. Shared call/argument limits; per-turn catalog snapshot and receipt projection. | `agent-core-reliability`, `tool-*` | Local for agent dispatch; auxiliary inference and host process paths remain separate |
| Sessions | Resolve ownership before queueing, return adopted ID, share append path, track activity per record. | `session-*`, `conversation-session` | Local; unknown historical ownership still depends on repository state |
| Recovery | Retain pairing under metadata pressure; unknown synthetic outcomes only in rehydrated memory. | `message-repository`, `context-watermark`, reliability tests | Partial; no distributed commit or guaranteed byte-for-byte recovery |
| Context | Preserve sequential prefix, reject truncated calibration samples and account for both generated requests. | `context-*`, `per-step-history-windowing`, WhatsApp role fixture | Local; estimate accuracy needs measured per-model data |
| Provider | Check terminal identity, malformed/abnormal tool streams and forced generations. Validate usage. | `provider-*`, `adaptive-context-window`, parallel argument fixtures | Local; remote service and billing not tested |
| Usage storage | SQLite 45 → 46, nullable `usage_events.estimated`; propagate auxiliary provenance. | `context-state-repository` | Local repository test; validate an existing desktop profile backup before rollout |
| MCP | Ignore remote risk downgrades, retain local exact grants, synchronize capped health surface and invalidate changed handlers. | Mock client, `mcp-*`, approval replacement test | Partial; review prior approval hashes, live reconnect and remote schema drift |
| Code Mode | Optional virtual read plan behind existing toggle. Normal calls remain available. | `agent-code-mode` | Local; keep off by default; no arbitrary language executor |
| Sandbox | Typed approval metadata, strict background pre-spawn refusal and bounded verification authorization. | `approval-service`, `tool-authorization`, `team-service` | Partial; host-specific isolation and network policy not certified |
| Subagents | Gate verification commands and verdicts, preserve item evidence, handle startup cancellation and prohibit recursive live team controls. | `live-*`, `team-service`, `collaborative-mode` | Local lifecycle; integrated project correctness requires independent checks |
| Prompts | Preserve composer; update Code Mode and isolation instructions; generate source index. | `--prompt-index` and source map | Partial; user-loaded and remote content is dynamic |
| Release | Typecheck and normal lint pass with warnings. Focused tests pass. | [Verification record](AGENT_RELIABILITY_BENCHMARK.md) | **Blocked** by install drift and unresolved full-suite failures |

## Rollout and rollback

1. Reconcile the declared package versions and lockfile in a separate reviewed dependency change. Repeat clean installation and all gates. Do not treat the temporary test dependency tree as a release artifact.
2. Back up the local database, journal and config. Exercise upgrade from a real v45 profile, reopen an old and a new session, and compare message IDs, usage provenance, watermarks and attachments. Historical usage remains nullable. Do not run a destructive downgrade.
3. Review MCP local read grants, update prior approval decisions where warranted, test disconnect during consent and validate the host sandbox. Leave batching off until the intended provider is tested. Validate a real child task with denied and approved checks.
4. If batching is problematic disable the toggle. If a tool surface changes unexpectedly, disconnect it and review it rather than replaying pending calls. For a wider rollback use the prior application with a compatible database backup. Preserve evidence of uncertain effects for reconciliation. Do not silently relax authority to restore prior automation.
