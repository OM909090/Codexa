# Codexa Production Readiness Checklist & Full Codebase Re-Audit

**Audit Scope:** Full-repository completeness, code quality, app reliability, environment sandbox & security, per-workspace system instructions, general-user simplicity, UI richness, and release packaging.

---

## 1. Executive Scorecard

| Area | Status | Verified Evidence |
|---|---|---|
| TypeScript Strict Typecheck | PASS | `npx tsc --noEmit` — **0 errors** across main, preload, renderer, shared, and tests |
| Static Lint Quality | PASS | `npm run lint -- --max-warnings 510` — **0 errors** (463 warnings, down from 481) |
| Workspace & Security Unit Suites | PASS | **20 Vitest files (396 passed)** + `toolGroups.test.ts` (**3/3 passed**) |
| Prior 350-Bug Remediation Baseline | PASS | 350/350 items resolved and tracked in `FULL_REPO_BUG_AUDIT.md` |
| Per-Workspace System Instructions | PASS | All 8 execution surfaces upgraded with aligned **System Principles + Environment Sandbox** contracts |
| Live Browser UI & Accessibility | PASS | Headless Chromium (`1440x900`) — **0 console errors, 0 warnings**, crisp WCAG AA shortcut badges, clean ARIA labels, single primary CTAs |
| Dependency Lockfile Audit | ACTION ITEM (Dev-Only) | `bun audit` flags transitive dev/packaging advisories in `bun.lock` (`tar`, `tinypool`, `undici`, `vitest`, `minimatch`); refresh lockfile before tagged release builds |

---

## 2. Per-Workspace System Instructions & Environment Sandbox Matrix

Every workspace and autonomous execution surface now states its **true** layered environment sandbox boundaries and **general-user system principles** without contradicting runtime gates or exceeding lean prompt budgets:

| Surface | Prompt Source | Environment Sandbox Contract | System Principles & Handoff | Budget Guard |
|---|---|---|---|---|
| **Assistant** | `src/main/agent/context/systemPrompt.ts` | Jailed to `<working_directory>` + `<agent_files>` in ask-mode; full-access widens only when owner-toggled; credential stores blocked; scrubbed shell env + OS sandbox; outbound HTTP SSRF-blocked | Plain-language everyday clarity; hide internal jargon; observe before acting; delegate multi-file engineering to `code`; minimal reversible edits | <= 22 KB full, compact < full |
| **Code** | `src/main/agent/context/systemPrompt.ts` | Jailed to open project (or isolated git worktree in teams) + `<agent_files>`; credential stores blocked; scrubbed `run_command` + OS sandbox; SSRF-blocked HTTP | Read-before-edit; secure-by-default code; verify via real build/test/lint commands; never weaken security or commit unasked | <= 22 KB full, compact < full |
| **Telegram** | `src/main/agent/context/systemPrompt.ts` | Owner mobile full-access with scrubbed shell env, credential-file protection, and outbound SSRF blocking; unattended desktop safety gate | Plain-text phone formatting (no raw markdown); inspect live window/page state before acting; confirm irreversible actions; single complete reply | <= 22 KB full, compact < full |
| **WhatsApp (Contacts)** | `src/main/agent/context/systemPrompt.ts` | Strict isolated third-party boundary: **NO shell**, **NO unapproved writes**, **NO browser/desktop/relays**, **NO cross-chat or owner-private memory** (except owner turns); SSRF-blocked HTTP | Contact-voice brevity & register mirroring; truthful media-limit reporting; untrusted-input defense; `NO_REPLY` / emoji silence when unaddressed | <= 22 KB full, compact < full |
| **WhatsApp Master (`wa-master`)** | `systemPrompt.ts` + `masterPrompts.ts` | Owner-privileged cross-chat read & orchestration under `~/.codexa/workspaces/whatsapp/wa-master`; direct contact sends blocked at dispatch gate; credential stores & SSRF protected | Always delegate outbound messages via `wa_master_assign_task`; cite exact chat/sender/date/message IDs; verify before owner-auto-approved actions | Verified in unit suite |
| **Live Voice Main** | `src/main/live/prompts.ts` | Speech-only companion; delegates work to sandboxed background tasks with minimum explicit grants (`project_write`, `computer`, `messaging`) | Natural spoken prose; no raw file paths, URLs, or internal tool jargon; never fabricate results | < 50% of typed prompt |
| **Live Voice Worker** | `src/main/live/prompts.ts` | Explicit per-task `SandboxPolicy` (`writeRoots` / `readRoots`), credential denylist, SSRF block, OS command sandbox with read-only host FS | Grounded execution; concrete progress facts; complete final report (paths, commands, pass/fail results, blockers) | Verified in unit suite |
| **Team Subagents & Collab Mode** | `src/main/team/teamPrompts.ts` | File-ownership lock / isolated git worktree + private dir; `team_declare` required before cross-file writes; read-only git; credentials & private IPs blocked | Complete parent handoff report (exact files, symbols/lines, verification outputs, remaining risks) so parent agent receives full detail | <= 13 KB subagent ceiling |

---

## 3. Security & Environment Sandbox Verification

- [x] **Filesystem Isolation (`PathValidator`)**: Symlink escape, percent-encoded traversal, protected OS paths (`/etc`, `/proc`, `/sys`), and credential patterns (`.env*`, `id_rsa`, `*.pem`, `*.key`, `credentials.json`, `codexa.db`, `mcp-servers.json`) blocked fail-closed (`src/__tests__/path-validator.test.ts` — 18/18 passed).
- [x] **Shell Confinement (`ShellTools` + `commandSandbox` + `EnvScrubber`)**: Jailed shell blocks escape operators, redacts secret environment variables, and wraps commands in Linux `bubblewrap` (`bwrap`) when present (`src/__tests__/shell-jail.test.ts` — passed).
- [x] **Outbound Network Firewall (`SafeFetch`)**: Loopback, private RFC1918, IPv6-mapped IPv4, link-local, and cloud metadata IPs blocked (`src/__tests__/ssrf-ipv6-decoding.test.ts` — passed).
- [x] **Tool Authorization & `__workspace` Anti-Forging**: `Orchestrator` strips all model-supplied `__*` keys before injecting trusted runtime workspace/session metadata (`src/__tests__/tool-authorization.test.ts` — 12/12 passed).
- [x] **Secret Redaction & Safe Links**: Tool outputs, UI events, logs, and config saves scrub secret tokens; renderer link handling blocks `javascript:` / unsafe protocols (`secret-redaction.test.ts` 16/16, `safe-href.test.ts` 32/32 passed).
- [x] **Untrusted Data Framing**: External files, web results, WhatsApp/Telegram messages, and live task reports are fenced with per-process nonces and prompt-injection defense on all tiers (including compact).

---

## 4. App Reliability & Context Engine Verification

- [x] **Context Window & Compaction Sync**: Model context windows, monotonic token accounting, prompt cache-prefix stability (`stable` vs `volatile`), and compaction output ceilings verified (`system-prompt-compose.test.ts` 27/27 passed).
- [x] **Shared Render Dock Parity**: Live document previews, code artifacts, browser, and whiteboard open consistently in the dedicated render dock across workspaces (`shared-render-dock.test.ts` 8/8 passed).
- [x] **Non-Blocking Confirmation Modals**: Destructive UI actions (unsaved disk-conflict overwrite in Code Editor, WhatsApp unlink) use the non-blocking `confirmDialog` host instead of native `window.confirm`, verified in `ui-controls-audit.test.ts` (30/30 passed).
- [x] **Preservation Floor**: Gate scripts (`tsc`, `eslint.config.mjs`, `vitest.config.ts`, `electron-vite build`), deterministic file/memory/config round-trips, and fail-closed isolation boundaries verified (`production-readiness-preservation.test.ts` — 27/27 passed).

---

## 5. General User Simplicity, Accessibility & UI Richness

- [x] **Readable Keyboard Shortcuts (WCAG AA)**: Raised `.cdx-sidebar__kbd` contrast in default, hover, and active/selected navigation states (`Sidebar.css`).
- [x] **Clean Accessible Names**: Marked decorative workspace brand icons (`WorkspaceIcons.tsx`) `alt=""` and `aria-hidden="true"` so tabs announce cleanly as `"Assistant Ctrl+1"` rather than `"Assistant Assistant Ctrl+1"`.
- [x] **Consistent Workspace Titles**: Aligned Assistant topbar breadcrumb (`routes.ts`) to `Codexa / Assistant` matching `Code`, `Telegram`, `WhatsApp`, and `Settings`.
- [x] **Single Clear Primary Action**: Removed competing duplicate white `Generate QR` button from the WhatsApp header when disconnected on Chats view, keeping the centered onboarding card CTA clean and unmistakable (`WhatsAppView.tsx`).
- [x] **Friendly Everyday Onboarding**: Added a calm default guidance subtitle on the Assistant empty state (`Dashboard.tsx`) without hardcoding fake suggestions.
- [x] **Zero Runtime Console Errors**: Verified across Assistant and WhatsApp views at `1440x900` in headless Chromium.

---

## 6. Pre-Release & Packaging Checklist (Before Cutting a Public Binary)

- [ ] **Refresh `bun.lock` & Re-run `bun audit`**: Regenerate lockfile to pull bumped override versions (`undici`, `minimatch`, `tar`, `vitest`/`tinypool`) and confirm zero high/critical advisories in production dependencies.
- [ ] **Linux OS Sandbox Prerequisite**: Document `bubblewrap` (`bwrap`) as a recommended package dependency in `.deb`/`.rpm`/AppImage installers so OS-level command sandboxing is active out of the box on Linux desktops.
- [ ] **Code Signing & Notarization**: Supply macOS Developer ID + notarization secrets and Windows Authenticode certificate in release CI before publishing auto-update artifacts.
- [ ] **Desktop Smoke Test**: Run `npm run build` (`electron-vite build`) on a desktop build runner with full Electron packaging and test cold-boot session restore, provider switching, WhatsApp QR link/unlink, Code Mode MCP lazy loading, and Voice/Island handoff end-to-end.
