# Task 3.2 — Dependency graph (module → module, read-only)

Method: static import- fan-in/fan-out reads. `→` = imports/depends-on.
Blast radius = who breaks if this module breaks. Leaves depended-on by all =
widest radius. No code changed.

## 1. Composition root fan-out

```
backend/createBackend.ts (composition root, ~1850 lines)
 ├→ core/DatabaseService.ts → db/repositories/* (17 repos)
 ├→ core/ConfigService.ts → core/paths.ts
 ├→ core/EventBus.ts ────────────→ ALL services (bus in/out)
 ├→ core/RendererFanout.ts → shared/events.ts + shared/ipc.ts
 ├→ core/channelHealth.ts → shared/types.ts (ChannelHealth)
 ├→ agent/Orchestrator.ts → provider/* + agent/tools/* + agent/context/* + memory/* + chat/*
 ├→ agent/tools/* (32 builtin) → workspaceRoots.ts + security/PathValidator.ts + domain services
 ├→ chat/* (SessionService, ChatService, ApprovalService, AskService)
 ├→ calls/* (CallOrchestrator, CallGatewayServer, CallRepository, CallAgentTurn, CallVoiceSession, CallAudioBridge)
 ├→ provider/* (ProviderService, gateway, anthropic, openai, stream, cooldown, breaker, semaphore)
 ├→ memory/* + knowledge/* + fabric/* + marketplace/* + swarm/*
 ├→ services/* (WhatsAppBridge, TelegramBridge, TerminalService, FileService, UpdateService)
 ├→ voice/* + remotion/* + documents/* + browser/* + system/* + transfer/* + schedule/* + search/*
 └→ security/* (14 guards) ──────→ ALL trust crossings (leaf, depended-on by all)
```

## 2. Spine leaves (widest blast radius — breakage affects everything)

| Leaf | Imported by | Blast radius |
|------|-------------|--------------|
| `shared/types.ts` | every domain (WorkspaceId, predicates, ChannelHealth, ActivitySnapshot, errors) | TOTAL — predicate change alters auth/isolation everywhere |
| `shared/ipc.ts` | preload, backend/ipc.ts, all renderer hooks | TOTAL — channel rename breaks bridge both directions |
| `shared/events.ts` | EventBus users, RendererFanout, all subscribers | TOTAL — event rename orphans publishers/subscribers silently (string-keyed) |
| `shared/callModel.ts` | calls/*, gateway, Android contract test | HIGH (calls) — transition-table change alters lifecycle truth |
| `shared/logger.ts` + `shared/untrusted.ts` | every service (logEvent, frameUntrusted) | HIGH — redaction/fence change leaks or blinds |
| `main/core/EventBus.ts` | every service | TOTAL — throw-isolation removal cascades failures |
| `main/core/DatabaseService.ts` | 17 repos + all stateful services | TOTAL — corruption/migration failure loses all durable state |
| `main/provider/gateway.ts` | Orchestrator, swarm runners, call turns | HIGH — bypass = unguarded model access |
| `main/security/*` (14) | tools, IPC handlers, bridges, fetch paths | TOTAL — fail-open change breaches every boundary |

## 3. Per-feature edges (feature → depends-on)

| Feature (SM) | Key outgoing edges |
|---|---|
| SM-01 electron-main | electron → DatabaseService → all services; windows/* → lockdown |
| SM-02 preload | preload → shared/ipc.ts → electron contextBridge (no other deps — leaf bridge) |
| SM-03 renderer-shell | renderer → preload `window.codexa` → shared/ipc.ts (consumer-only) |
| SM-04 orchestration | Orchestrator → provider gateway + ToolRegistry + ContextAssembler + memory + session |
| SM-05 tools | ToolRegistry → PathValidator + workspaceRoots + per-domain services; ApprovalService → bus |
| SM-06 context | ContextAssembler → TokenService + memory/knowledge digests; ledger → ContextStateRepository |
| SM-07 provider | ProviderService → gateway → SafeFetch + settings; usage → UsageRepository |
| SM-08 mcp | McpService → subprocess transport + marketplace + McpCommandValidator + McpRegistryRepository |
| SM-09 swarm | SwarmService → git + repo scan + toolPolicy + provider; SwarmTools → Orchestrator |
| SM-10 memory | MemoryService → embeddings (SM-12) + knowledge (SM-11); repos → DatabaseService |
| SM-11 knowledge | KnowledgeService/Gateway → embeddings + Qdrant (optional) + KnowledgeRepository |
| SM-12 embeddings | localEmbedder → model cache dirs; EmbeddingRepository → DB |
| SM-13 workspace | WorkspaceService → ConfigService + PathValidator; predicates ← shared/types.ts |
| SM-14 sessions | SessionService → DatabaseService + memory + todos; ChatService → sessions + memory |
| SM-15 persistence | 17 repos → DatabaseService → sqlite; ConfigService → settings.json |
| SM-16 artifacts | artifactStore → DB + workspace fs; ArtifactTools → store; views → IPC |
| SM-17 browser | BrowserOsEngine → external MCP (127.0.0.1:9200) → frame events → renderer |
| SM-18 computer-use | ComputerUseEngine → OS APIs via external MCP; tools → engine |
| SM-19 voice | LiveVoiceEngine → STT/TTS plugins + runtime + CallVoiceSession/CallAudioBridge (calls) |
| SM-20 video | RemotionEngine → RemotionRuntime + workspace fs → ArtifactRepository |
| SM-21 whatsapp | WhatsAppBridge → WA client + per-user jail + WhatsAppRepository |
| SM-22 telegram | TelegramBridge → Telegram API (no dedicated repo — F-12 candidate) |
| SM-23 filesystem | FileTools → PathValidator + workspaceRoots → disk truth |
| SM-24 terminal | ShellTools/TerminalService → commandSandbox + OS shell |
| SM-25 ipc/bus | EventBus ↔ RendererFanout ↔ BrowserWindows; channelHealth → bus |
| SM-26 security | leaf guards → no deps (depended-on by all) |
| SM-27 UI | views/hooks → lib/api.ts → preload → IPC handlers → domain services |
| SM-28 android | CallGatewayServer → CallOrchestrator + CallRepository + voice ports; Android app → gateway HTTP/WS + FCM + Room |

## 4. Cycles

- CONFIRMED ABSENT (import-level) in sampled core: EventBus ← services (one direction:
  services import EventBus, never reverse); RendererFanout ← createBackend only;
  shared/* ← all, imports none (pure contracts).
- INTENTIONAL event-level cycles (via bus, not imports — safe by throw-isolation):
  1. SessionService ↔ ChatService (`session:history/created/deleted` → adopt/rebind → emit).
  2. Orchestrator ↔ CallAgentTurn (`agent:event` → turn delta → `agent:event`).
  3. Gateway ↔ Orchestrator (`onStateChange` subscribe → `onMediaLost` callback).
  All three are pub/sub loops with termination (terminal states, dispose/unsub).
  No unbounded-import cycle found. Full-repo cycle scan (all 480 files) deferred to
  3.8 tooling pass — noted, not blocking.

## 5. Unowned edges (no clear owner — findings)

| # | Edge | Status |
|---|------|--------|
| U-01 | `src/main/calls/drive-incoming.tmp.ts` (stray temp file in calls/) | UNOWNED → F-08 (report-only; NOT deleted per repair policy) |
| U-02 | Root `ARCHITECTURE.md` (Hive 100-agent doc, not Codexa) | UNOWNED → D-01/INCONSISTENT matrix row |
| U-03 | Computer-use request surfaces in renderer (policy gating exists main-side; exact UI wiring undocumented) | UNOWNED → F-11 candidate → 3.4 trace |
| U-04 | Telegram relay state (no dedicated repository) | UNOWNED → F-12 candidate → 3.4 check |

No other unowned module→module edges found in sampled graph. Blast-radius rule:
changes to spine leaves (EventBus, DatabaseService, shared/*, security/*,
provider gateway, IPC contract) require re-running preservation suite (3.11).
