# Codexa — Full Failures & Bugs Report

Generated: 2026-11-26T21:06:55.577Z
Working folder: `/home/om/Desktop/antigravity`
Git: branch `main`, HEAD `ecbc26d` (`refactor: rename 'extras' tool group to 'team'`, pulled from GitHub `origin/main`)
Baseline compared against: `271e17c` (previous `main`, in a clean worktree)

## Summary

| Check | Result |
|---|---|
| TypeScript typecheck (`tsc --noEmit`) | **FAIL** — 21 errors |
| Unit/integration tests (`vitest run`) — your actual local folder | **FAIL** — 51 failed of 3737 |
| Unit/integration tests — clean upstream `ecbc26d` (no local changes) | **FAIL** — 49 failed of 3737 |
| Unit/integration tests — clean baseline `271e17c` | **FAIL** — 25 failed of 3737 (pre-existing; repo ships red) |
| ESLint | **FAIL** — 10 errors + 1313 warnings |
| Tests passing overall | No — typecheck and tests are red |

**Root cause in short:** your local `main` was pulled up to GitHub commit `ecbc26d`, which itself is internally inconsistent — it renamed a tool group `extras` → `team` and heavily rewrote `systemPrompt.ts`, `toolGroups.ts`, `useAgentStream.ts`, adding `agentStreamReducer.ts`, `sessionStreamCache.ts`, and its own tests, **without** fixing its own typecheck errors and **without** updating the existing tests it broke. On top of that, the repo baseline `271e17c` already ships **25 pre-existing test failures**, and your local working tree has uncommitted deletions that break 2 extra tests.

## A. TypeScript typecheck errors (21)

- src/main/agent/tools/toolGroups.test.ts(6,2): error TS2322: Type '(req: string, parent: unknown, isMain: boolean) => unknown' is not assignable to type '(...args: unknown[]) => unknown'.
- src/main/security/securityAuditFixes.test.ts(10,2): error TS2322: Type '(req: string, parent: unknown, isMain: boolean) => unknown' is not assignable to type '(...args: unknown[]) => unknown'.
- src/renderer/main/hooks/useAgentStream.ts(433,37): error TS2339: Property 'taskId' does not exist on type '(AgentEventOrigin & { type: "started"; taskId: string; workspace: WorkspaceId; title: string; hidden?: boolean | undefined; projectRoot?: string | undefined; conversationId?: string | undefined; }) | ... 21 more ... | (AgentEventOrigin & { ...; })'.
- src/renderer/main/lib/agentStreamReducer.test.ts(7,2): error TS2322: Type '(req: string, parent: unknown, isMain: boolean) => unknown' is not assignable to type '(...args: unknown[]) => unknown'.
- src/renderer/main/lib/agentStreamReducer.test.ts(52,16): error TS2532: Object is possibly 'undefined'.
- src/renderer/main/lib/agentStreamReducer.test.ts(53,16): error TS2532: Object is possibly 'undefined'.
- src/renderer/main/lib/agentStreamReducer.test.ts(53,30): error TS2339: Property 'text' does not exist on type 'TimelineItem'.
- src/renderer/main/lib/agentStreamReducer.test.ts(54,16): error TS2532: Object is possibly 'undefined'.
- src/renderer/main/lib/agentStreamReducer.test.ts(55,16): error TS2532: Object is possibly 'undefined'.
- src/renderer/main/lib/agentStreamReducer.test.ts(55,30): error TS2339: Property 'text' does not exist on type 'TimelineItem'.
- src/renderer/main/lib/agentStreamReducer.test.ts(75,16): error TS2532: Object is possibly 'undefined'.
- src/renderer/main/lib/agentStreamReducer.test.ts(112,16): error TS2532: Object is possibly 'undefined'.
- src/renderer/main/lib/agentStreamReducer.test.ts(112,53): error TS2532: Object is possibly 'undefined'.
- src/renderer/main/lib/agentStreamReducer.test.ts(112,67): error TS2339: Property 'text' does not exist on type 'TimelineItem'.
- src/renderer/main/lib/agentStreamReducer.test.ts(113,16): error TS2532: Object is possibly 'undefined'.
- src/renderer/main/lib/agentStreamReducer.test.ts(113,53): error TS2532: Object is possibly 'undefined'.
- src/renderer/main/lib/agentStreamReducer.test.ts(113,67): error TS2339: Property 'text' does not exist on type 'TimelineItem'.
- src/renderer/main/lib/agentStreamReducer.test.ts(136,45): error TS2345: Argument of type 'never[]' is not assignable to parameter of type 'AgentEventOrigin & { type: "migrated_session"; workspace: WorkspaceId; sessionId?: string | undefined; title: string; text: string; source: "model" | "digest"; }'.
- src/renderer/main/lib/agentStreamReducer.test.ts(139,46): error TS2345: Argument of type 'never[]' is not assignable to parameter of type 'AgentEventOrigin & { type: "migrated_session"; workspace: WorkspaceId; sessionId?: string | undefined; title: string; text: string; source: "model" | "digest"; }'.
- src/renderer/main/lib/sessionStreamCache.test.ts(7,2): error TS2322: Type '(request: string, parent: unknown, isMain: boolean) => unknown' is not assignable to type '(...args: unknown[]) => unknown'.
- src/renderer/main/lib/sessionStreamCache.ts(222,23): error TS2339: Property 'taskId' does not exist on type '(AgentEventOrigin & { type: "started"; taskId: string; workspace: WorkspaceId; title: string; hidden?: boolean | undefined; projectRoot?: string | undefined; conversationId?: string | undefined; }) | ... 21 more ... | (AgentEventOrigin & { ...; })'.

## B. Failing tests on YOUR actual local folder (51)

(branch `main` @ `ecbc26d` + your pre-existing uncommitted changes)

- src/__tests__/approval-service.test.ts > ApprovalService.request — per-workspace matrix > auto-approves a destructive tool on the whatsapp owner bridge, with no prompt
- src/__tests__/approval-service.test.ts > ApprovalService.request — per-workspace matrix > auto-approves on the whatsapp owner bridge regardless of the Full-Access flag
- src/__tests__/collaborative-mode.test.ts > Collaborative Mode (Code Workspace Only) > requires 100% worker ACK via iterative review->refine->review loop before mobilizing execution, and falls back gracefully when worktree creation fails
- src/__tests__/collaborative-mode.test.ts > Collaborative Mode (Code Workspace Only) > routes collab_escalate during Execute to the Chair Planner and resumes Lead Worker with Chair guidance
- src/__tests__/compact-new-session.test.ts > compact → new-session prompt (Task 4.6) > does not prompt when the cycle leaves the WHOLE context under the hard line
- src/__tests__/context-budget-and-handoff.test.ts > compact prompt tier — drops the optional layers, keeps the doctrine > does NOT add the pointer for whatsapp, which never had those layers
- src/__tests__/context-budget-and-handoff.test.ts > the 8K-window failure is actually fixed > the FULL tier would NOT have fit — proving the tier is what fixes it
- src/__tests__/context-ledger.test.ts > ContextLedger — calibration > never calibrates from a locally ESTIMATED usage, an image-bearing request or a tiny request
- src/__tests__/context-loss-visibility.test.ts > OPERATING doctrine — the re-read rule is always on > instructs the model not to invent detail it cannot see
- src/__tests__/mcp-discovery-tools.test.ts > MCP discovery tool surface > exposes exactly the three pipeline tools
- src/__tests__/messaging-media.test.ts > whatsapp_send_media — workspace-relative source resolution > leaves an absolute local path unchanged
- src/__tests__/messaging-media.test.ts > whatsapp_send_media — workspace-relative source resolution > resolves a bare relative source against the calling workspace folder
- src/__tests__/messaging-reply-shape.test.ts > whatsapp — short but meaningful > grounds replies in the whole conversation + memory
- src/__tests__/oc-registry.runtime.test.ts > opencode keyless discovery (public catalog) > stream with an empty key is NOT short-circuited for opencode
- src/__tests__/production-readiness-exploration.test.ts > exploration probe 2 — false-completion with forced silent failure > agent runtime asserts success only after read-back observation and preserves intent across retries
- src/__tests__/production-readiness-exploration.test.ts > exploration probe 7 — doc/drift + secrets (edge case) > maps/docs/graphs match code with drift list + 0–5 scorecard + P0–P4 blockers, audit output redacted + gates green
- src/__tests__/production-readiness-preservation.test.ts > preservation 3.8 — above-policy risk stays report-only (no destructive change) > audit artifacts exist WITHOUT destructively rewriting code (matrices present, code intact)
- src/__tests__/provider-cooldown.test.ts > ProviderService.stream cooldown gate > a cooled-down model does NOT block a different model (per-model isolation)
- src/__tests__/provider-resilience.test.ts > ProviderService.stream — retries under a failing endpoint > a healthy route on the same host keeps working while another route is failing
- src/__tests__/provider-resilience.test.ts > ProviderService.stream — retries under a failing endpoint > gives the concurrency slot back while it waits to retry
- src/__tests__/provider-served-model.test.ts > ProviderService — a served model that is not the requested one > attributes the usage to the SERVED model, not the requested one
- src/__tests__/provider-served-model.test.ts > ProviderService — a served model that is not the requested one > surfaces a warning notice naming the served model
- src/__tests__/provider-tool-escalation.test.ts > ProviderService tool-choice escalation (bare / emulated endpoints) > preserves narration when the bare endpoint calls a tool on the first attempt (no escalation; buffered output flushed in order)
- src/__tests__/provider-tool-escalation.test.ts > ProviderService tool-choice escalation (bare / emulated endpoints) > retries with tool_choice:"required" and recovers the tool call when a bare endpoint answers in prose with no usage
- src/__tests__/system-prompt-compose.test.ts > composeSystemPrompt unit behavior (Properties 1–3, 10) > exposes the message_agent network guidance for assistant island=false
- src/__tests__/system-prompt-compose.test.ts > composeSystemPrompt unit behavior (Properties 1–3, 10) > exposes the message_agent network guidance for code island=false
- src/__tests__/system-prompt-compose.test.ts > composeSystemPrompt unit behavior (Properties 1–3, 10) > exposes the message_agent network guidance for telegram island=false
- src/__tests__/system-prompt-compose.test.ts > composeSystemPrompt unit behavior (Properties 1–3, 10) > keeps browser/desktop enumeration in the stable base and out of the capability note
- src/__tests__/system-prompt-compose.test.ts > System-prompt guidance dedup (Property 1 — bug condition, expected to FAIL today) > does not re-enumerate the browser/desktop tool list in the per-turn capability note
- src/__tests__/system-prompt-compose.test.ts > Workspace prompt isolation & safety text (Property 10 — preservation baseline, PASSES today) > a spoken code turn falls back to the code base
- src/__tests__/system-prompt-compose.test.ts > Workspace prompt isolation & safety text (Property 10 — preservation baseline, PASSES today) > code (typed) uses the CODE base and retains the injection-defense block
- src/__tests__/system-prompt-grounding.test.ts > grounding rule — never assume, observe then reason > is in the stable prompt of EVERY typed workspace
- src/__tests__/system-prompt-layers.test.ts > system prompt — capability guidance matches the tools a workspace holds > documents device control everywhere it exists, and nowhere it does not
- src/__tests__/system-prompt-layers.test.ts > system prompt — capability guidance matches the tools a workspace holds > documents the agent-network relay only for initiator workspaces
- src/__tests__/system-prompt-layers.test.ts > system prompt — identity does not leak across surfaces > code carries only its own identity
- src/__tests__/system-prompt-layers.test.ts > system prompt — the model never claims to be a specific vendor model > tells every typed surface that the catalog, not the model, defines capability
- src/__tests__/system-prompt-layers.test.ts > system prompt — tone modules are mutually exclusive > assistant gets the prose-first tone and NOT the phone tone
- src/__tests__/system-prompt-layers.test.ts > system prompt — tone modules are mutually exclusive > code gets the prose-first tone and NOT the phone tone
- src/__tests__/system-prompt-layers.test.ts > system prompt — tone modules are mutually exclusive > telegram gets the phone tone and NOT the prose-first tone
- src/__tests__/system-prompt-layers.test.ts > system prompt — tone modules are mutually exclusive > whatsapp gets the phone tone and NOT the prose-first tone
- src/__tests__/system-prompt-layers.test.ts > system prompt — typed surfaces carry the full stack > assistant (typed) opens with its role and includes conduct + environment + operating
- src/__tests__/system-prompt-layers.test.ts > system prompt — typed surfaces carry the full stack > code (typed) opens with its role and includes conduct + environment + operating
- src/__tests__/system-prompt-layers.test.ts > system prompt — typed surfaces carry the full stack > telegram (typed) opens with its role and includes conduct + environment + operating
- src/__tests__/system-prompt-layers.test.ts > system prompt — typed surfaces carry the full stack > whatsapp (typed) opens with its role and includes conduct + environment + operating
- src/__tests__/tool-authorization.test.ts > ToolRegistry.execute — workspace authorization > runs an assistant-declared tool on whatsapp (owner opt-in — inherits the assistant toolset)
- src/__tests__/tool-group-unload.test.ts > tool group idle expiry > KEEPS the group active across runs until compaction or reset (persistent tool group lifetime)
- src/__tests__/whatsapp-dossier.test.ts > contactDossier — bounded fenced render > keeps the fence markers and does not emit unfenced markdown headings as instructions
- src/__tests__/whatsapp-master-isolation.test.ts > dispatch gate — who may call what (pure table) > globally withheld families stay withheld in every WhatsApp conversation
- src/__tests__/whatsapp-master-ui.test.ts > the master is wired end to end > a timeline task knows its conversation, so the master console can be separated from chats
- src/__tests__/workspace-state.test.ts > workspace state v1 — pure schema > an empty document round-trips through serialize/parse
- src/__tests__/workspace-state.test.ts > workspace state v1 — pure schema > layoutForPreset(default) keeps everything visible

## C. Failing tests on CLEAN upstream `ecbc26d` (49) — pulled commit in isolation

### C1. NEW failures introduced by pulled commit `ecbc26d` vs baseline (25)

- src/__tests__/compact-new-session.test.ts > compact → new-session prompt (Task 4.6) > does not prompt when the cycle leaves the WHOLE context under the hard line
- src/__tests__/context-budget-and-handoff.test.ts > the 8K-window failure is actually fixed > the FULL tier would NOT have fit — proving the tier is what fixes it
- src/__tests__/context-loss-visibility.test.ts > OPERATING doctrine — the re-read rule is always on > instructs the model not to invent detail it cannot see
- src/__tests__/messaging-reply-shape.test.ts > whatsapp — short but meaningful > grounds replies in the whole conversation + memory
- src/__tests__/system-prompt-compose.test.ts > composeSystemPrompt unit behavior (Properties 1–3, 10) > exposes the message_agent network guidance for assistant island=false
- src/__tests__/system-prompt-compose.test.ts > composeSystemPrompt unit behavior (Properties 1–3, 10) > exposes the message_agent network guidance for code island=false
- src/__tests__/system-prompt-compose.test.ts > composeSystemPrompt unit behavior (Properties 1–3, 10) > exposes the message_agent network guidance for telegram island=false
- src/__tests__/system-prompt-compose.test.ts > composeSystemPrompt unit behavior (Properties 1–3, 10) > keeps browser/desktop enumeration in the stable base and out of the capability note
- src/__tests__/system-prompt-compose.test.ts > System-prompt guidance dedup (Property 1 — bug condition, expected to FAIL today) > does not re-enumerate the browser/desktop tool list in the per-turn capability note
- src/__tests__/system-prompt-compose.test.ts > Workspace prompt isolation & safety text (Property 10 — preservation baseline, PASSES today) > a spoken code turn falls back to the code base
- src/__tests__/system-prompt-compose.test.ts > Workspace prompt isolation & safety text (Property 10 — preservation baseline, PASSES today) > code (typed) uses the CODE base and retains the injection-defense block
- src/__tests__/system-prompt-grounding.test.ts > grounding rule — never assume, observe then reason > is in the stable prompt of EVERY typed workspace
- src/__tests__/system-prompt-layers.test.ts > system prompt — capability guidance matches the tools a workspace holds > documents device control everywhere it exists, and nowhere it does not
- src/__tests__/system-prompt-layers.test.ts > system prompt — capability guidance matches the tools a workspace holds > documents the agent-network relay only for initiator workspaces
- src/__tests__/system-prompt-layers.test.ts > system prompt — identity does not leak across surfaces > code carries only its own identity
- src/__tests__/system-prompt-layers.test.ts > system prompt — the model never claims to be a specific vendor model > tells every typed surface that the catalog, not the model, defines capability
- src/__tests__/system-prompt-layers.test.ts > system prompt — tone modules are mutually exclusive > assistant gets the prose-first tone and NOT the phone tone
- src/__tests__/system-prompt-layers.test.ts > system prompt — tone modules are mutually exclusive > code gets the prose-first tone and NOT the phone tone
- src/__tests__/system-prompt-layers.test.ts > system prompt — tone modules are mutually exclusive > telegram gets the phone tone and NOT the prose-first tone
- src/__tests__/system-prompt-layers.test.ts > system prompt — tone modules are mutually exclusive > whatsapp gets the phone tone and NOT the prose-first tone
- src/__tests__/system-prompt-layers.test.ts > system prompt — typed surfaces carry the full stack > assistant (typed) opens with its role and includes conduct + environment + operating
- src/__tests__/system-prompt-layers.test.ts > system prompt — typed surfaces carry the full stack > code (typed) opens with its role and includes conduct + environment + operating
- src/__tests__/system-prompt-layers.test.ts > system prompt — typed surfaces carry the full stack > telegram (typed) opens with its role and includes conduct + environment + operating
- src/__tests__/system-prompt-layers.test.ts > system prompt — typed surfaces carry the full stack > whatsapp (typed) opens with its role and includes conduct + environment + operating
- src/__tests__/whatsapp-master-ui.test.ts > the master is wired end to end > a timeline task knows its conversation, so the master console can be separated from chats

### C2. Pre-existing failures already present at baseline `271e17c` (24)

- src/__tests__/approval-service.test.ts > ApprovalService.request — per-workspace matrix > auto-approves a destructive tool on the whatsapp owner bridge, with no prompt
- src/__tests__/approval-service.test.ts > ApprovalService.request — per-workspace matrix > auto-approves on the whatsapp owner bridge regardless of the Full-Access flag
- src/__tests__/collaborative-mode.test.ts > Collaborative Mode (Code Workspace Only) > requires 100% worker ACK via iterative review->refine->review loop before mobilizing execution, and falls back gracefully when worktree creation fails
- src/__tests__/collaborative-mode.test.ts > Collaborative Mode (Code Workspace Only) > routes collab_escalate during Execute to the Chair Planner and resumes Lead Worker with Chair guidance
- src/__tests__/context-budget-and-handoff.test.ts > compact prompt tier — drops the optional layers, keeps the doctrine > does NOT add the pointer for whatsapp, which never had those layers
- src/__tests__/context-ledger.test.ts > ContextLedger — calibration > never calibrates from a locally ESTIMATED usage, an image-bearing request or a tiny request
- src/__tests__/mcp-discovery-tools.test.ts > MCP discovery tool surface > exposes exactly the three pipeline tools
- src/__tests__/messaging-media.test.ts > whatsapp_send_media — workspace-relative source resolution > leaves an absolute local path unchanged
- src/__tests__/messaging-media.test.ts > whatsapp_send_media — workspace-relative source resolution > resolves a bare relative source against the calling workspace folder
- src/__tests__/oc-registry.runtime.test.ts > opencode keyless discovery (public catalog) > stream with an empty key is NOT short-circuited for opencode
- src/__tests__/production-readiness-exploration.test.ts > exploration probe 2 — false-completion with forced silent failure > agent runtime asserts success only after read-back observation and preserves intent across retries
- src/__tests__/provider-cooldown.test.ts > ProviderService.stream cooldown gate > a cooled-down model does NOT block a different model (per-model isolation)
- src/__tests__/provider-resilience.test.ts > ProviderService.stream — retries under a failing endpoint > a healthy route on the same host keeps working while another route is failing
- src/__tests__/provider-resilience.test.ts > ProviderService.stream — retries under a failing endpoint > gives the concurrency slot back while it waits to retry
- src/__tests__/provider-served-model.test.ts > ProviderService — a served model that is not the requested one > attributes the usage to the SERVED model, not the requested one
- src/__tests__/provider-served-model.test.ts > ProviderService — a served model that is not the requested one > surfaces a warning notice naming the served model
- src/__tests__/provider-tool-escalation.test.ts > ProviderService tool-choice escalation (bare / emulated endpoints) > preserves narration when the bare endpoint calls a tool on the first attempt (no escalation; buffered output flushed in order)
- src/__tests__/provider-tool-escalation.test.ts > ProviderService tool-choice escalation (bare / emulated endpoints) > retries with tool_choice:"required" and recovers the tool call when a bare endpoint answers in prose with no usage
- src/__tests__/tool-authorization.test.ts > ToolRegistry.execute — workspace authorization > runs an assistant-declared tool on whatsapp (owner opt-in — inherits the assistant toolset)
- src/__tests__/tool-group-unload.test.ts > tool group idle expiry > KEEPS the group active across runs until compaction or reset (persistent tool group lifetime)
- src/__tests__/whatsapp-dossier.test.ts > contactDossier — bounded fenced render > keeps the fence markers and does not emit unfenced markdown headings as instructions
- src/__tests__/whatsapp-master-isolation.test.ts > dispatch gate — who may call what (pure table) > globally withheld families stay withheld in every WhatsApp conversation
- src/__tests__/workspace-state.test.ts > workspace state v1 — pure schema > an empty document round-trips through serialize/parse
- src/__tests__/workspace-state.test.ts > workspace state v1 — pure schema > layoutForPreset(default) keeps everything visible

## D. Failures caused by YOUR local uncommitted changes (not by the pulled commit) (2)

These pass on clean upstream `ecbc26d` but fail on your folder because files are deleted locally. Recover with `git restore <path>` if unintended.

- src/__tests__/production-readiness-exploration.test.ts > exploration probe 7 — doc/drift + secrets (edge case) > maps/docs/graphs match code with drift list + 0–5 scorecard + P0–P4 blockers, audit output redacted + gates green
- src/__tests__/production-readiness-preservation.test.ts > preservation 3.8 — above-policy risk stays report-only (no destructive change) > audit artifacts exist WITHOUT destructively rewriting code (matrices present, code intact)

Your working tree currently has uncommitted changes (recorded, NOT touched by me):
- DELETED (uncommitted): `AUDIT_REPORT.md`, `BLOCKERS.md`, `TEST_THREADS_AND_GAPS.md`, `VALIDATION_ERRORS.md`, `VERIFICATION_MATRIX.md`, `skill.md`, plus 11 files under `artifacts/` (incl. screenshots)
- UNTRACKED: `.codexa-tool-outputs/`, `fullscreen-test-vo.wav`, `src-resources.zip`

## E. ESLint errors (10)  _(plus 1313 non-blocking warnings; `npm run lint` exits non-zero on errors)_

- /home/om/Desktop/antigravity/src/main/security/McpCommandValidator.ts:298:9  no-restricted-syntax  Bind the error (`catch (err)`) and report it — logEvent / log.warn / reportError. An unbindable catch can never be made loud later.
- /home/om/Desktop/antigravity/src/main/security/SafeFetch.ts:440:39  no-restricted-syntax  A no-op rejection handler discards the failure. Use a `swallow(err, ctx)` helper that logs + counts it.
- /home/om/Desktop/antigravity/src/main/security/SafeFetch.ts:442:5  no-restricted-syntax  Bind the error (`catch (err)`) and report it — logEvent / log.warn / reportError. An unbindable catch can never be made loud later.
- /home/om/Desktop/antigravity/src/main/security/securityAuditFixes.test.ts:16:24  @typescript-eslint/no-empty-function  Unexpected empty arrow function.
- /home/om/Desktop/antigravity/src/main/security/securityAuditFixes.test.ts:19:58  @typescript-eslint/no-empty-function  Unexpected empty method 'swallow'.
- /home/om/Desktop/antigravity/src/main/security/securityAuditFixes.test.ts:24:1  @typescript-eslint/no-floating-promises  Promises must be awaited, end with a call to .catch, or end with a call to .then with a rejection handler.
- /home/om/Desktop/antigravity/src/main/security/securityAuditFixes.test.ts:40:1  @typescript-eslint/no-floating-promises  Promises must be awaited, end with a call to .catch, or end with a call to .then with a rejection handler.
- /home/om/Desktop/antigravity/src/main/security/securityAuditFixes.test.ts:59:1  @typescript-eslint/no-floating-promises  Promises must be awaited, end with a call to .catch, or end with a call to .then with a rejection handler.
- /home/om/Desktop/antigravity/src/main/security/securityAuditFixes.test.ts:94:1  @typescript-eslint/no-floating-promises  Promises must be awaited, end with a call to .catch, or end with a call to .then with a rejection handler.
- /home/om/Desktop/antigravity/src/main/security/securityAuditFixes.test.ts:115:1  @typescript-eslint/no-floating-promises  Promises must be awaited, end with a call to .catch, or end with a call to .then with a rejection handler.

---

### How this was measured
- `npx tsc --noEmit -p tsconfig.json`
- `npx vitest run` (project `pretest` native-ABI hook bypassed for the clean-worktree comparisons; identical flags otherwise)
- `npx eslint src/` (JSON output)
- Clean comparisons used `git worktree` checkouts of `271e17c` and `ecbc26d` sharing the same `node_modules`, so local uncommitted changes could not skew results.
- Nothing was modified or auto-fixed in the repo to produce this report. No `--fix`, no `-u`, no test skipping.
