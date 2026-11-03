# System-map shells — Electron platform (SM-01 … SM-03)

Shell fields per design §1: purpose / owner / inputs / outputs / deps / state /
events / IPC / DB / filesystem / external / failure / recovery / tests / UI /
security / perf + evidence links. `MISSING → F-xx` = finding for later phases.

---

## SM-01 electron-main

- purpose: Main-process host — window lifecycle, backend wiring, DI, migrations.
- owner: `src/main/index.ts`, `src/main/windows/mainWindow.ts`,
  `src/main/backend/createBackend.ts`, `src/main/di/Container.ts`,
  `src/main/core/LifecycleManager.ts`,
  `src/main/core/ProcessLifecycleCoordinator.ts`.
- inputs: app launch args, `settings.json` (ConfigService), deep links.
- outputs: BrowserWindows, backend API surface, migration results.
- deps: electron app/BrowserWindow, DatabaseService, all domain services.
- state: owned — window set, lifecycle phase, backend readiness.
- events: emits via EventBus; subscribes lifecycle/shutdown.
- IPC: served by `src/main/backend/ipc.ts`; channels enumerated in
  `src/shared/ipc.ts` (1586 lines).
- DB: opens DatabaseService; migrations `src/main/core/migrations/`.
- filesystem: user-data dir via `core/paths.ts`.
- external: auto-update feed (UpdateService), network-security policy.
- failure: window crash, backend init failure, migration failure.
- recovery: relaunch, `retireStudioWorkspace.ts` migration, error contract
  (`shared/types.ts` AppError + `app:error` bus event).
- tests: `process-lifecycle.test.ts`, `lifecycle-wiring.test.ts`,
  `lifecycle-hooks.test.ts`, `container-lifecycle.test.ts`,
  `studio-retirement-migration.test.ts`.
- UI: N/A (main) — owns windows/island/lockdown (`windows/`).
- security: `windows/lockdown.ts`, `IpcWindowPolicy.ts`,
  `RendererEntryTrust.ts`.
- perf: MISSING → F-09 (no documented budgets for main-process
  startup/memory; soak evidence deferred to 3.5).
- evidence: code paths above; `electron.vite.config.ts`;
  `electron-builder.yml`.

## SM-02 electron-preload

- purpose: Context-isolated bridge exposing a minimal API to renderers.
- owner: `src/preload/index.ts`.
- inputs: whitelisted renderer calls.
- outputs: safe `window.api` surface.
- deps: electron contextBridge, IPC channels (`shared/ipc.ts`).
- state: observed only (no owned state expected).
- events: forwards RendererFanout pushes.
- IPC: the bridge itself; guarded by `security/IpcGuard.ts`,
  `IpcSenderGuard.ts`, `IpcWindowPolicy.ts`.
- DB/filesystem/external: none directly (via main handlers).
- failure: bridge/channel mismatch, unserializable payload.
- recovery: fail-closed validation; error contract to renderer.
- tests: `ipc-contract-completeness.test.ts`, `ipc-hardening.test.ts`,
  `ipc-window-security.test.ts`.
- UI: N/A.
- security: contextIsolation; entry trust (`RendererEntryTrust.ts`).
- perf: MISSING → F-09 (no payload-size/timeout budget documented).
- evidence: `src/preload/index.ts`; `src/shared/ipc.ts`.

## SM-03 electron-renderer-shell

- purpose: Owner-facing shell — boot gate, titlebar, routing, global UX.
- owner: `src/renderer/main/main.tsx`, `App.tsx`, `lib/routes.ts`,
  `lib/api.ts`, `components/BootOverlay.tsx`, `Titlebar.tsx`,
  `ErrorBoundary.tsx`, `clientLog.ts`.
- inputs: IPC pushes, user navigation.
- outputs: mounted views, toasts/modals, client logs.
- deps: preload `window.api`, preload-pushed snapshots.
- state: observed — boot readiness (`hooks/useBootGate.ts`), errors.
- events: subscribes fanout (`channel:health`, `app:error`,
  `update:available`, `activity:changed`, …).
- IPC: consumer of `shared/ipc.ts` API; no direct main imports.
- DB/filesystem/external: none directly.
- failure: boot failure, API timeout, render crash.
- recovery: BootOverlay truthful status, ErrorBoundary, UpdateBanner,
  Toast (`components/Toast.tsx`).
- tests: `ui-controls-audit.test.ts`, `ui-preservation.test.ts`,
  `console-guard.test.ts`, `error-contract.test.ts`.
- UI: this IS the shell; views enumerated in SM-27.
- security: SafeMarkdown, safe-href (`safe-href.test.ts`),
  attachment firewall.
- perf: MISSING → F-09 (no render-budget/long-run leak accounting yet).
- evidence: `src/renderer/main/` tree; `theme.css`.
