# Task 3.7 tooling summary + verdicts (for the orchestrator)

## Artifact locations (all under `.kiro/specs/codexa-production-readiness-audit/tooling/`)

- `README.md` — index + static-only method + locked-test re-confirmation + preservation + red lines.
- `00-batch-read.md` — B-01..B-10 batch-read verdict (HEAD-vs-TREE, ranges/redaction/trace-id).
- `01-batch-edit.md` — E-01..E-10 batched-edit verdict (TREE-only `edit_many`, atomicity/rollback/destructive).
- `02-tool-call-cards.md` — C-01..C-12 card verdict (HEAD row → TREE shared card, evidence gaps).
- `03-adoption-gaps.md` — A-01..A-08 sequential-instead-of-batch findings (one true gap: A-02).
- `04-blockers.md` — P6-01..P6-06 (report-only candidates for 3.8) + P5-06 CLOSED.
- `05-tooling-summary.md` — this file.

Zero product files modified; zero test files modified; zero gates altered. No secrets collected.
No live batch runs; no user data touched. `tsc --noEmit` exit 0.

## The three verdicts

### Batch read: HOLDS (HEAD + TREE)

File set (`paths` ≤20) + per-file `=== p ===` content + inline `[error:]` + cap note +
waves-of-6 + 5 MiB budget note + single-call/single-`toolId` — present in HEAD
(`FileTools.ts` inline constants) and preserved in TREE (extracted to
`src/shared/batchRead.ts` single-source + renderer `reconcileWithDisk` wave-batched).
Ranges single-only by design; redaction at transport/log layer (content verbatim by
necessity); trace = one `toolId` under one `taskId` (no batch-UUID — card does not
surface it). Doc-batch parity (`read_document{paths}` ≤20, same headers). No new blocker
for the read leg. Details: `00`.

### Batch edit: HOLDS-as-capability, UNPROVEN-as-behavior (TREE-only)

`edit_many` (`edits:[{path,oldText,newText}]` ≤20, validate-all-first ALL-OR-REPORT,
per-file text outcomes, rollback via outcome list + `captureBeforeWrite` generation
snapshot, deletive inexpressible, jail/approval/whatsapp-exclusion parity, `readBack`
declared, serial) — ABSENT in HEAD (4 tools), PRESENT in tree (5 tools + orchestrator
`filesTouched` harvest + `describeTool` branch + routing budget). Missing: committed
EXECUTION tests, structured-diff emission, measured timeout (implicit 30 s). Details: `01`.

### Tool-call cards: HOLDS-as-rendering, GAP-as-evidence (TREE-extended)

Every read/edit/write (and every tool) emits the shared `ToolCard` (extracted from HEAD's
inline `ToolRow`, same importers via alias) with tool/inputs/file-set/status/output-summary;
batch legs for `read_file{paths}` (HEAD-era) AND `edit_many{edits}` (tree-added).
GAPS: no trace id surfaced (C-10a), no evidence link (C-07a), structured `diff` event
orphaned — renderer consumes, nothing emits (C-06a). Card proves occurrence, not position
or structure. Details: `02`.

## Adoption vs HEAD attribution (one table)

| Capability | HEAD (`58ffaec`) | TREE (working) | Delta class |
|------------|------------------|----------------|-------------|
| Batch read (`paths` ≤20, waves-6, 5 MiB) | PRESENT (inline consts) | PRESENT (shared `@shared/batchRead`) | refactor + contract-proofing |
| Batched edit (`edit_many`) | ABSENT (4 tools) | PRESENT (5 tools + harvest + label + budget) | ADDITION (unproven) |
| Tool card file (`ToolCard.tsx`) | ABSENT (inline `ToolRow`) | PRESENT (shared `ToolCard`, alias) | EXTRACT + extend (edit leg) |
| Multi-read card branch | PRESENT | PRESENT | retained |
| Multi-edit card branch | ABSENT | PRESENT | ADDITION |
| Renderer reconcile batch | sequential singles | wave-batched singles (no batch IPC) | improvement, not single-call |
| `readDocument` batch | (not checked vs HEAD) | PRESENT ≤20 | parity note |
| Preservation pin | 4-tool pin (per 3.2 record) | 5-tool pin, 27/27 PASS | P5-06 CLOSED |

## Adoption findings (design §6.4 rule)

- TRUE tooling-gap: **A-02 only** — renderer reconcile has no batch IPC (N round-trips
  per pass; coalesce/debounce mitigate). P6-01.
- HEAD-era gaps closed by tree: batch reads (was already HEAD), `edit_many`, shared card,
  `filesTouched` harvest.
- Guidance-only: batching rule never names `paths`/`edit_many`; minimal catalog lacks
  `edit_many` (small-window models strand on singles). P6-06.
- Correctly absent: `write_many` (A-05), batch+ranges combined (A-06). Singles-by-nature
  (one tab = one file) stay single. Details: `03`.

## New blockers (P6-01..P6-06, report-only — 3.8 ranks)

- P6-01 (moderate): no renderer batch IPC (A-02).
- P6-02 (moderate): `edit_many` unproven — no committed execution test (E-10; extends P4-01).
- P6-03 (moderate): card proves occurrence, not position/structure (C-06a/C-07a/C-10a).
- P6-04 (minor): `edit_many` implicit 30 s timeout unmeasured (E-08).
- P6-05 (hygiene, process): probe-6 passes on presence, not proof — 3.10 must require
  execution + injection + preservation proof (same class as P3-01).
- P6-06 (hygiene): batch primitives unnamed in prompt + absent from minimal catalog.
- P5-06 CLOSED: tree pin already includes `edit_many`, 27/27 green.

## Carry-forwards (explicit, nothing silently dropped)

- F-06 (3.2): CLOSED-in-TREE as capability; residuals are P6-01..P6-06 above.
- P4-01: extends to `edit_many.readBack`. P5-02: `edit_many` phase-2 is the batched
  instance of user-file non-atomicity (noted, not re-rowed).
- 3.8 inputs: score P6-01..P6-06; close P5-06; rank F-06 as closed-with-residuals.
- 3.10 caution: exploration 6/7 (probe 7 fails by design until 3.8); probe-6 PASS must
  NOT be read as batch-tooling PROVEN — require seeded execution (batch read oracle
  exists; `edit_many.run` oracle missing), failure-injection (`edit_many` validation /
  partial-I/O / readBack-false), and card-render proof (multi-read + multi-edit +
  triple-card) against the ADOPTED tree. Token presence ≠ proven.
- 3.6/3.8 note: no Android batch evidence examined (transport-only scope); no new
  call-path claims made by this task.

## Bug_Condition / Expected / Preservation (this task)

- `isBugCondition`: multi-file work in TREE HAS `batchReadEditAndToolCardAvailable`
  as capability (reads HEAD, edits+cards tree-added) ⇒ clause FALSE-as-capability;
  TRUE-as-proven (execution/evidence/adoption legs missing — P6-02/P6-03/P6-05).
- `expectedBehavior batchToolingWithCards`: PARTIALLY — cards render + batches exist;
  evidence linkage + committed proof outstanding (P6-02/P6-03).
- Preservation 3.7: HOLDS — 27/27 green, single-file oracles byte-identical,
  `tsc` clean, zero optimism introduced, zero files modified.
