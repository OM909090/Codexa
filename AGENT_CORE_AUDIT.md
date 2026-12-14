# Runtime audit and duplication matrix

Baseline observations are about execution correctness. See `AGENT_RELIABILITY_BENCHMARK.md` for what was actually exercised.

| Priority | Source evidence before migration | Consequence |
|---|---|---|
| High | `ChatService.startQueued` kept the supplied/bound ID after `adoptConversation` chose a different session. | Binding, transcript and run could disagree with the adoption decision. |
| High | `Orchestrator.streamTurn` used the sole pending call for a fragment even if its explicit ID differed. `parseInput` wrapped arrays and scalar JSON in `{value: …}`. | Wrong or malformed arguments could reach a handler. |
| High | `ToolRegistry.execute` synthesized `observed: true` when a read-back threw. | An inconclusive check was indistinguishable from a verified operation. |
| High | `MessageRepository.slimMeta` returned null when stripping images and diff sides still exceeded 256 KiB. | A multi-result turn could disappear on restart, even if all individual results were within limits. |
| High | `ChatService.rehydrateWindow` replayed unpaired calls as-is. Wire normalization can drop those calls. | A process interruption could erase evidence of a pending operation from model context. |
| Medium | `SessionService` keyed active tool labels by workspace and cleared them on any task's `done`. | Concurrent sessions could inherit or lose the wrong activity label. |
| Medium | `mapMcpResult` read selected recovery fields but ignored ordinary structured-only data. | A successful structured response could become “no output”. |
| High | Primary `ProviderService` stopped before examining a terminal model ID. Forced OpenAI responses forwarded tool calls before confirming completion. | A replacement generation could leak a partial call or evade the model comparison. |
| High | MCP risk classification allowed a server hint to remove destructive status. Approvals could outlive re-registration. | Permission depended on the claimant and could follow a different handler. |
| High | `TeamService` allowed verify commands without its optional gate; `createBackend` did not provide it. `TeamTools` coerced verdicts with `Boolean`. | Model-authored commands lacked a workspace approval decision; even a string `"false"` meant pass. |
| High | Collaborative completion set **every** plan item to `verified`, including after a negative verdict. | Review and independent execution evidence were conflated. |
| Medium | Usage fallback counted visible text only and lost the separate cost of a forced generation. Estimated provenance disappeared on database insert. | Under-counted requests and ambiguous historical metrics. |
| Medium | `ContextLedger.observe` could accept a flagged shortened prompt within the valid calibration band. | A partial prompt could teach the estimator to pack more context next time. |

| Apparent duplication | Consumers / decision |
|---|---|
| Chat, team, voice entrypoints | Share `Orchestrator.run` already. Keep transport, scheduling and worker lifetime policy distinct. |
| `SessionService.append` and `appendForTask` | Both persist via `persistMessage`; ordinary user input and task-bound tool trails have different metadata. Share conversion, not session selection. |
| `ContextAssembler`, `ContextLedger`, provider fitting | Selection, calibrated measurement and wire compatibility are different responsibilities. Do not apply a second independent history truncator. |
| OpenAI and Anthropic readers | Keep wire-specific SSE parsing, validate the common event protocol at the join. |
| Code workspace mode, MCP Code Mode, batch file reads | Routing, disclosure and read composition are not interchangeable. Preserve multi-file reads and collaborative mode. |
| Marketplace discovery, live MCP index and registry | Installation candidates are not connected tools. Catalog authority belongs to live registration and run policy. |
| Tool read-back, agent claim, team verdict | Preserve evidence levels; neither a model response nor successful transport proves an external side effect. |
