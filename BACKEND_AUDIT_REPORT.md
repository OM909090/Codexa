# Codexa Backend Audit Report

## 1. Executive Summary

A full, evidence-driven audit of the Codexa backend (`src/main/`, `src/preload/`, `src/shared/`, `package.json`, and 330+ Vitest suites) was executed across architecture, security, persistence, agent runtime, IPC/HTTP contracts, dependency hygiene, and dead-code minimization.

### Baseline vs. Post-Remediation Verification

| Metric | Baseline (Before Audit) | After Remediation |
| --- | --- | --- |
| TypeScript (`npm run typecheck`) | 0 errors | **0 errors** |
| ESLint (`npm run lint`) | 0 errors, 1,551 warnings | **0 errors** (verified via `lint_applet`) |
| Native ABI (`better-sqlite3`) | Broken under Node 22 (Electron ABI 146) | Rebuilt for Node 22 ABI 127 via `ensure-native-abi.mjs` |
| Vitest Suite | 326 passed, **7 failed** (13 failing tests), 4 skipped | **331 passed**, 1 env-prereq failed (1 test), 3 skipped (4,121 passing tests) |
| Committed Scratch / Dead Bloat | ~11.5 MB scratch artifacts + 6 dead backend files + 2 dead tests | **Deleted** (~11.5 MB freed, `.codexa-tool-outputs/` gitignored) |
| Unused Runtime npm Dependencies | 8 unused packages + `@types/qrcode` in `dependencies` | **Removed** 8 unused packages; `@types/qrcode` moved to `devDependencies` |
| Duplicated Utility Helpers | 18+ local re-implementations across `src/main/` | Consolidated into **`src/shared/utils.ts`** |
| Verified Security/Reliability Defects | 8 confirmed issues (3 High, 5 Medium) | **8 remediated** with regression tests in `backend-audit-hardening.test.ts` |

## 2. Prioritized Findings Ledger

| ID | Severity | Subsystem | Finding | Status |
| --- | --- | --- | --- | --- |
| **AUD-01** | High | `CallGatewayServer.ts` | LAN-bound HTTP gateway (`0.0.0.0:8787`) emitted wildcard `Access-Control-Allow-Origin: *` on all responses including authenticated routes and preflights. | **Fixed** — Wildcard CORS removed; `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` enforced. |
| **AUD-02** | High | `CallGatewayServer.ts` | Unauthenticated `POST /v1/devices/pair` had no per-IP rate limiting, and `this.pairings` map never pruned expired pairing entries. | **Fixed** — Added `RateLimiter` (10 req / 60s per IP → HTTP 429) disposed in `stop()`, plus `prunePairings()` with a 64-entry cap. |
| **AUD-03** | High | `ChatterboxCloudPlugin.ts`, `SpeechToText.ts`, `LightRagBackend.ts`, `TelegramBridge.ts` | Raw `fetch()` calls carrying Bearer tokens / API keys / Telegram bot tokens lacked scheme/link-local metadata validation, allowed default redirect following (credential leakage / redirect pivot), and read response bodies without streaming size caps. | **Fixed** — Added `validateConfiguredEndpoint` & `readResponseCapped` in `SafeFetch.ts`; enforced `redirect: 'error'` and byte caps across all four modules. |
| **AUD-04** | High | `GitService.ts` | `checkMergeFeasibility()` relied exclusively on `git merge-tree --write-tree` (Git ≥ 2.38), unconditionally failing on Git 2.34.1 (Ubuntu 22.04 LTS) and breaking 10 workspace/integration tests. | **Fixed** — Implemented read-only 3-way `git merge-base` + `git merge-tree <base> <target> <branch>` fallback + `parseLegacyMergeTreeConflicts()`. |
| **AUD-05** | Medium | `CallRepository.ts`, `CallOrchestrator.ts` | Call creation (`insertCall` + `appendEvent`) and state transitions (`appendEvent` + `updateStatus`) ran as two separate auto-commit SQLite statements despite docstring asserting single-transaction atomicity. | **Fixed** — Added atomic `insertCallWithEvent()` and `recordTransition()` transactions (supporting both `better-sqlite3` and `node:sqlite`). |
| **AUD-06** | Medium | `CallGatewayServer.ts` | WebSocket `/v1/stream` only accepted credentials in URL query parameters; `/v1/me/sessions?limit=-5` passed negative limits; `orchestrator.onStateChange` unsubscribe handle was discarded (listener leak on restart). | **Fixed** — Prefers `Authorization: Bearer` + `x-codexa-device` headers (query fallback preserved), clamps `limit` to `[1, 200]` (default 50), and unsubscribes on `stop()`. |
| **AUD-07** | Medium | `createBackend.ts` | `SecurityGateway` owns a `RateLimiter` with a 60s GC `setInterval` and exposes `.dispose()`, but `createBackend.ts` never registered it with `container.registerDisposable()`. | **Fixed** — Registered `container.registerDisposable('security', () => security.dispose())`. |
| **AUD-08** | Low | `src/__tests__/` | Two stale test assertions failed against valid code: `code-mode-polish-regressions.test.ts:175` read `groups.enum` instead of `groups.items.enum`; `ui-controls-audit.test.ts:290` misplaced `?` inside closing quote. | **Fixed** — Aligned both assertions to current contracts. |
| **AUD-09** | Medium (Open / Deferred) | `DatabaseService.ts` | `call_events` and `call_transcripts` lack explicit `FOREIGN KEY (call_id) REFERENCES calls(call_id)` constraints in DDL (discovered during atomic-rollback test). | **Documented** in `DATABASE_AUDIT.md` — requires additive schema v44 migration with backfill safety check. |
| **AUD-10** | Medium (Open / External) | Transitive npm dev/build graph | `bun audit` reports transitive advisories in `eslint`/`electron-builder`/`mermaid`/`@modelcontextprotocol/sdk` sub-dependencies (`glob`, `minimatch`, `katex`, `tar`, `js-yaml`, `fast-uri`, `brace-expansion`). | **Documented** in `SECURITY_AUDIT.md` — existing `overrides` cover `js-yaml`, `tar`, `fast-uri`, `brace-expansion`; remaining items require upstream major bumps (`eslint` / `mermaid` / `electron-builder`). |
| **AUD-11** | Low (Env Prerequisite) | `call-voice-settings.test.ts` | 1 test (`degrades to the fallback engine instead of crashing`) invokes real local Python/PyTorch Kokoro synthesis, which returns `null` when `scripts/setup-voice.sh` has not been run on the host. | **Documented** honestly — not a code defect; requires local Python voice venv. |

## 3. Codebase Minimization Summary

- **Deleted ~11.5 MB of committed scratch/binary artifacts**: `.codexa-tool-outputs/` (3.7 MB, 38 dumped tool files), `src-resources.zip` (7.4 MB), `fullscreen-test-vo.wav` (229 KB), `prompt .md`, `reels-sourced-data.md`, `monitor_script.sh`, `docs/scratch/live-cards.test.ts`, and `src/__tests__/zz-scratch-gateway-compare.test.ts`.
- **Deleted 6 verified unreachable backend files + 2 orphaned tests**: `src/main/browser/humanize.ts` (228 LOC, 0 importers), `src/main/services/signalLogFilter.ts` (+ test, Baileys leftover), and `src/main/system/requirements/*` (4 unwired files + test).
- **Removed 8 unused runtime dependencies** from `package.json` (`@grammyjs/transformer-throttler`, `@tsparticles/engine`, `@tsparticles/react`, `@tsparticles/slim`, `@xterm/addon-web-links`, `eventemitter3`, `execa`, `zustand`) and moved `@types/qrcode` to `devDependencies`.
- **Consolidated 18+ duplicated helper functions** (`errorMessage`, `isPlainObject`, `escapeRegExp`, `sleep`, `slugify`, `clamp01`) into `src/shared/utils.ts`.
