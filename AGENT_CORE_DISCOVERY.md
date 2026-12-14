# Codexa agent discovery

Scope: the checked-in Electron application, not the historical IDE scaffold in `AGENT.md` or the speculative Hive design. `webserver/` contains no application source here. `npm run dev` runs the Vite renderer, **not** the Electron backend.

## Reproducible source graph

Run `node scripts/agent-core-inventory.mjs > inventory.json` at the project root with dev dependencies installed. `imports` is the module adjacency list (including type-only edges and literal dynamic imports); `sites` lists registration, stream, dispatch and event sites; `tools` points at handler, schema, scope, mutation classification and deadline declarations; `prompts` indexes instruction candidates and system message construction sites. The pre-change scan found 542 modules, 124 tool object declarations (including templates), 390 call sites and 146 prompt candidates. These are **not** counts of connected servers, active tools or unique instructions. Runtime-generated names, closures and remote inventories require the live catalog. The graph covers production TS/TSX and Remotion MJS; the vendored WhatsApp Python server and Go bridge are separate processes.

After implementation, the same script reports 543 modules, 392 call sites, 124 tool declarations and 164 prompt candidates. Prompt detection now includes more builder functions; the count change is not a count of new prompts. `--prompt-index` emits the Markdown index in [SYSTEM_PROMPT_INVENTORY.md](SYSTEM_PROMPT_INVENTORY.md).

```mermaid
flowchart TD
  Main["main/index.ts"] --> Root["backend/createBackend.ts / di/Container"]
  Root --> DB["DatabaseService / repositories / SessionJournal"]
  Root --> Config["ConfigService / shared/settings.ts"]
  Root --> Registry["ToolRegistry"]
  Root --> IPC["backend/ipc.ts"]
  Renderer["Composer / CodeWorkspace / App"] --> Preload["preload/index.ts"] --> IPC
  IPC --> Chat["ChatService"]
  Bridges["TelegramBridge / WhatsAppBridge / CallAgentTurn / voice"] --> Chat
  Other["SchedulerService / AgentCommService / restartResumption"] --> Chat
  Chat --> Session["SessionService"] --> DB
  Chat --> Run["Orchestrator.run"]
  Team["TeamService"] --> Run
  Live["TaskSupervisor"] --> Run
  Team --> Session
  Live --> Session
  Run --> Context["ContextAssembler / ContextLedger"]
  Context --> Memory["MemoryService / WorkingMemory / episodes / memory book"]
  Memory --> Knowledge["KnowledgeGateway / scopes / Fabric / embedding providers"]
  Context --> Prompt["context/systemPrompt / volatileBudget"]
  Run --> Provider["ProviderService / ProviderGateway"]
  Provider --> Wire["resolve / profile / conversation / openai or anthropic / stream"]
  Run --> Gate["dispatch policy / team hooks / ApprovalService / ResourceBroker"]
  Gate --> Registry
  Registry --> Local["builtin / LiveTools / TeamTools"]
  Registry --> MCP["McpService / connected client"]
  Local --> Team
  Local --> Live
  Local --> Env["workspaceRoots / PathValidator / commandSandbox / worktrees"]
  Run --> Session
  Run --> Bus["EventBus / agent:event"]
  Bus --> Session
  Bus --> Fanout["RendererFanout / useAgentStream"] --> Renderer
```

## Lifecycle from production call sites

1. `main/index.ts` calls `createBackend`: configuration, event bus, path validation, database (schema 45 at discovery, 46 after the usage change), repository adapters, model service and registry are composed once. Native tools are registered in stages; services with optional backends can be absent. Lifecycle hooks restore active sessions and start detached integrations. Container disposal unwinds registered resources.
2. `CodeWorkspace.tsx` sends `sendTaskToWorkspace('code', finalText, attachments, {mode})` via preload. `IPC.chatSendToWorkspace` validates the workspace and attachments. `ChatService.start` resolves desktop session keys vs named channel conversations, enqueues starts per key, prepares attachments, cancels/quiesces the previous run, adopts or creates a session, binds the conversation, writes the visible user message unless hidden, binds a task and pins the project root in correlation state. A returned task ID means **started**, not completed.
3. Three production callers enter `Orchestrator.run`: chat, `live/TaskSupervisor` and `team/TeamService`. Worker paths create and bind child sessions themselves. A scheduler wake, messaging turn, call, relay or restart is not a separate model loop. `AgentControlCoordinator` handles control signals. Narration, migration, compaction, WhatsApp capture, `provider/complete` and `KnowledgeFabricBridge` also stream model output without running the general tool loop.
4. The run combines live/team gates, workspace and session budget, group state, model warmup, role and Code Mode flags. `measureTurnTools` and `streamTurn` use `offeredToolDefs`. `ContextAssembler.assemble` combines stable and volatile instructions, workspace/environment, selected recall, digest, recent messages and current request; `withTurnPrompt` restores turn-only steering. History is not the same as the prompt displayed in the renderer.
5. `ProviderService.stream` resolves endpoint and model, fits messages, prepares the wire body, admits requests and processes the adapter stream. Tool fragments are collected by call ID, usage charged, substitutions checked, and assistant text/tool uses recorded. Calls pass policy, approval where applicable, leases and registry; independent reads can overlap. Results are returned in call order, redacted and bounded. The loop records a compact projection, measures context, may compact and rebuild, and asks again. The `finally` seal covers early exits, not process death.
6. The terminal path records episode information, context state and a `done` reason. `SessionService.record` handles usage and status; `RendererFanout` projects events. `ChatService` releases task/controller state on settlement. Restart uses transcript, digest and row watermark; explicit revert, reset and migration are distinct operations. An `end_turn` is not independent proof of correctness.

## Additional surfaces

`services/{FileService,FileWatcher,GitService,WorkspaceGitService,GitWatcher,TerminalService}` serve desktop operations; model shell tools also use `BackgroundCommands`. `AgentWorkspaceManager`, `ChangeAttribution`, `IntegrationPipeline`, `ConflictLoopDetector`, `GenerationSnapshotService` and `WorkspaceTreeSnapshotService` cover editing, coordination and review. `documents/`, `media/`, artifact storage, whiteboards, search/extract engines, `FileTransferService`, marketplace skills, `BrowserOsEngine`, `ComputerUseEngine`, `RemotionEngine`, voice plugins, STT, calls, messaging and scheduling have their own service lifetimes. Android pairing scripts exercise the call gateway, not a fifth workspace. `kaggle/` contains standalone speech utilities. None of this inventory establishes that external processes or accounts are available on this host.
