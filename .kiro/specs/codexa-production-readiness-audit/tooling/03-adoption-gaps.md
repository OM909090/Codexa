# 03 — Adoption gaps: sequential-instead-of-batch findings (design §6.4)

Adoption rule: any multi-file task using sequential single-file calls instead of batch
is flagged as a tooling-gap finding until batch is available in that workflow.

Method: static only. Each item: workflow → sequential evidence → batch availability →
verdict. HEAD-vs-TREE where it matters. No live runs.

| ID | Workflow | Sequential evidence | Batch available? | Verdict |
|----|----------|---------------------|------------------|---------|
| A-01 | Agent multi-read (model choice) | Model MAY issue N `read_file{path}` singles (valid: `anyOf[path,paths]`); orchestrator runs consecutive parallel-safe reads CONCURRENTLY (`Orchestrator.ts:1450-1453,1600-1613` — N singles in ONE turn, not N turns) | YES — `paths` ≤20 documented (`MANY at once… Use instead of path for batch reads`) | NO-GAP (guidance-adoption only: prompt teaches "batch independent calls into ONE step" (`systemPrompt.ts:219-222,325`) but never names `paths`/`edit_many`. P6-06 hygiene) |
| A-02 | Renderer reconcile re-reads | TREE wave-batched singles: `for wave of splitWaves → Promise.all(codexa.readFile(path))` (`CodeWorkspace.tsx:325-350`); preload `readFile:(path)=>invoke(IPC.fileRead,path)` single-only; HEAD was fully sequential (`for path await`). No `fileReadBatch` IPC, no `read_file{paths}` reuse from renderer | NO (renderer↔main IPC) — batch exists only at agent-tool layer | TOOLING-GAP (moderate, P6-01): N IPC round-trips per reconcile; coalesce+debounce mitigate, do not remove. Fix direction: `fileReadBatch` IPC or tool-reuse (3.9-only-if-policy) |
| A-03 | Renderer single opens | `openFile/showDoc/loadDoc: await codexa.readFile(path)` ×3 sites (`CodeWorkspace.tsx:567,809` + `526`); `loadTree/getFileTree` separate | NO for singles-by-nature (one tab = one file — batch N/A) | NO-GAP (single-file correct; preservation 3.7 covers) |
| A-04 | Batched edits (model choice) | Model MAY issue N `edit_file` singles; no rewrite/redirect; `edit_many` CORE (not lazy — `toolGroupOf→null` ⇒ always offered) with `prefer over N sequential` description | YES (TREE-only; HEAD: NO — sequential forced) | NO-GAP-in-TREE / GAP-in-HEAD. Tree risk: minimal-catalog (`MINIMAL_TOOL_NAMES`: `read/write/edit/list/search/run` — `edit_many` ABSENT) strands small-window models on singles (P6-06) |
| A-05 | Batched writes (create many files) | `write_file` single `{path,content}` only; `grep write_many → none`; `create_pdf/create_docx` singles | NO — no `write_many` by design (each write = full content; batching N full contents into one call is wire-abuse, not savings) | NO-GAP (correctly absent; "triple-batch" = three cards, not a combined op — see C-08) |
| A-06 | `offset/limit` + `paths` combined | Batch path calls `readOne(p,base,undefined,undefined)` — ranges dropped in batch mode; schema `Single-file only` | NO by design (one large file ⇒ range; many files ⇒ batch; orthogonal) | NO-GAP (documented; no silent drop — schema says single-only) |
| A-07 | Orchestrator parallel-safe batch | Consecutive parallel-safe READS run concurrently; mutations serial in place; never reorders across non-parallel (read-after-write observes write) | YES — complementary (turn-level concurrency for singles + call-level batch for file sets) | NO-GAP (both layers present; `edit_many` correctly NOT parallelSafe) |
| A-08 | `read_document` batch waves | `read_document{paths}` slices `many.slice(0,20)` then `documents.readDocuments` — no `splitWaves`/budget at tool layer (extraction-bound) | PARTIAL (cap+headers+inline errors, no waves/budget) | NOTE-only (consistent shape; extraction cost dominates — no finding) |

## Summary

- TRUE tooling-gap: **A-02 only** (renderer reconcile IPC has no batch; N round-trips).
- HEAD-era gaps CLOSED by tree: batch reads (already HEAD), `edit_many` (tree-add),
  `ToolCard` shared component (tree-extract), `filesTouched` harvest (tree-add).
- Remaining adoption work is GUIDANCE (A-01/A-04: name `paths`/`edit_many` in the
  batching rule; add `edit_many` to minimal catalog) — P6-06 hygiene, report-only.
- No destructive change proposed. All items carry HEAD-vs-TREE so 3.8 can rank
  against whichever tree the owner adopts.
