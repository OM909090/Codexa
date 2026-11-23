# Codexa UI/UX Workspace Feature-Gap Audit

Date: 2026-11-21  
Scope: `src/renderer/**`, `src/shared/**`, UI-facing hooks/services, test and E2E harnesses, release shell metadata.  
Workspaces covered: assistant (`dashboard`), `code`, `telegram`, `whatsapp`, plus the app shell, island, browser, knowledge, marketplace, control room and settings surfaces.

## 1. How to read this report

Evidence is source-based. “Missing” means no matching implementation was found in this repository in this pass; “partial” means a control exists but is incomplete, misleading, or not reachable from the UI. Severity is impact on the owner, not implementation size.

A collaborative audit team was launched first and produced area dossiers, but several agents failed with provider/rate-limit errors and the team verifier did not write the promised report. The gaps below were then verified directly from the repository. Items marked *inference* are product expectations, not source-proven defects.

## 2. Executive summary

The UI already covers the core workflow unusually well: four persistent agent workspaces, a shared command palette, inline approvals, live activity/channel health, rich code tooling, channel-specific WhatsApp/Telegram surfaces, an island, knowledge graph, marketplace and control room.

The gaps are concentrated in five places:

1. Personalization and accessibility are thin. Themes, font size, contrast, density, high-contrast mode and shortcut remapping are absent; focus trapping exists in only one dialog.
2. The app shell and dashboard have no width-based responsive rules, while individual views have inconsistent breakpoints.
3. Session and message management are shallow: title-only filtering, no rename/archive/pin/reorder, no transcript export, no message feedback.
4. UI quality is not protected by tests: Vitest runs in a Node environment, renderer code is outside coverage thresholds, and E2E has no accessibility or responsive assertions.
5. A few visible controls are misleading or inert: “Help” opens the command palette, “Search sessions” only navigates, and the island’s agent state is explicitly vestigial.

Highest-value next work: theme + accessibility controls, shared focus-managed dialog primitive, responsive shell pass, real session search, and DOM/keyboard/visual tests.

## 3. Surface inventory — what is verified present

| Surface | Verified features |
|---|---|
| App shell | 9 hash routes (`src/renderer/main/lib/routes.ts:3-13`), last-view restore, sidebar collapse persistence, back/forward sync, backend workspace sync, command palette (`⌘K`), global `⌘1`–`⌘6`, `⌘N`, `⌘,`, skip link, toasts, notification bell, update banner, boot overlay, inline approvals (`src/renderer/main/App.tsx:121-130, 317-345, 491-539`). |
| Assistant | Calendar greeting and dynamic suggestions, composer with attachments/model/effort/dictation/web search, message list with inline approvals and revert, right dock for browser/files/artifacts/whiteboard/agent territory, session list (`src/renderer/main/views/Dashboard.tsx:63-130, 278-286`). |
| Code | Monaco editor with minimap, explorer with multi-select and file actions, terminal tabs, git workspace/diff/review, search/problems/extensions/devices/agent side panels, browser tab, whiteboard, layout presets, save/close overflow actions (`src/renderer/main/views/CodeWorkspace.tsx:1-100, 2232`). |
| Telegram | Live channel health, settings, one authoritative continuing session, conversations list, composer, message list, right dock, workspace files, artifacts, whiteboard, territory (`src/renderer/main/views/TelegramView.tsx:1-100`). |
| WhatsApp | QR/link status, master conversation, contact buckets, media rows with manual/auto download, learning drawer, context panel, steps rail, owner composer, channel health, dock (`src/renderer/main/views/WhatsAppView.tsx:1-100, 281-283, 872-876`). |
| Island | Voice status pill, transcript, mic capture, continuous listen, barge-in/stop, earcons, restore window (`src/renderer/island/IslandView.tsx:340-424`). |
| Settings | Provider, voice, appearance, telegram, whatsapp, search, memory, computer, code, about tabs (`src/renderer/main/views/Settings.tsx:50-64`). |
| Supporting views | Browser, knowledge graph with search/reindex/restore, marketplace with install/edit, control room with health/conflict/wake records. |

## 4. Cross-cutting gaps

| ID | Feature | Class | Status | Severity | Evidence | Recommendation |
|---|---|---|---|---|---|---|
| C1 | Light/dark theme switch | Basic | Missing | Medium | `src/renderer/theme.css:4,349` defines dark default and full light token block; `src/renderer/index.html:2` hardcodes `data-theme="dark"`; no renderer code sets `data-theme`; `src/shared/settings.ts:342-345` and `src/renderer/main/views/Settings.tsx:922-930` expose only accent + reduced motion. | Add `appearance.theme` (`system` / `dark` / `light`), set `document.documentElement.dataset.theme`, add a segmented control in Appearance, pin with a test. |
| C2 | System theme following | Advanced | Missing | Low | No `prefers-color-scheme` match anywhere in `src/renderer`. | Resolve `system` via `matchMedia` with a change listener. |
| C3 | Font size, contrast, density / compact mode | Advanced | Missing | Medium | `AppearanceSettings` has only `accent` and `reducedMotion` (`src/shared/settings.ts:342-345`); Appearance tab has only accent, reduced motion and island mode. | Add typography/contrast/density tokens and controls; default to current look. |
| C4 | Responsive app shell | Basic | Partial | High | No width-based `@media` in `src/renderer/main/App.css` or `Dashboard.css`; width breakpoints exist only in individual views (Code 1200/860, Telegram 1200, WhatsAppMaster 1280, Knowledge 1000, ControlRoom 900, Settings 560). | Define 3 shell breakpoints: collapse sidebar, stack dock below content, compact titlebar/island controls. Add viewport tests. |
| C5 | Focus trapping and focus return in dialogs | Basic | Partial | High | Only `CommandPalette.tsx:126-131` implements a focus trap. `ImageViewer`, `ImageMarkerModal`, marketplace skill editor and two Composer dialogs declare `aria-modal="true"` without a trap or return-focus. | Create one focus-managed modal primitive (trap, Escape, restore trigger focus) and migrate all dialogs. |
| C6 | Sidebar tab semantics | Basic | Partial | Medium | `Sidebar.tsx:214-220` declares `role="tablist"` / `role="tab"`; no arrow-key handling, `aria-controls`, `tabpanel` or roving tabindex found. | Either implement full tab semantics or change to plain nav buttons with `aria-current="page"`. |
| C7 | Misleading “Help” control | Basic | Partial | Medium | `Sidebar.tsx:342-355` labels a button “Help” but its handler is `onOpenSearch`, which opens the command palette. | Rename to “Search commands” or build a real help/shortcuts overlay. |
| C8 | Session search is not really search | Basic | Partial | Medium | Command `find-sessions` at `App.tsx:491` only calls `navigate('dashboard')`; dashboard filter at `Dashboard.tsx:278-286` matches session title only and caps at 20. | Focus the dashboard filter from the command, add full-text search across loaded session metadata, and support archive/pin. |
| C9 | Notification persistence and controls | Advanced | Partial | Low | `NotificationBell.tsx:26` uses in-memory toast history; no notification section in Settings tabs (`Settings.tsx:50-64`). | Persist history, add per-category mute / do-not-disturb and retention. |
| C10 | Interface language | Basic | Missing | Medium | No i18n dependency in `package.json`; UI strings are inline; `Dashboard.tsx:358` hardcodes `en-US` time formatting. | Introduce a locale bundle layer; prioritize English + Hindi given current usage. |
| C11 | Keyboard shortcut help / remapping | Advanced | Missing | Medium | Shortcuts are hardcoded in `App.tsx:317-345`; no shortcut tab in Settings; no `?` overlay. | Add a shortcut reference sheet first, then an editable keymap stored in settings. |
| C12 | Message feedback and transcript export | Advanced | Missing | Medium | No thumbs/feedback or export controls found in renderer components; no `export` hit in `MessageList.tsx`. | Add per-message copy/feedback and export current session to Markdown. |
| C13 | First-run guidance | Basic | Missing | Low | No onboarding/tour implementation found; empty states rely on greeting and dynamic suggestions. | Add a short contextual tour for composer, dock, approvals and island. |
| C14 | Island agent-state pill is inert | Basic | Partial | Low | `IslandView.tsx:44-50` states agent desktop-control state is vestigial and always default. | Remove the dead state or wire real agent activity into the island. |
| C15 | UI/accessibility test coverage | Basic | Missing | High | `vitest.config.ts` sets `environment: 'node'`, coverage includes only `src/main`, `src/shared`, `src/evals`; source-contract tests dominate. E2E has no DOM accessibility or keyboard assertions. | Add jsdom/React Testing Library component tests, axe checks, focus-order and keyboard tests; add renderer coverage floor. |
| C16 | Visual/responsive regression tests | Advanced | Missing | Medium | No viewport/resize assertions found; `code-editor-e2e.mjs:22` runs at fixed 1600×1000. | Add Playwright/CDP snapshots at 1440, 1024 and 768 widths for all 9 routes. |

## 5. Workspace-specific gaps

| Workspace | Feature | Class | Status | Severity | Evidence / note | Recommendation |
|---|---|---|---|---|---|---|
| Assistant | Session lifecycle actions | Basic/Advanced | Partial | Medium | `Dashboard.tsx:278-286` filters title and takes 20; `Sidebar.tsx:250-280` offers open + delete only. No rename, pin, archive, reorder or bulk action found. | Add context menu with rename/pin/archive, full-text filter and configurable recent limit. |
| Assistant | Suggestion dismissal persistence | Basic | Partial | Low | `Dashboard.tsx` dismissal is local state only; remount restores suggestions. | Persist dismissed IDs per day in settings or session metadata. |
| Assistant | Conversation branching / compare | Advanced | Missing | Low | No fork/branch UI found around message list or sessions. *Inference* — useful for agent work, not a proven product requirement. | Add “fork from message” if session model supports it. |
| Code | Split editor | Advanced | Missing | Medium | No `split` occurrence in `CodeWorkspace.tsx`; single Monaco surface with minimap (`2232`). | Add horizontal/vertical split with independent file buffers. |
| Code | Debugger / run configuration UI | Advanced | Missing | Low | No debug UI found; terminal and background commands cover execution only. *Inference.* | Add lightweight run profiles before a full debugger. |
| Code | Editor keybinding customization | Advanced | Missing | Low | No keybinding settings; Monaco defaults only. | Reuse C11 keymap work for editor commands. |
| Telegram | Multi-chat/thread switcher depth | Advanced | Partial | Low | Conversations list exists, but the workspace is described as one authoritative continuing session (`TelegramView.tsx:70-95`). *Inference* — verify against backend contract before acting. | Confirm whether multi-chat is intended; if yes, add explicit thread selector and unread state. |
| WhatsApp | Media retention / download-all controls | Advanced | Partial | Low | Only 8 newest attachments auto-load (`WhatsAppView.tsx:62-65,281-283`); per-row manual handling exists. | Add conversation-level “download all” and retention policy. |
| Island | Voice-only surface scope | Advanced | Partial | Low | Island exposes status, mic, stop and restore only (`IslandView.tsx:368-405`); no volume, engine switch, transcript copy or reply-playing controls. | Add a compact settings popover for frequent voice actions. |

## 6. Priority roadmap

**P0 — trust and operability**

1. C5 focus-managed dialog primitive, including focus return.
2. C4 responsive shell pass with viewport tests.
3. C15 renderer component + accessibility tests; stop relying only on source-string pins.
4. C1 theme switch and C3 basic appearance controls, since a light token block already exists but is unreachable.

**P1 — everyday workflow**

5. C8 real session search and assistant session lifecycle actions.
6. C7/C11 real Help + shortcuts sheet, then remapping.
7. C12 message feedback and session export.
8. C14 remove or wire the inert island agent state.

**P2 — advanced / international**

9. C10 locale bundles, starting with Hindi.
10. C9 notification persistence and controls.
11. Code split editor, run profiles and editor keymaps.
12. C13 first-run tour and C16 visual snapshots.

## 7. Non-UI adjacent findings worth noting

- Release artifacts present locally are Linux-only (`Codexa-0.1.0.AppImage`, `.deb`); no Windows/macOS installer was found in `release/`.
- The packaged renderer hardcodes `lang="en"` and `data-theme="dark"`; bundled locale JSON files do not imply an in-app language switch.
- Prior readiness notes (`SCORECARD.md`, `AUDIT_REPORT.md §F`) explicitly left accessibility, responsiveness and visual quality unaudited; this report closes that documentation gap but does not add runtime proof.

## 8. Limitations

This is a source audit, not a live visual QA session. No Electron window was launched, no screenshots were captured, and no axe/Lighthouse/Playwright run was performed. Claims about absence are limited to the files present in this repository at the paths listed. Items marked *inference* should be validated against product intent before implementation.
