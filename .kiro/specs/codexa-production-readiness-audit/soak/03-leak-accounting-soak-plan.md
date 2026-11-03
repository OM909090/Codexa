# Task 3.5 — Leak accounting L-01..L-09 + 8h–7d soak runbook (read-only)

Method: static census of every listener/handle/timer/process/subscription site + what bounds it.
No soak executed (planned here, not run — running 7 days of load against the user store would
violate the no-destructive-changes rule). The runbook uses temp dirs / `:memory:` DBs / fake
bridges / synthetic secrets ONLY.

## L-01 Listener census (bus subscriptions — who holds, who releases)

| Holder | Subscribes | Releases | Bound |
|--------|-----------|----------|-------|
| `RendererFanout` (39 FORWARDS) | `start()` once (guarded re-start) | `stop()` all | FIXED 39 (start-guard; no per-event growth) |
| `ChannelHealthRegistry` | ctor (1 `channel:health`) | `dispose()` unsub + clear | 1 |
| `ErrorLogRegistry` | ctor (1 `app:error`) | `dispose()` + clear | 1, ring 200 |
| `MetricsRegistry` | ctor (3: `app:error`/`tool:failed`/`channel:health`) | `dispose()` all + clear maps | 3, key-cap 300/map |
| `SessionService` | ctor (1 `agent:event`) | never (process-lifetime singleton) | 1 — PROCESS-LIFETIME, correct |
| `LiveVoiceEngine` | ctor (`agent:event`, `settings:changed`, `workspace:active-changed`, store `onEvent`) → `unsubs[]` | `dispose()` drains + clears | bounded by construction |
| `LiveConversation` | ctor (store `onEvent`) | `dispose()` unsub | 1 per conversation (disposed with it) |
| `ChatService` | `onSessionCreated/onSessionDeleted` + session history adopts | cache-drop on delete; childCreated anti-wipe split | per-session, FK-safe |
| `CallAgentTurn` | per-turn `bus.on('agent:event')` | `off` after turn | PINNED anti-leak (3.2) |
| `ApprovalService` | parked Promise per `taskId:toolId` + abort listener + 5-min timer (unref'd) | settle (`respond`/abort/supersede/timeout) → cleanup (listener off + timer clear) + map delete; `settled` guard | bounded by in-flight tools; every path cleans |
| `AgentCommService` | per-relay collector sub + 15-min fire-and-forget timer (`cancelOnTimeout:false` for async) | `finish()` clears timer + unsub + removes abort listener | bounded by in-flight relays; queue cap 5/target |
| Renderer hooks (`useChannelHealth`, `useDiagnostics`, `useKnowledgeHealth`, `useAgentStream`, …) | mount: seed + `on*` subscribe | unmount: `alive=false` + `unsub()` + timer clear + `removeEventListener` | per-mount; StrictMode double-mount safe (cleanup runs) |
| `Toast` module | `listeners` set + `timers` map per toast | `dismissToast` clears timer + deletes; `ToastContainer` unmount removes listener; `MAX_VISIBLE_TOASTS` 4 renders (older kept, still auto-dismiss) | bounded; NO leak (timer cancelled on manual dismiss) |

GAP: no GLOBAL census (per-event counts over time, unmount churn under 7-day navigation,
`listenerCount` sampled hourly) and no assertion that `stop()/dispose()` paths run on every
shutdown branch. → P5-01 (first half). `EventBus` maxListeners 200 WARNS but does not PREVENT.

## L-02 Handle census (timers / intervals / sockets / PTYs / processes / windows)

| Handle | Owner | Release | Bound / note |
|--------|-------|---------|--------------|
| Gateway WS sockets | `CallGatewayServer` (`sockets` map + `alive`/`pingedAt`/`lastSeen` WeakMaps) | `close` teardown once; heartbeat sweep terminates unanswered-ping; revoked → all dropped | per-device set; WeakMaps GC-safe |
| Heartbeat / pump / playback timers | gateway (`heartbeat`, `pump`, per-call `playbackTimer`) | `close()` clears; `endVoice` clears playback | cleared on every end path (sampled) |
| PTYs | `TerminalService` (`procs` map) | `kill` / `killOwnedBy` (window close) / `killAll` (dispose) / 30-min idle sweep + bus notice | `MAX_TERMINALS` cap; 5 MiB output cap; SIGTERM→2 s→SIGKILL group kill |
| Idle sweep timer | `TerminalService.idleTimer` | `dispose()` clears + `killAll` | 1 interval, cleared |
| Scheduler timer | `SchedulerService` (armed ONLY while wakes exist) | `dispose()` clears | 0-or-1, no idle timer |
| RateLimiter GC timer | `RateLimiter.gcTimer` | `dispose()` clears | 1, cleared |
| Lifecycle deferred hooks | `LifecycleManager.timers` + `pending` set | `dispose()` clears timers; `settleDetached()` awaits pending (tests) | cleared + `disposed` guard |
| Approval 5-min timers | per parked approval | settle-clears; `unref()` (never keeps process alive) | in-flight-bounded, unref'd |
| AgentComm 15-min timers | per async relay | `finish()` clears | in-flight-bounded |
| `orchestratorSleep` / provider retry sleeps | per turn / per call | abort-resolving (clear + resolve false) | cancelled with turn |
| Retry/backoff timers (model picker, knowledge poll, TG 60 s tick, WA reconnect) | per view / per bridge | unmount-clear (`clearRetry`, visibility stop, `healthTimer` null-check `supervised`) | view-lifetime; TG tick IS the supervision claim |
| Offscreen PDF window | `documents/pdfRender.ts` | EXCLUDED from fanout audience (identity-gated) | must still be destroyed after raster — VERIFY in soak (P5-01 item) |
| MCP stdio children | `McpService` (transport + `s.client`) | `disconnect` closes transport (comment records the orphan-PIPE fix: close releases child) | per-server; quarantine path disconnects |
| Browser engine / remotion / computer-use | singleton + exclusive leases | lease release; `dispose()`/`shutdown()` swallow-isolated | lease-refusal on deadlock (no wait-forever) |
| `swallow()` counters | module map | NEVER reset in prod (`resetSwallowCounts` test-only) | cap 200 contexts; metrics key-cap 300 — bounded |

## L-03 Memory census (rings / caches / buffers — every unbounded-looking store)

BOUNDED (all HEAD): `preSink` 50 · `ErrorLogRegistry` 200 · `MetricsRegistry` 300 keys/map ·
`issue:reported` ring · `call:state` replay 512 · gateway pairings (TTL 60 s, single-use) ·
toast timers map (per-toast clear) · `MAX_DETAIL_LEN` 2000/envelope · `logEvent` value trunc 200 ·
`swallow` 200 contexts · `contextLedger`/`ContextStateRepository` per-scope single rows ·
`usage_events` append-only (GROWTH, not leak — needs retention/vacuum budget, F-09).

GROWTH (not leak, needs budgets → F-09 carry + soak watch): `usage_events` / `call_events` /
`call_transcripts` / `live_task_events` / `messages` / `episodes` / `embeddings` (key `kind:id`,
model-change invalidation) / `context_state` snapshots / file log. Soak asserts sub-linear growth
(idle ≈ flat) and records MB/day per table; retention/vacuum/backup policy is a 3.8 score item.

## L-04 What `swallow()` hides vs reveals (Wave 2.6 contract)

- Every discard is COUNTED (`swallowCounts` → `MetricsRegistry.swallowed` → ActivityPanel
  "Discarded" row + diagnostics snapshot). A 7-day "silently dropping 4000 reconnects/hour" reads
  as a NUMBER, not silence. Correct-use sites only (best-effort refresh, race loser, cleanup on
  failed path); user-visible failures use `reportError` (toast + ring + counters).
- Soak red line: any `swallow` context growing >100/hour sustained, or `swallowed` total diverging
  from the previous day's baseline ×3, FAILS the soak (investigate, don't ship).

## L-05 Voice / media handle notes (for the soak)

- `LiveVoiceEngine.dispose()`: unsubs drained, `drainBackstop` cleared, conversation disposed,
  running turn cancelled, runtime+STT disposed. `speech.close(t.id)` / `release(t.id)` per turn;
  `cancelHeld()` for barge-in-held streams. Soak asserts: after 100 turns, `unsubs.length===0`
  post-dispose, no held streams, no `playbackTimer` left set.
- Call audio: per-call voice sessions (no shared transcript buffers); `endVoice` releases claim +
  closes audio + clears timer; mic frames serialised per session (overlaps absorbed, not raced).
- TTS temp dir (`mkdtemp codexa-call-tts-`) + bench sample (`tmpdir codexa-bench-sample-<pid>.wav`):
  soak asserts no accumulation across 7 days (P5-01 item — no cleanup token found statically).

## L-06 Renderer subscription hygiene (StrictMode + navigation churn)

- Every sampled hook (`useChannelHealth`, `useDiagnostics`, `useKnowledgeHealth`, `useSettings`,
  `useProviderControls`, `useEpisodes`, `useKnowledge`, `useAgentStream`, `useBootGate`) follows:
  `alive` flag + seed-then-subscribe + cleanup (`unsub`, timer clear, `removeEventListener`).
  Focus/visibility listeners removed on unmount. Model-picker retry budget in a ref (no re-render
  loop) with `clearRetry` on unmount/refetch.
- Soak asserts: 500 view-mount/unmount cycles → `listenerCount` per event returns to baseline;
  `ModelRetry` timers 0 after unmount; no `setState-after-unmount` warnings.

## L-07 Shutdown path (must not strand handles)

- `ProcessLifecycleCoordinator`: latch-once, budget = disposers×700 ms + 1000 ms, race cleanup vs
  deadline, `exit()` ALWAYS, `before-quit` re-deferred. `Container.dispose` LIFO + per-disposer
  isolate (one failure never stops the rest). `registerDisposable('ipc-handlers')` removes ALL
  handlers + disposes rate limiter. File logging disposed last.
- Soak asserts: 20 consecutive boot→shutdown cycles leave no `*.tmp-<pid>` settings files, no
  orphan PTYs (`ps` clean), no held ports (gateway + MCP), DB `quick_check ok` after every cycle.

## L-08 8h–7d SOAK RUNBOOK (plan + record; NOT executed here)

Phases (minimum credible soak: 8 h smoke → 24 h day → 7 d long):
1. BASELINE (t=0): record `listenerCount` per bus event; `swallowCounts`; DB size + `quick_check`;
   table row counts; `usage_events`/day rate; gateway `connectedDeviceIds`; TG/WA health; voice
   registry snapshot; heap (main + renderer via `--inspect` sampling, NOT in prod build).
2. LOAD LOOP (hourly, scripted, temp-dirs only): 50 agent turns (mixed tools incl. file/shell/docs/
   swarm-relay), 20 parallel-read batches + 1 `edit_many`, 10 approval park/resolve/abort cycles,
   5 relay queue-drain cycles, 3 gateway WS flap + resume (cursor continuity), 2 TG conflict + WA
   drop + reconnect, 1 compaction + 1 auto-resume, 1 restart (reconcile check), 50 view
   mount/unmount churn, 5 terminal create/kill + 1 owner-close reap.
3. SAMPLE (every 15 min): listener counts; `swallow` delta; DB size + WAL size; table deltas;
   error-ring length + `errorsByCode` top; `tool:failed` count; `channelDrops`; toast backlog;
   PTY count; socket count; temp-file count (`devices.json` dir, TTS dir, bench sample).
4. FAULT SLICES (once per phase, temp clones only): kill -9 mid-turn / mid-write / mid-migration;
   read-only dir write; corrupt-settings/ corrupt-scheduler-file drop-in; revoked-device-while-down;
   pairing-code replay; Unknown-status device frame; 512+ replay overflow (cursor wrap).
5. PASS CRITERIA (all must hold at 8 h, 24 h, 7 d): zero data loss (journal==store counts; byte
   round-trips identical); zero resurrection (no terminal→live); zero phantom sessions; listener
   counts return to baseline ±2 after load loop; `swallow`/hour flat (±20% of hour-1 baseline);
   DB growth sub-linear (idle hours ≈ 0 rows in `usage_events` beyond heartbeats); no `effect_unobserved`
   in logs (post-adoption); no `session.divergence` beyond injected drops; every injected drop
   repaired (journal) or quarantined (files) with loud log; heap growth <10%/day with idle GC flat;
   shutdown cycles clean (no tmp/PTY/port residue); error UX truthful on every induced failure
   (toast + ring + recovery action, never stale/optimistic/silent).
6. RED LINES (any one FAILS the soak): data loss (missing tail unrepaired); resurrection; silent
   advance (`effect_unobserved` absent where a drop was injected); listener growth >5/day/event;
   `swallow` context >100/hour sustained; DB WAL unbounded (>50 MB without checkpoint); PTY/socket
   residue after dispose; corrupt file OVERWRITTEN (not quarantined); secret in any log/ring/toast;
   Unknown rendered as Idle; Requesting rendered as live; `connected` kept through dead socket
   beyond HEARTBEAT+PONG bound.

## L-09 Leak-accounting template (copy per soak sample)

```
t=<iso> phase=<baseline|load|sample|fault|shutdown> listeners={agent:event:N,channel:health:N,…}
swallow_total=<n> swallow_top={<ctx>:<n>} db_bytes=<n> wal_bytes=<n> quick_check=<ok|FAIL>
tables={messages:+<d>,usage_events:+<d>,call_events:+<d>,episodes:+<d>} journal_vs_store=<eq|+d>
pty=<n> sockets=<n> pending_approvals=<n> relay_queue=<n> replay_seq=<n> errors_ring=<n/200>
top_errors={<code>:<n>} channel_drops={<ch:st>:<n>} heap_main=<mb> heap_rend=<mb>
notes=<any red-line proximity>
```
