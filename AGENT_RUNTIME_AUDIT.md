# Codexa Agent Runtime Audit

## 1. Runtime Architecture & Control Flow

The agent runtime centers on `src/main/agent/Orchestrator.ts` (~4,990 LOC), coordinated with:
- **Tool Registry & Lazy Loading**: `src/main/agent/tools/ToolRegistry.ts` and `src/main/agent/tools/toolGroups.ts` (workspace-scoped visibility + dynamic `load_tools` activation, capped at 64 selectors in the schema enum).
- **Provider Gateway**: `src/main/provider/gateway.ts` + `ProviderService.ts` — enforces per-model cooldowns (`ProviderCooldown.ts`), host circuit breakers (`hostBreaker.ts`), global concurrency semaphore (`semaphore.ts`), image preflight, and JSON Schema wire sanitization.
- **Context Budget & Compaction**: `ContextManager.ts`, `ContextLedger`, and per-step history windowing (`context-accounting.test.ts`, `compaction-hardening.test.ts`, `context-overflow-backstop.test.ts`).
- **Parallel Isolation & Subagents**: `SubagentManager.ts`, `AgentWorkspaceManager.ts` (isolated Git worktrees per task via `GitService`), and `TeamService.ts`.
- **Approval & Safety Gates**: `ApprovalService.ts`, `AskService.ts`, `ToolRegistry` owner-privilege checks, and `EnvScrubber.redactSecretsInText()`.

## 2. Verified Findings & Remediations

### AGT-01 (High): Worktree Merge Feasibility Broken on Git < 2.38 — FIXED
- **Location**: `src/main/services/GitService.ts` (`checkMergeFeasibility`).
- **Impact**: Parallel subagent worktree promotion relies on `checkMergeFeasibility()` before merging an agent branch back to the target branch. On Ubuntu 22.04 LTS / Git 2.34.1, `git merge-tree --write-tree` failed unconditionally with `unknown option`, blocking every agent promotion and failing 10 regression tests across `agent-workspace-isolation`, `agent-workspace-defect-regressions`, `agent-workspace-regressions-round2`, and `integration-pipeline`.
- **Fix**: Implemented `checkMergeFeasibilityLegacy()` using `git merge-base` + classic 3-way `git merge-tree <base> <target> <branch>` (100% read-only; never touches working tree or index) and `parseLegacyMergeTreeConflicts()`.
- **Verification**: All 4 workspace/integration test suites (10 previously failing tests) plus unit tests in `backend-audit-hardening.test.ts` now pass on Git 2.34.1.

### AGT-02 (Medium): Unbounded Local Tool Output Spill Directory Committed to Repo — FIXED
- **Location**: `.codexa-tool-outputs/` (3.7 MB, 38 dumped tool outputs).
- **Impact**: `ToolRegistry` spills oversized tool outputs to disk to protect context windows, but `.codexa-tool-outputs/` was absent from `.gitignore` and accidentally committed to version control.
- **Fix**: Deleted `.codexa-tool-outputs/` from workspace and added `.codexa-tool-outputs/` to `.gitignore`.

### AGT-03 (Low): Stale `load_tools` Schema Assertion — FIXED
- **Location**: `src/__tests__/code-mode-polish-regressions.test.ts:175`.
- **Finding**: `toolGroups.ts:550` properly emits `{ type: 'array', items: { type: 'string', enum: [...] } }`, whereas the regression test read `properties.groups.enum` (undefined). Updated test to assert `properties.groups.items.enum`.

### AGT-04 (Low): Duplicated Error Formatting Across Tool & Runtime Modules — FIXED
- **Locations**: `Orchestrator.ts`, `ToolRegistry.ts`, `FileTools.ts`, `DocumentTools.ts`, `RenderDocumentTools.ts`, `provider/wire.ts`, `artifactStream.ts`.
- **Fix**: Consolidated `errorMessage` and `escapeRegExp` into `src/shared/utils.ts`.

## 3. Reliability, Concurrency & Safety Verification

- **Tool Loop Termination & Cancellation**: Verified via `chat-cancel-seal.test.ts`, `background-commands.test.ts`, `provider-error-classification.test.ts`, and `tool-pair-repair.test.ts` (all passing).
- **Compaction & Context Integrity**: Verified via `compaction-hardening.test.ts`, `context-carryover-guarantees.test.ts`, `context-overflow-backstop.test.ts`, and `cross-workspace-context-isolation-audit.test.ts` (all passing).
- **Workspace Isolation & Boundary Safety**: Verified via `owner-workspace-boundary.test.ts`, `agent-workspace-isolation.test.ts`, `code-workspace-simultaneous-isolation.test.ts`, and `attachment-firewall.test.ts` (all passing).
- **Call Decoupling**: Verified `CallOrchestrator` owns phone call lifecycle independently from agent turn aborts (`call-orchestrator.test.ts`, `call-agent-turn.test.ts`, `call-decision-delivery.test.ts` all passing).

## 4. Architectural Recommendations (Next Wave)

1. **Decompose `Orchestrator.ts` (~4,990 LOC)**: Extract prompt assembly, compaction orchestration, and tool-batch dispatch into cohesive collaborating modules while preserving existing source-inspection test invariants.
2. **Decompose `TeamService.ts` (~5,420 LOC) & `WhatsAppBridge.ts` (~5,730 LOC)**: Split transport/wire handling from scheduling and state transitions to reduce blast radius and review overhead.
