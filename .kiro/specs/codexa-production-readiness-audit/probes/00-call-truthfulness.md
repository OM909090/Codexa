# Task 3.3 probe A — CallUiState truthfulness (X-01 / X-02 / X-07)

Bug_Condition clauses: `callStateRendered IN [Calling,Ringing,Connected]` OR NOT
`snapshotAuthoritative` / `directionDistinguished` / `unknownForcedRefetch` OR
`optimisticStateInvented`. Expected: `uiObservesAuthoritativeSnapshot` AND
`truthfulUxWithRecovery`. Preservation 3.4: already-truthful mappings stay truthful,
zero optimism introduced. No code changed; no optimism introduced by this probe.

Authoritative contract: `codexa-android/.../domain/call/CallUiState.kt`
(Idle / Requesting / Live + direction + agentSpeaking + reconnecting + finished /
Unknown + rawStatus). Desktop mirror: `src/shared/callModel.ts` (`CallUiState`,
`toCallUiState`, `callUiStateRequiresRefetch`) — untracked working-tree file, see
`04-provenance.md`. Projection: `CallGatewayServer.publicCall()`
(`src/main/calls/CallGatewayServer.ts:1005-1028`, untracked working-tree file).

## A1. Requesting — never rendered as calling/ringing/live (X-01)

| Surface | Render path | Evidence | Verdict |
|---------|-------------|----------|---------|
| Android `SessionListScreen.CallingPanel` | `calling: String?` state → "Calling / <title> / Waiting for the agent to pick up." + Cancel | `SessionListScreen.kt:140-177`; `AppNavigation.kt:249` (`calling=null` cleared when non-incoming Live arrives) | HOLDS — waiting + cancel, no ring, no audio, no progress claim beyond indeterminate spinner for an in-flight request |
| Android `CallRepository.placeCall` | sets `CallUiState.Requesting` on send; advances ONLY on gateway response (`applyEvent`); failure → Idle + throw | `CallRepository.kt:389` + try/catch | HOLDS — request ≠ success |
| Android incoming nav | ring screen ONLY when `status==RINGING` AND `direction.isIncoming` | `AppNavigation.kt:110-117` (comment cites the "Codexa is calling" bug) | HOLDS — owner-placed calls never ring this phone |
| Android owner-placed active nav | ACTIVE/CONNECTING + outgoing → active screen directly, never ring screen | `AppNavigation.kt:123-133` + incoming-screen pop guard `:312-314` | HOLDS |
| Desktop `CallsPanel` (Settings → Voice) | history rows + live banner render `CallStatus` strings verbatim; no Requesting state exists in the desktop view-model | `Settings.tsx:2281-2420` (`liveCall` = first non-terminal row; status rendered as `<strong>{status}</strong>`) | NO INVENTION OBSERVED — but also no Requesting/Unknown vocabulary: a `requested`/`queued` row renders its raw status string, which is honest transport but not the contract's waiting-with-direction state |
| Desktop `toCallUiState` | `requested`/`queued` → `Requesting` (waiting + direction, nothing else); `agentSpeaking` defaults false | `callModel.ts:390-412` | CONTRACT CORRECT — but ZERO product consumers (grep: only spec/doc/test references). Present, unwired → P3-02 |

X-01 verdict: **no occurrence of Requesting-rendered-as-calling/ringing/live found
in any render path.** The one "Calling" string (`SessionListScreen.kt:147`) is the
owner-placed dialling panel (indeterminate wait + cancel, superseded by Live), not a
render of the `Requesting` snapshot as media/ring. No invented audio (mic claim only
on ACTIVE/CONNECTING: `ensureAudioForCurrentCall`, `startAudio` guards) and no fake
progress (no progress bar/percentage on any call surface) found.

## A2. Unknown — forces re-fetch, never renders as Idle (X-02)

| Surface | Path | Evidence | Verdict |
|---------|------|----------|---------|
| Android `applyEvent` | `fromWire==null` → `CallUiState.Unknown(callId, rawStatus)`, return before any render branch | `CallRepository.kt:206-235` (KDoc: "rendering an unfamiliar call as 'no call' would make a live conversation vanish") | HOLDS (derivation) |
| Android `refresh(callId)` | re-fetch authoritative state (`client.call(callId)` → `applyEvent`) | `CallRepository.kt:417-421` ("used after a reconnect, per §10's snapshot rule") | HOLDS (mechanism exists) |
| Android nav observation of Unknown | **NO branch in `AppNavigation.kt` matches on `CallUiState.Unknown`** — no navigate-to, no re-fetch trigger, no banner | grep: `Unknown` absent from `ui/` except `PairingScreen` network-error string | GAP — the derivation exists but no observer consumes it: an Unknown snapshot sits in `repository.state` with no screen, no re-fetch call, no recovery UX. If reached, the UI shows whatever route is current (stale), not Idle (good) but not a re-fetch either (contract unfulfilled). → P3-02 scope |
| Gateway `rawStatus` echo | unrecognised stored status projected verbatim so the phone can prove the Unknown path from the payload | `CallGatewayServer.ts:995-1022` | HOLDS (projection supports the path) |
| Desktop `callUiStateRequiresRefetch` | `Unknown` → true; every other snapshot → false | `callModel.ts:414-421` | CONTRACT CORRECT — zero consumers (same grep as A1) |
| Restart path | `reconcileAfterRestart` forces terminal states, never ACTIVE; phone learns via snapshot/Unknown | `SNAPSHOT_MAPPING.md` §2/§5 | HOLDS by design (static; transition proof deferred to 3.6) |

X-02 verdict: **no occurrence of Unknown-rendered-as-Idle found.** Terminal states
clear to Idle (`CallRepository.kt:237-242`), which is correct (over ⇒ no call), and
`fromWire` null-folds to Unknown rather than Idle. **But the Unknown→re-fetch leg is
unwired on both ends**: no Android UI observer calls `refresh()` on Unknown, and no
desktop code consumes `callUiStateRequiresRefetch`. The contract's recovery half is
present-as-type, absent-as-behavior. Report-only here; transition proofs belong to 3.6.

## A3. Direction — always distinguished (X-07)

| Check | Evidence | Verdict |
|-------|----------|---------|
| Gateway always sends `direction` | `publicCall` includes `direction: call.direction`; mapping: "REQUIRED. Missing direction = BROKEN" | HOLDS (projection) |
| Android parse reads direction | `CallDirection.fromWire(...)` with `AGENT_TO_USER` fallback for malformed frames | `CallRepository.kt:254-255` — fallback is documented as malformed-frame-only, never missing-contract; acceptable but noted |
| Ring gating on direction | incoming-only ring nav; outgoing-to-active nav; incoming-screen pop on direction flip | `AppNavigation.kt:110-133, 312-314` | HOLDS |
| Desktop history rows | `agent_to_user → '📞 Agent → you'`, `user_to_agent → '📱 You → agent'` | `Settings.tsx` recent-calls map | HOLDS |
| Desktop live banner | renders purpose + status + workspace, **NOT direction** | `Settings.tsx` live-call Field | GAP (minor) — the banner for the in-flight call omits direction while the history rows include it. No confusion observed (single live call), but the contract's "always distinguished" is not met on this surface. → P3-02 scope |

X-07 verdict: **direction distinguished on every render path except the desktop live
banner.** No missing-direction snapshot observed end-to-end (projection always sends
it). No X-07 INVALID occurrence; one newcompleteness gap filed under P3-02.

## A4. Preservation (3.4) statement

Already-truthful mappings observed and left untouched: `CallStatus` machine
(`assertTransition` throws, `reconcileAfterRestart` never ACTIVE), Kotlin parity
(`call-contract-parity.test.ts` green via preservation suite), WhatsApp→health
mapping, direction vocabulary. This probe introduced zero optimism: no render path
altered, no snapshot invented, no test weakened. The untracked desktop `CallUiState`
helpers were READ, not called, not exported to new consumers.
