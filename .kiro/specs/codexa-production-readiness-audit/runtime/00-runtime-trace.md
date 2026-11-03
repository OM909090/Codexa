# Task 3.4 trace T-01 — Ordered agent-runtime chain with observation checkpoints (read-only)

Chain (design Fix §4): user input → session → context → memory → model → stream → tool →
approval → execution → result → next step. Checkpoint = the observation that must exist after
each EFFECTING step (tool, stream persist, DB write, file write, message send) before the loop
may assert success or advance. Attribution: HEAD = committed baseline (`git show HEAD:<path>`),
TREE = uncommitted working-tree addition. No code changed.

## T-01.1 User input → session binding

- Entry: typed turn (`ChatService.start`), voice island turn, channel inbound (WhatsApp/Telegram
  bridge), swarm dispatch, subagent `childCreated` (non-destructive), live steer injection.
- Binding: `sessionIdForScopeKey(scopeKey)` stamps task→session (`src/shared/types.ts`, HEAD);
  bare/channel keys unstamped; `parseSessionWorkspace` fails closed (garbage→undefined, never
  assistant). `ChatService` emits task meta from the same helper the orchestrator uses, so the two
  emitters cannot disagree (`src/main/chat/ChatService.ts:449-453`, HEAD).
- Subagent sessions: `parentOf` guard — child never wipes the live window; `session:deleted`
  → cache-drop (FK-safe) → fresh resolve (`mapping/02-state-graph.md` S-04, HEAD).
- Checkpoint: session id stamped on every orchestrator event through the single `emit()` funnel
  (`Orchestrator.ts` `private emit`, HEAD) — a new event type cannot ship unattributed.
- Verdict: BINDING OBSERVED (HEAD). No advance-without-binding path found.

## T-01.2 Session → context assembly

- Assembler: `ContextAssembler.assemble` builds system messages + digest + plan + notes + knowledge
  blocks from durable memory (`src/main/agent/context/`, HEAD). Budget: `volatileBudget`,
  `triviality` (CORE-tools-only tier for trivial first turns), `handoff` (pure bridge over digest +
  plan + episode summaries, no LLM call — cannot fail).
- Fencing: memory-derived blocks via `frameUntrusted` at assembly (healthy leg, probes `02` I-1/I-2/I-7,
  HEAD). Tool results / web / MCP / contact messages NOT fenced at source (P3-05, report-only class).
- Checkpoint: `measureContext()` before each step; forced mid-run compaction when the durable history
  is balanced (results turn landed) — fold + LLM summary + fresh system prompt + ledger record
  (`Orchestrator.ts` mid-run compaction block, HEAD).
- Verdict: ASSEMBLY OBSERVED (HEAD). Fence-at-source gap is P3-05 (3.3), not a 3.4 false-completion
  verdict — reachability into instruction-following is recorded in `03-state-intent-isolation.md` R-03.

## T-01.3 Context → memory (recall) → model request

- Recall: `memory.recall(memKey)` verbatim window (2500 msgs) + structured digest (anchored iterative
  summary: Session intent / Files touched / Tools used / Decisions / Recent activity / Next steps),
  plan (`WorkingMemoryService`), episode experience (`EpisodeService.experienceFor`, scope-gated for
  isolated workspaces — HEAD). Knowledge gateway legs gated per store (owner vs external, HEAD).
- Rebuild: `rebuildMessages()` reconstructs the request FROM durable memory on every recoverable
  resume (HEAD) — the seal wrote the truth to memory; rebuilding carries it into the resume (comment
  at `Orchestrator.ts` resume driver, HEAD). Without memory, `rebuildMessages()` collapses to the
  prompt and the run reuses `messages` (documented, HEAD).
- Checkpoint: request rebuilt from durable memory, not from the possibly-unbalanced in-memory closure
  array (HEAD). Retained vision frame re-attached (in-memory only, newest per scope, LRU — HEAD).
- Verdict: RECALL+REBUILD OBSERVED (HEAD), with one gap: image-free durable history means a rebuild
  SAYS "Screen captured" while carrying no image — mitigated by retained-frame re-attach (HEAD), noted
  as residual, not a finding.

## T-01.4 Model → stream → tool_call emission

- Stream: `provider.stream(messages, toolDefs, signal, callOpts)`; text coalesced (~50ms flush, order
  preserved); artifact tool input mirrored to the pane via `artifactStreamAdvance` (monotonic deltas,
  preview-only — authoritative value is the provider's completed tool input; `artifactStream.ts`, HEAD).
- Tool-call parsing: `tool_input` delta attribution guarded — unattributable deltas recorded as
  `ambiguousToolInput` and reported once, never guessed across parallel calls (cross-wire fix, HEAD).
  Malformed argument JSON (`PARSE_ERROR_KEY`) → clear error, never executed with empty/default args
  (HEAD). Mangled MCP names resolved to canonical unique match only; ambiguous never guessed
  (`ToolRegistry.resolve`, HEAD).
- Pre-pass per call (order-preserving): input-size cap (512 KiB), loop verdict, Full-Access bypass
  NEVER for malformed calls and NEVER in hard-isolated workspaces (HEAD).
- Checkpoint: `tool_call` event emitted per call BEFORE execution; malformed/unknown/denied calls get
  a `tool_result` error + `tool:failed` WITHOUT executing (HEAD).
- Verdict: STREAM→CALL OBSERVED (HEAD). Stream-advance gating: provider stream chunks are NOT
  persisted as transcript rows; only completed assistant/tool_result turns persist via `persistTurn`
  + `memory.remember` (HEAD) — stream advance does NOT outrun persistence. Artifact pane preview is
  explicitly non-authoritative (HEAD). No stream-without-checkpoint finding.

## T-01.5 Tool → approval → execution → result (the effecting core)

- Gate order in `handleToolCall` (`Orchestrator.ts:2431+`, HEAD): lazy-group intercept → name repair
  → scope injection (model `__`-keys stripped first: no scope/identity spoofing) → `tool_call` emit
  → live-role/tool catalog gate → `has()` check → PARSE_ERROR check → `isDestructive` classify →
  approval service (`this.approval.request`, HEAD) → abort re-check → lease acquire → `tools.execute`.
- Approval separated from execution (HEAD): `ApprovalService` parks a Promise keyed
  `${taskId}:${toolId}`, emits `tool:approval-request`, resolves on `respond()` / cancel / abort /
  supersede / 5-min timeout — the orchestrator only executes AFTER `approved === true`, and re-checks
  `signal.aborted` in the approval→execution gap (HEAD). Full detail in `04-approval-execution-separation.md`.
- Execution choke point: `ToolRegistry.execute` (HEAD + TREE additions): workspace AUTHORIZATION
  (`__workspace` validated, fail-closed — HEAD), abort check, dispatch trace (`tool/start`), INTENT
  SNAPSHOT freeze (TREE-only), `tool.run`, readBack gate (TREE-only, only for tools declaring it),
  outcome log (`tool/end|error|effect_unobserved` — HEAD + TREE), catch→visible error (HEAD).
- Retry: `AgentRunner.dispatch` retries TRANSIENT failures only (`isTransient`, bounded `TOOL_RETRIES`,
  300ms ladder; logical errors go to the model to adapt — HEAD). Auto-resume driver: recoverable stops
  only, capped `maxResume` (default 2), provider-retries-exhausted short-circuit, token-budget-exhausted
  short-circuit, per-resume notice (HEAD). LoopDetector + TokenBudget hoisted per-TASK (not per-attempt),
  so resumes cannot mint a fresh budget (HEAD).
- Result path: `tool_result` emitted (secret-redacted copy for UI), ordered slot filled, live-context
  cap + redaction, frame retention, balanced `resultsTurn` pushed to `messages`, COMPACT copy persisted
  (`persistTurn` FIRST for the row id, then `memory.remember` — order pinned at every durable write,
  HEAD), mid-run compaction check at the one safe point (HEAD).
- Verdict: APPROVAL→EXECUTION→RESULT OBSERVED (HEAD), with the observe-before-assert gate present
  ONLY as TREE code for 2 tools — see `01-observe-before-assert.md` and FC findings in
  `02-false-completion-findings.md`.

## T-01.6 Result → persist (stream persist / DB write / file write / message send)

Per effecting step (detail in `01-observe-before-assert.md`):

| # | Effecting step | Observation checkpoint | Attribution | Verdict |
|---|----------------|------------------------|-------------|---------|
| E-01 | file write (`write_file`) | `readBack`: re-stat + byte-size match | TREE (type + 2 impls) | GUARDED-in-tree, UNGUARDED-in-HEAD → FC-01 |
| E-02 | file edit (`edit_file`) | `readBack`: re-read + replacement-present | TREE | GUARDED-in-tree, UNGUARDED-in-HEAD → FC-01 |
| E-03 | shell exec (`run_command`) | none (no `readBack`; exit/output text IS the result) | — | NO GATE → FC-02 (report-only; output-as-evidence is the implicit observation) |
| E-04 | message send WA text | `sendMessage → boolean delivered/queued`; queued reported honestly, throw → `isError` | HEAD | OBSERVED (HEAD) — no false completion; queued≠delivered distinguished |
| E-05 | message send TG text | `await tg.sendMessage` resolve vs throw → `isError` | HEAD | OBSERVED-AS-RETURN (HEAD); no ack/receipt beyond transport resolve → FC-04 (minor, report-only) |
| E-06 | media send (WA/TG) | verify-after-send: preview rebuilt from the same validated bytes attached for the agent to SEE | HEAD | OBSERVED (HEAD) — exemplary |
| E-07 | document create (PDF/DOCX) | `WrittenDoc {path, bytes}` returned + viewer reveal; no re-stat | HEAD | RETURN-OBSERVED (HEAD); no independent read-back → FC-03 (minor) |
| E-08 | artifact render + save | persist failure NON-FATAL by design (pane already has it); success text claims "saved <path>" from `writeBinary` return | HEAD | MIXED → FC-05 (success text asserts save from the write return — that IS the observation; failure path honest) |
| E-09 | knowledge refute / memory write / identity write | approval-gated (destructive:true); no `readBack`; store write inside service | HEAD | NO GATE → FC-06 (report-only) |
| E-10 | swarm dispatch / agent relay | `swarm_dispatch` destructiveFor-per-input (approval); relay recorded + emitted on `agent:comm`; target runs via same `chat.start` path | HEAD | OBSERVED (HEAD) — intent object carried verbatim (see T-01.7) |
| E-11 | stream persist (turn → session transcript) | `persistTurn` FIRST, then `memory.remember` with row id; journal append BEFORE store write; `expectedPersisted` incremented only on non-throw; `checkDivergence` + journal self-heal | HEAD | OBSERVED (HEAD) — exemplary dual-write + detect + repair |
| E-12 | ledger persist (context meter) | best-effort try/catch warn; hydrate falls back to last-good or re-derive | HEAD | BEST-EFFORT (HEAD) — failure never fatal; gauge re-derives → no finding (report-only note N-01) |
| E-13 | episode record | try/catch via `report()` (but-never-cascade) | HEAD | BEST-EFFORT (HEAD) — loss degrades future recall silently → note N-02 (report-only) |

## T-01.7 Intent preservation across retries

- Registry INTENT SNAPSHOT (TREE-only): `Object.freeze({...input})` at dispatch; run + readBack hold
  the frozen snapshot; a mutating tool throws inside the try → visible error (TREE). Verified: no
  builtin mutates its input (TREE comment claims grep-verified; this task did not re-grep every tool —
  recorded as TREE claim, not independently proven).
- Orchestrator resume (HEAD): `rebuildMessages()` from durable memory + seal (`sealToolUses`) writing
  per-call TRUTH (completed calls keep their real result with a do-not-repeat prefix; only never-ran
  calls marked failed) to BOTH memory and transcript; supersede guard skips the seal when another task
  took over (HEAD). Resume re-derives from memory before EVERY recoverable resume (HEAD).
- Swarm (HEAD): run goal recorded as the shared document's first entry — every agent inherits the same
  statement of intent instead of a paraphrase of a paraphrase (`SwarmService.ts:816-818`, HEAD).
  `AgentRunner.dispatch` reuses the SAME `input` object across `TOOL_RETRIES` attempts (no mutation by
  the registry in HEAD — TREE freeze not present on this path's registry? The registry IS shared, so
  TREE freeze covers swarm retries too once adopted; in HEAD no freeze exists).
- Agent relay (HEAD): `intent` string carried verbatim (trimmed + 8000-char cap) + explicit provenance
  wrap (`wrapPrompt`: provenance header + explicit absolute file paths + TASK line), so the target never
  parses paths out of prose (HEAD). Target-session binding validated (`MULTI_SESSION_WORKSPACES` +
  `parseSessionWorkspace` match, else fall-through — HEAD). Per-session target lock (`targetKey`
  includes session) prevents cross-session leak/serialize (HEAD).
- Verdict: INTENT PRESERVED (HEAD) at the orchestrator/swarm/relay layers; input-object immutability
  at the dispatch choke point is TREE-only → FC-07 (report-only; no mutating builtin found, so no
  observed corruption — the gap is absence of the structural guarantee in HEAD).

## T-01.8 Next step gating (advance rules)

- Tool results feed the next reasoning step ONLY as a balanced `resultsTurn` (assistant tool_use +
  user tool_result); unbalanced histories are sealed (HEAD) and `repairToolPairs` heals persisted trails
  on read (HEAD). A superseded/cancelled batch NEVER writes its results into shared memory (HEAD) —
  the seal writes the "interrupted" truth instead.
- Stream advance gated on persisted checkpoint: the loop persists the assistant turn BEFORE executing
  its tools (`assistantRef` → `remember`, HEAD) and persists the compact results turn before the next
  model step (HEAD). There is no path where the next provider call consumes un-persisted tool effects
  except `ephemeralPrompt` runs (island welcome `say`), which are deliberately non-durable and excluded
  from sealing by design (HEAD) — recorded, not a finding.
- Verdict: NEXT-STEP GATED (HEAD), except where the effect observation itself is missing (FC-01..FC-06)
  — the loop advances on `result.isError === false`, which for unguarded tools is the tool's own claim.
