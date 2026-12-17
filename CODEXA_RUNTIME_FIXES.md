# Codexa Runtime Fixes — 2026-12-15

This source update connects the existing team, provider, context, compaction, and memory systems. It does not replace the Orchestrator runtime.

## Implemented

- Added team-default and per-member model selection for `spawn_subagents` and collaborative teams.
- Added lead-agent tools `list_subagent_models` and `set_subagent_model`.
- Added owner UI model selection in the subagent drill-in and an optional delegated-model setting.
- Added persisted model/reasoning policy to team member state and a scoped IPC operation for owner model changes.
- Applied model changes at the next generation boundary; active provider requests are not mutated in flight.
- Passed the effective model and reasoning effort into provider calls, model warming, context-window/output-reserve calculations, vision gating, tool-token estimates, and compaction summarization.
- Reset context-ledger calibration when the effective model changes and expose model identity in context state.
- Injected the relevant Memory Book index into subagent context; kept canonical shared-book writes with the orchestrator to avoid parallel duplicate/conflicting writes.
- Strengthened full and compact agent memory instructions for session-start recall, working notes, durable-memory audit, deduplication, and subagent memory handoff.
- Expanded LLM compaction summaries into operational handovers covering current requirements, task/team state, repository findings, files, verification evidence, coordination, memory handoff, and next actions.
- Added focused tests for model inheritance/override/switching and model-change calibration reset.

## Model resolution

For a team member, the effective selection is resolved in this order:

1. Explicit per-member model.
2. Explicit team default model.
3. Configured delegated-model preference (when non-empty).
4. Parent orchestrator's effective model captured at team launch.

An empty delegated-model preference inherits the parent. Model IDs are validated against the active provider's chat-model catalog when that catalog is available. Cross-provider routing is not part of this change: the selected model must be available through the currently configured provider.

A live change is stored immediately and takes effect at the next model-call boundary. An already submitted provider request cannot be switched mid-flight.

## Validation status

- Parsed all 20 modified TypeScript/TSX files with the installed TypeScript parser: zero syntax errors.
- Full `npm run typecheck` and Vitest suite were not completed because project dependencies are absent from this extracted source tree (`@types/node` and `vite/client` are missing). Install dependencies with `npm ci`, then run `npm run typecheck` and `npm test` in the target development environment.
