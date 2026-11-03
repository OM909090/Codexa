# 02 — Tool-call card verdict (bugfix.md 2.13, design §6.3)

Requirement: every read/edit/write emits a visible card with tool / inputs / file set /
status / output summary / evidence link; UI changes show all three batched where applicable.
Preservation: existing rows unchanged in shape.

Method: static only. `git show HEAD:<path>` vs working tree. No live rendering.

## HEAD-vs-TREE attribution

- HEAD has a tool ROW, not a tool CARD file. Proof:
  - `git show HEAD:…/MessageList.tsx` lines 81-160: `export const ToolRow` (inline,
    `memo`) with `verb/target` via `describeTool`, `hasDetail`, single batch branch
    (`read_file paths` → `readPaths/isMultiRead` + `<Files>` icon + `<ul files>`),
    `filePath/canOpen`, `hasDiff` + `+N/−M` spans, expandable `<pre result>`, images.
  - `git show HEAD:…/MessageList.tsx | grep WebSearch` → `WebSearchActivity` + routing
    ALREADY in HEAD. `git show HEAD:format.ts | grep edit_many` → empty.
  - `ToolCard.tsx` = `fatal: exists on disk, but not in HEAD` (UNTRACKED `??`).
- TREE **extracts + extends** the row into a shared card. Proof:
  - `src/renderer/main/components/ToolCard.tsx` (UNTRACKED): `export const ToolCard`
    + `export const ToolRow = ToolCard`; header `TOOL-CALL CARD (probe 6)`.
  - `MessageList.tsx` (M): row body deleted (~111 lines), replaced by
    `import {ToolCard,ToolRow} from './ToolCard'` + re-export + `return <ToolCard …/>`.
  - `SubAgentSession.tsx` (M): `import {ToolRow} from './ToolCard'` (was `./MessageList`).
  - `format.ts` (M): `edit_many` describeTool branch ADDED (`Edited N files`).
  - `MessageList.css` (tracked, unmodified this tree? multi-file styles present):
    `.cdx-row__files` documents the `paths`-array treatment.
  - Net: HEAD already rendered multi-reads well; TREE adds the `edit_many` batch leg
    + single shared component (drift-proofing), NOT the first card.

## C-01..C-12 verdict table

| ID | Check | Evidence | Verdict |
|----|-------|----------|---------|
| C-01 | Every tool call emits a row | `useAgentStream: case 'tool_call' → items.push({kind:'tool',toolId,name,input,diffs:[]})`; `renderToolRow`: web-search→`WebSearchActivity`, else `ToolCard`; orchestrator `handleToolCall` + `load_tools` path both emit `tool_call` | HOLDS (all tools incl. read/edit/write; every `tool_call` gets a card) |
| C-02 | Tool shown | `describeTool(name,input)` → `verb`; `FILE_TOOLS` set incl. `read_file,write_file,edit_file,edit_many,apply_patch,create_file` | HOLDS |
| C-03 | Inputs shown | `previewToolInput(input)` in expanded `<pre>`; batch legs list EVERY filename (`readPaths`, `editPaths` via `batchEditPaths`) with name+dir | HOLDS |
| C-04 | File set shown (batch) | `isMultiRead = readPaths>1`, `isMultiEdit = editPaths>1` → `<ul class=c…files>` all names; collapsed label `Read/Edited N files` (`format.ts`) | HOLDS (multi); single-file shows `input.path` + open-in-editor |
| C-05 | Status shown | `pending = result===undefined` → spinner; `isError` → `error` class; `diffs` → `+N/−M` spans + diff glyph; `open` expandable | HOLDS |
| C-06 | Output summary shown | `<pre class=c…result>{result}</pre>` + `+N/−M` + images. Per-file `edit_many` outcomes ride in RESULT TEXT. Structured `TimelineDiff[]` (`restoreTimeline.ts:TimelineDiff{path,added,removed}`): `tool_call` seeds `diffs:[]`; `case 'diff'` appends — but NO producer found (`grep type.*diff / diff.*emit / added in Orchestrator+main → none`). `diff` event TYPE exists in `shared/types.ts:542`, renderer consumes it, nothing emits it. | HOLDS-as-text / GAP-as-structured (C-06a: orphaned `diff` event — P6-03) |
| C-07 | Evidence link | Card carries NO id/trace/time/cost/transcript anchor: `TimelineItem{tool}` = `{id(local React key),toolId,name,input,result?,isError?,images?,diffs[],label?}`. No `taskId`, no timestamp, no `toolId` surfaced, no session/transcript link, no log reference. `id: nextId()` is renderer-local (unstable across restart; restore rebuilds from transcript). `RevertableGeneration` (generation undo) is a chat-card concern, not on the tool card. | GAP (C-07a: no evidence link — P6-03). Clicking a single-file path opens the editor (navigation, not evidence) |
| C-08 | Read + edit + write triple | All three render through the SAME `ToolCard` (`FILE_TOOLS` + routing); batch legs for read AND edit; write shows `Wrote` + bytes. "Show all three batched where applicable": NO `write_many` exists (only `read_document` batch parity); triple-batch = three CARDS, not one combined batch op. | HOLDS-as-cards / ABSENT-as-batch-write (A-05) |
| C-09 | Subagent parity | `foldSubAgentTrace: tool → TimelineItem{tool}` rendered by same `ToolRow/ToolCard`; tree import updated | HOLDS (shape parity; subagent items carry `label` not structured input, so batch file-listing does NOT apply there) |
| C-10 | Single trace id surfaced | `tool_call{taskId,workspace,toolId}` + `tool_result{toolId}` pairing; registry `logEvent(tool,start/end {name,ms,ok})` (no body). Card shows NONE of `taskId/toolId/ms`. Correlation exists in MODEL, invisible in VIEW. | GAP-display (C-10a — P6-03; B-09 holds-as-designed at protocol, fails-as-surfaced at card) |
| C-11 | Redaction on card | `previewToolInput` verbatim (must — review needs it); success bodies never logged (`ToolRegistry`); error text truncated 200ch. No masking on card (correct — masking file content would corrupt review). | HOLDS (verbatim correct; audit-output redaction = 3.9) |
| C-12 | Preservation (no row regression) | HEAD row behavior (expand, pending, error, images, multi-read list, `+N/−M`) all retained in TREE card; `ToolRow` alias keeps importers; `tsc` clean; preservation 27/27 | HOLDS |

## Verdict

**Tool-call cards: HOLDS-as-rendering (TREE-extended), GAP-as-evidence.**
Every read/edit/write (and every other tool) emits the shared card with tool/inputs/
file-set/status/output-summary — the TREE addition over HEAD is the `edit_many` batch
leg + single-component drift-proofing. What the card does NOT do: surface any trace id
(C-10a), link any evidence (C-07a), or populate structured diffs (C-06a — orphaned `diff`
event). Those three are ONE blocker (P6-03, moderate): the card proves the call HAPPENED
and what it SAID, not WHERE it sits in the run or WHAT it changed structurally. Probe 6
passes on `ToolCard.tsx` EXISTENCE — existence ≠ coverage (same hazard class as P3-01).
