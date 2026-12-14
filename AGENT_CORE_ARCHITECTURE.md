# Runtime decisions and rollout

Keep the composition root and **one** execution loop. `RunOptions` describes a bound run, not a new provider client. `ChatMessage` is the provider-independent conversation; only the adapters encode wire roles. `ProviderStreamEvent` is the incoming protocol. `ToolExecutionContext` carries trusted identity separately from model arguments; policy stays in the existing dispatch path. `ToolResult` is an operation report, not proof of the user's objective.

| Boundary | Authoritative state | Invariant / transition |
|---|---|---|
| Session | SessionService + SQLite; ChatService owns queued starts | Resolve ownership before the start slot; only the chosen session is bound, appended and charged. |
| Run | Orchestrator + task signal | start → assemble → request → validate → persist uses → dispatch → persist results → remeasure → request or terminal. No second agent engine in a batch. |
| Recovery | ordered session rows + journal + scoped digest/watermark | Evidence before prose. Missing results mean unknown outcome, not permission to repeat. Never overwrite original rows with a summary. |
| Provider | ProviderService + gateway + model profile | Reject ambiguous tool streams before dispatch. Preserve measured usage even on refusal. |
| Tools | Orchestrator policy + ToolRegistry | Each operation gets its own check. Failed observation is distinct from successful observation. |
| Code Mode | existing owner toggle + per-request catalog | Preserve MCP selectors; permit only a bounded declarative read plan, not a host language. |
| Delegation | TeamService / TaskSupervisor | Compose roles and scope into the same loop. Child delivery and integration verification are different events. |

Rollout order: reproduce failures with scripted providers and local stores; fix binding and rehydration; normalize stream and tool outcomes; introduce opt-in composition; run focused suites before broader regressions. No replacement database, provider API or IPC protocol. Schema 46 adds one nullable `usage_events.estimated` column. Preserve old rows and readers; disabling Code Mode removes the additional request surface. Roll back source without dropping the column or restamping the database. Back up the database and journal before a desktop deployment; an in-place downgrade has not been exercised.

## Contracts in the running code

`ChatService` selects identity, `ContextAssembler` selects content, `ProviderService` owns transport attempts, `Orchestrator` owns turn transitions and operation order, and `ToolRegistry` owns local invocation. Neither the renderer nor a provider gets a new executor. A step snapshots its catalog revision, offered names and batch eligibility. A reconnect that changes the requested handler invalidates permission to dispatch that call even if the provider-facing name is unchanged. The per-name check does not invalidate unrelated tools.

`ToolExecutionEvidence` describes a registry invocation or cache read, not an authorization grant. A report says the handler returned; observation means its named read-back succeeded. An unknown result means the effect may have happened. A rejection before invocation can have no execution timestamp. A durable task binds rows; a call ID pairs uses and results **within** that turn. IDs are not global transaction keys. Old results without receipts remain readable.

The execution state machine is not an OS sandbox. `ApprovalService`, workspace policy, trusted task correlation, structured file ownership, resource leases and local process restrictions serve different purposes. The authority of the desktop shell, external MCP processes and owner-operated integrations is described separately in [the boundary audit](SANDBOX_SECURITY_AUDIT.md).

Future work requires explicit versioning for a transactional per-operation event store, durable pause/resume, reconciliation with external systems, and verified per-model capability matrices. Do not infer those properties from the in-process state machine.
