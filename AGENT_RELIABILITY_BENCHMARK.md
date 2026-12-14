# Reliability benchmark and verification record

## Environment and controls

Linux, Node 22.23.5. The working tree did not have a usable install: the manifest requested `undici@^7.31.0` while the lock root recorded `^7.29.0`, among other dependency differences. `npm ci` was blocked. No dependency files were rewritten. For local checks, an isolated copy used the lock root as its dependency manifest, a `dompurify` override and install scripts disabled during dependency resolution. A temporary `node_modules` link let the normal repository scripts run against the **working source**. The tests used the repository pretest step. This is not proof of a reproducible clean install, a packaged Electron build, or live API connectivity.

The first nine regression cases failed before the corresponding fixes. They covered session adoption, concurrent activity, missing outcomes, oversized metadata, read-back failure, structured-only MCP data and three argument attribution/type errors. The final suite includes these and additional cases. The full unmodified reference source was exported from the pre-change Git revision and run with the same dependency tree. Because its historical Markdown files differ from the working directory, four documentation-dependent files were also checked with the reference source and the working directory's Markdown/configuration. No historical reports were restored or invented to satisfy those assertions.

## Results

| Check | Result |
|---|---|
| `npm run typecheck` | Pass, no TypeScript diagnostics |
| `npm run lint` | Exit 0; **439 warnings**, zero errors. Not a strict-lint pass. |
| Focused command below | **80 files, 1,056 passed**, 12.59 s |
| Reference `npm test` | 4,349 passed, 19 failed, 15 skipped, 11 failed files. Reference includes historical documentation absent from this workspace. |
| Final `npm test` | **4,381 passed, 15 failed, 15 skipped**; 333 files passed, 13 failed (includes one collection failure), 3 skipped; 58.37 s. Exit 1. |
| Failure comparison | All 16 final failure headings (15 assertions plus collection) also occurred in the reference checks. No unmatched failure heading. This is not a green full suite. |

```sh
npm test -- src/__tests__/agent-core-reliability.test.ts src/__tests__/agent-code-mode.test.ts src/__tests__/provider- src/__tests__/anthropic- src/__tests__/parallel-tool-args.test.ts src/__tests__/adaptive-context-window.test.ts src/__tests__/tool- src/__tests__/mcp- src/__tests__/approval-service.test.ts src/__tests__/session- src/__tests__/message-repository.test.ts src/__tests__/conversation-session.test.ts src/__tests__/context- src/__tests__/per-step-history-windowing.test.ts src/__tests__/whatsapp-item4-compaction-only-context.test.ts src/__tests__/team-service.test.ts src/__tests__/collaborative-mode.test.ts src/__tests__/live-
```

The two earlier tests expecting an owner history slice conflicted with the shipped monotonic-history contract. They now compare the entire pre-fit prefix while retaining role-specific wire checks. Five live-liveness cases assumed synchronous startup; they now wait for directory setup and actual entry into the worker. No tests were skipped to reach the focused result. The provider acceptance check now covers the shared generation path with a spy as well as a structural check.

### Outstanding failures by file

* Missing workspace artifacts: `whatsapp-context-panel` fails collection (`docs/WHATSAPP_CONTEXT_AND_PROBE.md`); `audit-batch-07-frontend` expects `FULL_REPO_BUG_AUDIT.md`; `production-readiness-exploration` and `production-readiness-preservation` expect historical verification artifacts including `VERIFICATION_MATRIX.md`.
* Runtime and source assertions: `backend-audit-hardening` call-repository foreign key, `call-voice-settings` fallback audio, `lifecycle-wiring` Telegram teardown/reconfiguration source assertion, `skills-progressive-disclosure` repository directory naming and `whatsapp-item5-validated-media-sharing` vendored Python timeout expectation.
* UI expectations: `ui-batches-1-3-regressions` (four dialog/drawer cases), `whatsapp-item8-creative-ui`, `whatsapp-learning-tab` and `whatsapp-steps-rail` (one each).

## Code Mode experiment

`agent-code-mode.test.ts` creates a temporary project with `app.ts` and `view.ts`. It uses native file/search handlers and the real orchestrator, registry, approval seam and memory, with deterministic scripted generations. It compares directory listing, file reading and symbol search, asserting equal operation outputs. Input bytes are the serialized internal `{messages, tools}` before adapter encoding. Result bytes include structured metadata. Timings below are **one focused run**, not a distribution, network latency or a model speed forecast.

| Approach | Requests | Estimated input tokens | Input bytes | Stored result bytes | Elapsed ms |
|---|---:|---:|---:|---:|---:|
| Sequential | 4 | 26,894 | 104,842 | 517 | 46 |
| Native parallel | 2 | 13,465 | 52,294 | 517 | 7 |
| Declarative batch | 2 | 15,033 | 57,422 | 979 | 10 |

Batch schema alone: approximately 432 tokens. Batching cut two round trips versus sequential calls but cost 1,568 more estimated input tokens than native parallel. Native parallel is the better baseline here. The full-suite run had different timings (119/17/25 ms), illustrating why a latency claim would be premature.

## What this measures

The tests assert observable handler counts, result pairing, scope, approval, cancellation, deadline and persistence properties, not an LLM's assertion of success. They also exercise replacement-stream failure, invalid usage, MCP risk classification and disconnect through a mock transport, SQLite projection via `node:sqlite`, local child acceptance checks and role policy. They do not measure real provider accuracy, package installation, actual network billing, process-crash consistency across stores, production MCP behavior, OS confinement on multiple platforms or long-running fleet reliability.
