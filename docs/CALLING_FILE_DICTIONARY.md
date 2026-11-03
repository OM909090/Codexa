# Calling platform — file dictionary

**Maintained index** of every file that belongs to the voice-calling platform, what
it owns, and which brief section it satisfies. Add a row when a file is created;
update the row when its responsibility changes. This is the map a new contributor
reads first.

Status legend: ✅ done · 🟡 partial · ⬜ not started

---

## Desktop control plane — `src/main/calls/`

The authoritative owner of call lifecycle. Transport-agnostic by design: it knows
nothing about FCM, WebRTC or sockets, so an agent restart cannot tear down
delivery.

| File | Responsibility | Brief § |
| --- | --- | --- |
| `src/shared/callModel.ts` | Call vocabulary + the explicit state machine. 12 statuses, 11 end reasons, adjacency-list transitions, `assertTransition` (throws, never coerces), `reconcileAfterRestart` (never restores `ACTIVE`). Pure, zero imports. | §6 ✅ |
| `src/main/calls/CallOrchestrator.ts` | **The only place a call's status changes.** Authorize → dedupe → persist → dispatch. Policy, queue, concurrency limit, ring/answer/reject/end, restart recovery. Takes `CallDelivery` + `AgentDirectory` ports so it owns no transport. | §5C ✅ |
| `src/main/calls/CallRepository.ts` | Prepared-statement access to `calls` / `call_events` / `call_transcripts` / `call_devices`. Deliberately dumb — all legality lives in the orchestrator, none in SQL. `getByCorrelationId` is an indexed point lookup (dedupe is on the hot path). | §11 ✅ |
| `src/main/calls/defaults.ts` | `createAgentDirectory()` (workspace-namespaced agents; cross-workspace ids refused), `createUnwiredDelivery()` (fails **truthfully** as `device_unreachable` until push exists), `createCallOrchestrator()` (runs `reconcile()` at construction). | §5A/B 🟡 |

## Agent integration

| File | Responsibility | Brief § |
| --- | --- | --- |
| `src/main/agent/tools/builtin/CallTools.ts` | `request_human_voice_call`. The agent's **only** door to the phone. Schema deliberately omits `workspaceId`/`sessionId`/`taskId` — identity is injected per turn, so impersonation is not *expressible*. | §5D, §12 ✅ |
| `src/main/backend/createBackend.ts` | Registers the orchestrator as `KEYS.calls`, disposes it on shutdown, registers the tool. | — ✅ |

## Persistence — schema v34

Added to `src/main/core/DatabaseService.ts`, additive, one transaction, follows the
existing `hasCoreTables()` self-heal convention.

| Table | Purpose | Brief § |
| --- | --- | --- |
| `calls` | One row per call. Stores **both** `requested_priority` and `effective_priority` so an agent that declares everything URGENT cannot rewrite what policy permitted. | §11 ✅ |
| `call_events` | Append-only lifecycle log; monotonic `seq` for snapshot-and-resume. | §11 ✅ |
| `call_transcripts` | `kind` ∈ `verbatim`/`decision`/`inferred`/`summary`/`unresolved`. **Only `decision` is readable as an instruction.** | §7, §12 ✅ |
| `call_devices` | Paired phones; revocation drops the push token in the same write. | §5A ✅ |
| `voice_sessions` | **GAP** — media/recovery metadata (P3). | §11 ⬜ |
| `voice_decisions` | **GAP** — structured decisions (P5). | §11 ⬜ |

## Event contracts

| File | Responsibility | Brief § |
| --- | --- | --- |
| `src/shared/events.ts` | `call:state` bus event (callId + correlationId + status). Carries the correlation id so desktop, mobile and runtime agree on one call without a lookup. | §10 ✅ |

## Android client — `codexa-android/`

Built and verified: `assembleDebug` succeeds, producing an installable APK that
runs as the foreground activity on the emulator. Brief §1 (P1 foundation).

| File | Responsibility | Brief § |
| --- | --- | --- |
| `codexa-android/settings.gradle.kts` | Single `:app` module on purpose — the brief's map is *logical*; the package tree mirrors it so boundaries can become modules later without moving a file. `FAIL_ON_PROJECT_REPOS` so a version can't drift between screens. | §3 ✅ |
| `codexa-android/app/build.gradle.kts` | AGP 8.5.2, Kotlin 2.0.21, compileSdk 34, **minSdk 26** (the floor for notification channels + foreground-service types). Dependencies intentionally minimal — the brief says "not a mandate to introduce every library immediately". | §2 🟡 |
| `codexa-android/app/src/main/AndroidManifest.xml` | Declares permissions but requests none at launch: RECORD_AUDIO is asked when a call begins, POST_NOTIFICATIONS during pairing (an app that cannot ring is useless without it, so the flow must explain it). | §14 ✅ |
| `.../core/model/CallModel.kt` | Client mirror of `src/shared/callModel.ts`. `fromWire` returns **null** for an unknown status rather than coercing — a phone on an older build must survive a newer gateway. | §6 ✅ |
| `.../domain/call/CallUiState.kt` | The only thing the UI may read. `Requesting` is distinct from `Live` (a sent request is not a ringing call), and `Unknown` is distinct from `Idle` (rendering an unknown call as "no call" makes a live conversation vanish). | §4 ✅ |
| `.../app/MainActivity.kt` | Edge-to-edge host; `CodexaTheme` + `AppNavigation`. | §4 ✅ |
| `.../ui/theme/Color.kt` | Palette. Semantic call colours named for MEANING (live green / critical red / amber / idle grey), never for hue. | §4 ✅ |
| `.../ui/theme/Type.kt` | Type scale. Display sizes pushed up, tracking loosened for arm's-length reading; small sizes stay restrained so a workspace name is legible without shouting. | §4 ✅ |
| `.../ui/theme/Theme.kt` | M3 light + genuine dark scheme, large radii, status-bar icon flip. `dynamicColor` defaults OFF — a wallpaper-derived red could render "missed call" as something calm. | §4 ✅ |
| `.../ui/components/Common.kt` | `StatusChip` (colour **and** word — never colour alone), `AgentAvatar` (tint derived from id, so an agent keeps its colour on every screen), `AgentAvailabilityChip`, `DesignPreviewBanner`. | §4 ✅ |
| `.../ui/preview/PreviewData.kt` | Sample content for design review only. Feeds nothing that can reach a real call path. | §4 ✅ |
| `.../ui/screens/HomeScreen.kt` | Dashboard. States gateway / runtime / agent availability as **three separate lines** — one green dot would let a user call an agent asleep on a powered-off laptop. | §4 ✅ |
| `.../ui/screens/WorkspaceScreens.kt` | Workspace → agent picker (two levels, never nested). An unavailable agent stays tappable and says what will happen rather than being inert. | §4 ✅ |
| `.../ui/screens/IncomingCallScreen.kt` | Ringing screen, reduced to who / why / two buttons. Answer is larger, Decline quieter — declining is the safe default and should not be the easiest to hit by accident. | §4 ✅ |
| `.../ui/screens/ActiveCallScreen.kt` | Live call. Ranks who-has-the-floor above everything; reconnection is a banner, because a call that looks live while audio has died is the worst state this screen could present; transcript collapsed by default. | §4 ✅ |
| `.../ui/navigation/AppNavigation.kt` | Hand-rolled graph. Every destination is ≤2 levels deep, so a navigation dependency would buy nothing at build time. | §4 ✅ |

### Verified on the emulator (accessibility tree, not assumption)
Home → Workspaces → Agent list → Incoming call → Active call. Every screen's
rendered text was read back via `uiautomator dump`, so content and navigation are
proven rather than inferred from a successful build.

### Toolchain notes (cost real time — recorded so it is not rediscovered)
- **AGP 8.5.2 rejects the machine's default JDK 25** ("25.0.4-ea"). Build with a
  JDK 17/21 toolchain (`JAVA_HOME=/tmp/jdk21/...`). JDK 21 Temurin 21.0.12.1 works.
- `local.properties` holds `sdk.dir` and is **gitignored** — a committed path
  points everyone else's build at someone else's machine.
- The emulator AVD lives at `/home/om/.config/.android/avd/` (XDG), so
  `emulator -list-avds` needs `ANDROID_AVD_HOME` set or it shows nothing.

### Still to build (P1 remainder → P5)
`feature/` screens (onboarding, pairing, home, workspaces, agents, incoming/active
call, history, decisions, transcripts, settings) · `data/` repositories + Room
cache · `service/` call coordinator, WebRTC media, FCM push, lifecycle ·
Ktor/Retrofit client · Hilt wiring · Keystore-backed credentials.

## Voice Gateway — the authenticated control plane

`src/main/calls/CallGatewayServer.ts` — real `node:http` + `ws`, no new dependency
(`ws` was already a dependency). Wired in `createBackend.ts` as `KEYS.callGateway`
on `0.0.0.0:8787` (`CODEXA_GATEWAY_PORT`).

| File | Responsibility | Brief § |
| --- | --- | --- |
| `src/main/calls/CallGatewayServer.ts` | The network door to call state. Pairing (single-use, 60 s), bearer auth, the `/v1/calls` surface, the `/v1/stream` WebSocket, push-token refresh, device revocation. Holds no media and no push client. | §10 ✅ |
| `src/main/calls/CallOrchestrator.ts` (`onStateChange`) | Push-based state subscription for the live stream, so a phone learns a change without asking. | §10 ✅ |
| `scripts/voice-gateway-dev.ts` | Standalone runner with its own throwaway DB and a loudly-labelled LOOPBACK delivery, so the whole path is exercisable without FCM. | §8 🟡 |
| `scripts/verify-gateway-from-emulator.sh` | Drives the FULL authenticated flow from the emulator over TCP using only `nc` (no curl exists on a stock emulator). Starts its own gateway so the pairing code is always fresh. | §25 ✅ |

### Endpoints
`POST /v1/devices/pair` · `POST /v1/devices/register` · `DELETE /v1/devices/{id}`
· `GET /v1/me/workspaces` · `GET /v1/workspaces/{id}/agents` · `POST /v1/calls`
· `GET /v1/calls` · `GET /v1/calls/{id}` · `POST /v1/calls/{id}/{answer|decline|end|resume}`
· `WS /v1/stream` · `GET /v1/health`

### Verified from the emulator over the network — 10/10
Health over TCP · unauthenticated refused · single-use pairing · replay refused ·
workspaces · call created · idempotent retry · answer→active · revocation locks
out. **Four real bugs were found by this and nowhere else** — see the changelog
below.

### Not implemented — and nothing may pretend otherwise
- **Firebase Cloud Messaging.** Needs a Firebase project and `google-services.json`,
  which only Om can create. Without it there is NO background push at all.
- **WebRTC media.** `connect()` returns a session that reports established and
  carries NO audio. A call cannot be described as working on that basis.
- **TURN.** STUN alone fails on symmetric NAT; coturn is required.

---

## Test files

| File | Covers | Count |
| --- | --- | --- |
| `src/__tests__/call-state-machine.test.ts` | Terminal-is-final, no dead ends, every status reachable, restart never resumes. | 19 |
| `src/__tests__/call-persistence.test.ts` | Real SQLite; DDL extracted from `DatabaseService.ts` so repo+migration cannot drift. | 10 |
| `src/__tests__/call-orchestrator.test.ts` | Authorization, policy, queue, truthful state. | 38 |
| `src/__tests__/call-agent-tool.test.ts` | The tool cannot be used to impersonate a workspace; holds no phone connection. | 12 |
| `src/__tests__/call-audit.test.ts` | **Races.** Resurrection, dedupe, queue promotion. | 11 |
| `src/__tests__/call-audit-2.test.ts` | **Resource growth + direction.** Rate limiter, dead devices, orphan transcripts. | 12 |
| `src/__tests__/call-contract-parity.test.ts` | **Client ↔ backend contract.** Parses the Kotlin enum and asserts it matches `callModel.ts` exactly, so drift is a red test instead of a bug report from a phone. | 5 |
| `src/__tests__/call-gateway.test.ts` | The gateway against a REAL http+ws server: pairing is single-use and short-lived, an unauthenticated caller gets nothing, every mutation is idempotent, an unknown call is 404 (not 403, so ids cannot be probed), internal `detail` never crosses the wire. | 20 |

## Bugs found by the network verification (changelog)

Kept because "it worked in the unit tests" was true for all four:

1. **`start()` resolved the configured port (0), not the bound one** — every
   request to the gateway failed. Now reads `server.address()`.
2. **`POST /v1/calls` returned a pre-dispatch snapshot** (`requested`), so a phone
   would render a not-yet-ringing call as ringing. The orchestrator now re-reads
   after dispatch — the spec's "the UI becomes active only after authoritative
   state confirms it" enforced at the source.
3. **`DELETE /v1/devices/{id}` was never implemented.** `revokeDevice()` existed
   but was unreachable over the network, so a revoked phone kept its access. Only
   the emulator script caught it.
4. **A realtime test flaked on a fixed sleep**, masking that an earlier test's
   `ACTIVE` call held the concurrency limit so the next call correctly *queued*.
   Now polls, and frees the line first.

---

## Invariants — do not regress

1. **Terminal is final.** Nothing leaves `ended`/`rejected`/`missed`/`cancelled`/`failed`.
2. **A restart never restores `ACTIVE`.** The media died with the process.
3. **Every `await` before a status write is followed by a re-read.** A stale
   snapshot resurrects a call the owner already ended (found and fixed once —
   see `call-audit.test.ts`).
4. **Only `decision` transcript rows are readable as instructions.**
5. **The agent tool owns no transport.** No FCM client, no socket, no push token.
6. **A denied call leaves no row.** A probing agent must not fill the owner's history.