# Codexa Backend Refactoring & Codebase Minimization Tracker

## 1. Completed Codebase Minimization & Cleanup

| Category | Item Removed / Modified | Rationale | Impact |
| --- | --- | --- | --- |
| Committed Runtime Spill | Deleted `.codexa-tool-outputs/` (38 files) and added `.codexa-tool-outputs/` to `.gitignore` | Runtime tool-output dumps accidentally committed to git | **-3.7 MB** repo bloat eliminated |
| Binary / Scratch Artifacts | Deleted `src-resources.zip`, `fullscreen-test-vo.wav`, `prompt .md`, `reels-sourced-data.md`, `monitor_script.sh`, `docs/scratch/live-cards.test.ts`, `src/__tests__/zz-scratch-gateway-compare.test.ts` | Unreferenced archives, test audio, scratch notes, and local `9router` probe script | **-7.8 MB** repo bloat eliminated |
| Dead Backend Code | Deleted `src/main/browser/humanize.ts` (228 LOC) | Leftover from removed embedded BrowserView; 0 importers anywhere | **-228 LOC** dead code |
| Dead Backend Code | Deleted `src/main/services/signalLogFilter.ts` + `src/__tests__/signal-log-filter.test.ts` | Leftover Baileys/libsignal noise filter; 0 production importers (WhatsApp uses Go bridge) | **-150 LOC** dead code |
| Dead Backend Code | Deleted `src/main/system/requirements/` (4 files: `RequirementsService.ts`, `detect.ts`, `registry.ts`, `types.ts`) + `src/__tests__/requirements-service.test.ts` | Unwired subsystem with 0 callers in `createBackend.ts` or IPC | **-600+ LOC** unwired code |
| Unused Dependencies | Removed 8 unused runtime packages from `package.json`: `@grammyjs/transformer-throttler`, `@tsparticles/engine`, `@tsparticles/react`, `@tsparticles/slim`, `@xterm/addon-web-links`, `eventemitter3`, `execa`, `zustand`; moved `@types/qrcode` to `devDependencies` | Zero imports across `src/`, `scripts/`, and Vite configs | Reduced runtime dependency footprint & supply-chain surface |

## 2. Completed Shared-Utility Refactoring (`src/shared/utils.ts`)

Created **`src/shared/utils.ts`** exporting six pure, zero-dependency helpers (`errorMessage`, `isPlainObject`, `escapeRegExp`, `sleep`, `slugify`, `clamp01`) and replaced duplicated local copies across **19 backend files**:

- `errorMessage`: `Orchestrator.ts`, `ToolRegistry.ts`, `FileTools.ts`, `DocumentTools.ts`, `RenderDocumentTools.ts`, `provider/wire.ts` (re-exported for backwards compatibility).
- `isPlainObject`: `provider/gateway.ts`, `core/ConfigService.ts`, `core/settingsDiagnostics.ts`.
- `escapeRegExp`: `services/waJid.ts`, `agent/artifactStream.ts`, `knowledge/KnowledgeExtractor.ts`.
- `sleep`: `services/WorkspaceGitService.ts`, `memory/embedding/CloudEmbeddingProvider.ts`, `search/SearchEngineService.ts`, `search/ExtractEngineService.ts`, `knowledge/fabric/LightRagBackend.ts`.
- `slugify`: `marketplace/MarketplaceService.ts`, `marketplace/McpDiscoveryService.ts`, `knowledge/MemoryBookService.ts`.
- `clamp01`: `knowledge/MemoryBookService.ts`, `voice/runtime/VoiceRuntime.ts`.

## 3. Completed Security & Reliability Refactorings

| File | Refactoring Summary | Verification |
| --- | --- | --- |
| `src/main/security/SafeFetch.ts` | Added `isLinkLocalAddress`, `validateConfiguredEndpoint`, and streaming `readResponseCapped` as single shared endpoint/size guard. | `backend-audit-hardening.test.ts` |
| `src/main/calls/CallGatewayServer.ts` | Replaced wildcard `cors()` with hardened `responseHeaders()`, added per-IP `RateLimiter` + `prunePairings()`, added WS header auth, clamped session `limit`, stored & disposed `unsubOrchestrator`. | `backend-audit-hardening.test.ts`, `call-gateway.test.ts` |
| `src/main/calls/CallRepository.ts` & `CallOrchestrator.ts` | Added transactional `insertCallWithEvent()` and `recordTransition()` with dual `better-sqlite3` / `node:sqlite` support. | `backend-audit-hardening.test.ts`, `call-orchestrator.test.ts` |
| `src/main/voice/plugins/ChatterboxCloudPlugin.ts` & `SpeechToText.ts` | Wired `validateConfiguredEndpoint`, `redirect: 'error'`, and `readResponseCapped`. | `backend-audit-hardening.test.ts`, `tts-fallback.test.ts`, `stt-source-dispatch.test.ts` |
| `src/main/knowledge/fabric/LightRagBackend.ts` & `TelegramBridge.ts` | Enforced `redirect: 'error'` and streaming size cap on Telegram media download. | `knowledge-fabric-*`, `fix-telegram-bridge.test.ts` |
| `src/main/services/GitService.ts` | Added read-only 3-way `checkMergeFeasibilityLegacy()` + `parseLegacyMergeTreeConflicts()` fallback for Git < 2.38. | 4 workspace/integration test suites + `backend-audit-hardening.test.ts` |
| `src/main/backend/createBackend.ts` | Registered `security.dispose()` on DI container to prevent timer leak. | `lifecycle-wiring.test.ts` |

## 4. Recommended Future Refactorings (Deferred to Preserve Stability)

1. **Split top monoliths incrementally**: `WhatsAppBridge.ts` (5.7k LOC), `TeamService.ts` (5.4k LOC), `Orchestrator.ts` (5.0k LOC), `createBackend.ts` (2.7k LOC), `ipc.ts` (2.6k LOC) — coordinate with source-reading regression tests (`ipc-contract-completeness`, `ipc-window-security`, `whatsapp-item6`).
2. **Schema v44 foreign keys**: Add `REFERENCES calls(call_id) ON DELETE CASCADE` to `call_events` and `call_transcripts` with an atomic table-rebuild migration.
3. **ESLint warning burn-down**: Reduce remaining ~1,551 lint warnings (244 auto-fixable via `npm run lint:fix`) incrementally per module.
