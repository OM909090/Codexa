# Codexa Backend Implementation Checklist

## Completed in This Audit & Refactoring Pass

- [x] **Architecture & Dependency Discovery**: Mapped `src/main/`, `src/preload/`, `src/shared/`, 54 SQLite tables, 86 indexes, 21 repositories, and 265 IPC channels; verified zero runtime circular dependencies.
- [x] **Native ABI & Baseline Verification**: Rebuilt `better-sqlite3` for Node 22 ABI 127; executed baseline `typecheck`, `lint`, `bun audit`, and full `vitest` suite.
- [x] **Codebase Bloat Removal (~11.5 MB)**: Deleted `.codexa-tool-outputs/`, `src-resources.zip`, `fullscreen-test-vo.wav`, `prompt .md`, `reels-sourced-data.md`, `monitor_script.sh`, `docs/scratch/live-cards.test.ts`, and `src/__tests__/zz-scratch-gateway-compare.test.ts`; added `.codexa-tool-outputs/` to `.gitignore`.
- [x] **Dead Code Removal**: Deleted `src/main/browser/humanize.ts`, `src/main/services/signalLogFilter.ts` (+ test), and `src/main/system/requirements/*` (+ test).
- [x] **Dependency Hygiene**: Removed 8 unused runtime packages from `package.json` and moved `@types/qrcode` to `devDependencies`.
- [x] **Shared Utility Consolidation**: Created `src/shared/utils.ts` and replaced 18+ duplicated helper implementations across 19 backend files.
- [x] **CallGatewayServer Hardening**: Removed wildcard CORS (`*`), added `Cache-Control: no-store` & `X-Content-Type-Options: nosniff`, added per-IP pairing `RateLimiter` (10/60s → 429), added `prunePairings()`, enabled WebSocket header auth (`Authorization: Bearer` + `x-codexa-device`), clamped `/v1/me/sessions` `limit` to `[1, 200]`, and unsubscribed `orchestrator.onStateChange` on `stop()`.
- [x] **Outbound Endpoint & Response-Cap Hardening**: Added `validateConfiguredEndpoint`, `isLinkLocalAddress`, and `readResponseCapped` to `SafeFetch.ts`; wired them with `redirect: 'error'` into `ChatterboxCloudPlugin.ts`, `SpeechToText.ts`, `LightRagBackend.ts`, and `TelegramBridge.ts`.
- [x] **Lifecycle Leak Fix**: Registered `security.dispose()` on the DI container in `createBackend.ts`.
- [x] **Database Transaction Atomicity**: Added atomic `insertCallWithEvent()` and `recordTransition()` transactions in `CallRepository.ts` and wired `CallOrchestrator.ts` to use them.
- [x] **Git < 2.38 Compatibility**: Added read-only 3-way `checkMergeFeasibilityLegacy()` + `parseLegacyMergeTreeConflicts()` fallback in `GitService.ts` (fixed 10 failing workspace/integration tests on Git 2.34.1).
- [x] **Stale Regression Test Fixes**: Fixed `code-mode-polish-regressions.test.ts:175` (`items.enum`) and `ui-controls-audit.test.ts:290` punctuation.
- [x] **New Security & Reliability Regression Suite**: Created `src/__tests__/backend-audit-hardening.test.ts` (7/7 passing).
- [x] **Full Documentation Delivered**: Authored all 9 required backend engineering audit reports plus `walkthrough.md`.

## Remaining Post-Release / Follow-Up Items

- [ ] Run `npm install` / regenerate lockfile after `package.json` dependency cleanup and update dev/build packages (`electron-builder`, `mermaid`, `eslint`) to clear remaining transitive audit advisories.
- [ ] Plan additive SQLite schema v44 migration to add `FOREIGN KEY (call_id) REFERENCES calls(call_id) ON DELETE CASCADE` to `call_events` and `call_transcripts`.
- [ ] Run `scripts/setup-voice.sh` on developer/CI hosts that need to execute the local Python Kokoro synthesis test in `call-voice-settings.test.ts`.
- [ ] Incrementally decompose large monoliths (`WhatsAppBridge.ts`, `TeamService.ts`, `Orchestrator.ts`) in dedicated feature branches alongside source-inspection test updates.
