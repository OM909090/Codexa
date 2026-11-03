# Task 3.6 — Transport & topology: desktop gateway ↔ codexa-android (read-only)

Scope: design §5.1 (transports & topology with direction, auth, reconnect per
channel). All sources TREE (untracked) unless marked HEAD. Synthetic ids only.

## T0. Topology (as built in the tree)

```
Android app ──HTTPS+WS──> Voice Gateway (CallGatewayServer, :8787)
     │                          │  (same process as desktop, v1)
     │                          ├──registry/claim──> Agent Runtime (CallOrchestrator
     │                          │                    + CallAgentTurn voice turn)
     └────── audio bridge (binary frames over the SAME gateway WS) ──┘
```

The brief's hard rule holds structurally: the agent runtime never owns a phone
socket — `CallOrchestrator` takes a `CallDelivery` port; `GatewayDelivery` pushes
`call.incoming` over live sockets; audio flows over the existing gateway socket
via the binary-frame protocol (claim binds mic+speaker). There is NO WebRTC and
NO FCM in the tree (both are documented futures: `defaults.ts` "FCM stays as a
future P1", `CallAudioBridge.ts` "no WebRTC handshake to await"). The tracked
`docs/ANDROID_COMPANION_IMPL.md` §1 still draws a WebRTC-media leg — drift P6-09.

Gateway process shapes (TREE scripts): `scripts/live-gateway.ts` composes the
same classes minus Electron (phone pairs, call runs end-to-end); script
`verify-call-e2e.ts` drives pair → stream → place → answer → end exactly like
the Android app (in-process classes, synthetic `e2e-fake-fcm-token` — NOT a real
credential). Neither script was executed by this task (read-only; proofs in `02`
are static trace-throughs).

## T1. Per-channel table (HTTP + WS `/v1/stream`, JSON ≤256KiB, FCM hints only)

Direction key: P→G phone→gateway, G→P gateway→phone, BOTH both.

| # | Channel | Direction | Auth | Reconnect / recovery (evidence) |
|---|---------|-----------|------|----------------------------------|
| G-01 | `POST /v1/devices/pair` (code→credential) | P→G | 60s single-use code; token-hash persisted atomic (temp+rename, 0600) + repo row (`CallGatewayServer.ts` redeemPairing/persistDevices, TREE) | Replay returns `pairing_code_invalid_or_used`; revoked-while-down stays revoked (DB authority on load); gateway URL change on phone CLEARS credential (`GatewayClient.configure`, TREE) |
| G-02 | `WS /v1/stream` + heartbeat | BOTH | Device credential in query string (WS handshake cannot set headers; LAN-only exposure noted in code, TREE) | Ping 15s / pong-timeout 10s sweep terminates dead sockets (`sweepSockets`, corrected per comment — the old lastSeen rule killed healthy sockets ~15s after pairing; TREE); `resume` replays from ack cursor; cursor-expired → full `snapshot`; `connectedDeviceIds` = socket-map keys (open OR dead — see P6-07) |
| G-03 | call state broadcast (`call.state_changed`, seq-numbered; `call.incoming` via delivery port) | G→P | Device credential (socket); `deviceMaySee` workspace predicate per frame + replay filter (TREE) | Same-tick mirror of orchestrator transitions; replay buffer 512 + cursor advances ONLY on explicit device `ack` (`broadcast`, TREE); ended calls release socket+session+claim (`onCallStateChange`, TREE) |
| G-04 | mic audio frames (binary, op 0x01) | P→G | Audio claim (`deviceMaySpeak`: active\|connecting only; `CallAudioBridge.claim` first-answer-wins; TREE) | No session → dropped LOUDLY (`onMicAudio` warn, never buffered into wrong turn); non-owner/oversize refused (`acceptMic`); queue overflow → `audio_backpressure` FAILURE that ends the call, never a silent drop (TREE) |
| G-05 | agent audio pump (paced 20ms frames, op 0x02) | G→P | Claim socket (`claimantSocket`; TREE) | Burst-free paced pump (`pumpAudio` @ PLAY_FRAME_MS) so barge-in lands; `call.playback_stop` on interrupt; undeliverable frame → `endVoice` + `onMediaLost` (TREE) |
| G-06 | `call.phase` floor signals + `call.playback_stop` | G→P | Claimed-audio device only (`sendToClaimant`; TREE) | Speaking-enter resets per-turn accounting; any other phase ends the turn; `closed` ends voice; already-sent frames explicitly revoked via playback_stop (TREE) |
| G-07a | `GET /v1/me/workspaces` (owner workspace list) | P→G | Device credential; single-user build: every paired device sees owner workspaces, check centralized in `deviceMaySee` predicate (TREE) | List only; per-device grants = change to predicate, not every endpoint (comment-pinned; TREE) |
| G-07b | `GET /v1/me/sessions` (newest-first, subagent runs excluded by store) | P→G | Device credential (TREE) | Calling INTO a sessionId continues it, else fresh session (older clients unaffected; TREE) |
| G-07c | `GET /v1/workspaces/:ws/agents` (diallable agents) | P→G | Device credential; `agentId` is a RESOURCE IDENTIFIER resolved server-side against the directory — cross-workspace names denied (`defaults.ts` resolve; TREE) | Availability gate: stopped/failed/unreachable agents get honest denial, never a ring to nobody (orchestrator §5b; TREE) |
| G-07d | `GET /v1/calls`, `GET /v1/calls/:id` (DB-authoritative state) | P→G | Device credential + `deviceMaySee` (TREE) | Unknown ids AND other-workspace calls are BOTH 404 — endpoint cannot probe existence (comment-pinned; TREE) |
| G-07e | `POST /v1/calls` (place; `direction=user_to_agent` forced) | P→G | Device credential; orchestrator re-checks workspace/agent/device/policy server-side (TREE) | Idempotent via client idempotency key = correlation id: retry returns ORIGINAL call, never a second ring — INCLUDING finished calls (dedupe-before-policy; TREE) |
| G-07f | `POST /v1/calls/:id/{answer,decline,end,resume,decision}` | P→G | Device credential + `deviceMaySee` (TREE) | Every mutation idempotent: retried `answer` cannot revive a declined call (orchestrator returns existing record in terminal state; TREE). `decision` stored as `decision` transcript row — the ONLY register read back as instruction (TREE). `resume` is a READ (returns current record; TREE) |
| G-07g | `DELETE /v1/devices/:id` (revoke) | P→G | Self always; others require owner flag (TREE) | Revocation closes live sockets AT ONCE + ends carried calls via `onMediaLost` ("The phone disconnected"); phone stops receiving state immediately (TREE) |
| G-07h | `POST /v1/devices/register` (FCM token refresh) | P→G | Device credential (TREE) | Identity kept, only delivery credential rotates; missing token → 400 (TREE). NOTE: no FCM sender exists — token is STORED, never used (P6-08) |
| G-07i | context / system-instruction push | G→P | Device credential; scoped per workspace/session version (mapping doc §4; TREE) | Mid-call update arrives as FRESH SNAPSHOT on same callId/correlationId — phone re-renders, never patches invented deltas (TREE doc claim; wire form UNVERIFIED — see U-04) |
| G-08 | transcript persist (gateway→orchestrator) | internal | Internal call (`recordCallTranscript`; TREE) | Failure swallowed-LOUD (logged, never takes the call down; TREE). Refusal rules: unknown call refused; empty decision refused; retention-off refuses (TREE) |

Desktop IPC leg (HEAD-tracked, stable): renderer `call:pairing-code/gateway-info/
list/devices/end/state` → `CallGatewayServer/CallOrchestrator/CallRepository`
(verified in `mapping/04-ipc-graph.md` I-16); push `onCallState` live transitions;
desktop-only mint (pairing code never reachable over network — enforced by
construction: `createPairingCode` has no HTTP route; TREE server + HEAD IPC
contract agree).

## T2. Audio-wire mirror (parity contract, TREE both sides)

| Desktop `CallAudioBridge.ts` | Android `CallAudioProtocol.kt` | Rule |
|---|---|---|
| `FrameOp.Mic = 0x01` | `OP_MIC = 0x01` | Match (TREE) |
| `FrameOp.Speak = 0x02` | `OP_SPEAK = 0x02` | Match (TREE) |
| `MIC_FRAME_BYTES = 640` (16kHz×20ms×2) | `MIC_FRAME_BYTES = 640` | Match; gateway drops non-exact mic lengths (TREE) |
| `PLAY_FRAME_MS = 20`, `PLAY_FRAME_BYTES = 960` (24kHz) | PLAY rate 24kHz noted; frame-bytes constant absent on Android | ASYMMETRY (P6-06): Android enforces `MAX_FRAME_BYTES` on receipt but does not restate the 960-byte play-frame cadence |
| `MAX_FRAME_BYTES = 64KiB` | `MAX_FRAME_BYTES = 64KiB` | Match (TREE) |
| `stripWav` + `splitInto` (WAV→PCM reframe) | No WAV handling on Android | One-sided by design (TTS engines emit WAV server-side; wire is raw PCM). No finding — direction is G→P only |
| `MAX_QUEUED_FRAMES = 600` (~12s) | No queue-depth constant on Android | One-sided by design (gateway-side bound). No finding |

Parity-guard gap: `call-contract-parity.test.ts` pins CallStatus + CallEndReason
vocabularies (TREE test, green per preservation suite) but does NOT pin the
audio opcodes/frame sizes — the two `MAX_FRAME_BYTES`/`0x01`/`0x02` mirrors are
comment-coupled only ("MIRROR … numbers must match exactly"). Filed as P6-06.

## T3. Phone-side stream handling (TREE `CallRepository.kt` + `GatewayClient.kt`)

- `startStream`: `connectStream` → false sets `_connected=false` visibly (TREE).
- Reconnect path: on `onState(true)` re-claims audio immediately
  (`client.claimAudio(audioCallId)`) — claim lives on the dead socket otherwise
  (TREE). WS-level reconnect watch in `AppNavigation` re-ensures audio only for
  ACTIVE (CONNECTING not covered — see P6-04).
- `claimAudio("")`/no-socket returns false; `startAudio` aborts when claim fails
  (no transmit into a void; TREE).
- Binary frames route to `audio.onBinaryFrame` ONLY via the 3-arg `connectStream`
  overload; the 2-arg overload drops audio silently by construction (documented in
  code — single call site uses the 3-arg form; TREE). Fragile but holding; P6-05.
- `sendResume`/`ack` exist on the client but NO call site invokes them in the
  tree (grep: only definitions) — snapshot-and-resume is gateway-ready,
  phone-never-driven. Filed as P6-05.

## T4. What is deliberately NOT on the wire (TREE, verified)

`detail` (internal failure text) never projected; `push_token` never leaves main
except over the authenticated mobile API and is never logged (token itself never
stored — only SHA-256 hash in `devices.json`; TREE). `taskId` projected but
documented not-mapped (see U-01). `priority` projected as advisory only.
