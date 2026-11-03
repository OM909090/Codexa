# Task 3.6 — End-to-end transition proofs (read-only, static trace-throughs)

METHOD (stated honestly): each proof walks the TREE code paths in order —
orchestrator transition legality (`assertTransition` + TRANSITIONS adjacency,
TREE `callModel.ts`), gateway broadcast/persist side-effects (TREE
`CallGatewayServer.ts`), Android `applyEvent` + nav + audio branches (TREE
`CallRepository.kt` / `AppNavigation.kt` / screens), and recovery branches —
quoting pre/post snapshots as the code CONSTRUCTS them. No process was started,
no socket opened, no gateway executed by this task; `scripts/verify-call-e2e.ts`
(TREE) exists to run these live but was NOT run (read-only policy). Where the
code path is ABSENT (rather than verified), the proof says SO and files the
blocker instead of asserting success. Synthetic ids only
(`call_d2…`, `corr_a1…`, `dev_p7…`).

State-machine anchor (TREE `callModel.ts` TRANSITIONS): requested→[queued,
ringing, rejected, cancelled, failed]; ringing→[connecting, rejected, missed,
cancelled, failed]; connecting→[active, failed, cancelled]; active→[on_hold,
ending, failed, cancelled]; on_hold→[active, ending, failed, cancelled];
ending→[ended, failed]; terminals ∅. `assertTransition` throws on any other edge
(anti-resurrection exemplary per soak FI-28 carry).

## T1. request → ring → answer → live → end (agent-to-user, happy path)

1. Agent calls `requestCall({direction:'agent_to_user', workspace:'code',
   agentId:'main:code', ...})` → dedupe (no row for `corr_a1…`) → policy →
   directory `resolve` OK → device picked → row `requested` inserted + event.
2. `dispatch` → `GatewayDelivery.ring` pushes `call.incoming` over live socket;
   re-read row (still `requested`, not abandoned) → transition
   `requested→ringing` legal → `ringing` persisted + `call.state_changed{seq=N,
   status:'ringing', direction:'agent_to_user', agentSpeaking:false,
   reconnecting:false, finished:false}` broadcast + replay-buffered.
3. Phone `applyEvent`: `fromWire('ringing')=RINGING`, direction parses
   `AGENT_TO_USER` → `Live(...,status=RINGING,direction=AGENT_TO_USER,
   agentSpeaking=false,reconnecting=false)`; nav effect (`liveCall.callId/
   status`) fires: RINGING + incoming → `Route.incoming` ring screen
   (Answer/Decline + purpose card). Pre: `Idle`. Post: ring screen. No audio
   (claim only on ACTIVE/CONNECTING).
4. Owner taps Answer → `POST …/answer` → `onAnswered`: `ringing→connecting`
   legal → `delivery.connect` (bridge session, established) → re-read (still
   `connecting`) → `connecting→active` legal → `media_established` +
   broadcast `status:'active'`.
5. Phone: `Live(status=ACTIVE)` → owner-placed? No (incoming) — stays on ring
   route until user navigates; `ACTIVE` does not auto-push incoming calls to the
   active screen (nav covers outgoing-to-active only — ASYMMETRY, P6-04: an
   answered incoming call waits on the ring route for the user to tap Answer's
   pending navigation; the `onAnswer` handler navigates to `Route.active`
   explicitly, so the path completes via the tap handler, not via state nav).
   Audio: `startAudio` → claim verified (`call.deviceId==dev_p7…`,
   status active) → `startVoice` builds per-call session → `claimAudio` on
   (reconnected-safe) socket. `agentSpeaking` follows voice phases via
   `call.phase` frames → floor chip flips.
6. Owner taps End → `POST …/end` → `cancel` → `active→ending→ended` (two-phase,
   legal) → `endVoice` + claim/socket/session released + `completed` emitted
   with decisions-at-completion. Broadcast `status:'ended',finished:true`.
7. Phone: `isTerminal` → `endAudio` + state `Idle` + `pendingKey=null`; nav
   effect pops ACTIVE/INCOMING → HOME. `RecentCall` row merged (terminal,
   endReason, duration). VERDICT: PROVEN (modulo P6-04 nav asymmetry — recovery
   and truthfulness hold; no invention, no resurrection, idempotent retry).

## T2. request → decline (agent-to-user, rejected + idempotent answer-after-decline)

1-2. As T1 to `ringing`.
3. Owner taps Decline → `POST …/decline` → `stopRinging` FIRST (handset silenced
   before state recorded) → `end(owner_rejected)` → broadcast
   `status:'rejected'`. Phone: terminal → Idle + audio released + ring route
   popped. Pre: ring screen. Post: HOME + history row (`REJECTED`).
4. Retried `answer` after decline → `onAnswered`: `canTransition(rejected,
   connecting)` false → returns existing record unchanged (TREE). NO revival.
   VERDICT: PROVEN (anti-resurrection exemplary; matches soak FI-28).

## T3. live → reconnect (media pending, recoverable) vs media loss (ends call)

- (a) `connecting` leg: `Live(status=CONNECTING, reconnecting=true)` ← gateway
  key (M-09). Phone shows `ActiveCallScreen` ONLY for outgoing direction
  (outgoing+CONNECTING→active route); incoming CONNECTING has no route (stays
  wherever it is — P6-04). Banner "Reconnecting" is truthful ONLY for
  `connecting`; media loss elsewhere ENDS the call server-side (`onMediaLost`
  → `failed`), so the flag never implies recovery when the call is over.
  VERDICT: PROVEN at source; render coverage partial (P6-04).
- (b) Media drop mid-`active`: `onAudioFailure`/`onMediaLost` → `closeMedia` +
  `end(media_failed)` → broadcast `failed`. Phone: terminal → Idle + failure
  visible in history (`media_failed` endReason in cache). There is NO silent
  "reconnecting" — recovery is a NEW call. VERDICT: PROVEN.
- (c) Phone socket drop mid-`active`: `close` handler → claim cleared +
  `endVoice` + `onMediaLost('The phone disconnected.')` → `failed`. Reconnect
  resumes the STREAM (replay from ack cursor / snapshot on expiry), NEVER the
  dead media (re-claim binds a FRESH voice session on next claim). VERDICT:
  PROVEN (exactly-once teardown comment-pinned; heartbeat `terminate()` lands
  on the same path).

## T4. finish paths (hangup / cancel / timeout / duration / restart)

- Owner hangup (`active→ending→ended`, `owner_hung_up`), caller cancel
  (pre-answer → `caller_cancelled`), ring timeout (`ringing→missed`,
  `no_answer`, 45s), queue expiry (`queue_expired`), duration limit (15m),
  media failure (`media_failed`) — all via legal edges + `endVoice`/claim
  release + broadcast. VERDICT: PROVEN (transition legality statically
  exhaustive; terminal set ∅-edged).
- Desktop restart mid-call: `reconcile()` forces every in-flight call terminal
  (requested/queued→cancelled, ringing→missed, connecting/active/on_hold→failed,
  ending→ended) with `desktop_restart` detail; phone learns from next snapshot
  (list/get) or the Unknown path — never by silent persistence. VERDICT:
  PROVEN-BY-DESIGN (static; live restart drill belongs to soak L-08 — carry).

## T5. session handoff (call INTO an existing conversation)

Phone picks session `sess_h3…` → `placeCall(workspaceId, agentId='main:code',
taskId=null, purpose=title, sessionId='sess_h3…')` → idempotency key minted ONCE
(`pendingKey`, retried verbatim) → `POST /v1/calls{workspaceId, agentId,
purpose, idempotencyKey, sessionId}` → orchestrator binds `sessionId` on the
row; response `applyEvent` → `Live`. Pre: `Requesting` (CallingPanel "Calling /
<title> / Waiting for the agent to pick up." + Cancel). Post: `Live` (nav
clears `calling` when non-incoming Live arrives). Retry-after-drop returns the
ORIGINAL call (correlation dedupe). Cancel → `calling=null` + `end()` best
effort. VERDICT: PROVEN (request≠success gate in `placeCall` try/catch;
fresh-session default preserves older clients).

## T6. unknown status mid-stream → re-fetch (DESIGNED path, UNWIRED — see R-03)

Gateway build B writes status `'teleporting'` (future) → `publicCall` projects
verbatim + `rawStatus:'teleporting'` → broadcast → phone `applyEvent`:
`fromWire→null` → `Unknown(call_d2…,'teleporting')` (return before any render
branch — conversation does NOT vanish into Idle). DESIGNED next: `refresh()`
→ `GET /v1/calls/:id` → `applyEvent` → `Live` or `Idle`. ACTUAL next in tree:
NOTHING observes `Unknown` (no nav branch, no `refresh()` call site) — the
snapshot sits in `repository.state` while the current route stays visible
(stale). VERDICT: DERIVATION PROVEN, RECOVERY UNWIRED (P6-05 carry of P3-02;
the proof's value is delimiting exactly what is and isn't built).

## T7. workspace sync conflict (device sees only its own)

Call in workspace `'vault2…'` (not in WORKSPACE_IDS): `GET /v1/calls/:id`,
`GET /v1/calls` (filtered), stream frames (filtered), replay frames (filtered)
ALL 404/drop — no partial visibility. `POST /v1/calls` with invented workspace
→ `unknown_workspace` 400; cross-workspace agent id → `unknown_agent`/
`workspace_mismatch` denial + warn log. VERDICT: PROVEN (single-predicate
design; anti-probe 404-not-403 holds).

## T8. workspace sync list + agent delegation (user-to-agent outgoing)

`GET /v1/me/workspaces` → id array → picker; `agents` hardcoded
`main:ws` (only legal value; server re-resolves); availability gate refuses
stopped/failed/unreachable with honest message (never a ring to nobody);
`POST /v1/calls` forces `direction=user_to_agent`; phone shows CallingPanel
(Cancel), NEVER the ring screen (nav guard + incoming-screen pop guard).
VERDICT: PROVEN (outgoing path is the best-wired leg in the tree).

## T9. context update mid-call (FRESH SNAPSHOT claim — wire form ABSENT)

Mapping doc §4 asserts: mid-call context update arrives as a fresh snapshot on
the same callId/correlationId; phone re-renders, never patches deltas; scoped
per workspace/session version; cross-workspace application rejected. TRACE:
there is NO context field in `publicCall`, NO parse branch in `applyEvent`, NO
version column anywhere, NO `call.context_changed` frame type, NO test driving
one. The ONLY mid-call snapshot traffic the code emits is `call.state_changed`
(status/direction/floor flags). VERDICT: UNPROVEN — DOC-ASSERTED, CODE-ABSENT
(U-04 / P6-02). The workspace predicate provides coarse isolation for CALLS;
versioned CONTEXT scoping has no register. This is the task's headline gap.

## T10. transcript + decision delivery (registers)

Verbatim lines: gateway `recordCallTranscript` (retention-gated, unknown-call
refused, failure never takes call down) → `call_transcripts` table. Decisions:
`POST …/decision` → `decision` row (empty refused, retention-gated) → delivered
to the originating task at completion (`emitCompleted` reads decisions HERE, at
teardown — post-teardown confirmations stay in history only). Stream-side:
gateway NEVER emits `call.transcript` frames today (no emit site); phone parses
for them but will never receive one from this gateway — and if fed, drops KIND
(P6-02/S-06). VERDICT: PROVEN server-side (register separation exemplary);
stream leg LATENT (parse exists, emit absent, kind dropped).
