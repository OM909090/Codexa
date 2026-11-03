# Task 3.4 guard inventory G-01 — Observe-before-assert per effecting step (read-only)

Rule (design Fix §4): success asserted ONLY after read-back/observation of the effect (bytes on
disk, row in DB, ack/receipt, rendered snapshot update). Attribution: HEAD = committed baseline,
TREE = uncommitted working-tree addition (verified via `git show HEAD:<path> | grep -c`). No code changed.

## G-01.1 Dispatch choke-point gate (`ToolRegistry.execute`, `src/main/agent/tools/ToolRegistry.ts`)

- HEAD: workspace AUTHORIZATION (`__workspace` validated, fail-closed), abort pre-check, dispatch
  trace (`tool/start` name-only), `withTimeout` (30s default / per-tool override / `longRunning`
  opt-out), outcome log (`tool/end|error`, error text on failure only — success bodies never logged),
  catch→visible `isError` (HEAD). No intent freeze, no read-back in HEAD (both counts 0 at HEAD).
- TREE: INTENT SNAPSHOT (`Object.freeze({...input})`; run + readBack hold the snapshot) + readBack
  gate (only when `!result.isError && tool.readBack`: observation throw → pass-with-warn
  `readback_unavailable` + `swallow(err,'tool.readback_failed')`; `observed:false` → VISIBLE error
  `effect_unobserved`, `isError:true`, "Do not advance on this result — retry the call or verify
  manually"). Single choke point every caller (typed turns, subagents, swarm, channels) passes
  through (TREE comment; structurally true — `execute` is the only dispatch method — HEAD).
- Contract: `Tool.readBack?(input, result)` in `src/main/agent/types.ts` (TREE-only, 0 hits at HEAD):
  conservative by contract — only EXPLICIT negative evidence fails; erroring observation passes with
  logged warning (TREE).

## G-01.2 Tool-level readBack implementations (only 2 tools declare one — both TREE-only)

| Tool | `run` effect | `readBack` observation | Attribution |
|------|--------------|------------------------|-------------|
| `write_file` (`FileTools.ts:343`) | jailed `fs.writeFile` (+ `captureBeforeWrite`) | re-`stat` target: must be file + `size === byteLength(content)` (encoding slack noted); else `observed:false` | TREE (0 hits at HEAD) |
| `edit_file` (`FileTools.ts:412`) | jailed read → unique-match replace → `fs.writeFile` | re-`readFile` target: `newText` present; else `observed:false` | TREE (0 hits at HEAD) |

All other effecting tools (30+ builtins + MCP + swarm + messaging + documents + shell + knowledge +
identity + render + transfer + skill-marketplace + computer-use drivers) declare NO `readBack`:
their `result.isError === false` IS the success assertion. Per-tool posture:

- Shell (`run_command`): deny-scan + bubblewrap sandbox + credential carve-outs (HEAD); result text is
  the command's own output — output-as-evidence is the implicit observation. No independent gate. → FC-02.
- Messaging WA text: `sendMessage → boolean` (delivered vs queued, honestly distinguished) + throw →
  `isError` (HEAD). Queued-but-reported-queued is truthful, not false completion. → no finding (holds).
- Messaging TG text: `await tg.sendMessage` resolve vs throw only (HEAD) — no delivered/queued
  distinction, no ack/receipt. → FC-04 (minor).
- Media sends: verify-after-send preview from the same validated bytes (HEAD) — exemplary. → holds.
- Documents (PDF/DOCX): `WrittenDoc {path, bytes}` from the service return + viewer reveal (HEAD);
  no re-stat. → FC-03 (minor).
- Artifact render: save failure NON-FATAL by design with honest text (HEAD); success text derives from
  the `writeBinary` return (which IS the write observation). → FC-05 (no advancement lie; noted).
- Knowledge refute / memory / identity writes: approval-gated, no read-back (HEAD). → FC-06.
- Swarm dispatch / agent relay: approval-per-input + recorded + emitted (HEAD). → holds (intent path).
- MCP tools: proxied through the same `execute` choke point (HEAD path) but no MCP tool declares
  `readBack` — their success is the server's own result claim. → FC-08 (class note).

## G-01.3 Stream-persist gate (session transcript, `SessionService`, all HEAD)

- `persistMessage`: journal append FIRST (crash-safe JSONL, no-op without journal), then store write
  with ONE retry (transient SQLite busy/lock), `expectedPersisted` incremented ONLY on non-throw,
  `checkDivergence` after every write (HEAD).
- `checkDivergence`: O(1) count compare with tolerance 1; self-heal via `repairFromJournal` (re-drive
  missing suffix from journal by count alignment, duplicate-free for contiguous-tail loss) BEFORE any
  warning; diagnostic `session.divergence` at most once per session (HEAD).
- `appendForTask` / `append`: in-memory push + persist + row-id ride-back onto the transcript (`sm.id`)
  so re-adoption honours the watermark (HEAD). `persistTurn` FIRST then `memory.remember` with the ref
  at EVERY durable write (orchestrator, HEAD — order pinned in comments).
- Seal (`sealToolUses`, HEAD): every exit path writes the owed tool_result with per-call truth;
  supersede guard prevents cross-turn corruption (HEAD).
- Verdict: STREAM-PERSIST GUARDED (HEAD) — exemplary. This is the one effecting layer where HEAD
  already implements observe-before-assert end to end (journal = observation, divergence = detector,
  self-heal = repair).

## G-01.4 DB-write gate (repositories, HEAD — sampled, not exhaustively audited)

- `SessionService` store writes: covered by G-01.3 (journal + divergence + retry-once). (HEAD)
- `ContextLedger.persist`: best-effort try/catch-warn; hydrate falls back to last-good or re-derives;
  gauge never fatal to the run (HEAD). Meter-only state — a lost write re-derives next turn. → note
  N-01 (accepted best-effort, report-only).
- `EpisodeService.record`: try/catch via `report()` but-never-cascade (HEAD). A lost episode silently
  degrades future recall. → note N-02 (report-only).
- `WorkingMemoryService` plan/notes: try/catch via `reportWorkingMemoryFailure` (HEAD). Same class
  as N-02. → note N-02 scope.
- Full 17-repository write-path audit (did every repo observe its write?) is 3.5 persistence-scope,
  not claimed here.

## G-01.5 Approval-separated-from-execution (HEAD — full matrix in `04-approval-execution-separation.md`)

- Typed turns: `handleToolCall` → `approval.request` → abort re-check → lease → `execute` (HEAD).
- Live autopilot: approval SKIPPED by design; safety from allowlist (main: no device/file-write tools)
  + sandbox (worker: filesystem + OS) + audit-trail logging (HEAD). Separation N/A by policy — recorded.
- Swarm `AgentRunner.dispatch`: allowlist → registry check → PARSE_ERROR → loop guard → scope check →
  `deps.tools.execute` — NO approval call on this path (HEAD). Writes are scope-clamped
  (`clampCapabilities` run ceiling + per-agent grant + `inScope` subtree check) and `swarm_dispatch`
  itself is approval-gated per-input at the parent layer (HEAD). → P4-05 (cross-check, report-only).
- Channels (WA/TG bridges): bridge-internal sends are transport, not tool calls; agent-driven sends go
  through tools + approval (HEAD). WhatsApp `deny`-autonomy: destructive tools REFUSED without prompt
  (HEAD). → holds.

## G-01.6 Guard coverage summary (the X-08 map)

- X-08 = "write/edit success asserted without read-back observation" (state graph, forbidden).
- In HEAD: X-08 guard ABSENT at the dispatch choke point (no `readBack` token anywhere in HEAD
  product code) — every tool success is asserted on `isError === false`.
- In TREE: X-08 guard PRESENT but PARTIAL — choke-point enforcement + contract + 2 file-tool
  implementations. All other effecting tools still assert on `isError === false`.
- Therefore: probe-2's `readBack` token now matches (TREE), but the guard is NOT proven end-to-end
  (no failure-injection proof that a silent write failure becomes visible; no `effect_unobserved`
  emission evidence in logs; TREE code paths have no committed tests). Findings FC-01..FC-08 in
  `02-false-completion-findings.md` record each advance-without-observation class with step /
  expected / actual. No X-08 occurrence was OBSERVED executing (no log of a silent failure advancing);
  the findings are guard-absence findings (the advance WOULD be silent), not incident reports —
  except where HEAD already observes (E-04/E-06/E-11 hold).
