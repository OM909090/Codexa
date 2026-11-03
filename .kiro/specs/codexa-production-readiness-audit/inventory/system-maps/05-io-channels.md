# System-map shells — I/O channels (SM-17 … SM-24)

## SM-17 browser

- purpose: In-app browser OS — frames, ports, humanized automation.
- owner: `src/main/browser/BrowserOsEngine.ts`, `browserOsPorts.ts`,
  `humanize.ts`, `tools/builtin/BrowserEngineTools.ts`,
  `renderer/views/BrowserView.tsx`, `AgentBrowserPane.tsx`.
- inputs: navigation/tool commands, frame pulls.
- outputs: frames (`browser:frame`), automation results.
- deps: browser engine, MCP routing (`browser-mcp-routing.test.ts`).
- state: owned — engine session; observed — page frames.
- events: `browser:frame`.
- IPC: browser handlers; AgentBrowserPane binding.
- DB: none. filesystem: none (profile dirs if any → MISSING → F-10,
  deferred to 3.4).
- external: arbitrary web (UNTRUSTED — `frameUntrusted('web-page')`).
- failure: nav failure, frame stall, automation detection.
- recovery: ports abstraction, humanize pacing, truthful error UX.
- tests: `browser-mcp-routing.test.ts`, `swarm-browser-tools.test.ts`,
  `computer-use-integration.test.ts` (adjacent).
- UI: BrowserView, AgentBrowserPane.
- security: web content never executed as instructions (3.3 review);
  `safe-href.test.ts` adjacent.
- perf: MISSING → F-09 (frame rate/memory budgets).
- evidence: `src/main/browser/` (3 modules).

## SM-18 computer-use

- purpose: OS-level computer-use actions behind policy.
- owner: `src/main/system/ComputerUseEngine.ts`,
  `tools/builtin/ComputerUseTools.ts`.
- inputs: scoped UI-automation intents.
- outputs: action results + observations.
- deps: OS accessibility/screen APIs.
- state: owned — engine session.
- events: via agent stream rows.
- IPC: tool handlers.
- DB/filesystem: via allowed actions only.
- external: none (local OS).
- failure: action mis-target, permission denial.
- recovery: policy deny + truthful report.
- tests: `computer-use-integration.test.ts`.
- UI: surfaces that request computer-use (MISSING → F-10 exact wiring
  deferred to 3.4).
- security: policy gating; destructive excluded by repair policy spirit.
- perf: MISSING → F-09.
- evidence: `src/main/system/ComputerUseEngine.ts`.

## SM-19 voice

- purpose: Voice in/out — live engine, STT, TTS plugins, dictation, wake-word.
- owner: `src/main/voice/` (LiveVoiceEngine, DictationService,
  WakeWordEngine, runtime/{VoiceRuntime, Cache, ClipStore, EmotionAnalyzer,
  SentenceSplitter, text, previewText, types}, stt/SpeechToText,
  plugins/{ChatterboxCloud, Kitten, Kokoro, Piper, PluginRegistry,
  PythonWorker, pythonRuntime, scriptRouting, workerPrelude},
  audioPayload, echoGuard, synthToFile, transcriptGuards, ttsFallback,
  VoiceBenchmark) + `calls/CallVoiceSession.ts`, `CallAudioBridge.ts` +
  `renderer/main/audio/` (pcm, pcmCollector.worklet, pcmRecorder,
  pushToTalk, captureError) + `hooks/useDictation.ts`,
  `useContinuousListen.ts`, `useVoicePlayback.ts`.
- inputs: mic PCM, STT results, TTS text.
- outputs: transcripts, TTS audio (`voice:audio` + gapMs), notices.
- deps: STT/TTS plugins, audio worklets.
- state: owned — runtime clips/cache, engine phase; observed — call media.
- events: `voice:state/audio/transcript/flush/notice`, `live:narration`.
- IPC: voice/island handlers; IslandController (`island/`).
- DB: none direct. filesystem: clip cache (`ClipStore`).
- external: cloud TTS/STT endpoints (Chatterbox cloud token redacted).
- failure: plugin down (Kitten→WebSpeech fallback), echo, capture error,
  transcript attack.
- recovery: ttsFallback chain, echoGuard, captureError UX, transcriptGuards,
  flush on barge-in.
- tests: `voice-*.test.ts` (benchmark incl. e2e, context-trim, regression,
  search-relevance), `live-*.test.ts` (conversation, liveness, runtime,
  voice-engine), `stt-*.test.ts`, `tts-fallback.test.ts`,
  `bilingual-voice.test.ts`, `dictation.test.ts`, `island-tts-reply.test.ts`,
  `call-audio.test.ts`, `call-voice-*.test.ts`.
- UI: island, push-to-talk, dictation, VoiceBenchmarkPanel, notices/toasts.
- security: transcripts untrusted; cloud token in SECRET_PATHS.
- perf: benchmarks exist (`VoiceBenchmark.ts`); long-run media-flow proof
  deferred to 3.3/3.5 (F-03 shared).
- findings: F-03 — media-flow/supervision evidence required before HEALTHY.
- evidence: `src/main/voice/` (~25 modules); `live-liveness.test.ts`.

## SM-20 video

- purpose: Generated video/docs rendering — Remotion engine + render dock.
- owner: `src/main/remotion/` (RemotionEngine, RemotionRuntime),
  `tools/builtin/RemotionTools.ts`, `RenderDocumentTools.ts`,
  `renderer/views/RenderDock.tsx`, `documents/` (DocumentService, FileViewer,
  WhiteboardDrawBuffer/Watcher, docxBuild, imageEmbed, markdown, pdfRender).
- inputs: render specs, doc build requests.
- outputs: video files, PDFs/DOCX, viewer payloads (`file:open`).
- deps: Remotion runtime, workspace fs.
- state: owned — render jobs.
- events: `artifact:changed`, `file:open`, whiteboard events.
- IPC: render/doc handlers; `useRenderArtifacts.ts`.
- DB: ArtifactRepository (outputs).
- filesystem: workspace render/doc outputs.
- external: none (local render).
- failure: render crash, missing deps (`dep:check-result`), viewer failure.
- recovery: dep checks, truthful render status.
- tests: `render-dock.test.ts`, `document-service.test.ts`,
  `document-tools.test.ts`, `image-marker.test.ts`, `whiteboard-control.test.ts`.
- UI: RenderDock, ArtifactPane, FileViewerPane, WhiteboardCanvas/Pane.
- security: viewer sandbox cross-check → F-10 (deferred).
- perf: MISSING → F-09 (render time/resource budgets).
- evidence: `src/main/remotion/`; `src/main/documents/` (8 modules).

## SM-21 whatsapp

- purpose: WhatsApp bridge — relay, inbound, media, outbox, gates.
- owner: `src/main/services/WhatsAppBridge.ts`, `services/whatsapp/`
  (waContext, waRuntime, waStore, waTranscripts), `services/messaging/`
  (chatCommands, lifecycle, stepStream, waMentions), `whatsappGates.ts`,
  `allowlist.ts`, `contactMessages.ts`, `phoneCountry.ts`, `waJid.ts`,
  `signalLogFilter.ts`, `db/repositories/WhatsAppRepository.ts`,
  `renderer/views/WhatsAppView.tsx`, `hooks/useWhatsApp.ts`.
- inputs: inbound messages/media, relay tasks from agents.
- outputs: outbound sends, relay receipts, transcripts.
- deps: WA client lib, per-user workspace jail.
- state: owned — wa store/outbox; observed — `whatsapp:state`.
- events: `whatsapp:state/contacts/message/relay-sent`,
  `channel:health` (connected→connected / connecting→retrying / qr→degraded /
  disconnected+logged_out→disconnected — preserved mapping).
- IPC: whatsapp handlers; WhatsAppView binding.
- DB: WhatsAppRepository.
- filesystem: per-user subdirs (`perUserSubdir` whatsapp-only).
- external: WhatsApp network (untrusted inbound → framed).
- failure: QR expiry, disconnect, logout, media up/down failure, gate deny.
- recovery: gates (`whatsapp-gates.test.ts`), outbox (`whatsapp-outbox`),
  thinking indicators, reconnect truthful reporting (3.3).
- tests: `whatsapp-*.test.ts` (gates, outbox, thinking), `wa-*.test.ts`
  (jid, mentions), `messaging-*.test.ts` (lifecycle, media, recipient,
  reply-shape, tools-scope), `telegram-*` adjacent for symmetry,
  `send-file.test.ts`, `file-transfer.test.ts`.
- UI: WhatsAppView, relay cards.
- security: hard-isolated workspace; whatsapp never Full-Access (pinned);
  contact messages untrusted (`contact-message` source).
- perf: MISSING → F-09 (relay latency/outbox depth budgets).
- findings: F-03 — liveness proof required (heartbeat/reconnect/media-flow).
- evidence: preservation 3.4 (health mapping) + 3.5 (jail oracle).

## SM-22 telegram

- purpose: Telegram bridge — relay symmetry with WhatsApp.
- owner: `src/main/services/TelegramBridge.ts`,
  `renderer/views/TelegramView.tsx`.
- inputs: inbound chat messages, relay tasks.
- outputs: outbound sends, relay receipts.
- deps: Telegram bot API (token redacted via SECRET_PATHS).
- state: owned — bridge session; observed — channel health.
- events: `telegram:relay-sent`, `telegram:inbound`, `channel:health`.
- IPC: telegram handlers; TelegramView binding.
- DB: none dedicated (MISSING → F-10 if relay state unpersisted;
  deferred to 3.4).
- filesystem: telegram workspace root (shared, owner surface).
- external: Telegram API (untrusted inbound → framed).
- failure: token invalid, chat resolution failure, degradation.
- recovery: degradation reporting (`telegram-degradation.test.ts`),
  context scoping (`telegram-context-scoping.test.ts`), bridge fix
  (`fix-telegram-bridge.test.ts`), receive verification, media up/down.
- tests: `telegram-*.test.ts` (context-scoping, degradation, inbound-download,
  outbound-upload, receive-verification), `fix-telegram-bridge.test.ts`.
- UI: TelegramView.
- security: botToken redacted; inbound framed.
- perf: MISSING → F-09.
- findings: F-03 (liveness proof).
- evidence: `src/main/services/TelegramBridge.ts`.

## SM-23 filesystem

- purpose: Jail-first file read/list/write/edit for agents + FileService.
- owner: `src/main/agent/tools/builtin/FileTools.ts`,
  `src/main/services/FileService.ts`, `security/PathValidator.ts`,
  `agent/tools/workspaceRoots.ts`.
- inputs: path / paths (+ranges), content / oldText+newText, workspace.
- outputs: content, listings, `Wrote N bytes`, `Edited …` receipts.
- deps: PathValidator roots, workspace dirs.
- state: observed — disk truth (read-back oracle).
- events: `artifact:changed` / `whiteboard:changed` (downstream).
- IPC: file handlers; WorkspaceFilesPane, FileViewerPane.
- DB: none. filesystem: this IS the fs surface (jail-enforced).
- external: file-content ingested as UNTRUSTED (`file-content` source).
- failure: escape, symlink-out, protected/sensitive, multi-match edit.
- recovery: fail-closed validation; edit rejects empty/multi-match/missing
  (guides to write_file); write rejects missing content (no truncate).
- tests: `path-validator.test.ts`, `workspace-roots.test.ts`,
  `agent-workspace-dirs.test.ts`, `shell-jail.test.ts` (adjacent).
- UI: WorkspaceFilesPane, CodeWorkspace, FileViewerPane.
- security: jail holds (preservation 3.5 oracle); sensitive patterns denied;
  listing/content split (`.env` listable, not readable).
- perf: batch caps pinned (20 files, waves of 6, 5MiB).
- findings: F-06 — batch read healthy; batched edit missing (3.7).
- evidence: preservation 3.2/3.5 (FileTools + jail oracles).

## SM-24 terminal

- purpose: Scoped shell execution + terminal panes.
- owner: `src/main/services/TerminalService.ts`,
  `tools/builtin/ShellTools.ts`, `security/commandSandbox.ts`,
  `renderer/.../TerminalPane.tsx`.
- inputs: shell commands (sandboxed), terminal I/O.
- outputs: command output (framed `command-output`), exit codes.
- deps: OS shell, sandbox policy.
- state: owned — terminal sessions (`terminal:data`).
- events: `terminal:data`.
- IPC: terminal handlers.
- DB: none. filesystem: sandboxed cwd/roots.
- external: none (local exec; output untrusted).
- failure: sandbox deny, timeout, destructive attempt.
- recovery: idempotent recovery (preservation 3.8); error contract.
- tests: `shell-jail.test.ts`.
- UI: TerminalPane.
- security: sandbox + jail; MISSING → F-10 (destructive-command taxonomy
  cross-check deferred to 3.4).
- perf: MISSING → F-09 (command timeout budgets).
- evidence: `src/main/services/TerminalService.ts`.
