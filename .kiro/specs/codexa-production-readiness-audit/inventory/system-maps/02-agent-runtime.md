# System-map shells — Agent runtime (SM-04 … SM-06)

## SM-04 agent-orchestration

- purpose: Runs the agent loop — turn lifecycle, tool routing, retries, stops.
- owner: `src/main/agent/Orchestrator.ts`,
  `AgentControlCoordinator.ts`, `loopDetector.ts`, `agentWorkspace.ts`,
  `types.ts`.
- inputs: user input, session, assembled context, approvals, tool results.
- outputs: streamed steps, tool calls, next-step decisions, stop/cancel.
- deps: provider gateway, ToolRegistry, context assembler, memory, session.
- state: owned — turn/loop counters, stop flags; observed — session/context.
- events: `agent:event`, `agent:control`, `tool:approval-request`,
  `tool:approval-resolved`, `tool:failed`, `ask:request`, `ask:resolved`.
- IPC: ChatService/ApprovalService handlers; renderer hooks
  `useAgentStream.ts`, `useAgentControl.ts`, `useApprovals.tsx`.
- DB: SessionRepository, MessageRepository, LiveTaskRepository (via chat).
- filesystem: agent workspace roots (`agentWorkspace.ts`).
- external: model provider stream.
- failure: loop without progress, cancelled turn, stream stall.
- recovery: loop detector, orchestrator stop, cancel seal
  (`chat-cancel-seal.test.ts`).
- tests: `orchestrator-empty-turn.test.ts`, `orchestrator-stop.test.ts`,
  `turn-lifecycle.test.ts`, `turn-payload-audit.test.ts`,
  `loop-detector.test.ts`, `step-stream.test.ts`, `text-coalescing.test.ts`,
  `parallel-tool-args.test.ts`, `anthropic-parallel-tools.test.ts`.
- UI: AgentActivity, ActivityPanel, ControlRoomView, SubAgentSession.
- security: tool authorization (`tool-authorization.test.ts`), approval
  separated from execution (trace requirement for 3.4).
- perf: MISSING → F-09 (turn latency/step budgets undocumented).
- findings: F-02 — no `effectObserved`/`observeBeforeAssert` gate token in
  `Orchestrator.ts`; observe-before-assert gates are 3.4 work. No intent-
  preserved-across-retry gate (`intentPreservedAcrossRetry` absent).
- evidence: `src/main/agent/Orchestrator.ts`; exploration probe 2
  (`production-readiness-exploration.test.ts` probe 2).

## SM-05 tool-execution

- purpose: Executes the 32 builtin tool modules behind approval + jail.
- owner: `src/main/agent/tools/ToolRegistry.ts`, `tools/builtin/` (AgentComm,
  Artifact, Ask, BrowserEngine, Call, ComputerUse, ControlRoom, Document,
  File, Identity, Knowledge, KnowledgeFabric, McpDiscovery, Messaging, Notes,
  Profile, Recall, Recipe, Remotion, RenderDocument, Schedule, Search, Shell,
  Skill, SkillDiscovery, SkillMarketplace, Speech, Swarm, Todo, Transfer,
  WebSearch, Whiteboard), `toolGroups.ts`, `toolInput.ts`, `argShapes.ts`,
  `chat/ApprovalService.ts`, `AskService.ts`.
- inputs: tool name + args + workspace + conversation scoping.
- outputs: tool results, approval requests, failure events.
- deps: PathValidator, workspaceRoots, per-domain services.
- state: owned — tool group loading (`tool-group-unload`,
  `tool-lazy-loading`); observed — approval resolutions.
- events: `tool:approval-request/resolved`, `tool:failed`, `ask:request`.
- IPC: tool/ask handlers; `useApprovals.tsx`, `useAgentStream.ts`.
- DB: varies per tool (artifacts, recipes, marketplace, MCP registry…).
- filesystem: FileTools/ShellTools via jail (`workspaceRoots.ts`).
- external: web search, MCP servers, messaging relays.
- failure: arg-shape violation, jail denial, timeout, tool throw.
- recovery: typed errors, approval-resolve on cancel, failure toast via
  `tool:failed` (never mistaken for success).
- tests: `tool-arg-shapes.test.ts`, `tool-input-attribution.test.ts`,
  `tool-destructiveness.test.ts`, `tool-failure.test.ts`,
  `tool-routing.test.ts`, `tool-protocol-integrity.test.ts`,
  `tool-authorization.test.ts`, `tool-catalog-disclosure.test.ts`,
  `tool-pair-repair.test.ts`, `tool-group-unload.test.ts`,
  `tool-lazy-loading.test.ts`.
- UI: Composer, MessageList tool rows, AskModal; MISSING → F-06
  (no `ToolCard`/`ToolCallCard` component; read/edit/write cards are 3.7).
- security: destructive flags, workspace routing (whatsapp read-only),
  timeouts, `McpCommandValidator.ts`, shell jail.
- perf: read timeouts pinned (read 30s, list 15s); batch `paths` cap 20,
  waves of 6, 5MiB budget (preservation 3.2).
- findings: F-06 — batched-edit primitive absent (`edit_file` single-file
  only); `read_file paths` batch read is the healthy leg (preserved).
- evidence: `src/main/agent/tools/builtin/FileTools.ts`
  (`read_file`/`list_dir`/`write_file`/`edit_file`); probe 6 + preservation 3.2.

## SM-06 context-system-instructions

- purpose: Assembles the model context — system prompt layers, budgets,
  compaction, handoff — with untrusted-data framing.
- owner: `src/main/agent/context/` (ContextAssembler, systemPrompt,
  contextLedger, compactionSummarizer, handoff, triviality, volatileBudget),
  `shared/contextFill.ts`, `shared/untrusted.ts`.
- inputs: session history, memory digests, knowledge retrieval, settings.
- outputs: bounded prompt + ledger + compaction reports.
- deps: TokenService, model-context detection, memory/knowledge.
- state: owned — context ledger, budgets, handoff checkpoints.
- events: compaction report/trigger; `live:narration` (task reports).
- IPC: context window gauges (`useContextWindow.ts`, ContextGauge/Meter).
- DB: ContextStateRepository (`context-state-repository.test.ts`).
- filesystem: none directly.
- external: none (internal assembly) — but INGESTS untrusted sources.
- failure: budget overrun, context loss on compaction, dropped carryover.
- recovery: compaction checkpoints, handoff guarantees, loss visibility UI.
- tests: `context-ledger.test.ts`, `context-budget-and-handoff.test.ts`,
  `context-carryover-guarantees.test.ts`,
  `context-carryover-optimizations.test.ts`, `context-drop-repro.test.ts`,
  `context-gauge-ledger.test.ts`, `context-loss-visibility.test.ts`,
  `context-meter-fill.test.ts`, `context-token-verification.test.ts`,
  `context-watermark.test.ts`, `context-accounting.test.ts`,
  `context-strategy-full-history.test.ts`, `model-context-detection.test.ts`,
  `system-prompt-*.test.ts` (budget/compose/grounding/layers),
  `compaction-*.test.ts`, `compact-new-session.test.ts`,
  `session-compaction-at-90.test.ts`, `volatile-budget.test.ts`,
  `triviality.test.ts`, `adaptive-context-window.test.ts`.
- UI: ContextGauge, ContextMeter, CompactionCheckpoint, CompactionReport.
- security: `frameUntrusted` fence (per-process nonce) at every ingestion
  point — healthy leg (trust-boundary review continues in 3.3).
- perf: token budgets + adaptive window; MISSING → F-09 (long-run ledger
  growth accounting deferred to 3.5).
- findings: F-04 (shared) — cross-workspace intent/ownership gates missing;
  context scoping per workspace/session verified in 3.4/3.6.
- evidence: `src/main/agent/context/`; `src/shared/untrusted.ts` (97 lines).
