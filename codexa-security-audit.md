# Codexa Security Audit — Comprehensive Report

**Scope:** Full codebase (`src/main`, `src/preload`, `src/renderer`, `src/shared`, Python servers).
**Method:** 10 parallel subagent reviews, each scoped to a subsystem, returning `file:line`-referenced findings.
**Date:** 2026-06-27

---

## Executive Summary

Codexa's Electron security posture is **above average** for a desktop AI assistant — both BrowserWindows correctly set `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`; the preload's `contextBridge` surface is deliberately narrow; every IPC handler re-validates with Zod; and shell execution enforces an allowlist + metacharacter deny-list.

The dominant residual risks are **not** the usual Electron footguns (those are mostly done correctly), but **AI-agent-specific** failures:

1. **Tool output is injected into the LLM context without structural isolation**, so any file, web result, or command output can hijack the agent (stored + indirect prompt injection).
2. **Long-term memory and skill-store content are concatenated into the system prompt with only superficial sanitization**, creating persistent prompt-injection / memory-poisoning vectors.
3. **The approval gate is bypassable** — it is disabled when `approvalFn` is null, the "Always allow" toggle is a dead control, and MCP tools never set `destructive: true`.
4. **The Telegram channel can become unauthenticated RCE-as-a-service** when `autoApprove` is on, the bot token is plaintext, and Telegram text is dispatched to the agent with no framing.
5. **Plaintext secrets on disk** — provider API keys, Telegram bot tokens, MCP server tokens all persist in cleartext `settings.json` / `mcp-servers.json`.
6. **SSRF defenses use resolve-then-check patterns** that are bypassable via DNS rebinding and redirect-following.
7. **`PROJECT_ROOT` defaults to `homedir()`**, so before a project is opened the agent can read any file under `~` that isn't in a sensitive-dotdir list.
8. **FileService tree walker follows symlinks**, so a malicious symlink in the workspace can expose `/etc/shadow`, `~/.ssh/id_rsa`, etc.

The highest-priority fixes are listed in the "Top 10 Priority Fixes" section at the end.

---

## Findings by Subsystem

### 1. Chat System + Database

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | **Critical** | `src/main/db/AgentDB.ts:225-235` | SQL injection: `platform` filter string-concatenated into SQL in `getRecentSessions`. | Parameterize the query (`WHERE s.platform = ?`). |
| 2 | **High** | `src/main/db/AgentDB.ts:14-19, 54-60, 103-113` | Plaintext persistence of full chat history in `~/.config/codexa/codexa.db` with no encryption, no retention policy, no per-message redaction. | Encrypt-at-rest (SQLCipher / OS keychain), add retention controls, redact `sk-*`/`ghp_`/`xoxb-` patterns before `addMessage`. |
| 3 | **High** | `src/main/chat/ChatService.ts:528-541, 427-431` | Long-term memory and skill-store content concatenated into system prompt with only control-char strip + 2000-char cap. | Fence memory content with unambiguous boundaries; neutralize role keywords (`system:`, `user:`, `assistant:`); scope LTM per-workspace. |
| 4 | Medium | `src/main/chat/ChatService.ts:216, 355` | `console.error` logs partial LLM output / user input to `~/.config/codexa/logs/main.log`. | Replace with a structured logger that redacts `Bearer\s+\S+|sk-\S+` and truncates to 200 chars. |
| 5 | Medium | `src/main/db/AgentDB.ts:143-156` | No message-size cap in `addMessage`; tool results truncated only before LLM send, not before DB persistence. | Cap `addMessage` content (e.g. 1 MB); cap total messages per session (e.g. 10k) and total session bytes. |
| 6 | Medium | `src/main/chat/ChatService.ts:327-340` | `resolveApproval` ownership check is bypassable — `requestingWorkspace` is optional; omitting it skips the check. | Make `requestingWorkspace` required, or default-deny when missing. |
| 7 | Medium | `src/main/chat/ChatService.ts:100-108, 226-228` | No authorization boundary between workspace sessions; `cancelWorkspace`/`clearSessionMemory` don't prove ownership. | Require HMAC-signed session capability or per-workspace nonce for state-mutating ops. |
| 8 | Low | `src/renderer/main/AgentMarkdown.tsx:28-34, 63-70` | Hand-rolled markdown parser has no raw-HTML passthrough today, but no enforced invariant to prevent future XSS regressions. | Add a unit test asserting `<script>`, `javascript:`, `on*=` never appear in rendered output. |

### 2. IPC + Preload + Data Flow

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | Info | `src/main/windows/mainWindow.ts:20-25`, `islandWindow.ts:40-45` | **GOOD** — `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. | No fix; maintain. |
| 2 | Info | `src/preload/index.ts:353` | **GOOD** — narrow `contextBridge` surface; no `fs`/`child_process`/`require` exposed. | Maintain. |
| 3 | Medium | `src/shared/ipc.ts:411`, `src/main/ipc/registerHandlers.ts:742-744` | Voice auth token returned in plaintext over IPC to any window. | Gate behind origin check (`e.sender.url.includes('island.html')`) or shorten/sign the token. |
| 4 | Medium | `src/shared/logger.ts:12-18` | Settings/MCP configs containing `apiKey`, `botToken`, `webhookSecret` can be logged without redaction. | Add generic `redactObject(obj, keysToRedact[])` and apply before every log call. |
| 5 | **High** | `src/shared/ipc.ts:30`, `src/main/ipc/registerHandlers.ts:752-758` | `FilePathSchema = z.string().min(1).max(4096)` accepts any string — no deny-list for `..`, backslashes, null bytes, absolute paths. | Tighten schema: `.regex(/^[\x20-\x7e]+$/).refine((s) => !s.includes('..'))`. |
| 6 | Medium | `src/shared/path-utils.ts:41-47` | `isUnderProtectedPath` does not handle Windows drive letters or URL encoding — dead on Win. | Normalize drive letter + backslashes in `resolveAbs`; add Windows unit tests. |
| 7 | Low | `src/main/ipc/registerHandlers.ts:873-887` | `terminalCreate` bypasses `safeCwd` when `cwd` is undefined. | Reject `terminalCreate` when `cwd` is undefined and no `activeProjectRoot`. |

### 3. Agent Core (Orchestrator, Pipelines, SubAgents, System Prompts)

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | **High** | `src/main/agent/Orchestrator.ts:211, 241-270, 227` | Raw tool output placed directly into `tool_result.content[].text` and appended to memory with no structural isolation. | Wrap every tool result in `<tool_result tool="..." id="...">...</tool_result>` and instruct the model never to treat wrapper content as instructions. |
| 2 | **High** | `src/main/agent/tools/builtin/SubAgentTool.ts:48-51`, `SubAgentManager.ts:126` | Recursion depth capped at 3, but `maxSteps` is caller-controlled (no clamp); no aggregate token/cost budget. | Clamp `maxSteps` to a hard ceiling (e.g. 20) in `SubAgentManager.spawn`; add aggregate `maxTokens` budget per root task. |
| 3 | **High** | `src/main/agent/core/PipelineRunner.ts:138-141, 150` | `maxRetries`/`maxStages` read from `PipelineStage` with no clamp; a malicious pipeline definition can set `99999`. | Clamp `maxRetries` (e.g. 3), `maxSteps` (e.g. 20), add `AbortSignal.timeout` (30 min) and cumulative token counter. |
| 4 | **High** | `src/main/agent/core/SubAgentManager.ts:150-152`, `ToolRegistry.ts:161-177` | Parent's `approvalFn` is inherited but `approvalMode` is not propagated; if parent has no gate, sub-agent runs destructive tools with no user consent. | Always propagate `approvalMode`; default-deny destructive tools when no `approvalFn` is set. |
| 5 | Medium | `src/main/agent/tools/builtin/DelegateTool.ts:50`, `SubAgentTool.ts:38` | `delegate_to_workspace`/`spawn_subagent` marked `destructive: true` but controller prompt can trigger them without confirmation if gate is unconfigured. | Require explicit opt-in for destructive tools; surface a confirmation UI event before delegation. |
| 6 | **Critical** | `src/main/agent/core/SkillStore.ts:70-89` | Skill JSON loaded from disk, `prompt` injected verbatim into system prompt with no signature, hash, or content-level validation. | Validate prompt against instruction-override patterns; require cryptographic signature/hash pin for skill manifests. |
| 7 | Medium | `src/main/agent/core/SkillStore.ts:82` | `allowedTools` in skill manifest is parsed but never enforced; `promptForWorkspace` only concatenates prompts. | Intersect each skill's `allowedTools` with workspace tool set and pass restriction into `SubAgentConfig`/`ToolRegistry`. |
| 8 | Medium | `src/main/agent/Orchestrator.ts:84-86` | System prompt is a single string; user messages and tool results added to `memory` with no structural defense against "ignore previous instructions". | Implement tool-result wrapper (F1) + system-prompt rule to disregard override directives inside tool results. |
| 9 | Low | `src/main/agent/Orchestrator.ts:179-210` | `propose_plan`/`set_todos` JSON parsed from tool output; step strings not content-validated. | Validate step/todo text against deny-list; ensure renderer escapes all plan/todo strings. |
| 10 | Low | `src/main/agent/core/SubAgentManager.ts:78-88` | Concurrent sub-agent cap (5) is checked but not enforced atomically; race allows burst. | Use a mutex or atomic counter / `Semaphore` pattern. |

### 4. Agent Memory + Session Management

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | **Critical** | `src/shared/settings.ts:23, 87, 95`, `src/main/settings/SettingsStore.ts:86` | Provider `apiKey`, Telegram `botToken`, `webhookSecret` persisted verbatim to `{userData}/settings.json` as plain JSON. | Store secrets in OS credential store (Keychain / Credential Vault / Secret Service via `keytar`); keep only a non-secret reference in `settings.json`. |
| 2 | **High** | `src/main/agent/memory/LongTermMemory.ts:118-119, 127, 142` | `workspace` parameter interpolated directly into SQL (`AND m.session_id LIKE 'ws:${workspace}-%'`). | Pass pattern as a bound parameter; validate/sanitize `WorkspaceId` at creation. |
| 3 | **High** | `src/main/agent/core/PipelineRunner.ts:155-161`, `ChatService.ts:528-541`, `LongTermMemory.ts:49-52` | Raw model output stored as LTM and replayed into future prompts with only control-char strip + backtick-fence escape. | Fence each entry with random boundary; strip/normalize role keywords; scope LTM injection per-workspace. |
| 4 | Medium | `src/main/agent/memory/LongTermMemory.ts:118-119` | If `workspace` is undefined/empty the workspace filter is dropped, returning global LTM across all workspaces. | Make workspace filter mandatory; add `workspace` NOT NULL column; enforce ownership in DB layer. |
| 5 | Medium | `src/main/db/AgentDB.ts:54-60, 45-52` | `messages` and `sessions` tables have no pruning/TTL/max-row cap (only LTM is capped at 5,000). | Cap messages per session, cap total sessions, add TTL. |
| 6 | Medium | `src/main/ipc/registerHandlers.ts:313, 347`, `AgentDB.ts:204-208` | `getSessionMessages` accepts arbitrary `sessionId` from renderer with no ownership check. | Authorize by requesting renderer's workspace against `sessionId` prefix. |
| 7 | Low | `src/shared/path-secure.ts:136-148`, `SettingsStore.ts:83-90` | `settings.json` chmod 0600 is best-effort; parent dir may be 0755; chmod is no-op on Win. | Create `userData` dir with 0700 explicitly; set ACLs on Windows. |
| 8 | Low | `src/main/agent/core/Session.ts:66` | Session IDs follow predictable `ws:{workspace}-{uuid}` pattern. | Use fully random ID (defense-in-depth with F6). |

### 5. Execution-Privileged Tools (Shell, File, Git, Plan, Delegate, SubAgent)

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | Medium | `src/main/agent/tools/builtin/GitTools.ts:79` | `filePattern` interpolated into `git diff -- <filePattern>`; pathspec magic prefixes (`:()`, `:!`, `:ref:`) not blocked. | Apply `tokenizeSafeCommand` or strict regex; use `git diff --pathspec-from-file`. |
| 2 | Low | `src/main/agent/tools/builtin/GitTools.ts:157` | `git commit -m message` — message starting with `--` could be interpreted as a flag. | Use `git commit -F <tempfile>` or `git commit --file=-` via stdin. |
| 3 | **High** | `src/main/agent/utils/apply-patch.ts:50-55`, `FileTools.ts:137-148` | Patch `--- a/`/`+++ b/` headers not validated against `path` argument; downstream consumers may trust embedded paths. | Validate parsed `oldPath`/`newPath` equal the `path` argument after normalization. |
| 4 | Low | `src/main/agent/tools/builtin/FileTools.ts:144-145` | TOCTOU symlink window in `apply-patch` (read-then-check-then-write). | Use `openSync` + `fstatSync` + `writeFileSync(fd, ...)` on open fd; or `O_NOFOLLOW`. |
| 5 | Medium | `src/main/agent/tools/builtin/FileTools.ts:316-339` | `delete_file` marked `destructive: true` but relies on that flag which is bypassable; can delete project root. | Block deletion of project root; require explicit confirmation with filename. |
| 6 | Medium | `src/main/agent/tools/builtin/FileTools.ts:86-113, 178-213` | `write_file`/`edit_file` NOT marked `destructive: true`, silently overwrite without approval. | Mark `write_file` `destructive: true` or require approval for overwrites of files user hasn't recently read. |
| 7 | Medium | `src/main/agent/tools/builtin/ShellTools.ts:7-28, 62-64` | `BLOCKED_PATTERNS` denylist is bypassable (`find / -perm -4000`, `python -c`, etc.). | Replace denylist with an allowlist of permitted commands. |
| 8 | Low | `src/main/agent/tools/builtin/ShellTools.ts:80-87` | `isTmpInterpreter` check only inspects last arg; `python3 -c 'malicious'` bypasses. | Block `-c`, `-e`, `--execute` flags for interpreters entirely. |
| 9 | **High** | `src/main/agent/tools/builtin/DelegateTool.ts:50-73`, `SubAgentTool.ts:38-65` | Sub-agent inherits full destructive toolset; `task` is model-controlled text with no user confirmation of the task body. | Implement separate approval gate for delegation showing task text; restrict `delegate_to_workspace` to read-only without explicit approval. |
| 10 | Low | `src/main/agent/tools/builtin/SubAgentTool.ts:48-51` | Depth limit 3 is per-call-stack, not global; breadth across system is unbounded. | Add global limit on total active sub-agents per session. |
| 11 | Low | `src/main/agent/tools/builtin/FileTools.ts:397-402` | `search_files` regex injection via ripgrep (ReDoS). | Keep 10s timeout; limit regex complexity or default to `--fixed-strings`. |

### 6. Browser/Web/Desktop Tools + ToolRegistry + Approval

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | Medium | `src/renderer/main/ToolApprovalModal.tsx:13, 127-136, 140` | "Always allow" toggle is a dead control — stored in `useState`, never forwarded, never persisted. | Wire `alwaysAllow` into a persisted per-workspace allow-list, or remove the toggle. |
| 2 | Medium | `src/main/agent/tools/builtin/BrowserTools.ts:50-59`, `SearchTools.ts:231-240`, `WebInspectorTools.ts:23-33` | SSRF resolve-then-check pattern is bypassable via DNS rebinding. | Resolve once and pin the address (pre-resolved IP + `Host` header, or custom `Agent`/`Dispatcher`). |
| 3 | Medium | `src/main/agent/tools/builtin/SearchTools.ts:246-252` | `fetch_page` follows redirects; SSRF check validates only input URL, not post-redirect targets. | Set `redirect: 'manual'`; re-run full `isPrivateIP` check on every hop. |
| 4 | Medium | `src/main/agent/tools/builtin/BrowserTools.ts:61-77, 221-245`, `WebInspectorTools.ts:84-112` | Browser automation can drive arbitrary pages, read cookies/2FA codes, exfiltrate via tool output. | Scope browser to a clean profile (no password store); mark `extract_text`/`navigate` `destructive`; add domain allowlist. |
| 5 | Medium | `src/main/agent/tools/builtin/DesktopTools.ts:104-170, 57-102` | `desktop_screenshot` captures full screen (incl. other apps) and is NOT marked `destructive`. | Mark `destructive: true`; blur/redact sensitive windows at capture. |
| 6 | Medium | `src/main/agent/tools/builtin/DesktopTools.ts:240-296` | `desktop_type`/`desktop_key` use a tiny hard-coded key-combo blocklist. | Switch to an allowlist of permitted key names/combos; escape `xdotool`-special chars. |
| 7 | Low | `src/main/agent/tools/builtin/SystemTools.ts:84` | `open_path` regex permits `..` and absolute paths; `SENSITIVE_DIRS` not consulted. | Also call `isUnderSensitiveDir(resolved)` and reject matches. |
| 8 | Low | `src/main/agent/tools/ToolRegistry.ts:161`, `ChatService.ts:258`, `types.ts:56-63` | Default `confirm-destructive` policy leaves `clipboard_read`, `desktop_screenshot`, `browser_navigate`, `fetch_page`, `open_path` un-gated. | Reclassify data-exfiltration tools as `destructive: true`; or change default to `confirm-all`. |

### 7. MCP Subsystem

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | **Critical** | `src/main/agent/mcp/MCPMarketplace.ts:27`, `MCPClient.ts:101-105` | `npx -y <pkg>` downloads and executes arbitrary npm code on install; catalog entries bypass approval. | Refuse `npx -y`; pin exact versions; verify `integrity` against locked SHA; pre-bake known-good packages. Drop default filesystem root `/`. |
| 2 | **High** | `src/main/agent/mcp/MCPDiscovery.ts:197-238` | `autoSetup()` spawns `client.connect()` (and the child process) for catalog entries before user approval; `pending-confirm` is set but process is already running. | Move `client.connect` out of `autoSetup`; `autoSetup` only validates/registers `enabled: false`; `confirmInstall` is the exclusive connect entry point. |
| 3 | Medium | `src/main/agent/mcp/MCPClient.ts:73-100`, `MCPDiscovery.ts:127-133` | Per-server env vars (incl. `SLACK_BOT_TOKEN`) stored in plaintext `mcp-servers.json`. | Never persist plaintext secrets; use per-server encrypted blob or OS keychain. |
| 4 | **High** | `src/main/agent/mcp/MCPClient.ts:107-142` | SSE/HTTP loopback check is string-based; DNS rebinding / IPv6 `[::]` / link-local / CGNAT not blocked. | Check hostname *after* DNS resolution on the connected IP; block full RFC 5735 special-use range. |
| 5 | Medium | `src/main/agent/mcp/MCPDiscovery.ts:95-135` | `searchWeb()` parses package names from DuckDuckGo HTML with regex; no strict sanitization of matches. | Strict regex on extraction; enforce `^[a-z0-9][a-z0-9-]{0,63}$` before use as key/path. |
| 6 | Medium | `src/main/agent/mcp/MCPClient.ts:163-199` | Tool `description` scrubbed with `INJECTION_RE` (only line-start `IMPORTANT:`/`Ignore`/`System:`); payloads in `inputSchema.description` and tool `name` flow through. | Sanitize every string field incl. nested `inputSchema.properties` descriptions; validate `name` with `^[a-z][a-z0-9_-]{0,63}$`. |
| 7 | Low | `src/main/agent/mcp/MCPClient.ts:186-195` | `callTool` stringifies full response; a malicious server can push MB of text into LLM context. | Cap response text (1 MB); truncate per content block. |
| 8 | Medium | `src/main/agent/mcp/MCPRegistry.ts:46` | User-set `id` strings flow into tool names and filesystem-safe ids with no validation. | Validate `id` with `^[a-z][a-z0-9_-]{0,63}$` in `add`/`update` and `MCPServerConfigSchema`. |
| 9 | Info | `src/shared/settings.ts:80-83` | `allowedCommandPrefixes` allowlist declared but never enforced in the handler chain. | Implement prefix enforcement in `mcpAdd` IPC handler; reuse `tokenizeSafeCommand` / `isTmpInterpreter`. |
| 10 | Medium | `src/main/agent/mcp/MCPDiscovery.ts:224-238`, `MCPMarketplace.ts:94-134` | Catalog entries short-circuit the install-confirm gate; `connectAndVerify` runs before user clicks Approve. | Same as F2 — move connect behind confirm. |
| 11 | Medium | `src/main/agent/tools/ToolRegistry.ts:76-87, 161-177` | MCP tools have no `destructive` flag; approval gate never fires for them. | Mark destructive MCP tools (exec/write/delete/sql) `destructive: true` at registration; default MCP approval to `all`. |
| 12 | Info | `src/main/agent/mcp/MCPClient.ts:107-142` | No explicit TLS enforcement on MCP transports. | Set `agent: new https.Agent({ rejectUnauthorized: true })` in transport init. |

### 8. Provider / LLM Service

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | Medium | `src/main/settings/SettingsStore.ts:86` | API key written verbatim to `{userData}/settings.json`; tmp file briefly contains full key in plaintext. | Encrypt at rest with OS keychain / `safeStorage.encryptString`; wipe tmp buffer. |
| 2 | Medium | `src/main/provider/ProviderClient.ts:57`, `models.ts:23` | API key sent in `Authorization: Bearer` header AND user-configurable base URL; can be logged by proxies. | Never echo key to renderer; make attribution headers opt-in. |
| 3 | **High** | `src/main/ipc/registerHandlers.ts:126`, `ChatService.ts:175, 384, 460, 467` | Full API key travels through IPC; `redactSettings` masks it only for broadcast. | Drop `apiKey` from any renderer-facing settings payload; use opaque id. |
| 4 | Medium | `src/main/provider/ProviderClient.ts:120, 212` | Raw provider error messages reflected verbatim to renderer; can contain HTML/JS/beacon payloads. | Sanitize/escape error messages before emit; strip angle brackets; limit length. |
| 5 | **High** | `src/main/provider/stream.ts:10, 37`, `translate.ts:161-170` | `parseOpenAISSE` accumulates `let buffer = ''` with NO length limit; `partialJson` grows unbounded. | Mirror `MAX_SSE_BUFFER` check into `parseOpenAISSE`; cap `partialJson` per tool index and open blocks. |
| 6 | Medium | `src/shared/settings.ts:7-22` | `baseURL` validation admits IPv6 `[::1]`, `0.0.0.0`, trailing-dot DNS, CRLF. | Normalize hostname (strip brackets); reject `::1`, `0.0.0.0`, `[]`, trailing `.`. |
| 7 | Low | `src/main/provider/ProviderClient.ts:50-51, 103` | `baseURL` with embedded credentials or path component is forwarded. | Strip username/password from parsed URL; reject base URLs with non-`/v1` path. |
| 8 | Info | (provider files) | No `rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED=0` in provider layer. **GOOD.** | Maintain. |
| 9 | Low | `src/main/provider/models.ts:29` | Model list endpoint swaps unchecked JSON with no `Accept` / no size cap. | Set `Accept: application/json`; cap `res.text()` length; validate shape. |

### 9. Voice System (TS + Python)

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | Info | `stt_server.py:347`, `tts_server.py:489` | **GOOD** — both servers bind `127.0.0.1` only. | Maintain. |
| 2 | Medium | `stt_server.py:50, 134-141`, `tts_server.py:113-120, 475-480` | Unauthenticated HTTP read endpoints (`/health`, `/v1/models`, `/v1/voices`); no CORS. | Add CORS middleware denying all origins; or gate read endpoints behind token. |
| 2b | Info | `stt_server.py:158-176`, `tts_server.py:352-370` | **GOOD** — WS endpoints require token as first message within 5s. | Maintain. |
| 3 | Low | `src/main/voice/VoiceServerManager.ts:60` | `ss` output parsed by regex; safe (argv-form, no shell). | Consider `lsof` fallback on macOS. |
| 4 | Info | (Python files) | **GOOD** — no `pickle`, `eval`, `exec`, `os.system`, `subprocess`, `shell=True`. | Maintain. |
| 5 | Medium | `stt_server.py:93`, `tts_server.py:75-76` | Model weights downloaded to predictable cache paths at runtime with no hash verification. | Pin model hashes; verify after download; ship models bundled; set `local_files_only=True` in prod. |
| 6 | Medium | `src/main/voice/VoiceEngine.ts:72-77`, `shared/voice.ts:29` | Mic capture starts without explicit consent gate; short wake word; acknowledged lack of PIN (`VoiceEngine.ts:158-160`). | Require explicit user gesture before first `start()`; visible recording indicator; PIN for sensitive ops. |
| 7 | Info | `stt_server.py:54`, `tts_server.py:51` | **GOOD** — no hardcoded secrets; token from env via `randomUUID()`. | Maintain. |
| 8 | Medium | `stt_server.py:66, 200-202`, `tts_server.py:62, 136-137, 407-409` | Per-frame cap exists but no per-connection lifetime cap; a leaked token → sustained transcription DoS. | Add per-connection total-bytes / total-duration cap and hard idle timeout. |

### 10. Workspace, Services, System, DB, Electron Hardening

| # | Sev | File:line | What | Fix |
|---|-----|-----------|------|-----|
| 1 | **Critical** | `src/main/chat/ChatService.ts:406-408`, `src/shared/settings.ts:99` | `telegram.autoApprove` calls `controllerRegistry.setApprovalGate(null)`, disabling the gate for ALL Telegram tasks including destructive tools. | Never fully disable the gate; auto-approve only read-only tools; require inline-keyboard approval for `destructive: true`. |
| 2 | **High** | `src/main/settings/SettingsStore.ts:86`, `src/shared/path-secure.ts:136-148` | Telegram bot token stored in plaintext `settings.json`. | Use `safeStorage.encryptString()` / OS keychain. |
| 3 | Medium | `src/main/services/TelegramBotService.ts:610-614`, `settings.ts:89-100` | `allowedChatIds` accepts group chat IDs (negative ints) with no warning; any group member controls the agent. | UI warning for negative IDs; log `isAllowed` rejections; consider per-user allowlist for groups. |
| 4 | **High** | `src/main/services/FileService.ts:71, 177, 241` | Tree walker uses `stat()` (follows symlinks) instead of `lstat()`; a symlink to `/etc` or `~/.ssh` is followed and exposed. | Replace `stat()` with `lstat()`; check `isSymbolicLink()` and resolve+reject targets outside project root. |
| 5 | **High** | `src/main/ipc/registerHandlers.ts:60` | `const PROJECT_ROOT = homedir()` — before a project is opened, file access is scoped to `~`. | Set `PROJECT_ROOT` to `null` initially; reject file access until user opens a project, or narrow to `activeProjectRoot`. |
| 6 | Medium | `src/main/windows/mainWindow.ts`, `islandWindow.ts` | No `will-attach-webframe` / `will-attach-webview` handler; a compromised renderer can inject iframes. | Add `will-attach-webframe` handler that `event.preventDefault()` or validates origin. |
| 7 | Medium | `src/main/windows/mainWindow.ts:64-65`, `islandWindow.ts:72-73` | `ELECTRON_RENDERER_URL` env var not validated; can point window at `http://evil.com/`. | Validate against allowlist (`^https?://localhost(:\d+)?$` or `127.0.0.1`). |
| 8 | Medium | `src/main/system/AppIndexer.ts:131-136` | `launch()` splits `.desktop` `Exec` line and spawns without validating the binary path. | Validate `bin` is absolute, not in `/tmp`, and not in a world-writable dir; or only launch `$PATH` binaries. |
| 9 | **High** | `src/main/services/TelegramBotService.ts:448-480`, `ChatService.ts:55-59, 172-173` | Telegram text dispatched to agent with only control-char strip + 100K trunc; no framing; prompt-injection payloads become agent instructions. | Mark Telegram messages with `[Telegram message from chat ID {id}]:`; never `autoApprove` destructive tools on Telegram. |
| 10 | Low | `src/main/services/DepCheck.ts:38-44` | `DEPS` is hardcoded; safe today. | If ever made configurable, validate names against `^[a-zA-Z0-9._-]+$`. |
| 11 | Medium | `src/main/windows/islandWindow.ts` | Island window has no independent CSP; relies on session-wide CSP. | Apply stricter CSP for island window; document session-wide coverage. |
| 12 | Low | `src/main/services/TelegramBotService.ts:592-600` | 6-char approval short-code uses `Math.random()` (non-crypto). | Use `crypto.randomBytes(4).toString('base64url')`; increase to 8-10 chars. |

---

## Positive Findings (What Codexa Does Well)

- **Electron hardening is correct** — both windows: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`.
- **Preload surface is narrow** — only `ipcRenderer.invoke` / safe `on` handlers exposed; no `fs`/`child_process`/`require`.
- **IPC handlers re-validate every input with Zod** schemas.
- **Shell execution uses argv-form** (`execa`/`execFile`) with metacharacter deny-list and `allowedCommandPrefixes` allowlist.
- **Path guards** (`safePath`, `safeCwd`, `realpathWithMissingTail`, `isUnderProtectedPath`, `isUnderSensitiveDir`) are layered and symlink-aware.
- **Voice servers bind loopback-only** and gate WS endpoints behind a `randomUUID()` token.
- **No pickle / eval / exec / os.system / subprocess** in Python servers.
- **No hardcoded secrets** in Python; no `NODE_TLS_REJECT_UNAUTHORIZED=0` in provider.
- **Provider HTTP response body is NOT logged** (only status code surfaced).
- **API key is redacted** when broadcast to renderer via `redactSettings`.

---

## Top 10 Priority Fixes (Ordered by Impact)

1. **Wrap and isolate tool output before injecting into LLM context** (`Orchestrator.ts:241-270`). This is the single biggest architectural mitigation — it breaks stored + indirect prompt injection from files, web, and commands.
2. **Never disable the approval gate** — remove the `autoApprove → setApprovalGate(null)` path (`ChatService.ts:406-408`); auto-approve only non-destructive tools.
3. **Encrypt secrets at rest** — move provider API keys, Telegram bot token, webhook secret, and per-server MCP tokens out of plaintext `settings.json` / `mcp-servers.json` into OS keychain or `safeStorage.encryptString`.
4. **Parameterize the SQL query** in `AgentDB.ts:225-235` (`getRecentSessions`) and `LongTermMemory.ts:118-119`.
5. **Harden the skill-loading path** — require signature/hash verification of skill manifests; enforce `allowedTools`; validate prompt content against instruction-override patterns (`SkillStore.ts:70-89`).
6. **Fix SSRF** — make `fetch_page` redirect-aware and DNS-pinning; block full RFC 5735 special-use ranges in both BrowserTools and MCP HTTP transport.
7. **Scope `PROJECT_ROOT` to the active project** (not `homedir()`) and switch FileService tree walker to `lstat()` to stop symlink following (`registerHandlers.ts:60`, `FileService.ts:71, 177, 241`).
8. **Frame Telegram messages** with source attribution and never `autoApprove` destructive tools on the Telegram channel (`TelegramBotService.ts:448-480`).
9. **Cap the SSE buffer** in `parseOpenAISSE` (`translate.ts:161-170`) and cap `partialJson` growth to prevent DoS via malicious base URL.
10. **Validate `RENDERER_URL`** against a localhost allowlist and add `will-attach-webframe` handlers to both windows.

---

## Cross-Cutting Themes

- **Prompt injection is the #1 cross-system risk.** It enters via user messages, tool output, web fetch, LTM, skills, and Telegram, and is amplified because tool output and memory are injected into the LLM context without isolation. Fix #1 above mitigates this class across the board.
- **The approval gate is the second cross-system risk.** It is the only thing standing between a prompt-injected agent and destructive tools, and it is currently bypassable in at least four ways (null `approvalFn`, `autoApprove`, MCP tools not marked destructive, "Always allow" dead toggle).
- **Plaintext secrets on disk** are the third cross-system risk. A single local-process read harvests provider keys, bot tokens, and MCP tokens together.
- **SSRF is the fourth cross-system risk.** Resolve-then-check patterns in BrowserTools, SearchTools, and MCPClient are all bypassable; the agent's `baseURL` user-control amplifies it.

Addressing these four themes materially reduces the severity of almost every individual finding in this report.
