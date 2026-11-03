# Task 3.6 new blocker candidates (P6-xx) — report-only, for 3.8 ranking

Policy: candidates only. No P0–P4 ranking here (3.8 owns ranking); no repairs
(3.9 owns policy-gated fixes). Each links to matrix row + evidence + impact.
Severity hints are advisory words (ship-stopper / major / moderate / minor /
hygiene), not ranks. All sources TREE unless marked HEAD. Matrix row = row 28
(android-connections, BROKEN) unless noted.

| ID | Title | Matrix row(s) | Evidence | Impact if unaddressed | Class hint |
|----|-------|---------------|----------|----------------------|------------|
| P6-01 | Malformed direction defaults to INCOMING (ring-ward): `CallDirection.fromWire(...) ?: AGENT_TO_USER` | Row 28 (CB-05) | `CallRepository.kt` applyEvent direction line (TREE); gateway always sends direction so the fallback fires only on corrupt frames | A corrupt frame renders Answer/Decline + navigates to the ring screen for a call the owner placed; failure direction should be safe-cancel/outgoing, not ring | moderate (latent; source never omits) |
| P6-02 | Context version has NO field on either end; transcript KIND dropped at stream ingestion (S-06) | Row 28 (CB-05) | `01` U-04/S-06; grep: no `contextVersion`/`context_version` in gateway projection, Android parse, or `RecentCall` (TREE); no `call.transcript` emit site in gateway (TREE) | Versioned per-session context scoping (the task's R-04) is unenforceable — coarse workspace isolation only; if transcript streaming is ever enabled, `decision` conflates with `verbatim` and the approval model loses its one honest register over the wire | major (headline gap: doc-asserted, code-absent) |
| P6-03 | Observed-state fallbacks invent `agentSpeaking`/`reconnecting` when keys absent (M-08/M-09); phone-side `Requesting` carries no callId/direction (R-02 asymmetry) | Row 28 (CB-05), Row 27 (CB-02, banner leg) | `CallRepository.kt` `?: (status == ACTIVE/CONNECTING)` fallbacks (TREE); `CallUiState.kt` `Requesting data object` vs desktop `toCallUiState` Requesting-with-fields (TREE both) | Older/foreign gateways trigger floor/reconnect claims the server never made — the exact invention class the contract forbids; Requesting asymmetry is display-honest today but breaks field-parity verification | moderate (no live lie in-tree; contract hole for mixed builds) |
| P6-04 | Incoming-call ACTIVE/CONNECTING has no nav route; reconnect watch covers ACTIVE only; answered-incoming waits on ring route for the tap handler | Row 28 (CB-05) | `AppNavigation.kt` outgoing-to-active effect + reconnect-watch `== ACTIVE` + incoming-screen pop guard (TREE) | Answered incoming calls show no live screen until the user taps through; CONNECTING (incl. `reconnecting=true`) incoming calls show whatever route is current; socket-reconnect during CONNECTING never re-ensures audio | moderate (UX + recovery coverage) |
| P6-05 | Snapshot-and-resume phone-unenforced (`seq` never parsed, `ack`/`resume` never sent); `call.incoming` advances no state (ring screen waits on broadcast); `seq:0` constants on ring/cancel; `agentLabel`=purpose-summary conflation; endReason shown as raw status in history | Row 28 (CB-05) | `GatewayClient.sendResume/ack` zero call sites; `applyEvent` early-return without `status`; `GatewayDelivery` `seq:0` literals; `HomeScreen` status-string row (all TREE) | Stream-gap recovery depends on user-visible re-fetch that nothing triggers (compounds R-03); cancel-after-resume ordering unverifiable; display provenances misleading (label/end displays) | minor (hygiene bundle; transport still correct) |
| P6-06 | Audio-wire parity comment-coupled only (opcodes/frame sizes unpinned by any test); Android omits play-frame cadence constant | Row 28 (CB-05) | `call-contract-parity.test.ts` covers statuses/reasons only (TREE test); `CallAudioProtocol.kt` vs `CallAudioBridge.ts` numeric match verified by eye in `00` T2 (TREE) | A one-byte/one-constant drift breaks audio both directions with no red test — same drift class the parity test was built to kill for statuses | minor (test-hardening, safe) |
| P6-07 | `connectedDeviceIds()` returns socket-map keys (open OR dead); delivery `ring` fans out to ALL connected sockets when the target is gone; `HomeScreen` "Gateway connected" reads WS `connected`, not liveness | Row 28 (CB-05), Row 25 (CB-04) | `CallGatewayServer.connectedDeviceIds/sendToDevice` + `GatewayDelivery.ring` fallback + `HomeScreen` banner (TREE) | Dead-but-unreaped sockets count as "connected devices" for delivery fan-out (pre-sweep window); broadcast fallback can ring phones other than the call's device; banner truthfulness rests on the 15s/10s sweep bound, not on fresh proof | minor (bounded by the corrected sweep; P3-04 class on the banner) |
| P6-08 | FCM token stored but never used (no sender); background delivery unproven by construction (emulator cannot prove it; no physical-device gate recorded) | Row 28 (CB-05) | `POST /v1/devices/register` persists token, zero send sites (TREE); `defaults.ts` "FCM stays as a future P1" (TREE); `ANDROID_COMPANION_IMPL.md` §6 honest limitations (HEAD-tracked) | A killed/backgrounded app receives NOTHING — `call.incoming` only traverses live sockets; missed-call history is the only backstop; release notes must carry the best-effort caveat or the ring promise is false | major (capability gap, honestly documented in-tree; needs release-gate) |
| P6-09 | Tracked `docs/ANDROID_COMPANION_IMPL.md` doubly drifted vs the tree: UNDERCLAIMS built state (§0 says no gateway/orchestrator/app) + OVERCLAIMS transport (§1 WebRTC/FCM vs bridge/socket) | Row 30 (CB-09), Row 28 | Doc HEAD-tracked §§0–3 vs tree (TREE); extends D-10 (was "currency unverified", now verified-drifted) | Readers plan/test against the wrong system (WebRTC media, FCM wakeups, missing gateway) — the exact drift class D-01/D-02; doc correction is 3.9-safe (report-only here) | moderate (doc-only; extends CB-09) |

## Carry-forwards (explicit, nothing silently dropped)

- P3-01 (baseline-shift process record): EXTENDED by this task's P2 — exploration
  now 6/1 alone, preservation 27/27 alone, combined-run transform fault recorded
  (duplicate `HEARTBEAT_FRESH_MS` export in TREE `channelHealth.ts`, pre-existing,
  untouched). 3.10 must re-baseline against the ADOPTED tree + run suites in the
  documented (isolated) form.
- P3-02 (unwired truthfulness contract): CONFIRMED UNCHANGED — desktop
  `toCallUiState`/`callUiStateRequiresRefetch` still zero consumers; Unknown→
  re-fetch still unwired both ends (R-03/T6); desktop live banner still omits
  direction (X-17). P6-03/P6-04/P6-05 extend it; none close it.
- P3-03/P3-04 (voice/liveness): gateway SOCKET liveness HOLDS (corrected sweep,
  FI-28/FI-29 carry); voice ENGINE `connected`-without-liveness gap untouched by
  this task (different layer — `LiveVoiceEngine`, not the gateway socket).
- P4-01..P4-06, P5-01..P5-06: unaffected — cross-referenced, not re-rowed.
  Soak L-08 fault slices (`Unknown` frame, replay overflow, revoked-while-down)
  remain the live-execution venue for T4/T6/T7 (this task proves statically).
- F-12, P4-02/P4-03, D-04: D-04 is now SUPERSEDED-IN-TREE — the projection the
  drift cited as omitting `agentSpeaking`/`reconnecting`+Unknown NOW CARRIES all
  three (TREE `publicCall` lines ~1005-1028 + KDoc). The committed-baseline D-04
  stands until the owner adopts the tree; the TREE-correct statement is M-06/
  M-08/M-09/M-11 above. Same supersession pattern as P3-02/F-01 (type present,
  unwired).
- Row 29 (DEAD `drive-incoming.tmp.ts`): still DEAD, still untouched (repair
  policy). Row 30 (INCONSISTENT drift bundle): extended by P6-09.
