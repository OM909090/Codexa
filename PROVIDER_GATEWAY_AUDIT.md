# Provider and model gateway

## Routing and capability evidence

`provider/ProviderService.ts` resolves the configured profile and per-call overrides, warms metadata, selects the wire, fits the conversation and streams through `ProviderGateway`. A model identifier is not a protocol. The supported **wire families** below are not a claim that every commercial endpoint was exercised.

| Concern | OpenAI-compatible | Anthropic-compatible |
|---|---|---|
| Request | `openai.ts`: chat messages, function tools, tool results by ID; model-dependent reasoning and output options | `anthropic.ts`: separate system blocks, typed content, `tool_use` and `tool_result`, reasoning/cache options |
| Stream | `choices[0].delta`, indexed or ID-keyed calls, terminal finish reason or `[DONE]` | `message_start`, block index, inline complete inputs or JSON deltas, `message_delta`/`message_stop` |
| Input | Prompt total includes reported cache hits | Add uncached input, cache read and cache creation exactly once |
| Missing data | Estimate observed output including reasoning and argument fragments; no invented cached/hidden counts | Same fallback on completed streams without usage |
| Special handling | Narrow, single forced-tool retry on eligible custom first-turn prose; no escalation after tool results | No such retry; inline non-object arguments rejected |

`resolve.ts`/`modelRegistry.ts` distinguish declared, registry, heuristic and default capabilities. An exact **routed** OpenCode window takes precedence, then provider metadata, registry matches, inferred sizes and conservative fallback. Vision, reasoning, supported efforts, audio/video, max output and pricing resolve separately in `buildProfile`. A metadata declaration is not a completed inference. `adaptiveWindow.ts` adjusts bounds by route/model from observed acceptance and overflow, not from estimates. `gateway.ts` handles request preflight, schema normalization, media policy and wire validation. `semaphore`, `hostBreaker`, cooldown, priority, retry and body-idle limits solve separate problems; the orchestrator must not restart an exhausted retry ladder blindly.

## Changes at the stream boundary

* `parseSSE` tracks malformed data and the completion sentinel for consumers that need stream integrity. Warnings no longer print malformed response fragments. OpenAI rejects conflicting call identity, ambiguous unlabelled parallel arguments and over-budget arguments before unbounded pre-name accumulation. Both adapters return errors for malformed or abnormal tool generations. The common loop sees an error before dispatch. Text-only finish notices retain legacy handling.
* `ProviderService` checks terminal model metadata as well as early and late deltas. `sameModelId` tolerates cosmetic provider prefixes and tier suffixes; it cannot authenticate an endpoint. After output is exposed the gateway cannot safely concatenate a replacement tool stream. When eligible, the forced response is buffered and only a complete, accepted tool generation replaces the original prose. The replacement is not another agent run.
* Provider usage is validated for non-negative safe integers and subset consistency. Invalid totals do not train acceptance or cause forced execution. Locally estimated totals use `StreamOutputEstimate` rather than a per-frame character ceiling. The first and forced generations get separate usage events; a measured replacement does not erase the first estimate. `ContextLedger` ignores estimated and flagged shortened samples. Schema 46 records the nullable provenance flag per usage event. Old rows stay unknown, not retroactively classified.
* `upstreamTruncated` is a heuristic: the provider and orchestrator use different minimum sizes and discrepancy thresholds (8k/70% and 4k/75%). A discrepancy is not proof of which text was dropped. Model mismatch, failed requests, incomplete streams, remote billing adjustments and omitted usage may still leave actual spend unknown. Historical aggregates combine estimates and reports; they are not invoices.

## Verification scope

`provider-tool-escalation.test.ts` uses a real gateway with a scripted `fetch` and SSE responses, including late substitution, incomplete output, a malformed frame, an error after a tool starts and inconsistent totals. `provider-served-model`, `provider-stream-honesty`, `provider-gateway`, `anthropic-parallel-tools`, `parallel-tool-args`, `adaptive-context-window` and `context-state-repository` cover adjacent contracts. No live credentials, model-quality ranking, tokenizer calibration study or multi-vendor availability result is implied.
