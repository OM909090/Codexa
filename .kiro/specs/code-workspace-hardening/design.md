# Design Document — code-workspace-hardening

## Overview

This design hardens the existing Code Workspace into a mapped, bounded, and
proven surface. It does not invent a new workspace: it consolidates what exists
in the working tree, closes named gaps, and adds the missing contracts the
requirements demand.

**What exists today (grounding):**

- Renderer `src/renderer/main/views/CodeWorkspace.tsx` — explorer tree, tabs,
  Monaco (`@monaco-editor/react`), `DiffEditor`, buffers via
  `lib/editorBuffers` + `lib/monacoSetup`, batched reconcile in waves of 6
  (`splitWaves` from `@shared/batchRead`), filter via `filterFileTree`,
  `saveOne/saveAll/closeOthers/closeAll`, per-file reconcile status, recents,
  Composer, MessageList, TerminalPane, SwarmPanel, BrowserView, FileViewerPane,
  WhiteboardPane.
- Shared pure contracts `src/shared/batchRead.ts` (cap 20, concurrency 6,
  5 MiB), `src/shared/fileKind.ts` (`languageForPath`, `fileIconColor`),
  `src/shared/fileTree.ts` (`filterFileTree`, `countVisibleFiles`).
- Main `src/main/workspace/WorkspaceService.ts` (validation, coalesced
  switching, per-workspace tool policy), `src/main/agent/agentWorkspace.ts`
  (`safeSegment`, `isWithin`, private/shared layout), `src/main/agent/context/ContextAssembler.ts`
  (85 % compact trigger, 10 % verbatim tail) + `contextLedger.ts`,
  `src/main/agent/tools/builtin/FileTools.ts` (already delegates to shared
  batch constants), `SearchTools`, `ShellTools`, `SwarmTools`, `ToolRegistry`
  (`visibleIn` + execute authz), `FileService`, `workspaceScope`
  strictWorkspace, `ChatService` session-scoped keys, `useAgentStream`
  `agentEventIsForShownSession`.
- Tests `src/__tests__/code-workspace-simultaneous-isolation.test.ts` (live
  three-run proof harness), `session-isolation`, `tool-authorization`,
  `workspace-roots`, `path-validator`, `shell-jail`.

**What this design adds (no implementation in this phase):**

1. A frozen Batch_Reader response contract (order, per-file status, 20/6/5 MB).
2. A frozen Context_Assembler budget contract (85 % trigger, 10 % verbatim
   tail, oldest-first, warnings, ledger retry).
3. Frozen isolation contracts (safeSegment jail, canonicalized Path_Validator,
   session+root keying, switch coalescing).
4. The Isolation_Harness as a first-class suite (2 agents, identical prompts,
   20 iters, file + stream checks together, < 120 s, fail-fast report).
5. The gap-remediation ledger (Req 12) wired to the same shared helpers so
   numbers can never drift again.
6. Micro-feature semantics (Req 11) with exact dirty/confirm/notice rules.

Research was conducted in-conversation against the files above; no separate
research files were created. Key findings that shape this design:

- `batchRead.ts` is already the single source for cap/waves/budget and both
  `FileTools` and `CodeWorkspace` reconcile import from it — the design freezes
  this and extends it to a full per-file result contract rather than inventing
  a second batcher.
- `fileKind.ts` already covers well beyond the required 30 extensions and
  `fileTree.ts` already implements ancestor-preserving substring filter — the
  design standardizes their edge semantics (timing gates, empty-filter,
  truncation badge) instead of rewriting them.
- `ContextAssembler.ts` already documents "compact at 85 %, keeping 10 %" —
  the design turns that comment into testable properties plus ledger and
  warning observables.
- `WorkspaceService` coalesces with `MIN_SWITCH_INTERVAL_MS = 500` today while
  Req 8.4 demands a 100 ms window with last-wins and 100 ms rebinding — the
  design reconciles this as a tightening of the same mechanism (see Decisions).
- The simultaneous-isolation test already runs three live runs (code-A, code-B,
  assistant) — the design aligns the harness spec (2 agents, 20 iters,
  second-within-5 s, combined file+stream suite) onto that harness.

## Architecture

```mermaid
flowchart TB
  subgraph Renderer["Renderer (CodeWorkspace.tsx)"]
    EX[Explorer<br/>filterFileTree + fileKind]
    TM[Tab_Manager<br/>editorBuffers + monacoSetup]
    MO[Monaco_Editor + Diff_Viewer]
    RC[Reconciler<br/>splitWaves 6 + Batch_Reader]
    AUX[Terminal / Swarm / Browser / File / Whiteboard / Recents / Composer]
    MR[Message_Router<br/>agentEventIsForShownSession]
  end
  subgraph Shared["Shared pure contracts"]
    BR[batchRead.ts<br/>20 / 6 / 5MiB]
    FK[fileKind.ts]
    FT[fileTree.ts]
  end
  subgraph Main["Main process"]
    FS[FileService]
    WS[Workspace_Service]
    AW[Agent_Workspace<br/>safeSegment + isWithin]
    PV[Path_Validator<br/>canonicalize]
    FTL[FileTools + SearchTools + ShellTools + SwarmTools]
    TR[Tool_Registry<br/>visibleIn]
    CA[Context_Assembler 85/10]
    CL[Context_Ledger]
    CS[Chat_Service<br/>session+root keys]
  end
  IH[Isolation_Harness<br/>vitest suite]

  EX -->|list/read via IPC| FS
  TM -->|read/write via IPC| FS
  RC -->|batched reads| BR
  BR -->|fs reads| FS
  FTL -->|delegates| BR
  FTL -->|jail| PV
  FTL -->|root| WS
  AW -->|segment+contain| PV
  TR -->|authz| FTL
  CA -->|append| CL
  CS -->|scoped retrieve| MR
  AUX -->|session filter| MR
  IH -->|drives| AW
  IH -->|drives| CS
  IH -->|drives| MR
  IH -->|drives| TR
```

**Layering rules:**

- All numbers live in exactly one place: `src/shared/batchRead.ts` for
  20/6/5 MiB, `src/shared/fileKind.ts` for language/icon, `src/shared/fileTree.ts`
  for filter. Main tools and renderer both import; neither copies constants.
- All path decisions go through canonicalization (resolve symlinks, normalize
  `.`/`..`, compare against live root). Lexical checks are a fast pre-filter
  only, never the verdict.
- All session data is keyed `(sessionId, workspaceRoot)`. Switching the root
  rescopes retrieval; nothing is merged across roots.
- Context budgeting is owned solely by `Context_Assembler`; the orchestrator
  owns events/logging. The assembler returns data, never emits side effects
  except the specified warning/ledger-error observables.

**Decisions and rationales:**

- D1 — Reuse, don't replace, the existing batch planner. Rationale: two live
  callers already agree on it; a second batcher would reintroduce drift (Req 12.2/12.3).
- D2 — Tighten `WorkspaceService` coalescing from 500 ms to the required
  100 ms window + 100 ms rebinding, keeping last-wins. Rationale: Req 8.4 is
  stricter than current code; the mechanism (pending + timer + rebind) is
  unchanged, only the bound tightens.
- D3 — Combine file+stream isolation checks in one < 120 s suite (Req 9.3).
  Rationale: proves the layers live together, not in isolation; matches the
  existing proof harness shape.
- D4 — Use `fast-check` over `vitest run` for all properties. Rationale: repo
  standard is vitest; fast-check is the idiomatic PBT library for TS, no
  hand-rolled generators.
- D5 — Keep `safeSegment` fallback debate explicit: current code falls back to
  `"unknown"` while Req 8.7 demands reject-on-empty. Design resolves as
  reject-before-fallback at the `Agent_Workspace` operation boundary (validator
  rejects when the raw id sanitizes to empty) while `safeSegment` keeps its
  total-function `"unknown"` fallback for path math. Both hold without conflict.

## Components and Interfaces

### 1. Explorer (Req 1, Req 12.1)

- **Owns:** tree render from latest successful `FileService` listing, sort
  (folders-first, then case-insensitive name), expansion map
  `Map<path, boolean>`, filter (`filterFileTree`), truncation badge, error nodes.
- **Interfaces:**
  - `listDir(root): Promise<FileNode[]>` via `codexa.listFiles`.
  - `filterFileTree(nodes, query): FileNode[]` — pure; folder self-hit keeps
    full listing, else pruned to matching subtree (existing semantics frozen).
  - `countVisibleFiles(nodes): number` for the filter readout.
- **Behaviors:** sort + expansion preserve on manual/auto refresh; `truncated`
  badge + tooltip on same row (Req 1.2 + 12.1 unified: badge IS the indicator,
  tooltip carries the wording); filter 1–256 chars ≤ 200 ms @ 5000 nodes with
  ancestors; clear restores prior expansion ≤ 200 ms; zero-match shows
  empty-filter indicator; access-denied subtree → non-expandable inline error
  child, rest retained; initial-listing failure → root error node, prior tree
  retained if any.
- **Gap closure:** `FileNode.truncated` badge/tooltip was unrendered — now
  required render path, not optional.

### 2. Tab_Manager + Editor_Buffer (Req 2, Req 11)

- **Owns:** `Map<path, FileBuffer>` exactly-one invariant, dirty flag, cursor
  offset, dot marker, save/close flows.
- **Types:** `FileBuffer { path, text: string(0..5M), dirty: boolean, cursor: 0..len, lastDiskSnapshot: string }`.
- **Interfaces:**
  - `open(path)`: existing → focus, no duplicate; else create buffer.
  - `saveSingle(path)`: dirty → `FileService.write` → dirty=false on ack;
    clean → notice "no changes", zero writes.
  - `saveAll()`: 0–20 dirty → write all, per-file saved indication ≤ 2 s;
    zero-dirty → "no changes", zero writes; partial failure → per-file error,
    failed stay dirty, successes stay saved.
  - `closeOthers(active) / closeAll()`: confirm each dirty (save/discard),
    cancel aborts with all state unchanged.
  - `close(path)`: clean → remove ≤ 100 ms unretrievable; dirty → retain +
    save/discard/cancel prompt.
- **Error paths:** validation failure retains dirty+text + validator message ≤
  500 ms; service error/timeout > 2000 ms retains dirty+text + save-failure
  error in tab.

### 3. Monaco_Editor Integration (Req 3, Req 12.5)

- **Owns:** `languageForPath`, `fileIconColor`, large-file mode, grammar
  fallback, coverage log.
- **Interfaces (frozen):**
  - `languageForPath(path): string` — case-insensitive substring after last
    dot; `kts → kotlin`; ≥ 30 required extensions (ts, tsx, js, jsx, json, md,
    py, rs, go, java, kt, kts, css, scss, html, xml, yaml, yml, toml, ini, sh,
    bash, sql, c, h, cpp, cs, php, rb, swift); absent/unknown → `plaintext`.
  - `fileIconColor(name): string` — mapped color or `#8b949e` default.
- **Behaviors:** decoded > 204 800 B → plaintext + visible KB notice ≤ 1 s;
  grammar-load failure → plaintext, content unchanged, diagnostic log with
  grammar name; dirty → tab dot, clean → dot removed ≤ 500 ms.
- **Gap closure (12.5):** on open, if extension unmapped, append extension to
  coverage log for review. Log is append-only, deduplicated per session.

### 4. Diff_Viewer + Reconciler (Req 4, Req 12.2)

- **Owns:** side-by-side disk-vs-buffer with per-line added/removed/modified
  markers; batched re-read; per-file progress.
- **Interfaces:**
  - `openDiff(buffer)`: ≤ 5000 lines → markers ≤ 500 ms; > 5000 lines or
    overtime → progress indication, non-blocking, markers on completion.
  - `reconcile()`: `planBatchRead(openPaths)` → waves ≤ 6 via shared helper —
    single batched operation for ≥ 2 files, zero sequential single reads
    (Req 12.2). Clean buffers ← disk; dirty buffers untouched.
  - Per-file status: `pending | reading | comparing | complete | failed`,
    retained until run ends.
- **Conflict:** disk ≠ snapshot + dirty → preserve edits + offer
  keep-buffer / load-disk / compare-in-diff.
- **Unrecoverable:** deleted/unreadable → retain buffer, mark `failed`, name
  the file.

### 5. Auxiliary Panes + Routing (Req 5)

- **Terminal_Pane (integration-tested):** cwd == active root; header shows
  active workspace name exactly. PTY rebind on switch.
- **Session-filtered panes (property-tested, one mechanism):** Swarm_Panel
  (sub-agent id + task state + completion 0..999999, only active session, zero
  when none), Browser_Pane, File_Pane, Whiteboard_Pane (empty state when none)
  — all filter `entry.sessionId === activeSessionId`.
- **Message_Router:** `agentEventIsForShownSession(event, shownId)` — delivers
  only matching events to the shown view. Interleaved ≥ 20 alternating
  messages per session must yield zero hidden deliveries.
- **Recents_List:** max 20, `{ path: 1..1024 chars, timestamp }`, desc order,
  re-add bumps to first without dup, 21st distinct evicts oldest. Persisted;
  reload ≤ 2 s most-recent-first; missing/empty/unreadable → empty list,
  non-blocking startup.
- **Composer:** 1–20 000 chars non-whitespace → forward exact text +
  active session id to `Chat_Service`; empty/whitespace → suppress, preserve
  session, show "requires non-whitespace" error.

### 6. Batch_Reader (Req 6, Req 12.3)

Single shared contract used by `FileTools` batched read AND `Reconciler`.

```ts
type BatchStatus = "succeeded" | "authorization-error" | "not-found" | "unreadable";
interface BatchEntry { path: string; status: BatchStatus; content: string; truncated: boolean; }
interface BatchResult { entries: BatchEntry[]; } // entries[i] ↔ paths[i]
```

- **Bounds:** 1–20 paths; 0 or > 20 rejects whole batch with zero reads
  (`at least 1 path required` / `20-path maximum`). Concurrency 6
  (`splitWaves(paths, 6)`). Total 5 MiB (`MAX_BATCH_TOTAL_BYTES`).
- **Budget:** fill in request order up to 5 MB; first overrunning file gets
  leading bytes up to remaining budget with `truncated: true`; all later
  entries empty with `truncated: true`.
- **Per-file errors:** jail fail → `authorization-error` empty, continue in
  order; missing → `not-found`; unreadable → `unreadable`; both continue.
- **Order:** `entries[N].path === paths[N]` always.
- **Timing:** ≤ 5 s for payloads ≤ 5 MB.
- **Delegation (12.3):** `FileTools` batched read MUST call the shared helper;
  no forked cap/concurrency/budget constants.

### 7. Context_Assembler + Context_Ledger (Req 7)

```ts
interface LedgerEntry { sessionId: string; tokenCount: number; assembledAt: number; compactable: boolean; }
```

- **Trigger:** assembled tokens (configured counter) > 85 % of session budget →
  compact oldest-first (ledger timestamp-ascending) until < 85 % or none
  compactable, before returning.
- **Preservation:** most recent 10 % of budget (from newest token) verbatim —
  byte-identical, no summarization/truncation/reorder.
- **Ledger:** exactly one append per assembled segment
  (`sessionId`, `tokenCount 0..budget`, `assembledAt`), per-session ascending.
  Selection for compaction is oldest-first.
- **Warnings:** weak pass (< 5 % reduction) OR exhausted-with-≥85 % → budget
  warning observable `{ usagePct, tokenCount, sessionId }`, context preserved.
- **Ledger fault:** append fail/unavailable → retry ≤ 3, then ledger-error
  observable `{ sessionId, tokenCount }`, context retained.

### 8. Session + Workspace Isolation (Req 8)

- **Agent_Workspace layout:** `<root>/sessions/<safeSegment(sessionId)>/{agents/main,<subId>,shared/}`.
  Every create/overwrite/rename/delete AND every read confined to private
  segment dir or designated `shared/`. Zero FS effect outside session root.
- **safeSegment:** strips `/`, `\`, `..` (current impl: non-`[A-Za-z0-9._-]`
  → `-`, collapse `..`, trim leading/trailing `.-`, slice 80, fallback
  `unknown`). Operation boundary additionally rejects when sanitization yields
  empty (Req 8.7: error `invalid session identifier`, zero creates) — this
  reconciles with the pure-function `unknown` fallback (see D5).
- **Path_Validator:** canonicalize ≤ 4096 chars (resolve symlinks, normalize
  `.`/`..`); allow iff canonical == root or descendant. Else reject, zero FS
  effect, auth error naming the requested path. Covers `..`, absolute,
  symlink-escape, and 128-char hostile session ids.
- **Chat_Service:** keys `(sessionId, workspaceRoot)` for messages, buffers,
  ledger entries. Scoped retrieval returns only same-pair entries; zero from
  any other pair. After `Workspace_Service` switch, subsequent retrievals
  scope to the new root (zero prior unless reselected).
- **Workspace_Service:** ≥ 2 switches within 100 ms → last wins; rebind all
  tool policies to the new root ≤ 100 ms after effective switch; later path
  validations evaluate against the new root.

### 9. Isolation_Harness (Req 9)

- **Shape:** one vitest suite driving 2 concurrent agents, distinct fixed
  session ids (unique, non-empty, differ ≥ 1 char), byte-identical prompts,
  identical relative paths, second start ≤ 5 s after first, 20 iterations.
- **Checks together (< 120 s @ 2 vCPU / 4 GB):** per-session directory listing
  contains only own-session files (zero cross writes) AND per-session event
  counters increment only for own-session events over ≥ 20 alternating
  messages per session (zero cross events).
- **Failure report:** fail suite with `{ sessionA, sessionB, violatingPaths[],
  eventCounts: Record<sessionId, number> }`.
- **Prerequisite failure:** agent-start / listing / counter unavailable →
  fail with prerequisite + affected session id.
- Aligns onto the existing `code-workspace-simultaneous-isolation.test.ts`
  harness (three live runs, distinct memory keys, execute-authz, routing
  predicate, batch/filter/kind checks) tightened to the 2-agent/20-iter
  spec shape.

### 10. Tool Authorization + Path Safety (Req 10)

- **Tool_Registry.visibleIn:** tool listed/executable only on its `visibleIn`
  surfaces; empty/missing → zero surfaces. Exec on non-listed surface → deny,
  zero execution, auth error naming tool + surface ≤ 100 ms.
- **SearchTools:** query 1–500 chars → only canonical-under-root matches,
  zero outside, ≤ 2000 ms. Empty or > 500 → reject with `1-to-500` limit
  message, zero search. Root unset/inaccessible → deny with tool-naming auth
  error ≤ 100 ms, zero file access.
- **ShellTools:** command with absolute or `..` path canonicalizing outside
  root → deny whole command (no partial exec), policy message naming
  offending path ≤ 100 ms. Same root-unset denial as Search.
- **Path_Validator** canonicalization is the shared verdict for all three
  (File/Search/Shell).

### 11. Micro-Features (Req 11)

Covered in §2 (Tab_Manager) and §1/§5 (clear-filter, recents reload):
Save All (0–20, ≤ 2 s, per-file saved, zero-write notice), Close Others/All
with per-dirty confirm and abort-preserves-all, Save Single clean notice ≤
100 ms zero writes, clear-filter control ≤ 100 ms restore, recents reload ≤
2 s, partial-failure per-file errors, missing-recents non-blocking empty.

### 12. Gap Ledger (Req 12)

| # | Gap | Fix location | Verification |
|---|-----|--------------|--------------|
| 12.1 | `truncated` badge unrendered | Explorer row | Unit: truncated node → badge + tooltip |
| 12.2 | Reconciler sequential single reads | `reconcile()` → shared `Batch_Reader` | Property: ≥ 2 files → one batched call, zero singles |
| 12.3 | `FileTools` forked batch limits | `FileTools` → shared helper (20/6/5 MB) | Property: caps enforced via planner |
| 12.4 | Harness skipped/failing | Harness in default `vitest run` | Smoke: pass, zero skipped |
| 12.5 | Unmapped-extension blindness | Monaco open path → coverage log | Property: unmapped ext → logged |

## Data Models

```ts
// --- Explorer ---
interface FileNode { path: string; name: string; type: "file" | "directory"; children?: FileNode[]; truncated?: boolean; }
// Expansion: Map<string /*path*/, boolean>

// --- Buffers ---
interface FileBuffer { path: string; text: string; dirty: boolean; cursor: number; lastDiskSnapshot: string; }
type ReconcileStatus = "pending" | "reading" | "comparing" | "complete" | "failed";

// --- Batch ---
interface BatchEntry { path: string; status: "succeeded" | "authorization-error" | "not-found" | "unreadable"; content: string; truncated: boolean; }

// --- Context ---
interface ContextSegment { sessionId: string; tokens: number; text: string; assembledAt: number; compactable: boolean; }
interface LedgerEntry { sessionId: string; tokenCount: number; assembledAt: number; }
interface BudgetWarning { sessionId: string; usagePct: number; tokenCount: number; }
interface LedgerError { sessionId: string; tokenCount: number; }

// --- Isolation ---
type SessionKey = { sessionId: string; workspaceRoot: string; };
// Agent dir: <root>/sessions/<safeSegment(sessionId)>/{agents/main | <subId>, shared/MANIFEST.jsonl}

// --- Tools ---
interface ToolDefinition { name: string; visibleIn: string[]; workspaces?: string[]; destructive: boolean; }
interface AuthError { tool: string; surface?: string; path?: string; message: string; }

// --- Recents ---
interface RecentEntry { path: string; timestamp: number; } // max 20, desc

// --- Harness report ---
interface IsolationFailure { sessionA: string; sessionB: string; violatingPaths: string[]; eventCounts: Record<string, number>; prerequisite?: string; }
```

Size/time bounds summary: trees ≤ 5000 nodes (1000 ms render, 200 ms filter);
buffers ≤ 5 000 000 chars; cursor 0..len; diff ≤ 5000 lines/500 ms; batch ≤
20 paths / 5 MB / 5 s / waves 6; composer 1–20 000 chars; session id ≤ 128
chars; paths ≤ 4096 chars; queries 1–500 chars; recents 20 × path 1–1024;
switch window 100 ms + rebind 100 ms; harness 20 iters / second-within-5 s /
< 120 s; ledger retry 3; warnings at < 5 % reduction or exhausted-≥85 %.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

A reflection pass was performed over the prework, consolidating ordering-only 6.4 into the batch-shape check, 7.4 into the compaction-trigger check, read-confinement 8.6 with write-confinement into one read/write-confinement check, rescope 8.8 into session+root keying, open-existing 2.6 into explorer-open 1.4, clear-filter 11.5 into filter-round-trip 1.6, icon-default 3.7 into icon-color, dot-hide 3.8 into dot-show, path-canonicalization 10.3 into jail-reject 8.2, the four session-pane filters (5.2/5.3/5.4/5.9) into one pane-filtering check, stream proof 9.2 into message-routing 5.5, close-others/all (11.2/11.3) into one close-semantics check, and reconcile-batching 12.2 with FileTools-delegation 12.3 into the concurrency-delegation check. Each surviving check below carries unique validation value.

### Property 1: Explorer ordering and expansion preservation

*For any* tree up to 5000 nodes and any expansion set, rendering SHALL list
folders before files then case-insensitive alphabetical within each group and
preserve every still-existing path's expanded-collapsed state across refresh.

**Validates: Requirements 1.1**

### Property 2: Truncation indicator with children

*For any* node with `truncated === true`, the explorer SHALL show a truncation
indicator in the same row as the label while still displaying the returned
children.

**Validates: Requirements 1.2**

### Property 3: Filter shows matches plus ancestors

*For any* tree and any 1–256-char query, the shown set SHALL equal exactly the
nodes whose full path contains the query case-insensitively plus their
ancestor folders to the root.

**Validates: Requirements 1.3**

### Property 4: Open yields exactly one focused tab

*For any* open-tab set and any file path opened by click, double-click, or
Enter, the result SHALL be exactly one tab for that path, focused, with no
duplicate buffer.

**Validates: Requirements 1.4, 2.6**

### Property 5: Filter clear round-trip restores

*For any* tree, expansion set, and non-empty filter, clearing the filter
(including via the clear-filter control) SHALL restore the full unfiltered
tree with pre-filter expansion.

**Validates: Requirements 1.6, 11.5**

### Property 6: One buffer per path with valid fields

*For any* sequence of opens, edits, and closes, there SHALL be exactly one
`Editor_Buffer` per distinct open path with `0 ≤ text.length ≤ 5 000 000`,
boolean dirty, and `0 ≤ cursor ≤ text.length`.

**Validates: Requirements 2.1**

### Property 7: Clean close removes

*For any* buffer with `dirty === false`, closing SHALL remove its tab and make
the path unretrievable.

**Validates: Requirements 2.2**

### Property 8: Any edit dirties

*For any* buffer and any edit (type, paste, cut, delete), the dirty flag SHALL
become `true`.

**Validates: Requirements 2.3**

### Property 9: Save Single round-trip

*For any* dirty buffer content, Save Single SHALL make file content equal
buffer text and set dirty to `false` once the write is acknowledged.

**Validates: Requirements 2.4**

### Property 10: Language mapping total function

*For any* file path, the Monaco language SHALL equal the `fileKind` mapping
for its lowercased post-last-dot extension (with `kts → kotlin`, covering the
30 required extensions case-insensitively), or `plaintext` when absent or
unmapped.

**Validates: Requirements 3.1, 3.6**

### Property 11: Icon color or default

*For any* file path, the explorer icon SHALL use the mapped icon color when
the mapping defines one, else the default icon.

**Validates: Requirements 3.2, 3.7**

### Property 12: Large-file mode threshold

*For any* file with decoded size above and below 204 800 bytes, sizes above
SHALL enable large-file mode (plaintext + visible KB notice) and sizes at or
below SHALL NOT.

**Validates: Requirements 3.3**

### Property 13: Dirty dot iff dirty

*For any* buffer, the tab dot marker SHALL be shown iff the buffer is dirty,
including removal on save-or-revert to clean.

**Validates: Requirements 3.4, 3.8**

### Property 14: Diff markers match line differences

*For any* disk/buffer file pair up to 5000 lines, the diff SHALL mark exactly
the added, removed, and modified lines.

**Validates: Requirements 4.1, 4.2**

### Property 15: Reconcile updates clean, preserves dirty

*For any* mixed clean/dirty open-buffer set, Reconcile SHALL set every clean
buffer to current disk content and leave every dirty buffer's text unchanged.

**Validates: Requirements 4.3**

### Property 16: Conflict preserves plus three options

*For any* buffer where disk differs from snapshot and the buffer is dirty at
Reconcile time, the buffer SHALL be preserved unchanged and the UI SHALL offer
keep-buffer, load-disk, and compare-in-diff.

**Validates: Requirements 4.5**

### Property 17: Aux panes show only active session

*For any* swarm, browser, file-operation, and whiteboard entry lists spanning
multiple sessions, each pane SHALL display exactly the entries whose session
id equals the active session id (zero when none).

**Validates: Requirements 5.2, 5.3, 5.4, 5.9**

### Property 18: Stream routing delivers only to shown session

*For any* interleaved agent-event stream (including ≥ 20 alternating messages
per session), the router SHALL deliver an event to a session view iff the
event's session id equals the shown session id — zero cross-session
deliveries, verified by per-session counters.

**Validates: Requirements 5.5, 9.2**

### Property 19: Recents bounded ordered dedup eviction

*For any* sequence of re-adds (including duplicates and a 21st distinct path),
the recents list SHALL hold ≤ 20 entries desc by timestamp, move re-added
paths to first with updated timestamp and no duplicate, and evict the oldest
on the 21st distinct add.

**Validates: Requirements 5.6**

### Property 20: Composer exact forwarding

*For any* 1–20 000-char non-whitespace composer text and active session id,
the composer SHALL forward exactly that text with exactly that session id to
`Chat_Service`.

**Validates: Requirements 5.7**

### Property 21: Batch shape, status, and order

*For any* 1–20-path request, the response SHALL have one entry per path with
`entries[N].path === paths[N]`, each entry carrying a status of `succeeded |
authorization-error | not-found | unreadable`, content present iff
`succeeded`, and `truncated === true` only when budget truncation applies.

**Validates: Requirements 6.1, 6.4**

### Property 22: Budget fills in order with leading-bytes truncation

*For any* batch whose contents exceed 5 MB, the result SHALL include contents
in request order up to the budget, leading bytes up to the remainder for the
first overrunning file, empty content thereafter, and `truncated === true`
for the partial entry and all subsequent entries.

**Validates: Requirements 6.2**

### Property 23: Jail failures are per-file and non-aborting

*For any* batch mixing jail-violating and valid paths, each violating entry
SHALL return `authorization-error` with empty content and all remaining paths
SHALL still be processed in request order.

**Validates: Requirements 6.3**

### Property 24: Batch planning and delegation caps

*For any* multi-file set (Reconcile ≥ 2 files, FileTools batches), execution
SHALL go through the shared `Batch_Reader` helper in waves of ≤ 6 with ≤ 20
paths and ≤ 5 MB per batch, and SHALL issue zero sequential single-file reads
for the batched portion.

**Validates: Requirements 4.3, 6.6, 12.2, 12.3**

### Property 25: Missing/unreadable per-file codes

*For any* batch mixing missing, unreadable, and valid paths, missing SHALL
yield `not-found` and unreadable SHALL yield `unreadable`, both with empty
content, while remaining paths continue in order.

**Validates: Requirements 6.7**

### Property 26: Compaction triggers oldest-first to below 85 %

*For any* ledger and budget where assembled tokens exceed 85 % of budget,
compaction SHALL select compactable segments oldest-timestamp-first and stop
when assembled tokens are below 85 % or none remain.

**Validates: Requirements 7.1, 7.4**

### Property 27: Newest 10 % preserved verbatim

*For any* compaction, the most recent tokens totaling 10 % of budget from the
newest token SHALL be byte-identical with no summarization, truncation, or
reordering.

**Validates: Requirements 7.2**

### Property 28: Ledger single ordered append

*For any* assembled segment, the ledger SHALL gain exactly one entry with the
session id, token count `0..budget`, and timestamp preserving per-session
ascending order.

**Validates: Requirements 7.3**

### Property 29: File read/write confinement

*For any* session id and any create/overwrite/rename/delete/read, effects and
data SHALL stay within the `safeSegment`-derived private dir or designated
shared dir, with authorization-error and zero data/FX outside.

**Validates: Requirements 8.1, 8.6**

### Property 30: Canonicalized jail rejects escapes

*For any* requested path up to 4096 chars (including `..`, absolutes, dot
segments, and symlink escapes), the validator SHALL allow iff the symlink-
resolved canonical path equals or descends from the live root, else reject
with zero FS effect and an error naming the path.

**Validates: Requirements 8.2, 10.3**

### Property 31: Session+root keying with rescope on switch

*For any* messages, buffers, and ledger entries across sessions and roots,
retrieval scoped to `(sessionId, root)` SHALL return only same-pair entries
(zero from any other pair), and after a root switch subsequent retrievals
SHALL scope to the new root.

**Validates: Requirements 8.3, 8.8**

### Property 32: Rapid switches last-wins with fast rebinding

*For any* sequence of ≥ 2 switches within the 100 ms window, the active
workspace SHALL equal the last requested and all tool policies SHALL rebind
to the new root so later validations use it.

**Validates: Requirements 8.4**

### Property 33: Hostile ids sanitize with no escape

*For any* session id up to 128 chars containing `/`, `\`, or `..`, sanitizing
through `safeSegment` SHALL yield no `/`, `\`, or `..` and SHALL create no
directory outside the root.

**Validates: Requirements 8.5**

### Property 34: Simultaneous identical work never cross-writes

*For any* 20-iteration run of 2 concurrent agents in distinct fixed sessions
with byte-identical prompts and identical relative paths (second starting
within 5 s), each session listing SHALL contain only its own session's files —
zero cross-session writes.

**Validates: Requirements 9.1, 9.5**

### Property 35: Tool visibility equals visibleIn

*For any* tool and surface, listing/execution availability SHALL hold iff the
surface is in the tool's `visibleIn`; empty/missing `visibleIn` SHALL yield
zero surfaces.

**Validates: Requirements 10.1**

### Property 36: Non-visible execution denied with names

*For any* tool/surface pair outside `visibleIn`, execution SHALL be denied
with zero tool effects and an error naming both tool and surface.

**Validates: Requirements 10.2**

### Property 37: Search scoped to root

*For any* 1–500-char query and files inside/outside the root, search SHALL
return only canonical-under-root matches and zero outside matches.

**Validates: Requirements 10.4**

### Property 38: Escaping shell denied whole-command

*For any* command containing an absolute or `..` path canonicalizing outside
the root, ShellTools SHALL deny the entire command with zero partial
execution and a policy message naming the offending path.

**Validates: Requirements 10.5**

### Property 39: Save All writes exactly the dirty set

*For any* dirty set of 0–20 buffers, Save All SHALL write exactly those
buffers, clear their indicators with per-file saved indication, and in the
zero case perform zero writes with a no-changes indication.

**Validates: Requirements 11.1**

### Property 40: Close Others/All survivor semantics

*For any* tab set with an active tab, Close Others SHALL leave exactly the
active tab (after per-dirty confirm) and Close All SHALL leave zero tabs, both
preserving selection/contents of survivors through confirmation.

**Validates: Requirements 11.2, 11.3**

### Property 41: Recents persistence round-trip

*For any* persisted recents list, reopen SHALL load up to 20 most-recent-first
(all when fewer), preserving order.

**Validates: Requirements 11.6**

### Property 42: Unmapped extensions logged

*For any* opened file whose extension lacks a language mapping, the coverage
log SHALL gain that extension name.

**Validates: Requirements 12.5**

## Error Handling

- **Explorer:** access-denied subtree → inline non-expandable error child,
  prior expansion kept; initial failure → root error node, prior tree kept.
  Filter never throws on 1–256 chars; zero-match → empty-filter indicator.
- **Tabs/buffers:** validation failure → dirty retained, text kept, validator
  message in tab ≤ 500 ms; service error/timeout → dirty retained, text kept,
  save-failure error in tab. Dirty close → modal save/discard/cancel, never
  silent loss. Cancel of Close Others/All → full abort, all state unchanged.
- **Monaco:** unknown grammar → plaintext fallback + content preserved +
  diagnostic log with grammar name; unknown extension → plaintext; missing
  color → default icon. Large file → plaintext + KB notice, never freeze.
- **Diff/Reconcile:** > 5000 lines or > 500 ms → progress + non-blocking, marks
  on completion; deleted/unreadable → buffer kept, `failed`, file named;
  conflict → keep-buffer/load-disk/compare-in-diff, never auto-overwrite dirty.
- **Batch:** 0 or > 20 → whole-batch reject, zero reads; jail/missing/
  unreadable → per-file error, batch continues; budget overrun → order-
  preserving truncation flags.
- **Context:** weak compaction (< 5 %) or exhausted-≥85 % → budget warning
  `{ usagePct, tokenCount, sessionId }`, context unchanged; ledger fail → 3
  retries then ledger-error `{ sessionId, tokenCount }`, context retained.
- **Isolation:** traversal/symlink/absolute escape → auth error naming path,
  zero FS effect; empty-sanitizing id → `invalid session identifier`, zero
  creates; root unset/inaccessible → Search/Shell denied with tool-naming
  error, zero file access; empty/>500 query → `1-to-500` limit message.
- **Harness:** cross write/event → fail with both ids, violating paths,
  per-session counts; missing start/listing/counter → fail with prerequisite +
  affected id. Suite never passes with skipped assertions (Req 12.4).

## Testing Strategy

Dual approach: example/unit tests for concrete flows and faults, property
tests for universals, integration/smoke where PBT does not apply.

**Property-based testing (applies — extensive pure logic: sorting, filtering,
buffers, mapping, batching, budgeting, jailing, keying, recency):**

- Library: `fast-check` under `vitest run`. No hand-rolled PBT.
- Minimum 100 iterations per property test.
- One property test per design property above (42 tests).
- Tag format (required comment above each test):
  `Feature: code-workspace-hardening, Property {n}: {property text}`.
- Generators: random trees (names, nesting, truncated flags, expansion sets),
  tab/buffer sequences, paths with hostile segments/casings/symlink shapes,
  batch mixes (valid/jail/missing/unreadable/sizes), token ledgers/budgets,
  session×root matrices, query sets, recents add sequences, switch sequences.
- Timing gates (1000/200/500/100 ms, 2 s, 5 s) are asserted in bounded example
  tests at the stated sizes (5000 nodes/lines, 20 paths/5 MB), not inside the
  100-iteration properties, to keep CI stable.

**Unit/example tests:** dirty-close modal (save/discard/cancel), per-file
reconcile status sequence, weak-compaction warning fields, ledger-retry-then-
error, >20/0-path rejections, empty/whitespace composer, clean-save notice,
partial Save All failure, cancel-abort, truncated badge+tooltip (12.1),
failure-report shape (9.4), fixture validation (9.5), empty/>500 query,
unset-root denial, deleted-file reconcile, grammar-fallback log.

**Edge cases:** zero-match filter, initial-listing failure with/without prior
tree, denied subtree, >5000-line diff progress, exhausted ledger ≥ 85 %,
empty-sanitizing id, missing/corrupt recents, 21st recent, 501-char query.

**Integration tests (external/process behavior, 1–3 examples, not PBT):**
Terminal cwd == root + header name across switches (5.1); end-to-end harness
run proving file+stream separation under concurrency (Req 9).

**Smoke tests:** combined harness suite < 120 s on 2 vCPU/4 GB (9.3); default
`vitest run` passes with zero skipped assertions when harness present (12.4);
CloudWatch-style one-shot checks where behavior does not vary with input.

**Coverage mapping:** every acceptance criterion maps to exactly one tier — property criteria → §Correctness Properties tests; EXAMPLE/EDGE_CASE → unit/edge tests; INTEGRATION/SMOKE → integration/smoke tests. Non-PBT tiers are documented above so no criterion is left without a verification home.
