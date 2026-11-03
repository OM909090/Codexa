# Task 3.5 — Concurrency model + race audit C-01..C-12 (read-only)

Method: static + test-evidence review. Node is single-threaded; "concurrency" here = INTERLEAVED
async orderings (awaits between read and write), parallel tool dispatch, multi-subscriber fanout,
multi-window IPC, per-session locks, lease exclusivity. No live race injection executed.

## C-01 Concurrency model (what CAN interleave)

- Single-threaded event loop: no two JS statements run simultaneously. Races happen at `await`
  boundaries (network round-trips, timers, `Promise.race`) and across independent agents (swarm,
  relays, channels) sharing one store/bus/registry.
- Parallelism that EXISTS by design: `isParallelSafe` tools batched concurrently per turn
  (`Orchestrator` parallel dispatch); approval parked Promises keyed `taskId:toolId`; per-session
  relay locks; exclusive leases for browser/computer/remotion engines; `Promise.race` timeout vs
  execution in `ToolRegistry.withTimeout`.
- Ordering guarantees that HOLD: EventBus synchronous emit-order per event; `artifact:changed`
  AFTER atomic put; `persistTurn` BEFORE `memory.remember` (row-id ride-back); journal BEFORE store;
  `transition()` single-writer (event + column + bus, same object); approval BEFORE execution with
  abort re-check in the gap.

## C-02..C-07 Races FOUND AND FIXED (with regression tests — preservation-worthy)

| ID | Race | Fix (HEAD) | Test proof | Verdict |
|----|------|------------|------------|---------|
| C-02 | Relay collector subscribed AFTER `chat.start` resolved — sync `started`/`done` missed — completed relay settled TIMEOUT at 15 min ("sent" forever) | Subscribe BEFORE start (collector first) | `agent-comm-race.test.ts` (sync-emitting fake: whole lifecycle inside `start()`; asserts `responded` + reply text + sync error as `failed`) | FIXED + PINNED |
| C-03 | Relay to busy target DECLINED ("already handling — try again") — second message/file LOST (nothing retried) | Queue (FIFO, bound 5) preserving single-flight; refusal only when FULL with limit reason; slot freed on dispatch | `agent-comm-concurrency.test.ts` (queue-not-decline, auto-dispatch on free, FIFO drain, full-refuse, slot-free) | FIXED + PINNED |
| C-04 | Second relay onto same lane SUPERSEDED (cancelled) the first | Per-SESSION lock key (`targetKey` includes session) + `RELAY_CONVERSATION` lane isolation (relays never ride the owner's live lane) | `agent-comm-concurrency.test.ts` + S-04.7 (3.4) | FIXED + PINNED |
| C-05 | Call cancelled/declined while RING/CONNECT round-trip in flight — stale snapshot wrote over terminal — RESURRECTION (phone rings for ended call) | Re-read row after EVERY network await; write only if still ringable; single-writer `transition()`; correlation-id dedup | `call-audit.test.ts` (RESURRECTION suite: cancel-during-ring, decline-during-connect, double-answer, restart-during-ring) | FIXED + PINNED — exemplary |
| C-06 | Session restore claimed "restored" but timeline EMPTY (no `session:history` for viewed workspace) + `session:created` phantom sessions | `restoreActiveSessions` re-registers WITHOUT `session:created`, republishes fleet + auto-hydrates viewed timeline | `session-restore.test.ts` (Property 6: timeline equals persisted transcript, no manual restore) | FIXED + PINNED |
| C-07 | Approval: duplicate request orphaned previous promise; abort-after-respond double-emitted resolved; unanswered modal held turn forever; pre-abort still prompted | Supersede (stale denied + resolved-emit); `settled` guard (exactly-once); 5-min timeout deny (unref'd); pre-abort deny-no-modal; abort-listener cleanup on respond | `approval-service.test.ts` (abort-races-respond, parallel-calls-distinct) | FIXED + PINNED |

## C-08..C-10 Residual race GAPS (report-only)

| ID | Race / gap | Evidence | Test state | Blocker |
|----|------------|----------|------------|---------|
| C-08 | `write_file`/`edit_file`/`edit_many` non-atomic `fs.writeFile` + readBack size-only (`write_file` checks size, not bytes; concurrent writer between write and re-stat can satisfy the check with foreign bytes) | `FileTools.ts` direct `fs.writeFile` (no temp+rename); `readBack` compares `stat.size`, not hash (TREE) | No concurrent-writer test; no hash check | P5-02 (extends FI-18: atomicity + check depth) |
| C-09 | MCP/driver single false-success unwitnessed (quarantine needs 3 consecutive; one lie passes) + swarm TREE-freeze unadopted (HEAD input shared across retries) | FC-08 / FC-07 (3.4); `AgentRunner` same-`input` replay (HEAD) | No false-success injection test at HEAD | P4-04 / P4-01 carry (no new row; soak re-proof required) |
| C-10 | Voice wedge indefinite (no media stamp — registry keeps last `connected` forever) + UI liveness-blind (no surface reads `liveness.*` to downgrade stale `connected` to SUSPECT) | P3-03 / P3-04 (3.3); `LiveVoiceEngine.ts` status+detail-only emits (HEAD) | `live-liveness.test.ts` covers what exists; no stale-downgrade test possible until payload exists | P3-03/P3-04 carry (soak angle: 7-day wedge invisible — P5-05 note) |

## C-11 Ordering / dedup / exactly-once inventory (all HOLD, HEAD)

- `channel:health` exactly-one per real transition (de-duped `setHealth`); registry snapshot order
  voice-telegram-whatsapp (preservation oracles).
- `activity:changed` sig-gated (same sig suppressed); `agent:event done` taskMeta dedup;
  `call:completed` exactly-once per terminal call; approval/ask resolve exactly-once (`settled`).
- `whiteboard:changed` + fabric ingest debounced; `artifact:changed` single-adapter (no parallel path);
  `terminal:data` ROUTED per-terminal (fail-closed DROP, never broadcast); `voice:audio` routed.
- Backpressure by construction (sync delivery; slow subscriber blocks emitter tick — no queue to
  overflow, no priority inversion). Slow-subscriber profiling over soak = P5-01 census item.

## C-12 Long-run interleavings the soak must cover (runbook in `03`)

- Reconnect storms (gateway WS flap x50, TG poll conflict x20, WA drop x20): exactly-once teardown,
  no double `onMediaLost`, no duplicate `call:completed`, replay cursor monotonic.
- Approval churn (park, supersede x5, abort, timeout): pending map empty at end, exactly-once
  emits, no leaked abort listeners.
- Relay backlog (queue 5 + overflow + drain): FIFO order, slot accounting, no cross-session leak.
- Compaction mid-run xN + resume x2: watermark monotonic, digest anchored, no re-compact loop.
- Parallel reads x20 + batched edit x1 racing: `edit_many` all-or-report, per-file outcomes, no
  half-apply; generation snapshot covers every target.
- Restart mid-call / mid-turn / mid-write: reconcile never ACTIVE, seal truth per-call, journal
  re-drives missing tail, quarantine (not overwrite) on corrupt.
