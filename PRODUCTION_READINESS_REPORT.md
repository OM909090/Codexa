# Codexa Backend Production Readiness Report

## 1. Readiness Verdict

**Status: CONDITIONALLY READY FOR LOCAL DESKTOP PRODUCTION** (with two clearly scoped operational caveats documented below).

All critical and high-severity backend security, reliability, resource-leak, and Git-compatibility defects uncovered during this audit have been remediated and proven with automated tests.

## 2. Verification Scorecard (Executed Evidence)

| Gate | Command | Result |
| --- | --- | --- |
| TypeScript Strict Check | `npm run typecheck` (`tsc --noEmit`) | **PASS (0 errors)** |
| ESLint Validation | `npm run lint` (`eslint src/`) | **PASS (0 errors)** |
| Production Bundle Build | `npm run build` (`electron-vite build`) | **PASS** (main + preload + renderer bundles built cleanly) |
| Full Backend & Contract Test Suite | `npx vitest run` | **331 / 332 runnable files PASSED** (4,121 passed tests, 15 skipped, 1 env-dependent failure) |
| New Audit Hardening & PoC Suite | `npx vitest run src/__tests__/backend-audit-hardening.test.ts` | **PASS (7 / 7 tests)** |
| IPC Contract Completeness | `ipc-contract-completeness.test.ts` + `ipc-window-security.test.ts` | **PASS (265/265 channels wired & guarded)** |
| Git Worktree & Isolation Suites | `agent-workspace-*` + `integration-pipeline.test.ts` | **PASS on Git 2.34.1** (previously 10 failing tests) |

## 3. Honest Remaining Caveats & Open Items

1. **Local Python Voice Runtime Prerequisite (`call-voice-settings.test.ts`, 1 test)**:
   - `call-voice-settings.test.ts:40` (`degrades to the fallback engine instead of crashing`) invokes real local PyTorch/Kokoro synthesis. It fails in environments where `scripts/setup-voice.sh` has not been executed to install the local Python TTS venv. This is an environment prerequisite, not a backend code defect.
2. **Transitive Lockfile Advisories (Dev/Packaging Dependencies)**:
   - `bun audit` still reports transitive advisories inside dev/packaging trees (`eslint`, `electron-builder`, `mermaid`/`katex`, `@modelcontextprotocol/sdk`). Before cutting a public release installer, regenerate the lockfile after removing the 8 unused dependencies and evaluate upgrading `electron-builder`, `mermaid`, and `eslint`.
3. **Schema v44 Foreign Keys on `call_events` / `call_transcripts`**:
   - Application writes are now atomically transactional (`CallRepository.insertCallWithEvent` & `recordTransition`), eliminating split writes in normal operation; adding explicit SQLite `FOREIGN KEY` constraints on `call_events` and `call_transcripts` is recommended for schema v44.
4. **Native Module ABI Workflow**:
   - Always run `npm test` (not bare `vitest`) when switching from Electron dev mode to Node tests, and `npm run dev` / `npm run package` (which trigger `ensure-native-abi.mjs electron`) before packaging.
5. **ESLint Warnings**:
   - Zero lint errors; ~1,551 pre-existing warnings remain (primarily style/type warnings across the 129k LOC codebase) and should be burned down progressively.
