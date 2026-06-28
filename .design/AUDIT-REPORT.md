# Codebase Audit Report — Codexa Redesign

**Date:** 2025-01-27
**Scope:** Full audit of Electron + React desktop app after major UI redesign
**Auditor:** OpenCode

---

## Executive Summary

The codebase is in **solid shape**. TypeScript compiles with zero errors. The IPC wiring between main, preload, and renderer is consistent across all 40+ channels. CSS imports resolve. Store usage is correct. No dead imports or missing exports were found in renderer components.

**3 ESLint errors** and **~15 warnings** remain — all in non-renderer code or are lint rule preferences, not actual bugs.

**Verdict: No CRITICAL or HIGH blocking issues.** The app should run correctly.

---

## 1. TypeScript Compilation

```
npx tsc --noEmit -p tsconfig.json → 0 errors
```

**Status: CLEAN**

---

## 2. ESLint Errors (3 real errors)

### CRITICAL — None

### HIGH — None

### MEDIUM

| File | Line | Rule | Issue |
|------|------|------|-------|
| `src/main/services/TelegramBotService.ts` | 502, 530 | `@typescript-eslint/no-empty-function` | Empty arrow functions used as no-op callbacks |
| `src/main/voice/VoiceEngine.ts` | 6 | `no-duplicate-imports` | Duplicate import from `@shared/voice` (lines 1+6) |

**Fix:** TelegramBotService — add `// eslint-disable-next-line` or use `_ => {}` noop with comment.
VoiceEngine — merge the two `@shared/voice` imports into one.

### LOW — Warnings only (not bugs)

| Rule | Files | Count |
|------|-------|-------|
| `@typescript-eslint/no-non-null-assertion` | Dashboard, CommandPalette, ErrorBoundary, McpMarketplace, SubagentOrchestration, useLiveTasks | ~12 |
| `@typescript-eslint/no-explicit-any` | AboutCodexa:67, TelegramBotService:223 | 2 |
| `no-console` | IslandView:403 | 1 |
| `@typescript-eslint/no-require-imports` | AboutCodexa:71 | 1 |

These are style preferences — not broken code.

### CSS Lint Errors (8)

`src/renderer/main/mcp-marketplace.css` — 8 `color/no-undef` errors on CSS custom properties (`var(--accent)`, `var(--text)`, etc.). These are false positives from the linter not understanding CSS variables defined in `:root`. **Not actual bugs.**

---

## 3. Missing Imports / Broken Files

**Status: NONE FOUND**

All imports resolve correctly:

| Import Path | Resolves To | Status |
|-------------|-------------|--------|
| `@shared/voice` | `src/shared/voice.ts` | ✅ |
| `@shared/types` | `src/shared/types.ts` | ✅ |
| `@shared/ipc` | `src/shared/ipc.ts` | ✅ |
| `./AgentMarkdown` | `src/renderer/main/AgentMarkdown.tsx` | ✅ |
| `./AgentMarkdownView` | `src/renderer/main/AgentMarkdownView.tsx` | ✅ |
| `./motion` | `src/renderer/main/motion.ts` | ✅ |
| `../../../../../shared/path-utils` | `src/shared/path-utils.ts` | ✅ |
| `@xterm/xterm/css/xterm.css` | `node_modules/@xterm/xterm/css/xterm.css` | ✅ |

**CSS imports** — all resolve:

| CSS File | Imported By | Exists |
|----------|-------------|--------|
| `theme.css` | `main.tsx` | ✅ |
| `dashboard.css` | `main.tsx` | ✅ |
| `code.css` | `main.tsx` | ✅ |
| `settings.css` | `Settings.tsx` | ✅ |
| `orchestration.css` | `SubagentOrchestration.tsx` | ✅ |
| `mcp-marketplace.css` | `McpMarketplace.tsx` | ✅ |
| `island.css` | `island.tsx` | ✅ |
| `xterm.css` | `TerminalPanel.tsx` | ✅ |

---

## 4. IPC Channel Mismatches

**Status: NONE FOUND**

All 40+ IPC channels are correctly wired across three layers:

- **Shared constants** (`src/shared/ipc.ts` → `IPC` object) define channel names
- **Preload** (`src/preload/index.ts`) maps `window.codexa.*` methods to `ipcRenderer.invoke(IPC.*)` and `ipcRenderer.on(IPC.*)`
- **Main handlers** (`src/main/ipc/registerHandlers.ts`) registers `ipcMain.handle(IPC.*)` for each channel
- **Renderer** calls `window.codexa.*` which routes through preload

### Minor inconsistency (LOW)

`session:history` and `session:created` are sent via **raw string channels** from main process:
- `src/main/ipc/registerHandlers.ts:215` — `w.webContents.send('session:history', ...)`
- `src/main/chat/ChatService.ts:75` — `w.webContents.send('session:created', ...)`

While the preload listens on these same raw strings (`preload/index.ts:325,331`), these are the only two event channels not using `IPC.*` constants. This works but is inconsistent with the rest of the codebase. **Not a bug — just a style inconsistency.**

---

## 5. Props Interface Mismatches

**Status: NONE FOUND**

All component props match their call sites:

| Component | Props Interface | Call Site | Match |
|-----------|----------------|-----------|-------|
| `AgentMarkdown` | `{ source: string }` | `Dashboard.tsx`, `AgentPanel.tsx` | ✅ |
| `ToolApprovalModal` | `ToolApprovalRequest + onApprove/onDeny` | `App.tsx` | ✅ |
| `Toast` | `ToastItem + onDismiss` | `App.tsx` | ✅ |
| `SubagentOrchestration` | `{ events: AgentEvent[] }` | `Dashboard.tsx` | ✅ |
| `Settings` | none (uses store) | `App.tsx` | ✅ |
| `CommandPalette` | none (uses store + hooks) | `App.tsx` | ✅ |
| `McpMarketplace` | none (self-contained) | `Settings.tsx` | ✅ |
| `LayoutPicker` | none (uses layoutStore) | `CodeWorkspace.tsx` | ✅ |
| `StatusBar` | none (self-contained) | `CodeWorkspace.tsx` | ✅ |

---

## 6. Store Compatibility

**Status: ALL CORRECT**

| Store | File | Used By | Schema Match |
|-------|------|---------|--------------|
| `useLayoutStore` | `layoutStore.ts` | CodeWorkspace, LayoutPicker, all panels | ✅ |
| `useProjectStore` | `projectStore.ts` | FileTree, EditorPane, StatusBar | ✅ |
| `useEditorStore` | `editorStore.ts` | EditorPane, EditorTabs | ✅ |

Key type checks:
- `FileNode` (from `@shared/ipc`) → `useProjectStore.tree` → `FileTree` component: **consistent**
- `OpenFile` (from `editorStore.ts`) → `EditorPane` → `MonacoEditor`: **consistent**
- `ARRANGEMENTS` (from `layoutStore.ts`) → `CodeWorkspace` → `LayoutPicker`: **consistent**
- `AgentEvent` (from `@shared/types`) → `useLiveTasks` → `Dashboard`, `PipelinePanel`, `SubagentOrchestration`: **consistent**
- `IslandState` / `IslandStatus` (from `@shared/types`) → `IslandView`, `App.tsx`, `useLiveTasks`: **consistent**

---

## 7. Missing CSS Classes

**Status: NONE FOUND**

All CSS class names used in JSX (`className="..."`) are defined in their respective CSS files. The code workspace uses a consistent `--cw-*` token prefix system defined in `code.css:8-30`.

---

## 8. Dead Code / Unused Imports

**Status: NONE FOUND in renderer components**

All imports in renderer components are used. Specifically checked:
- `Dashboard.tsx` — all 15+ imports (motion variants, hooks, components) are referenced in JSX
- `Settings.tsx` — `KOKORO_VOICES`, `TTS_HTTP_URL` from `@shared/voice` are used in the voice tab
- `IslandView.tsx` — all 8 `@shared/voice` imports are used in the voice WebSocket logic
- `McpMarketplace.tsx` — all motion variants and hooks are used

---

## 9. Shared Type Mismatches

**Status: NONE FOUND**

| Type | Defined In | Used By | Match |
|------|-----------|---------|-------|
| `AgentEvent` | `@shared/types` | preload, Dashboard, useLiveTasks, PipelinePanel, SubagentOrchestration | ✅ |
| `IslandState` | `@shared/types` | preload, App.tsx, IslandView, useLiveTasks | ✅ |
| `FileNode` | `@shared/ipc` | projectStore, FileTree, AgentPanel | ✅ |
| `ToolApprovalRequest` | `@shared/ipc` | preload, App.tsx, ToolApprovalModal | ✅ |
| `DepCheckResult` | `@shared/ipc` | preload, App.tsx | ✅ |
| `SessionStateEntry` | `@shared/ipc` | preload, useLiveTasks | ✅ |
| `MCPServerEntry` | `@shared/ipc` | preload, McpSettings | ✅ |
| `VoiceModelState` | `@shared/voice` | IslandView | ✅ |
| `VoiceModelEvent` | `@shared/voice` | IslandView | ✅ |

---

## 10. Preload API Mismatches

**Status: NONE FOUND**

Every `window.codexa.*` call in the renderer has a matching method in `preload/index.ts`. Verified all 45+ method calls:

| Renderer Call | Preload Method | IPC Channel | Main Handler |
|--------------|----------------|-------------|--------------|
| `sendTask(text)` | ✅ | `chatSend` | ✅ |
| `cancelTask(id)` | ✅ | `chatCancel` | ✅ |
| `sendTaskToWorkspace(ws, text)` | ✅ | `chatSendWorkspace` | ✅ |
| `cancelWorkspace(ws)` | ✅ | `chatCancelWorkspace` | ✅ |
| `listSessionState()` | ✅ | `sessionState` | ✅ |
| `getSessionMessages(id)` | ✅ | `sessionMessages` | ✅ |
| `restoreSession(id)` | ✅ | `sessionRestore` | ✅ |
| `listApps(query)` | ✅ | `appsList` | ✅ |
| `listSessions(limit, platform)` | ✅ | `sessionsList` | ✅ |
| `getUsageTotal()` | ✅ | `usageTotal` | ✅ |
| `switchWorkspace(ws)` | ✅ | `workspaceSwitch` | ✅ |
| `getActiveWorkspace()` | ✅ | `workspaceGetActive` | ✅ |
| `listMCPServers()` | ✅ | `mcpList` | ✅ |
| `addMCPServer(config)` | ✅ | `mcpAdd` | ✅ |
| `removeMCPServer(id)` | ✅ | `mcpRemove` | ✅ |
| `toggleMCPServer(id, enabled)` | ✅ | `mcpToggle` | ✅ |
| `connectMCPServer(id)` | ✅ | `mcpConnect` | ✅ |
| `disconnectMCPServer(id)` | ✅ | `mcpDisconnect` | ✅ |
| `searchMCPServers(query)` | ✅ | `mcpSearch` | ✅ |
| `autoSetupMCPServer(server)` | ✅ | `mcpAutoSetup` | ✅ |
| `approveMCPServerInstall(server)` | ✅ | `mcpInstallApprove` | ✅ |
| `confirmMCPSetup(id, approved)` | ✅ | `mcpConfirmSetup` | ✅ |
| `listModels()` | ✅ | `modelsList` | ✅ |
| `listPipelines()` | ✅ | `pipelineList` | ✅ |
| `startPipeline(id, brief)` | ✅ | `pipelineStart` | ✅ |
| `cancelPipeline(runId)` | ✅ | `pipelineCancel` | ✅ |
| `voiceControl(action, text)` | ✅ | `voiceControl` | ✅ |
| `getVoiceStatus()` | ✅ | `voiceStatus` | ✅ |
| `getVoiceProfiles()` | ✅ | `voiceProfiles` | ✅ |
| `readFile(path)` | ✅ | `fileRead` | ✅ |
| `writeFile(path, content)` | ✅ | `fileWrite` | ✅ |
| `listFiles(path)` | ✅ | `fileList` | ✅ |
| `createFile(path, type)` | ✅ | `fileCreate` | ✅ |
| `deleteFile(path)` | ✅ | `fileDelete` | ✅ |
| `renameFile(old, new)` | ✅ | `fileRename` | ✅ |
| `openProject()` | ✅ | `projectOpen` | ✅ |
| `closeProject()` | ✅ | `projectClose` | ✅ |
| `createTerminal(id, cwd)` | ✅ | `terminalCreate` | ✅ |
| `terminalInput(id, data)` | ✅ | `terminalInput` | ✅ |
| `terminalResize(id, cols, rows)` | ✅ | `terminalResize` | ✅ |
| `killTerminal(id)` | ✅ | `terminalKill` | ✅ |
| `getTerminalStatus()` | ✅ | `terminalStatus` | ✅ |
| `respondToolApproval(taskId, toolId, approved)` | ✅ | `toolApproval` | ✅ |
| `getSettings()` | ✅ | `settingsGet` | ✅ |
| `saveSettings(patch)` | ✅ | `settingsSave` | ✅ |
| `windowControl(action)` | ✅ | `windowControl` | ✅ |

Event listeners also verified:

| Renderer Call | Preload Listener | IPC Event | Main Sender |
|--------------|------------------|-----------|-------------|
| `onAgentEvent(cb)` | ✅ | `agentEvent` | ✅ |
| `onToolApprovalRequest(cb)` | ✅ | `toolApprovalRequest` | ✅ |
| `onDepCheckResult(cb)` | ✅ | `depCheckResult` | ✅ |
| `onSessionCreated(cb)` | ✅ | `session:created` | ✅ |
| `onSessionHistory(cb)` | ✅ | `session:history` | ✅ |
| `onWorkspaceActiveChanged(cb)` | ✅ | `workspaceActiveChanged` | ✅ |
| `onWorkspaceAccentChanged(cb)` | ✅ | `workspaceAccentChanged` | ✅ |
| `onMcpStateChanged(cb)` | ✅ | `mcpStateChanged` | ✅ |
| `onTerminalOutput(cb)` | ✅ | `terminalOutput` | ✅ |
| `onFileWatchEvent(cb)` | ✅ | `fileWatchEvent` | ✅ |
| `onVoiceState(cb)` | ✅ | `voiceState` | ✅ |
| `onIslandState(cb)` | ✅ | `islandState` | ✅ |
| `onSettingsChanged(cb)` | ✅ | `settingsChanged` | ✅ |

---

## Summary

| Category | Critical | High | Medium | Low |
|----------|----------|------|--------|-----|
| TypeScript errors | 0 | 0 | 0 | 0 |
| ESLint errors | 0 | 0 | 3 | 0 |
| ESLint warnings | 0 | 0 | 0 | ~15 |
| CSS lint errors | 0 | 0 | 0 | 8 (false positives) |
| Missing imports | 0 | 0 | 0 | 0 |
| IPC mismatches | 0 | 0 | 0 | 1 (style only) |
| Props mismatches | 0 | 0 | 0 | 0 |
| Store issues | 0 | 0 | 0 | 0 |
| Missing CSS classes | 0 | 0 | 0 | 0 |
| Dead code | 0 | 0 | 0 | 0 |
| Type mismatches | 0 | 0 | 0 | 0 |
| Preload mismatches | 0 | 0 | 0 | 0 |

**Total: 0 CRITICAL, 0 HIGH, 3 MEDIUM (all ESLint), ~24 LOW**

---

## Recommendations (Non-blocking)

1. **Fix TelegramBotService empty functions** — add a comment or use `_ => { /* noop */ }` to satisfy the linter
2. **Fix VoiceEngine duplicate import** — merge the two `@shared/voice` imports into one statement
3. **Standardize raw IPC channels** — replace `'session:history'` and `'session:created'` raw strings in `registerHandlers.ts` and `ChatService.ts` with `IPC.*` constants for consistency
4. **Add `"type": "module"` to package.json** — eliminates the ESLint `MODULE_TYPELESS_PACKAGE_JSON` warning
