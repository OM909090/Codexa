# System-map shells — State & data (SM-10 … SM-16)

## SM-10 memory

- purpose: Short/long-term memory — working memory, episodes, profile, recipes.
- owner: `src/main/memory/` (MemoryService, WorkingMemoryService,
  EpisodeService, LongTermProfileService, RecipeService),
  `db/repositories/` (WorkingMemory, Episode, Profile, Recipe).
- inputs: turns, task outcomes, user signals.
- outputs: recall scopes, digests (framed untrusted: `memory-digest`).
- deps: embeddings (SM-12), knowledge (SM-11).
- state: owned — per-scope stores; isolation per `parseSessionWorkspace`.
- events: `episode:recorded` (internal → KG enrichment).
- IPC: episodes hook (`useEpisodes.ts`).
- DB: working-memory/episode/profile/recipe repos + migrations.
- filesystem: none (DB-backed).
- external: none.
- failure: recall crossover, digest injection, unbounded growth.
- recovery: scope isolation (preserved), bounded rings.
- tests: `memory-book.test.ts`, `session-isolation.test.ts`,
  `spine-isolation.test.ts`, `owner-workspace-boundary.test.ts`.
- UI: episode/activity surfaces.
- security: scope isolation holds (preservation 3.5); digests untrusted.
- perf: MISSING → F-09 (retention/pruning budgets).
- findings: F-04 — no first-class ownership table / isolation gate tokens.
- evidence: preservation 3.3 (remember→recall round-trip oracle).

## SM-11 knowledge-graph

- purpose: Curated knowledge — extraction, fusion, rank, evidence, fabric RAG.
- owner: `src/main/knowledge/` (KnowledgeService, Gateway, Extractor,
  UserSignals, evidence, fuse, rank, slots) + `fabric/` (KnowledgeFabric,
  Bridge, Ingestor, LightRagBackend, QdrantBackend, sparse),
  `tools/builtin/KnowledgeTools.ts`, `KnowledgeFabricTools.ts`.
- inputs: episodes, docs, web, tool outputs (all untrusted).
- outputs: ranked answers with evidence citations, health strip.
- deps: embeddings (SM-12), Qdrant (optional backend).
- state: owned — graph nodes/edges, slots, evidence rows.
- events: `knowledge:changed`.
- IPC: knowledge handlers; `useKnowledge.ts`, `useKnowledgeHealth.ts`.
- DB: KnowledgeRepository; evidence migration
  (`knowledge-evidence-migration.test.ts`).
- filesystem: none directly.
- external: Qdrant endpoint (optional), web/docs ingestion.
- failure: contradiction, low confidence, privacy crossover, backend down.
- recovery: contradiction surfacing, confidence gating, privacy isolation,
  LightRag fallback.
- tests: `knowledge-*.test.ts` (confidence, contradiction, evidence,
  fabric-bridge, fabric-ingestor, fabric-retrieve, fusion, gateway,
  health-strip, privacy-isolation, rag, rank, tools),
  `knowledge-fabric-qdrant.live.test.ts` (live-gated).
- UI: KnowledgeView, KnowledgeHealthStrip.
- security: privacy isolation (`knowledge-privacy-isolation.test.ts`);
  retrieved knowledge framed (`frameUntrusted('knowledge')`).
- perf: rank/fuse budgets undocumented → F-09 (shared).
- findings: F-04 (shared ownership/isolation gates).
- evidence: `src/main/knowledge/` tree (15 modules).

## SM-12 embeddings

- purpose: Local vector embeddings + similarity math for memory/KG.
- owner: `src/main/memory/embedding/` (embedWithin, localEmbedder,
  vectorMath), `memory/EmbeddingService.ts`,
  `db/repositories/EmbeddingRepository.ts`.
- inputs: text chunks.
- outputs: vectors, similarity scores.
- deps: local embedder scheduler, vector store.
- state: owned — embedding rows/cache.
- events: none direct (via knowledge/memory refresh).
- IPC: none direct.
- DB: EmbeddingRepository.
- filesystem: model cache dirs.
- external: none (local-first).
- failure: model load failure, dim mismatch, scheduler stall.
- recovery: scheduler retry, fallback to sparse (`fabric/sparse.ts`).
- tests: `local-embedder-scheduler.test.ts`.
- UI: none.
- security: no PII special-casing documented → F-10 (deferred to 3.4).
- perf: MISSING → F-09 (embed latency/batch budgets).
- evidence: `src/main/memory/embedding/` (3 modules).

## SM-13 workspace

- purpose: Workspace roots, scoping, per-user isolation (esp. whatsapp).
- owner: `src/main/workspace/WorkspaceService.ts`,
  `agent/tools/workspaceRoots.ts`, `backend/workspaceScope.ts`,
  `shared/types.ts` (isHardIsolatedWorkspace, isOwnerWorkspace,
  autonomyFor, parseSessionWorkspace).
- inputs: workspace id, conversation id (JID scoping).
- outputs: rooted paths, autonomy verdicts.
- deps: ConfigService (project root), PathValidator.
- state: owned — active workspace (`workspace:active-changed`).
- events: `workspace:active-changed`.
- IPC: workspace-scoped handlers (`ipc-workspace-scope.test.ts`).
- DB: none directly.
- filesystem: `.codexa/workspaces/{assistant,code,telegram,whatsapp}`.
- external: none.
- failure: scope escape, cross-workspace leak.
- recovery: fail-closed predicates (unknown → isolated/deny).
- tests: `workspace-roots.test.ts`, `agent-workspace-dirs.test.ts`,
  `marketplace-workspace-scoping.test.ts`,
  `owner-workspace-boundary.test.ts`, `workspace-view-persistence.test.ts`.
- UI: WorkspaceFilesPane, WorkspaceUsage, CodeWorkspace.
- security: whatsapp hard-isolated + per-user subdirs; `sanitizeSegment`
  (traversal strip, cap 80) — healthy legs (preservation 3.5).
- perf: MISSING → F-09 (workspace size/index budgets).
- findings: F-04 — no `crossWorkspaceIsolation` gate token (predicates
  exist and hold; first-class gate language missing).
- evidence: preservation 3.5 (predicates + jail oracles).

## SM-14 sessions

- purpose: Conversations↔sessions binding, history, journal, restore.
- owner: `src/main/chat/SessionService.ts`, `SessionJournal.ts`,
  `provider/conversation.ts`, `db/repositories/SessionRepository.ts`,
  `MessageRepository.ts`, `chat/ChatService.ts`.
- inputs: user turns, conversation keys.
- outputs: session ids, history payloads, restore snapshots.
- deps: DatabaseService, memory (live window), todos.
- state: owned — sessions/messages/journal; active-session binding.
- events: `session:created/childCreated/history/deleted`.
- IPC: session/history handlers; prompt history (`usePromptHistory.ts`).
- DB: sessions/messages (+ conversation_sessions FK).
- filesystem: none directly.
- external: none.
- failure: FK break on delete, divergence, restore loss, compaction wipe.
- recovery: `session:deleted` cache-drop, divergence detection, restore
  paths, subagent non-destructive `childCreated` (never wipes live window).
- tests: `session-*.test.ts` (restore, isolation, divergence, created,
  event-attribution), `conversation-session.test.ts`,
  `session-divergence.test.ts`, `prompt-history.test.ts`,
  `restore-thinking.test.ts`, `subagent-sessions.test.ts`,
  `compact-new-session.test.ts`.
- UI: Sidebar sessions, MessageList, restore timeline.
- security: FK-safe delete; per-session scoping.
- perf: history paging undocumented → F-09 (shared).
- findings: none structural; isolation/divergence deferred to 3.4.
- evidence: preservation 3.3 (round-trip oracle: Config/memory/file).

## SM-15 persistence

- purpose: Durable storage — SQLite, config, paths, migrations, ownership.
- owner: `src/main/core/DatabaseService.ts`, `ConfigService.ts`,
  `core/paths.ts`, `db/repositories/` (17: AgentComm, Artifact, ContextState,
  Embedding, Episode, Knowledge, LiveTask, Marketplace, McpRegistry, Message,
  Profile, Recipe, Session, Swarm, Usage, WhatsApp, WorkingMemory),
  `db/rowGuard.ts`, `db/sqlChunk.ts`, `core/migrations/`,
  `backend/databaseOwnership.ts`.
- inputs: domain writes/reads, settings patches.
- outputs: rows, settings DTOs (redacted), migration receipts.
- deps: sqlite, user-data dir.
- state: owned — all tables; config file `settings.json`.
- events: none direct (repos called synchronously from services).
- IPC: settings/diagnostics handlers; `useSettings.ts`.
- DB: this IS the DB layer.
- filesystem: user-data + `.codexa/workspaces/…`.
- external: none.
- failure: corruption, migration failure, concurrent write, secret leak.
- recovery: migrations, row guards, redacted DTOs (`***` marker round-trip
  safe), config recovery (`config-recovery.test.ts`), secret encryption
  (`config-secret-encryption.test.ts`).
- tests: `database-ownership.test.ts`, `message-repository.test.ts`,
  `context-state-repository.test.ts`, `artifact-history.test.ts`,
  `scheduler-data-safety.test.ts`, `settings-*.test.ts` (clamps,
  diagnostics, preservation, secret-presence), `config-*.test.ts`.
- UI: Settings view, diagnostics.
- security: SECRET_PATHS pinned (provider.apiKey, telegram.botToken,
  voice.cloud.token); redaction holds (preservation 3.5).
- perf: MISSING → F-09 (DB size/vacuum/backup budgets; soak in 3.5).
- findings: none structural; leak accounting deferred to 3.5.
- evidence: preservation 3.3 (ConfigService save→get→reload oracle).

## SM-16 artifacts

- purpose: Agent-produced files — store, stream, history, viewer.
- owner: `src/main/backend/artifactStore.ts`, `agent/artifactStream.ts`,
  `db/repositories/ArtifactRepository.ts`,
  `tools/builtin/ArtifactTools.ts`,
  `renderer/.../ArtifactsBar.tsx`, `views/ArtifactPane.tsx`,
  `hooks/useArtifacts.ts`, `useRenderArtifacts.ts`, `useFileTabs.ts`,
  `useFileView.ts`.
- inputs: tool outputs, rendered docs (pdf/docx/html/md/image).
- outputs: stored artifacts, open-file signals.
- deps: FileViewer/DocumentService (SM-20/23 adjacent), workspace roots.
- state: owned — artifact rows + scopes.
- events: `artifact:changed`, `file:open`.
- IPC: artifact/file handlers.
- DB: ArtifactRepository (`artifact-history.test.ts`).
- filesystem: workspace artifact dirs.
- external: none.
- failure: scope collision, stale view, viewer exploit (html).
- recovery: scoped refresh off `artifact:changed` (not heuristics).
- tests: `artifact-history.test.ts`, `render-dock.test.ts`.
- UI: ArtifactsBar, ArtifactPane, RenderDock, FileViewerPane.
- security: sandboxed rendering expected; MISSING → F-10 (viewer sandbox
  cross-check deferred to 3.3/3.4).
- perf: MISSING → F-09 (artifact size/retention budgets).
- evidence: `src/main/backend/artifactStore.ts`.
