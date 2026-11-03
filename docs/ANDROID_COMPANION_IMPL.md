# Codexa Android Companion — implementation specification

**Status:** living document. Every claim below was checked against the repository,
not assumed from the design brief. Where something does not exist yet it is marked
**GAP**; where a brief assumption was wrong, the correction is recorded.

Companion to the original brief (`pasted-text.txt`, 28 sections). The brief asks
for a *repository-grounded* specification "produced by inspecting the existing
repository before changing it" — that is this file.

---

## 0. Grounding: what actually exists

Verified by inspection (`/home/om/Desktop/antigravity`, branch `main` @ `58ffaec`).

| Brief assumes | Reality | Action |
| --- | --- | --- |
| An existing call system to extend | **None.** No `calls` table, no orchestrator, no signalling. | Built from scratch in `src/main/calls/` |
| An Android app to reuse or integrate | **None.** Zero Kotlin/Java/Gradle. | New `codexa-android/` project |
| A realtime gateway | **None.** No WebSocket server, no WebRTC. `webserver/` is an empty dir. | New gateway service |
| Push notification infrastructure | **None.** "Notifications" are in-app toasts only. | New FCM path |
| Mobile pairing / device auth | **None.** | New |

What **does** exist and is reused rather than rebuilt:

- **Voice pipeline** — `src/main/voice/`. STT: local faster-whisper worker +
  cloud Kaggle `/transcribe` behind one dispatcher (`transcribeWithSource`).
  TTS: four engines (kokoro/piper/kitten/chatterbox-cloud) behind a plugin
  registry, with barge-in, echo guard and VAD endpointing already built.
- **Approval system** — `src/main/chat/ApprovalService.ts`, per-workspace autonomy
  (`prompt` / `owner` / `deny`), deny-on-timeout. This is the existing
  authorisation path that voice **must not** bypass (§7, §12).
- **Task + checkpoint store** — `src/main/live/TaskStore.ts`, `live_tasks` +
  append-only `live_task_events`. This is what a call resumes.
- **Persistence** — `src/main/core/DatabaseService.ts`, schema v34, additive DDL
  in one transaction with a self-healing `hasCoreTables()` check. New tables
  follow that convention exactly.
- **Event bus + IPC** — `src/shared/events.ts` (`BusEvents`), `RendererFanout`.
- **TelegramBridge** — 2,226 lines of a working, authorised, phone-reachable
  channel. Proof that "reach the owner's phone with identity checks" is solvable
  in this codebase, and the reference for how a mobile-ish channel authenticates.

---

## 1. Topology decision (brief §17, "where does the agent runtime execute")

The brief recommends **Option C (hybrid)** at the service boundaries, shipping
desktop-only first. Adopted, with the reason spelled out:

FCM can wake a **phone**; it cannot wake a **computer**. If the runtime is on a
laptop that is asleep, a push notification reaches the phone and nothing answers
it — the call rings into a runtime that is not running. That is not a delivery
bug, it is topology. So the protocol is built to C from day one:

```
Android app ──HTTPS+WS──> Voice Gateway ──registry/claim──> Agent Runtime
     │                          │                                │
     └────── WebRTC media (direct, TURN-relayed) ──────────────┘
```

The gateway is a separate, long-lived service. The **agent runtime never holds a
phone socket** — it holds one outbound connection to the gateway and that is all.
This is the brief's hard design rule and it is why `CallOrchestrator` takes a
`CallDelivery` port rather than owning a transport.

---

## 2. What is already built (P2 core, done and tested)

`src/main/calls/` — the authoritative call state machine.

- `src/shared/callModel.ts` — 12 statuses, 11 end reasons, an explicit
  adjacency-list state machine. `assertTransition` throws rather than coercing.
  `reconcileAfterRestart()` never restores `ACTIVE`.
- `src/main/calls/CallRepository.ts` — `calls` / `call_events` /
  `call_transcripts` / `call_devices` (schema v34).
- `src/main/calls/CallOrchestrator.ts` — the only place a status changes.
- `src/main/calls/defaults.ts` — agent directory + a delivery port that fails
  **truthfully** (`device_unreachable`) until push exists.
- `src/main/agent/tools/builtin/CallTools.ts` — `request_human_voice_call`.

**102 tests across 6 files**, run against real SQLite with DDL extracted from
`DatabaseService.ts` so repository and migration cannot drift.

### Two design invariants worth restating because they are easy to undo

1. **`calls` stores BOTH `requested_priority` and `effective_priority`.** An agent
   that declares everything URGENT must not be able to rewrite the record of what
   policy actually permitted.
2. **`call_transcripts.kind` separates `verbatim` / `decision` / `inferred` /
   `summary` / `unresolved`.** Only `decision` rows are ever read back as an
   instruction (`CallRepository.listDecisions`). A model paraphrase must never be
   readable as user approval.

---

## 3. GAP: what the brief adds that does not exist yet

Mapped to the brief's P0–P6 roadmap.

### P1 — Android foundation
`codexa-android/` (Kotlin + Compose). Pairing, workspace/agent directory, Room
cache, settings. **Not started.**

### P2 remainder — Voice Gateway control plane
- HTTPS API (brief §10 endpoints) and the authenticated WebSocket.
- Push dispatcher (FCM send path).
- Monotonic per-call event sequence with snapshot-and-resume (brief §10).
  *Partially anticipated:* `call_events.seq` is already monotonic AUTOINCREMENT.

### P3 — Two-way voice
- WebRTC peer connection on both ends; STUN + TURN.
- `VoiceSessionClient` abstraction so the Android UI is not coupled to one vendor.
- Android audio routing, focus, Bluetooth.

### P4 — Background delivery
- FCM token registration + refresh, idempotent handling of duplicated/delayed
  pushes, incoming-call notification, full-screen presentation **where Android
  permits**, foreground service for an active call.

### P5 — Decision + task continuation
- `voice_decisions` table, `VoiceSessionContext`, checkpoint binding.
- Route consequential actions through the existing `ApprovalService`.

### P6 — Hardening
Not started.

---

## 4. Persistence mapping (brief §11 says "map onto existing tables")

The brief lists logical entities. Mapping to what now exists:

| Brief logical entity | Actual table | State |
| --- | --- | --- |
| `registered_devices` | `call_devices` | **done** (v34) |
| `voice_calls` | `calls` | **done** (v34) |
| `voice_call_events` | `call_events` | **done** (v34) |
| `voice_sessions` | — | **GAP** (P3; media/recovery metadata) |
| `voice_decisions` | — | **GAP** (P5) |
| `voice_transcripts` | `call_transcripts` | **done** (v34) |

Deliberately NOT created: a separate mobile database. Room is a **cache** of
server-authoritative records, per the brief's own rule.

---

## 5. API surface (brief §10)

The orchestrator is transport-agnostic, so the gateway is a thin HTTP/WS shell
over it. Endpoints as specified in the brief; all of them server-validate every id
against the authenticated user. An `agentId` is a resource identifier, **not** an
authorisation credential — that distinction is the whole of §12.

---

## 6. Honest limitations to publish with the release

- **An emulator cannot prove background delivery.** It proves compile, install,
  pairing, UI rendering, incoming-call *message* handling, and FCM token
  registration (via logcat). It does not prove the phone ringing in a pocket:
  emulators get suspended and throttled, and Play Services differs from a real
  device. P4's exit condition explicitly requires physical devices.
- **Desktop-only runtimes cannot be reliably rung while asleep** (§1). This is a
  topology property, not a defect, and the UI must show "runtime unreachable"
  rather than implying availability.
- Nothing here may claim "works on every Android version". A supported API range
  and a tested matrix are a release gate (brief §15).
