# Tools, authorization and MCP

## Source of truth

The reproducible inventory is `node scripts/agent-core-inventory.mjs > inventory.json`. `tools[]` links each declaration to schema, implementation, workspace, mutability, read-back and parallel/deadline declarations. The scan finds **124 declaration sites**, **41 literal parallel-safe flags** and **10 read-back declarations**, not 124 simultaneously offered names. The read-back sites cover browser start/stop, file write/edit/edit-many, WhatsApp and Telegram send, Remotion start/stop and command execution. Each observes a different property. A successful command is not proof that the user's larger task is done.

`createBackend` registers filesystem/search/shell, web, knowledge/memory, skills, messaging, transfers, scheduling, artifacts/documents/media, voice, device, control, team and live capabilities in stages. `McpService` registers dynamic closures. `load_tools` is conversation state handled by the orchestrator; `code_batch` is a virtual request definition rather than a permanent registry entry.

## Per-operation path

1. `listFor` applies workspace and group visibility. `offeredToolDefs` adds role, capability, Code Mode and tier decisions. This same projection is measured before the request. `TurnCatalog` snapshots names, registry revision and batch eligibility. Discovery, installation, registration, disclosure, approval and execution are separate decisions.
2. Collect by ID. Reject irreconcilable fragments and over-limit streams. Maximum 50 calls per turn and 512 KiB of input per call. Nonempty arguments must parse as a JSON object. A malformed call gets an error, not tolerant execution with defaults. The unique canonical name repair only handles collapsed underscores.
3. Remove model-supplied `__` fields. Build frozen host context with workspace, scope, channel, **bound session**, task and tool IDs. Legacy fields are injected from that context. `evaluateToolDispatchPolicy` checks run/role, team veto, existence and parse status. `ApprovalService` consumes trusted context separately. Live runs follow their own grants instead of interactive approval. Resource and workspace rules still apply.
4. Recheck authorization and registration after waits. A newly registered replacement cannot consume approval for the old handler. Code Mode also rejects undisclosed MCP calls. Legacy lazy grouping outside Code Mode is a disclosure optimization, not a complete per-request capability system. Cached reads do not bypass the gate. Invalidate cached search/list data after attempted mutations and MCP calls, even on failure.
5. Registry execution rechecks scope, wraps normal handlers and read-back in the same timeout and records `reported`, `observed`, `failed` or `unknown`. Dedup hits are `cached`. The default deadline is 30 seconds; long-running tools can own their lifetime. Timeout or lost observation is not evidence of rollback. Independent reads may overlap, but result rows retain call order. Large outputs may spill to disk. The UI, live model and durable transcript receive different projections.

## MCP lifecycle

`MarketplaceService` reconciles configuration, quarantine and enabled records. `probe` opens and closes a client without registering tools. `connect` replaces a prior record, checks attempt identity, validates transport configuration, lists tools, applies caps and name admission, and registers sanitized provider names while retaining original remote names. Close/error/disconnect removes the prefix. The compact index keys on registry revision and offered counts; same-name replacement invalidates it. Health re-lists tools with a cleared deadline; pending is distinct from failed. It compares capped name/risk surfaces like probe. A health hash is **not** a schema signature or semantic guarantee.

| Boundary | Policy in `McpService.ts` |
|---|---|
| Admission | 50 ordinary server slots plus reserved engines; first 100 tools per server, partition threshold 25; configured workspace and allow/deny selectors |
| Authority | Server `readOnlyHint`/`destructiveHint` no longer reduce approval. Only exact locally configured `toolReadOnly` names do. Review overrides and saved risk hashes when upgrading. |
| Time/rate | Connect/list 30 s each, health 10 s, invocation 60 s; 120 calls/server/minute and 600 overall/minute |
| Schema/output | Schema cap 64 KiB, depth 8, description cap 1,024 characters. Combined text body budget 1 MiB before provenance/recovery framing; up to 10 image blocks, each with a data-length limit. Normal tool ceilings still apply. |

Remote result text is attributed and untrusted. Structured-only data is retained; `next_call` is a rendered suggestion, never dispatched by the mapper. A transport acknowledgement is not independent verification. The mock-client test exercises probe, local risk, registration, health and removal; no external server was contacted. Runtime argument checks remain handler-specific outside strict Code Mode plans. Server-side changes without a reconnect, external side effects and non-cooperative processes require separate reconciliation.
