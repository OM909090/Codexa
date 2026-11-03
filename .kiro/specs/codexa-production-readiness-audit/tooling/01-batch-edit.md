# 01 — Batched-edit verdict (bugfix.md 2.13, design §6.2)

Requirement: batched edits with per-file diffs, atomicity note, rollback pointer;
destructive excluded. Preservation: single-file edit unchanged where batch N/A.

Method: static only. `git show HEAD:<path>` vs working tree. No live runs.

## HEAD-vs-TREE attribution

- HEAD (`58ffaec`) has **NO** batched-edit primitive. Proof:
  - `git show HEAD:src/main/agent/tools/builtin/FileTools.ts | grep edit_many|edits` → empty.
  - HEAD tool names: `read_file,write_file,edit_file,list_dir` only (4 tools).
  - HEAD `edit_file` is single-file `path/oldText/newText` exact-once only.
  - Task-1 record ("NO batched-edit primitive") HOLDS for HEAD. Confirmed.
- TREE **adds** `edit_many`. Proof:
  - `src/main/agent/tools/builtin/FileTools.ts` (M): `const editMany: Tool`
    (`name:'edit_many'`, lines ~443-577) + `return [readFile,writeFile,editFile,editMany,listDir]`
    (5 tools). `git status` = `M FileTools.ts`; the primitive is a working-tree addition.
  - `src/shared/batchRead.ts` does NOT cover edits (reads only) — no shared edit contract.
  - `src/main/agent/Orchestrator.ts` (M, tree-only): `edit_many` `edits:[{path,…}]`
    harvested into `filesTouched` (lines ~1475-1483); `git show HEAD:…/Orchestrator.ts |
    grep edit_many` → empty. Adoption wiring is tree-only.
  - `src/renderer/main/lib/format.ts` (M, tree-only): `edit_many` describeTool branch
    (`Edited N files`); HEAD `grep edit_many format.ts` → empty.
  - `src/__tests__/tool-routing.test.ts` (M): re-baselined token budgets for `edit_many`
    (+~200 measured) — presence costed, not behavior-proven.
  - Preservation pin updated in TREE to
    `[edit_file,edit_many,list_dir,read_file,write_file]` — 27/27 PASSED this task,
    so P5-06 (3.5) is CLOSED by the tree test itself.

## E-01..E-10 verdict table

| ID | Check | Evidence | Verdict |
|----|-------|----------|---------|
| E-01 | Edits array in one call (≤20) | `inputSchema.edits: array [{path,oldText,newText}] required:[edits]`; `rawEdits.length>20 → Too many edits (max 20)`; empty → `Provide edits` error | HOLDS (TREE-only) |
| E-02 | Per-file diffs | Phase-2 `outcomes`: `✓ path (~+A/-R lines)` per file; validation failures name every `edit #i (path): reason`; partial `Batch partially applied (i/N landed)` lists each outcome. Per-file granularity in RESULT TEXT. Structured `TimelineDiff[]` NOT populated by this tool (no `diff` emitter found in `src/main/**` — see C-06). | HOLDS-as-text / GAP-as-structured (text diffs present; card `diffs` array path unproven) |
| E-03 | Atomicity note | `ALL-OR-REPORT`: Phase 1 validates EVERYTHING; `failures.length>0 → NOTHING was written` + `Batch validation failed — NOTHING was written (V/N valid)`. Honest caveat: mid-batch I/O failure STOPS with partial application (`Batch partially applied (i/N landed)`) — validate-atomic, not apply-atomic. Comment + user text both state this. | HOLDS (documented all-or-report; partial-I/O case visible, never silent) |
| E-04 | Rollback pointer | Outcome list = rollback pointer (each landed edit named in order) + `captureBeforeWrite(target,updated,input)` per landed edit feeding the generation snapshot keyed by `__taskId` (revertable generation, `src/shared/ipc.ts:RevertableGeneration`). Comment states this explicitly. | HOLDS (pointer + snapshot hook; restore path itself belongs to generation-revert, not this task) |
| E-05 | Destructive excluded | Every edit needs exact-match `oldText` (non-empty, exactly-once); `cannot express "delete these files"` (comment); `destructive:true` (approval covers the set); `workspaces:[assistant,code,telegram]` (whatsapp excluded, same as `edit_file`); same jail + PathValidator as `edit_file` (`resolveJailed(p,baseDir,full,'write')`, size cap `MAX_READ_BYTES`) | HOLDS — bulk-deletive inexpressible by construction |
| E-06 | Jail / approval / routing parity | `fullAccessFor` + `rootFor` + `resolveJailed…write` identical to `edit_file`; whatsapp never Full-Access (`isHardIsolatedWorkspace`); approval via `destructive:true`; `filesTouched` harvest parity (Orchestrator tree-only) | HOLDS |
| E-07 | Observe-before-assert | `edit_many.readBack(input)` re-reads every touched file, `content.includes(newText)` else `{observed:false}`; registry enforces for all three mutating file tools (`for [write_file,edit_file,edit_many] readBack is function` — preservation pins). `readBack` itself present-in-tree, behaviorally UNPROVEN by committed execution test (same class as P4-01 — see E-10). | HOLDS-as-declared / UNPROVEN-as-behavior |
| E-08 | Timeout / parallelism | NO explicit `timeoutMs`/`parallelSafe` on `editMany` (grep → only `read_file:30s` + `list_dir:15s` carry pins). ⇒ `isParallelSafe→false` (serial mutations — preservation pins `not.toBe(true)`, CORRECT) + registry `DEFAULT_TIMEOUT_MS=30_000` fallback (`ToolRegistry.ts:10,283`). 30 s for up to 20 validate+write+snapshot ops is affordance-tight on slow disks. | HOLDS-with-note (serial correct; timeout implicit — P6-04) |
| E-09 | Single-file preservation | `edit_file` body untouched in shape (exact-once, NUL/10 MiB guards, missing-content refusal); preservation `write→read-back→edit identical effects` (8 seeded iters) PASSED | HOLDS |
| E-10 | Committed behavior tests | Presence pinned (metadata, schema `edits`, `readBack` declared, routing budgets). NO committed test EXECUTES `edit_many.run` (success / validation-failure / partial-I/O / readBack-false paths) with seeded files; NO `batchRead` unit tests (`grep batchRead src/__tests__` → none). Presence ≠ proven. | GAP-process (P6-05; 3.10 must require execution proof, never token presence) |

## Verdict

**Batched editing: HOLDS-as-capability (TREE-only), UNPROVEN-as-behavior.**
The primitive exists with the right contract (edits array ≤20, validate-all-first,
per-file text outcomes, rollback via outcome list + generation snapshot, deletive
inexpressible, jail/approval parity, readBack declared, serial). HEAD has none of it —
any HEAD multi-file edit is sequential singles by necessity. What is missing is
committed EXECUTION proof (no `edit_many.run` test, no structured-diff emission proof,
implicit 30 s budget unmeasured). New blockers P6-02/P6-04/P6-05 carry this; adoption
gaps (no `write_many`, minimal-catalog absence, guidance wording) live in `03`.
