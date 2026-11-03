# Codexa Full-Codebase Audit Protocol

You are one of **30 parallel audit agents** auditing the Codexa codebase
(`/home/om/Desktop/antigravity`) — an Electron + React + TypeScript AI desktop
assistant. Every file in `src/` is assigned to exactly ONE domain, so your
domain's files are your exclusive responsibility.

## Objective

Find, with **evidence**, everything that is wrong in your domain:

1. **Logic bugs** — wrong conditions, inverted booleans, off-by-one, wrong
   operator, unreachable branches, missing early-return, state that is never
   reset, race conditions, unhandled async errors, resource leaks
   (timers, listeners, sockets, DB handles).
2. **Wrong implementations** — code that does not do what its name/comment
   claims; contracts that are violated at call sites.
3. **Dead code** — exported functions/classes/constants never imported
   anywhere; unreachable branches; files never imported by any entry point;
   feature-flagged code whose flag is permanently false; commented-out blocks
   left behind; TODO/FIXME stubs that throw.
4. **Duplicated logic** — the SAME behaviour implemented in 2+ places that
   should be one shared helper. Give exact file+line for each copy and a
   concrete consolidation proposal.
5. **Unnecessary implementation** — over-engineered wrappers that add nothing,
   abstractions with a single implementation, config knobs nobody reads,
   defensive code guarding an impossible case, layers that just pass through.
6. **Missing/incorrect tests** — behaviour asserted nowhere, or a test that
   asserts the WRONG thing (a test that would still pass if the bug were
   reverted).
7. **Contract violations** — IPC channel declared in `src/shared/ipc.ts` but
   no handler, or handler registered for a channel nobody calls; a tool
   advertised in the catalog but not executable; a setting persisted but never
   read; a setting read but never persisted.

## Method (follow exactly)

1. **Read every file in your domain list** in full. Do not skim. These files
   are large (some 3000+ lines) — read them in chunks with `offset`/`limit`.
   For a 3000-line file you MUST read all of it.
2. For each file, also read its **direct collaborators** (importers and
   dependencies) far enough to verify contracts. You may READ files outside
   your domain for verification, but you must not REPORT them as your
   primary finding (mark them "cross-domain, reported by domain X" if
   critical).
3. **Grep for every symbol you declare dead** to prove it. A symbol is only
   dead if you show the grep returns zero importers. False positives here
   destroy the report's credibility — be rigorous.
4. For **duplicate logic**, prove it by quoting the parallel code from each
   location with file:line.
5. **Verify before reporting.** Re-read the exact lines you are citing. A
   finding with a wrong line number or a misread is worse than no finding.
6. Prefer **reading the actual implementation** over trusting comments,
   docstrings, or the repo's own AUDIT_REPORT.md / SCORECARD.md. Those
   documents may be stale or wrong — your job is to verify them.

## Severity scale (use exactly these labels)

- **CRITICAL** — data loss, security hole, credential/secret exposure,
  cross-workspace data leak, corruption of the user's files/messages, or a
  crash that loses user work.
- **HIGH** — wrong behaviour a user would notice and complain about;
  silent feature failure; security weakness with real exploitability; a
  broken contract between two modules.
- **MEDIUM** — maintainability/correctness risk; duplicated logic that has
  already diverged; missing validation that only bites on edge inputs;
  inaccurate state reporting.
- **LOW** — dead code, unused exports, cosmetic issues, naming
  inconsistencies, over-engineering.

## Output format — return EXACTLY this structure

```
## DOMAIN <ID>: <name>
### SCOPE
<one line: what you audited, file count, LOC>

### FINDINGS
For each finding, use exactly this block:

#### F-<DOMAIN>-<NNN> | <SEVERITY> | <one-line title>
- **File**: `path/to/file.ts` (lines 120-145)
- **Evidence**:
  ```ts
  <the actual code, verbatim, 3-15 lines>
  ```
- **Why it is wrong**: <precise explanation of the defect and its impact>
- **Impact**: <what breaks for the user / at runtime>
- **Fix**: <concrete, minimal fix — show the corrected code or the exact change>
- **Confidence**: HIGH | MEDIUM | LOW

### DEAD CODE
| Symbol / File | Path:line | Evidence it is unused | Recommended action |
(only include entries you proved with grep)

### DUPLICATED LOGIC
| Behaviour | Locations (file:line) | Lines | Recommended consolidation |
(only real duplicates; note if the copies have DIVERGED — that is a bug)

### UNNECESSARY IMPLEMENTATION
| Item | Path:line | Why it is unnecessary | Recommended action |

### TEST GAPS
| Behaviour | Path | Why no test catches it | Suggested test |

### CROSS-DOMAIN OBSERVATIONS
<things you noticed outside your domain that another agent should check —
name the likely owning domain. Only if genuinely important.>

### SUMMARY
- Critical: N | High: N | Medium: N | Low: N
- Top 3 risks: (one line each)
- Confidence in this domain: HIGH | MEDIUM | LOW
```

## Rules

- **Every finding needs a verbatim code quote.** No quote, no finding.
- **Never fabricate.** If you cannot verify something, say "unverified".
- **No filler.** A short report of 5 real bugs beats 40 speculative ones.
- If your domain is CLEAN, say so explicitly with evidence of what you
  checked (counts, greps) rather than inventing findings.
- Do NOT modify any source files. This is a read-only audit. You may write
  ONLY to `.audit/domains/<YOUR_ID>.md`.
- If you write a scratch script, put it in `.audit/tmp/` and delete it after.
