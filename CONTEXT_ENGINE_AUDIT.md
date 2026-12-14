# Context engine: storage, selection and accounting

## Four different quantities

| Quantity | Producer | Meaning |
|---|---|---|
| History retained | `MemoryService`, `SessionService` | Active turns, older digest and separately stored transcript. Not all durable rows are in the next request. |
| Estimated prompt | `ContextAssembler`, `TokenService`, `Orchestrator.measureTurnTools` | Selected instructions, memory, history, media approximation and the actual offered definitions. Not the size of the JSON transport. |
| Live context | `ContextLedger.measure` | Rounded `(overhead + history) × calibration`. Snapshot and peak are scoped; the meter is not cumulative token spend. |
| Generation usage | `ProviderService` → `usage` → session ledger | Total input and output per generation. Cached reads are included in input; the runaway budget charges fresh input plus output. A price is only as good as the available profile. |

`resolveContextWindow` supplies the base window; adaptive bounds can reduce it. `usableContextFor` removes the output reserve and safety margin with a floor. `compactThresholdFor` targets 85% of usable; `compactTargetFor` aims to retain 10% of usable history, never above the history trigger. Tool definitions and system blocks consume overhead **once**. Model size, configured carryover, image estimates and floors affect the actual result. Compact prompt and minimal-tool thresholds in `volatileBudget.ts` are 32,000 and 12,000 respectively.

`ContextAssembler.assemble` builds workspace, role, environment and admitted volatile layers. Identity, working plan, notes, tree, scoped knowledge, skills, experience, memory book, MCP index and digest compete for room. Trivial turns and team workers skip heavy owner recall. External WhatsApp has separate contact and proxy rules. The active request and call/result relationships must survive reconstruction. The production loop passes the growing `messages` array across steps. Two obsolete tail-window expectations now assert full prefix equality before wire fitting, alongside the existing tests for role-specific wire flags. Wire fitting remains a separate final constraint.

## Calibration and summary integrity

The heuristic distinguishes prose, punctuation-heavy code and CJK. A precise tokenizer can be installed; otherwise all local counts are estimates. The ledger rejects estimates, tiny samples, small image-bearing prompts, ratios outside 0.5–2.5 and now explicitly flagged upstream shortening. It keeps the last input reading for diagnostics without training on that sample. Accepted measurements use an EWMA (weight 0.3), with model-specific priors. A changed model resets the local fit. The ledger's working set is capped at 256 scopes; `MemoryService` caps 100 conversations and normally up to 2,500 messages per window.

Compaction folds evicted turns deterministically first. Optional model refinement is bounded and generation-checked; obsolete results must not replace newer state. Voice refinement may finish after the original turn. Summarizer and narration calls carry auxiliary purpose; they count toward usage but not the last conversation prompt. A digest is derived data, not proof, executable policy, or a replacement for the SQLite transcript. The journal stores the submitted message projection, not necessarily the original full tool output.

## Evidence and residual risk

See `context-ledger`, `context-state-repository`, `context-token-verification`, `context-watermark`, `session-token-budget`, `adaptive-context-window` and `agent-code-mode` tests. Validate estimates against provider measurements per model before changing thresholds. Local estimates are not billing-grade. A short reported input is a warning, not conclusive evidence of which instructions the remote endpoint retained. Compaction and final wire fitting can still lose detail; reread source before consequential edits.
