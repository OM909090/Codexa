# 00 — Batch reading verdict (bugfix.md 2.13, design §6.1)

Requirement: multi-file single-call reads with file set + ranges + redaction,
per-file content, single trace id. Preservation: single-file reads unchanged.

Method: static only. `git show HEAD:<path>` vs working tree. No live runs.

## HEAD-vs-TREE attribution

- HEAD (`58ffaec`) **HAS** batch read. Proof:
  - `git show HEAD:src/main/agent/tools/builtin/FileTools.ts` lines ~200/282/333/386:
    4 tools only (`read_file,write_file,edit_file,list_dir`), but `read_file`
    description already `one OR many … MANY at once with paths (an array, up to 20)`,
    schema has `paths: array ≤20`, run does `many.slice(0,20)`, waves
    `i += BATCH_READ_CONCURRENCY` with `BATCH_READ_CONCURRENCY=6` + `MAX_BATCH_TOTAL_BYTES=5MiB`
    defined inline at file top.
  - So "no batched-edit primitive / no ToolCard in HEAD" (task-1 record) does NOT
    extend to batch READS — reads were the one healthy leg. Confirmed.
- TREE **keeps + refactors** batch read. Proof:
  - `src/shared/batchRead.ts` (UNTRACKED, `??`): new single-source contract —
    `BATCH_READ_MAX_FILES=20`, `BATCH_READ_CONCURRENCY=6`,
    `MAX_BATCH_TOTAL_BYTES=5MiB`, `planBatchRead/splitWaves/batchOmittedNote/batchBudgetReached`.
  - `src/main/agent/tools/builtin/FileTools.ts` (M): imports
    `{BATCH_READ_CONCURRENCY,BATCH_READ_MAX_FILES,batchBudgetReached,splitWaves}`
    from `@shared/batchRead`; comment says renderer reconcile + tests plan against
    SAME numbers, never a drifted copy.
  - `src/renderer/main/views/CodeWorkspace.tsx` (M): `reconcileWithDisk` now
    `for (const wave of splitWaves(wanted,BATCH_READ_CONCURRENCY))` + `Promise.all`
    per wave; HEAD version was `for (const path of paths) await codexa.readFile(path)`
    (sequential N IPC round-trips) — see `git show HEAD:…/CodeWorkspace.tsx` lines 291-310.
  - Zero dedicated `batchRead` unit tests (`grep batchRead|BATCH_READ src/__tests__` → none).
    Contract is exercised indirectly via preservation batch oracle (below).

## B-01..B-10 verdict table

| ID | Check | Evidence | Verdict |
|----|-------|----------|---------|
| B-01 | File set in one call (`paths` array) | `FileTools.ts:read_file inputSchema.paths array ≤20`; run `many.length>0 → batch mode wins` | HOLDS (HEAD + TREE) |
| B-02 | Cap 20 enforced + omission note | `many.slice(0,BATCH_READ_MAX_FILES)` + `… N more path(s) omitted (max 20 per call)` | HOLDS |
| B-03 | Bounded waves-of-6 | `splitWaves(capped,6)` + `Promise.all` per wave; shared contract `splitWaves` | HOLDS |
| B-04 | 5 MiB cumulative budget + note | `batchBudgetReached(total)` short-circuit + `… N file(s) omitted (batch size budget reached…)` | HOLDS |
| B-05 | Per-file content under `=== p ===` | `` `=== ${p} ===\n${await readOne(…)}` `` | HOLDS |
| B-06 | Per-file failure inline, rest intact | `` `=== ${p} ===\n[error: …]` `` catch per file; batch `isError` falsy | HOLDS |
| B-07 | Ranges (`offset`/`limit`) | `readOne(rel,base,offset,limit)` with `[lines a–b of N]` note; schema `Single-file only`; batch calls `readOne(p,base,undefined,undefined)` | HOLDS-as-designed (ranges single-only; batch+range NOT combined — by design, ranges slice one large file, batches list many files) |
| B-08 | Redaction | `grep redact FileTools.ts → none`. Secrets handled at other layers: `ToolRegistry.ts:189-191` trace logs name+duration ONLY never input/result body; `logEvent` truncates; `PathValidator` protected-path blocklist + `fullAccessFor` jail; `ShellTools` `scrubSecretEnv`. Content itself passes verbatim (must — a read that masks would corrupt review). | HOLDS-with-note (transport/log redaction, not content masking; no secret in evidence; audit-output redaction still belongs to 3.9) |
| B-09 | Single trace id | No `traceId` field anywhere in tool infra (`grep traceId → none`). Trace = `AgentEvent {taskId,workspace,toolId}` (`src/shared/types.ts:540-541` `tool_call/tool_result`); batch = ONE `tool_call` (one `toolId`) under one `taskId`; orchestrator `handleToolCall` emits `tool_call` then `tool_result` paired by `toolId`; seal keeps `results` 1:1. | HOLDS-as-designed (one call ⇒ one `toolId` under one `taskId`; no separate batch-UUID — card does NOT surface the id, see C-10) |
| B-10 | Single-file preservation | Preservation suite: single `read ≡ fs.readFileSync` (12 seeded iters, determinism re-read), `offset/limit` note, `read.description MANY\|batch`, schema contains `paths`, `parallelSafe:true`, `timeoutMs:30_000`, whatsapp-visible jailed | HOLDS — 27/27 preservation PASSED this task (incl. batch oracle `=== p ===` + missing-file `[error:]`) |

## Second batch primitive (parity note, not a gap)

- `src/main/agent/tools/builtin/DocumentTools.ts:read_document`: ONE-or-MANY with
  `paths` array `≤20` (`MAX_BATCH=20`), each under `=== path ===`, inline `[error:]`,
  tested (`document-tools.test.ts: read_document paths [a.pdf,b.docx]`). Same shape as
  file batch, for PDF/DOCX/text. No waves/budget (extraction-bound, not text-bound).
  Consistent, not drift.

## Renderer batch vs single-call batch (adoption boundary — details in `03`)

- TREE `reconcileWithDisk` is **concurrent waves** (N `codexa.readFile(path)` IPC calls
  in `Promise.all` waves of 6 + debounce coalesce), NOT one `fileReadBatch` IPC.
  `src/preload/index.ts: readFile:(path)=>invoke(IPC.fileRead,path)` — single-file IPC
  only. So the AGENT tool has single-call batch; the RENDERER reconcile has wave-batched
  singles. No `fileReadBatch` IPC exists. Recorded as A-02, not re-rowed here.

## Verdict

**Batch reading: HOLDS (HEAD + TREE).** File set + per-file content + inline errors +
cap/waves/budget + single-call/single-`toolId` all present in HEAD and preserved in TREE;
TREE adds the shared contract + wave-batched renderer reconcile. Ranges single-only by
design; redaction at transport/log layer (content verbatim by necessity). No new blocker
for the read leg itself; adoption gaps (renderer IPC, model guidance) live in `03`.
