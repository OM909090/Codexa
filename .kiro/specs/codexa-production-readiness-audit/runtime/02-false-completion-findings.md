# Task 3.4 false-completion findings FC-01..FC-08 (read-only, report-only)

Rule: log ANY advance-without-observation as a false-completion finding with step / expected /
actual (tasks.md §3.4). Bug_Condition clause: `successAsserted AND NOT effectObserved`.
Attribution: HEAD = committed baseline, TREE = uncommitted working-tree addition. No code changed.
Severity hints are advisory words for 3.8 ranking, not P0–P4 ranks.

## FC-01 — File write/edit success asserted without read-back in HEAD (X-08 core)

- Step: agent `write_file` / `edit_file` → `ToolRegistry.execute` → `run` returns success →
  orchestrator advances (`toolResults[idx]`, `resultsTurn`, next model step).
- Expected (design Fix §4): read-back observation (bytes on disk / replacement present) before
  asserting success; unobserved success → visible error, never silent advance.
- Actual: in HEAD, no `readBack` token exists in `types.ts` / `ToolRegistry.ts` / `FileTools.ts`
  (0 hits each at HEAD, verified). A `fs.writeFile` that threw INSIDE `run` returns `isError:true`
  (caught — honest), but a write that reports success while bytes never land (denied write racing a
  success return, full disk after open, jail-target swap) advances silently: nothing re-stats.
  In TREE, `write_file.readBack` (re-stat + size match) and `edit_file.readBack` (re-read +
  replacement-present) + choke-point enforcement exist — guard present-in-tree, unproven (no
  failure-injection proof, no committed tests, no `effect_unobserved` log evidence).
- Class hint: major (the canonical false-completion path; TREE guard narrows but does not close
  without proof). Matrix rows: 4 (agent-orchestration, CB-02), 5 (tool-execution, CB-03),
  23 (filesystem, CB-03). → blocker P4-01.

## FC-02 — Shell exec has no independent observation gate (output-is-evidence only)

- Step: `run_command` → sandbox/deny-scan → exit/output text → `isError:false` → advance.
- Expected: observation independent of the tool's own claim (exit code / output hash check-back).
- Actual: the command's output text IS the result — there is no second read of the effect (a command
  that claims success while its side effect failed, e.g. `mkdir` raced, deploy partially applied,
  is indistinguishable from success at this layer). Mitigations in HEAD: idempotent-recovery design
  (preservation 3.8), deny-scan, sandbox. No `readBack`. Same in TREE.
- Class hint: moderate (report-only; per-command read-back is generally infeasible — the honest fix
  is command-specific verification prompts, not a generic gate). Rows 5, 24. → P4-02 (note class).

## FC-03 — Document create asserts from the service return without re-stat

- Step: `create_pdf` / `create_docx` → `documents.createPdf/createDocx → WrittenDoc {path, bytes}` →
  "Created … (N bytes)" + viewer reveal → advance.
- Expected: bytes-on-disk observation (re-stat) before asserting the created path + size.
- Actual: the byte count comes from the service's own return, not an independent re-read (HEAD; same
  in TREE). Failure path honest (throw → `isError`). No `readBack`. The viewer reveal shows the file
  through the viewer stack (a second read path in practice, but not asserted as an observation gate).
- Class hint: minor. Rows 5, 16. → folded into P4-02.

## FC-04 — Telegram text send has no delivered/queued distinction (resolve-only observation)

- Step: `telegram_send_message` → `await tg.sendMessage` → resolve = "Sent", throw = `isError`.
- Expected: ack/receipt observation (delivered vs queued vs lost).
- Actual: resolve-only (HEAD; same in TREE). Contrast WhatsApp text send (`sendMessage → boolean`,
  delivered-vs-queued honestly distinguished — HOLDS, no finding). A TG send that resolves while the
  message never lands (dropped after transport accept) advances as success. No `readBack`.
- Class hint: minor (transport-resolve is a real observation; the gap is receipt depth, not absence).
  Rows 5, 22. → folded into P4-02.

## FC-05 — Artifact render asserts "saved <path>" from the write return (failure path honest)

- Step: `render_document` → stream preview (non-authoritative by design) → `persist.writeBinary` →
  "Rendered … and saved <path> (N bytes)" → advance.
- Expected: persisted-checkpoint gating before the save claim.
- Actual: success text derives from the `writeBinary` return (that return IS the write observation —
  no lie in the success path). Save failure is NON-FATAL by design with explicit honest text
  ("save failed: …", HEAD). The pane preview is explicitly not the persistence claim (HEAD comment).
  No `readBack`, but the failure path cannot silently advance a save claim.
- Class hint: hygiene (noted, not a guard gap — the design is already observe-then-claim on success
  and honest on failure). Rows 5, 16. → no blocker; recorded for 3.8.

## FC-06 — Knowledge/memory/identity DB writes have no read-back gate (approval-gated, unwitnessed)

- Step: `knowledge_refute` / memory-plan / identity `remember` (destructive:true → approval) →
  service store write → success text → advance.
- Expected: row-in-DB observation before asserting the mutation.
- Actual: approval gates the mutation (HEAD) but nothing reads the row back (HEAD; same in TREE).
  A store write that silently drops (SQLite busy swallowed past the single retry, quota) advances as
  success. Session transcript writes are covered (G-01.3 journal+divergence); these stores are not.
- Class hint: moderate (report-only; single-source-of-truth drift risk couples with `03` S-01/S-02).
  Rows 6, 10, 11. → P4-03.

## FC-07 — Input-object immutability across retries is TREE-only (no observed corruption)

- Step: dispatch → `tool.run(input)` → transient-failure retry replays `input` (swarm `AgentRunner`
  reuses the same object across `TOOL_RETRIES`; orchestrator auto-resume rebuilds from memory).
- Expected (design Fix §4): intent object preserved across retries — retry replays ORIGINAL intent,
  not mutated partial state.
- Actual: in HEAD, no freeze exists; correctness rests on "no builtin mutates its input" (TREE comment
  claims grep-verified; this task did not independently re-verify every tool — recorded as TREE claim).
  No mutating builtin found in the sampled tools (FileTools/ShellTools/MessagingTools/DocumentTools
  read fields, never assign into `input` — sampled, HEAD). Orchestrator-level intent (goal/document/
  relay `intent` string) IS preserved in HEAD (T-01.7). So: no observed corruption, but no structural
  guarantee in HEAD.
- Class hint: minor (defense-in-depth; the TREE freeze is the right structural fix, pending adoption +
  tests). Rows 4, 9. → folded into P4-01.

## FC-08 — MCP / computer-use / transfer / skill-install effects unwitnessed (class note)

- Step: any MCP tool / `mcp__cua-driver__*` driver call / transfer upload / skill install → server's
  own result claim → `isError:false` → advance.
- Expected: effect observation at the choke point for third-party effects (highest-risk origin —
  couples with P3-05 unfenced-ingestion class).
- Actual: all flow through the same `execute` choke point (HEAD path — authorization + timeout +
  logging hold), but no MCP/driver/transfer tool declares `readBack` (HEAD and TREE). A proxied tool
  that returns success while its side effect failed advances silently. Quarantine breaker
  (3 consecutive failures → quarantine + disconnect) catches REPEATED failure (HEAD) but not a single
  false success.
- Class hint: moderate (report-only; generic read-back for arbitrary third-party effects is
  infeasible — the honest mitigations are P3-05 fencing + quarantine + per-tool verify prompts).
  Rows 8, 18. → P4-04.

## Non-findings (effecting steps that already observe — preservation-worthy, untouched)

- E-04 WhatsApp text send delivered/queued boolean (HEAD) — truthful advance distinction. HOLDS.
- E-06 media verify-after-send preview from validated bytes (HEAD) — exemplary. HOLDS.
- E-11 session transcript dual-write + journal + divergence + self-heal (HEAD) — exemplary. HOLDS.
- Approval→execution separation on typed/channel paths + abort re-check (HEAD). HOLDS.
- `sealToolUses` per-call truth + supersede guard + resume-from-memory rebuild (HEAD). HOLDS.
- No X-08 occurrence was OBSERVED executing (no log/incident of a silent failure advancing found in
  the read-only sweep) — the findings above are guard-absence findings, recorded with step/expected/
  actual per the task rule, not incident reports.
