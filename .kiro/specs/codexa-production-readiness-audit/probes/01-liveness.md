# Task 3.3 probe B — CONNECTED-vs-HEALTHY liveness per integration (X-06)

Bug_Condition clause: `connectedReported AND NOT livenessProven` (heartbeat +
reconnect + media-flow + supervision). Expected: `livenessProvenBeforeHealthy`.
X-06: CONNECTED reported without heartbeat/reconnect/media-flow/supervision =
INVALID (sticky CONNECTED). No code changed. Secrets redacted (no tokens logged;
evidence is field names + semantics only).

Interface: `ChannelHealth` (`src/shared/types.ts:1073-1096`, tracked file) carries
optional additive `liveness?: ChannelLiveness` (`lastHeartbeatAt`, `lastMediaAt`,
`reconnects`, `supervised`). Contract comment is normative: "`connected` WITHOUT
liveness is a claim, not a fact … `connected` + fresh heartbeat = HEALTHY;
`connected` + stale or absent heartbeat = SUSPECT (show degraded, not green)."
Consumers treat absence as "unproven". Whether the interface + emit payloads are
tracked or untracked per hunk is out of scope for this probe (see `04-provenance.md`
for the call-stack provenance note); the semantics below are as observed.

## B1. Per-integration liveness matrix

| Integration | CONNECTED/handle surface | Heartbeat | Reconnect | Media-flow | Supervision | Verdict |
|-------------|--------------------------|-----------|-----------|------------|-------------|---------|
| Gateway WS (`/v1/stream`) | `connectedDeviceIds()`, `{type:'connected'}` frame, `sendToDevice` bool | ping 15s / pong-timeout 10s sweep; unanswered-ping terminates; `pingedAt`/`alive`/`lastSeen` per socket (`CallGatewayServer.ts` sweep + `onSocket` pong handler) | socket `close` → claim/audio teardown + `onMediaLost` exactly once; resume via replay buffer + `ack` cursor; revoked → sockets dropped at once | mic frames gated by `deviceMaySpeak` (active/connecting only); no-session frames dropped LOUDLY; paced audio pump + `playback_stop` on barge-in | sweep is the supervisor; `socket_unresponsive` logged warn | PROVEN (transport) — the one healthy leg. Call-state truthfulness gaps (P3-02) are separate from socket liveness |
| WhatsApp bridge | `WhatsAppStatus` → `whatsAppStatusToHealth`; `channel:health` + `whatsapp:state` | `lastTransportAt` stamped on EVERY runtime event before dispatch (`onRuntimeEvent`) | `connecting` transitions counted (`reconnectCount`, all paths); `scheduleReconnect` backoff + `flushOutbound` (per AUDIT_REPORT S3) | `lastInboundAt` on inbound `message` (full socket→dispatch traversal) | `supervised: false` STATED PLAINLY — "no dedicated monitor loop … the runtime's own events are the supervision … `connected` without events reads as unproven, not healthy" | PROVEN-WITH-CAVEAT — evidence attached; supervision honestly reported absent. Consumer must treat event-silent `connected` as SUSPECT |
| Telegram bridge | `channel:health` via de-duped `setHealth` (only real changes reach renderer) | `lastProbeAt` on reachable poll probe (60s health tick) | `pollRecovery` attempts (escalating + jittered conflict recovery; reset on success) | `lastInboundAt` on inbound (`:1608`) | `supervised: healthTimer !== null` (the 60s tick); send/task/API failures flip to `degraded` with recovery flip-back | PROVEN — fullest evidence of the three channels. Degradation reporting is truthful by construction (TU-specific fix noted in CHANGES) |
| Voice engine | `emitVoiceHealth('connected'/'disconnected'/'degraded', detail)` on lifecycle/island/STT-failure paths | NONE attached — emits carry status + detail only | NONE attached | NONE attached (audio flowing never stamped) | NONE attached | UNPROVEN — X-06 fires: `connected` is a lifecycle claim (engine started / island mode) with no transport heartbeat, no media stamp, no supervisor flag. A started-but-deaf engine reports `connected`. → P3-03 |
| Provider/model gateway | `listModels()`, `getActiveModel()`, per-model cooldown + global semaphore + `ProviderHostBreaker` | NONE (no heartbeat; `ensurePricing` race is freshness, not liveness) | cooldown per model + breaker admission (degradation containment, not reconnect proof) | NONE (usage tokens meter spend, not flow) | NONE as a monitor loop | UNPROVEN as HEALTH — correctly so: the provider surface does NOT claim a steady-state `connected` (model picker shows loading/error/empty states honestly). No sticky-CONNECTED badge found. Verdict: NO BUG (no `connectedReported`), gap is absence of a health signal, not a false one |
| MCP servers | `McpServerInfo.status: connected/connecting/error/disconnected`; `health()` digest; quarantine breaker (3 consecutive failures → `quarantined` + disconnect + persisted) | probe (`inspect` ≠ `connect`) is the heartbeat analogue; `auditInstalled` re-checks | reconnect with backoff between failures; breaker stays open afterwards | tool-call success/failure is the media analogue (failure counting drives quarantine) | quarantine veto + `initEnabled` re-application (defense in depth) | PROVEN (management plane) — wedged-server-stays-`connected` class addressed by escalation `ok → degraded → quarantined`. Long-lived supervision budgets (F-09) still pending → 3.5 |
| Video (Remotion) | `mcpConnected: server?.status === 'connected'`; status-gated start | inherits MCP probe | inherits MCP breaker | render job progress (not channel media) | NONE dedicated | DERIVED — no independent video-channel health claim; verdict follows MCP |
| Desktop UI badges | `ConnectionChip` (Telegram), WA health chip, sidebar dots, `ActivityPanel` channels | renders `detail` + status; Telegram chip defaults missing health to `retrying` (never assumes connected) | `retrying` spins; WA shows Reconnecting/Degraded/Offline with detail | n/a | n/a | WIRED but LIVENESS-BLIND — no surface reads `liveness.lastHeartbeatAt`/`lastMediaAt` to downgrade stale `connected` to SUSPECT. The interface's normative SUSPECT rule is unenforced in UI. → P3-04 |

## B2. Sticky-CONNECTED sweep (is any dead link reported healthy?)

- Gateway sockets: FIXED by design (unanswered-ping terminate; close-teardown once).
  No sticky-socket path found.
- Telegram: de-duped transitions + failure-driven `degraded` + conflict recovery.
  The historic "permanent green while every message fails" class is addressed by
  `setHealth` on send/task/API failures. No sticky path found (repro still wanted
  for the S2 degradation trigger, per AUDIT_REPORT — 3.5 soak input, not a 3.3 flag).
- WhatsApp: `disconnected`/`process_exit` while active → `connecting` (retrying,
  not connected); silent DB errors (`persistContact`/`persistMessage`, `messages()→[]`)
  are DATA-loss paths (3.4/3.5 scope), not health lies. No sticky-`connected` emit
  found; `supervised:false` keeps the claim honest.
- Voice: **sticky-risk OPEN** — no liveness payload means a wedged engine keeps its
  last `connected` in the registry indefinitely. Flagged P3-03 (report-only; the
  fix is an emit-site payload addition, owned by 3.9 only if policy allows).
- Providers/MCP/video: no steady-state `connected` badge exists to go sticky.
  `McpServerInfo.status` is management-plane state with quarantine escalation.

## B3. Degraded-truthfulness check

Telegram `degraded` on failures with detail (e.g. "polling conflict"); WhatsApp
`retrying`/`degraded` via `whatsAppStatusToHealth` (connecting→retrying, qr→degraded,
preservation-pinned); voice `degraded` with 'speech-to-text unavailable' detail on
STT failure; gateway `socket_unresponsive` warn + terminate. **Degraded is reported
truthfully everywhere a degraded state is known.** The gap is detection (voice has
no liveness to detect with; UI has no staleness rule), not honesty.
