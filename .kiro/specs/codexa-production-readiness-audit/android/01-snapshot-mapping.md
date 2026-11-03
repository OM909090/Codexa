# Task 3.6 — Authoritative snapshot mapping table (read-only)

Method: field-by-field comparison of desktop projection
(`CallGatewayServer.publicCall`, TREE) + domain (`callModel.ts`, TREE) against
Android parse (`CallRepository.applyEvent`, TREE) + snapshot (`CallUiState.kt`,
TREE) + cache (`RecentCall`, TREE) + mapping doc (`SNAPSHOT_MAPPING.md` §1, TREE).
Every `publicCall` key is listed. Unmapped = finding (U-xx). Rules R-01..R-04
enforce the normative contract. Synthetic values only.

## M1. Call snapshot — `publicCall()` → Android (authoritative)

| # | Desktop `publicCall` key (TREE) | Android field (TREE) | Mapping verdict + rule |
|---|---|---|---|
| M-01 | `callId` | `Live.callId` (required; events without one dropped in `applyEvent`) | HOLDS. Round-trips into `RecentCall.callId` PK |
| M-02 | `correlationId` | `Live.correlationId` (regex-extracted, `orEmpty` fallback) | HOLDS with NOTE: fallback to `""` on malformed frame loses the thread key silently (no warn). Minor; P6-05 |
| M-03 | `workspaceId` (= `call.workspace`) | `Live.workspaceId` (regex, `orEmpty` fallback) | HOLDS with NOTE: same silent-`orEmpty` fallback; cross-workspace APPLICATION rejection lives server-side (`deviceMaySee` 404s) not on-device (P6-02) |
| M-04 | `agentId` (null when unbound) | `Live.agentId` (`([^\"]*)`, `orEmpty`) | HOLDS (empty-string convention matches mapping doc §1) |
| M-05 | `purpose.summary` | `Live.purpose` + `Live.agentLabel` (BOTH extracted from the same `"summary"` regex) | HOLDS with NOTE: `agentLabel` is the purpose summary, NOT the agent identity — display-name provenance conflated. `agentId` is carried separately so no auth confusion; display-only. P6-05 hygiene |
| M-06 | `status` | `CallStatus.fromWire` → `Live.status` or `Unknown` | HOLDS (parity test pins the 12-status vocabulary; `fromWire` null-safe both sides) |
| M-07 | `direction` (ALWAYS sent) | `CallDirection.fromWire(...) ?: AGENT_TO_USER` | HOLDS with CAVEAT: gateway never omits (R-01 satisfied at source), but the Android fallback DEFAULTS a malformed frame to `AGENT_TO_USER` = incoming = RING. A corrupt direction fails CLOSED-toward-ring rather than toward safe-cancel. P6-01 |
| M-08 | `agentSpeaking` (true only while voice session observably in `speaking`) | `Live.agentSpeaking` (explicit value wins; ABSENT → `status==ACTIVE` inference) | GAP (P6-03): the ABSENT-key fallback (`?: (status == ACTIVE)`) is derived state, not observed state — exactly what the contract forbids ("observed state beats derived state" is stated as intent, but the fallback fires whenever an older gateway omits the key). No live lie in the CURRENT tree (gateway always sends the key), but the fallback path invents `agentSpeaking=true` for every ACTIVE frame missing the key |
| M-09 | `reconnecting` (true only for `connecting`) | `Live.reconnecting` (explicit wins; ABSENT → `status==CONNECTING` inference) | SAME GAP CLASS as M-08 (P6-03): inference fallback for older gateways; harmless in-tree (key always sent) but the rule "True ONLY for connecting" is enforced at SOURCE, not at PARSE |
| M-10 | `finished` (exactly terminal) | NOT parsed — Android derives terminality from `CallStatus.isTerminal` locally | HOLDS (equivalent semantics; terminal set parity-pinned). `finished` key ignored on the wire — no contradiction |
| M-11 | `rawStatus` (present ONLY when stored status unrecognised by gateway build) | `Unknown.rawStatus` | HOLDS (verbatim echo → `fromWire` null → `Unknown`; never coerced, never Idle) |
| M-12 | `taskId` | — (not parsed, not stored; mapping doc §1 + §6 "not mapped") | UNMAPPED-BY-DESIGN (U-01): internal run binding. Phone has no use for it. No render path consumes it. Accepted — documented, no leak, no confusion |
| M-13 | `endReason` | `RecentCall.endReason` (history only, never live state) | HOLDS (`field("endReason")` → cache; `HomeScreen` history row shows status string, not endReason — display gap only, P6-05) |
| M-14 | `priority` (`requestedPriority`) | — (not parsed; mapping doc "advisory, not rendered as authority") | UNMAPPED-BY-DESIGN (U-01 class): effective grant lives server-side. Accepted |
| M-15 | `createdAt/answeredAt/endedAt` | `RecentCall` timestamps + merge rule (earliest-create, latest-status) | HOLDS ("a timestamp never proves a call is live" — `HomeScreen` button gates on `connected`, not on timestamps) |
| M-16 | `call.incoming` ring payload (`callId/correlationId/purpose/requestedPriority/ callerIdentity/agentId/workspaceId/seq:0`, via `GatewayDelivery`, TREE) | Parsed ONLY via `applyEvent` regexes (`callId/status/...`); `seq:0` static; `callerIdentity` NOT parsed | PARTIAL (P6-05): the ring frame carries no `status` key — `applyEvent` RETURNS EARLY without one (`statusRaw` null → return), so a bare `call.incoming` does NOT advance state until the sequenced `call.state_changed` arrives. Correct (no invention) but means the ring SCREEN depends on the broadcast leg, not the delivery leg. `seq:0` on ring/cancel frames is a constant, not a sequence (replay-ordering hole for cancel-after-resume — P6-05) |
| M-17 | `call.state_changed` envelope (`type/seq` + full projection) | `type` parsed only for `call.transcript` capture; `seq` NEVER parsed on-device | UNMAPPED (U-02): phone never reads `seq`, never sends `ack` (no call site), so cursor-advance/replay discipline is gateway-ready but phone-unenforced. Recovery works via re-fetch (`refresh`), not via protocol discipline |

## M2. Session / workspace / agent / context exchange

| # | Desktop side (TREE) | Android side (TREE) | Verdict |
|---|---|---|---|
| S-01 | `GET /v1/me/sessions` → `{id,title,workspace,createdAt,platform?}` (`GatewaySession`) | `SessionEntry(id,title,workspace,createdAt)`; filtered per-workspace client-side; `sessionId` passed into `placeCall` → `POST /v1/calls.sessionId` | HOLDS (session handoff; absent sessionId → fresh session, older clients unaffected) |
| S-02 | `GET /v1/me/workspaces` → plain id array `{"workspaces":[...]}` | Parsed as `optJSONArray` of STRINGS (comment records a past object-parse failure that emptied the picker — fixed in-tree) | HOLDS (with scar tissue documented — good) |
| S-03 | `GET /v1/workspaces/:ws/agents` → `ResolvedAgent[]` | `AgentEntry(id,label,role)`; CURRENT nav graph does NOT offer an agent picker (one implicit `main:ws` agent; `agentId="main:$workspaceId"` hardcoded at call site) | HOLDS with NOTE: cross-workspace agent ids refused server-side; client hardcodes the only legal value. `role` field has no desktop source (client-side shape only — U-03) |
| S-04 | Call record `sessionId/taskId/deviceId` (DB columns) | `RecentCall.taskId/deviceId` cached; `sessionId` NOT cached on-device | UNMAPPED (U-03): `sessionId` binds server-side only. No on-device use → no finding beyond documentation (mapping doc §4 describes handoff correctly) |
| S-05 | Context / system-instruction push (mapping doc §4: scoped per workspace/session version; mid-call update = fresh snapshot on same callId/correlationId) | NO wire field, NO parse branch, NO version column on-device; no `contextVersion` key exists ANYWHERE in gateway projection, Android parse, or `RecentCall` | UNMAPPED (U-04, major): the "context version" the task requires mapped does NOT exist as a field on either end. Scoping is enforced by the workspace predicate (server-side, coarse) — per-session VERSION scoping and cross-workspace APPLICATION rejection have no field to operate on. The mapping doc asserts the rule; the code has no register for it. See R-04 |
| S-06 | Transcript registers (`verbatim/decision/inferred/summary/unresolved`; only `decision` read back as instruction) | `call.transcript` event → `recordTranscript(callId, USER|AGENT, text)`; speaker binary (USER iff `"user"`), KIND IGNORED — every line stored flat | GAP (P6-02): transcript KIND is dropped at ingestion. A `decision` arriving over the stream is stored indistinguishably from `verbatim`. The gateway never SENDS transcript events today (no `call.transcript` emit in gateway code — only the phone parses for it), so the gap is latent, not live. But the parse path, if ever fed, conflates the one register that may drive task continuation |

## M3. Normative rule checks (design §5.3)

- **R-01 direction required (missing = BROKEN): NO VIOLATION at source.**
  `publicCall` always includes `direction` (TREE). Desktop history rows AND
  Android nav BOTH branch on it. One incompleteness: desktop live banner omits
  direction (P3-02 carry, X-17). Android malformed-frame fallback defaults to
  incoming (P6-01) — not a missing-direction occurrence, but the failure
  direction is ring-ward.
- **R-02 Requesting never as calling/ringing/live: HOLDS with one asymmetry.**
  Android `Requesting` is a `data object` (NO callId/direction/附件 — cf. desktop
  `toCallUiState` Requesting which CARRIES callId+correlationId+direction):
  the phone WAITS (`CallingPanel` indeterminate + Cancel, TREE) and advances ONLY
  on gateway response; failure → Idle + throw (`placeCall` try/catch, TREE).
  Desktop `toCallUiState` Requesting exists but has ZERO consumers (P3-02 carry).
  Asymmetry filed as P6-03 (phone-side Requesting carries less than the contract;
  no lie results — the wait screen shows the tapped title from nav state, which
  is honest local intent, not a server claim — but field-parity with the desktop
  snapshot is unmet).
- **R-03 Unknown forces re-fetch, never Idle: DERIVATION HOLDS, RECOVERY UNWIRED.**
  `applyEvent` null-folds to `Unknown` before any render branch (TREE); gateway
  echoes `rawStatus` verbatim (TREE); terminal states clear to Idle correctly
  (over ⇒ no call, TREE). BUT: no Android UI observer matches on `Unknown`
  (no branch in `AppNavigation.kt`, no `refresh()` call site — grep-verified,
  TREE), and desktop `callUiStateRequiresRefetch` has zero consumers (P3-02
  carry). An Unknown snapshot sits in `repository.state` with no screen, no
  re-fetch, no recovery UX — the CURRENT route stays visible (stale), not Idle
  (good) but not a re-fetch either (contract unfulfilled). UNCHANGED since 3.3
  A2 — transition proof T6 exercises the DESIGNED path, not a wired path.
- **R-04 context scoped per workspace/session version, cross-workspace rejected:
  PARTIAL.** Workspace scoping HOLDS server-side (`deviceMaySee` on every
  endpoint + stream filter + replay filter; unknown-workspace 404s; agent-id
  workspace-namespacing with explicit cross-workspace refusal + warn log, TREE).
  Per-session VERSION scoping DOES NOT EXIST (U-04: no version field anywhere).
  Cross-workspace APPLICATION rejection of a context PAYLOAD has no payload to
  reject (no context push wire form). Verdict: coarse isolation holds; fine-grained
  versioned scoping is doc-asserted, code-absent.

## M4. Mapping coverage summary

- `publicCall` keys: 15 projected → 11 HOLDS / 2 PARTIAL (M-02/M-03 silent
  fallbacks, M-16 ring-without-status) / 1 equivalent-derivation (M-10) /
  2 unmapped-by-design (M-12/M-14, accepted) / 1 unmapped-live (M-17 `seq`,
  U-02).
- Session/workspace/agent: 4 HOLDS-or-accepted / 2 unmapped-documented
  (U-03 `role`/`sessionId-cache`).
- Context/version: 1 MAJOR UNMAPPED (U-04 — the headline finding of this task:
  `context version` has no field on either end).
- Status/direction/rules: R-01 holds at source; R-02 holds with asymmetry;
  R-03 derivation holds, recovery unwired (carry); R-04 coarse holds, versioned
  scoping absent.
