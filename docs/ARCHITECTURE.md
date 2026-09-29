# Hive: A 100-Agent Software Engineering System

**Full architecture for an orchestrated fleet of AI developer agents that can take a large, messy codebase and drive it to a clean, deployable state over hours or days — without conflicts, duplicated work, or lost context.**

---

## 1. Design Goals & Core Problems Solved

| Problem in your current setup | Hive's answer |
|---|---|
| Subagents have no relation, can't share anything | **Shared State Layer** (blackboard architecture): all agents read/write common structured stores |
| Parent manually manages everything | **Hierarchical orchestration**: Orchestrator → Squad Leads → Workers, so the parent manages ~8 leads, not 100 workers |
| No progress tracking on long jobs | **Durable Task Ledger** + heartbeats + checkpoints; system survives restarts |
| Duplicate work / concurrent writes to same files | **File leases (locks) + territory ownership + branch-per-task + serialized merge queue** |
| No shared codebase understanding | **Code Atlas**: a continuously updated map/index of the repo all agents query |
| Bugs found by one agent unknown to others | **Bug Registry + Learning Feed**: broadcast discoveries, root causes, and blast radius |

**Golden rule of the whole system: agents never talk to each other directly. They communicate only through durable, structured, shared state.** Direct chat between 100 agents is O(n²) chaos; a blackboard is O(n) and auditable.

---

## 2. Topology: The Org Chart

```
                        ┌───────────────────────┐
                        │   ORCHESTRATOR (1)    │  ← the "CTO". Plans, budgets,
                        │  planning · budgeting │    arbitrates, reports to human
                        └──────────┬────────────┘
              ┌────────────────────┼────────────────────┐
              ▼                    ▼                     ▼
      ┌───────────────┐   ┌───────────────┐    ┌───────────────┐
      │ SQUAD LEAD    │   │ SQUAD LEAD    │ …  │ SQUAD LEAD    │   (6–10 leads)
      │ e.g. Backend  │   │ e.g. Frontend │    │ e.g. Infra    │
      └──────┬────────┘   └──────┬────────┘    └──────┬────────┘
             ▼                   ▼                     ▼
      8–15 WORKERS        8–15 WORKERS          8–15 WORKERS       (≈100 total)
      (stateless,         each owns a           spawned on demand,
       task-scoped)       code territory        die after task
                     ─────────────────────────
                      SHARED STATE LAYER (blackboard)
      Task Ledger · Code Atlas · Bug Registry · Lock Table ·
      Learning Feed · Artifact Store · Merge Queue · Event Log
                     ─────────────────────────
                      STAFF FUNCTIONS (cross-cutting agents)
      Merge Marshal · QA/Test Squad · Reviewer Pool · Librarian ·
      Sheriff (health monitor) · Release Captain
```

### 2.1 Why hierarchy, not flat 1→100

A single parent supervising 100 workers fails because:
- The parent's context window fills with 100 status streams.
- Every worker question serializes through one bottleneck.
- Failure detection latency grows linearly.

With **span-of-control ≈ 10** (like human orgs), the Orchestrator handles ~8 Squad Lead summaries; each Lead handles ~10 workers. Information is **compressed at each level**: workers emit detailed logs → leads emit squad digests → orchestrator emits a project digest for the human.

### 2.2 Role definitions

**Orchestrator (1, long-lived, checkpointed)**
- Ingests the project goal, runs the *Survey Phase* (Section 5.1), produces the master plan (task DAG).
- Assigns *territories* (module ownership) to squads.
- Owns global budgets: token/$ spend, concurrency caps, deadline tracking.
- Arbitrates cross-squad conflicts (two squads need the same file — see §7.4).
- Never edits code itself. Ever. Its context is too valuable.

**Squad Leads (6–10, long-lived per phase, checkpointed)**
- Decompose their epic into worker-sized tasks (30–90 min of agent work each).
- Spawn/retire workers, re-queue failed tasks, escalate blockers.
- Perform first-pass review of worker output before it reaches the Merge Queue.
- Maintain their territory's section of the Code Atlas.

**Workers (up to ~100 concurrent, stateless, disposable)**
- Receive ONE task with a self-contained brief (see Task Contract, §4.2).
- Read only what the task needs (Atlas tells them where to look → cheap context).
- Produce: a branch/patch + test results + a structured report. Then they die.
- Statelessness is a feature: any crashed worker is replaced by re-running its task.

**Staff functions (specialist agents)**
- **Merge Marshal**: the ONLY agent allowed to write to the main branch. Pops the merge queue serially. Zero write conflicts by construction.
- **QA Squad**: runs test suites, fuzzing, linting on merged main; files bugs into the Registry.
- **Reviewer Pool**: reviews diffs it didn't write (author ≠ reviewer, always).
- **Librarian**: keeps the Code Atlas fresh after every merge; answers "where is X?" queries.
- **Sheriff**: watches heartbeats, kills zombies, detects stuck/looping agents, re-queues their tasks.
- **Release Captain**: owns the deploy checklist, staging environment, final gate.

---

## 3. Shared State Layer (the Blackboard)

All coordination happens through seven durable stores. Recommended backing: **SQLite/Postgres for the tables, git for code, filesystem for artifacts.** SQL gives you the one primitive that makes 100 concurrent agents safe: **atomic transactions**.

### 3.1 Task Ledger (SQL)
```sql
tasks(
  id, epic_id, squad, title, brief_path,        -- what to do
  status,        -- QUEUED | CLAIMED | RUNNING | REVIEW | MERGE_PENDING |
                 -- DONE | FAILED | BLOCKED | CANCELLED
  priority, depends_on[],                        -- DAG edges
  claimed_by, claimed_at, heartbeat_at,          -- liveness
  attempt, max_attempts,                         -- retry policy
  files_declared[],                              -- predicted touch-set (for locks)
  branch, result_path, review_notes,
  cost_tokens, wall_time
)
```
**Claiming is atomic**: `UPDATE tasks SET status='CLAIMED', claimed_by=:me WHERE id=:id AND status='QUEUED'` — if 0 rows updated, someone else got it. This single pattern eliminates duplicate work.

### 3.2 Lock Table — file leases (SQL)
```sql
locks(path_glob, holder_task, mode /*EXCLUSIVE|SHARED*/, acquired_at, ttl, expires_at)
```
- Before a worker starts, its Lead acquires **leases** on the task's declared file set.
- Leases have a **TTL** (e.g., 2× estimated task time). Crashed agent → lease expires → files freed. No deadlocks from dead holders.
- SHARED mode for read-heavy analysis tasks; EXCLUSIVE for edits.
- Conflicting acquisition fails fast → task goes back to queue as BLOCKED with the conflicting task id → scheduler reorders instead of colliding.

### 3.3 Code Atlas (files + SQL index)
The shared mental model of the codebase. Built in the Survey Phase, updated by the Librarian after every merge.
```
atlas/
├── MAP.md                 # top-level: modules, entry points, build & test commands
├── modules/<name>.md      # per-module: purpose, key files, public interfaces,
│                          # dependencies (in/out), owner squad, known landmines
├── graph.json             # import/dependency graph (machine-readable)
├── symbols.db             # ctags/tree-sitter symbol index: symbol → file:line
├── hotspots.md            # churn × complexity ranking (where bugs live)
└── conventions.md         # style, patterns, "how we do things here"
```
Workers **never scan the whole repo**. They query the Atlas ("who imports `auth/session.py`?") and load only relevant files. This is what makes 100 parallel agents affordable.

### 3.4 Bug Registry (SQL)
```sql
bugs(
  id, title, severity, status,     -- OPEN | TRIAGED | FIXING | FIXED | VERIFIED | WONT_FIX
  found_by, found_in_task,
  root_cause,                      -- filled after diagnosis
  files_involved[], symptom, repro_steps,
  pattern_tag,                     -- e.g. "unclosed-db-conn", "tz-naive-datetime"
  blast_radius[],                  -- modules that may share the same defect
  fix_task_id, verified_by
)
```
The **pattern_tag + blast_radius** fields are what makes the fleet *learn* (see §8).

### 3.5 Learning Feed (append-only log)
`learnings.jsonl` — every agent appends discoveries: *"the ORM silently swallows IntegrityError"*, *"tests require `TZ=UTC`"*, *"module X is dead code"*. Squad Leads distill the feed into per-squad **briefing files** that get injected into every new worker's prompt. New workers start with the fleet's accumulated wisdom instead of rediscovering it.

### 3.6 Event Log (append-only)
Every state transition (task claimed, lock acquired, merge landed, bug filed) → one event row. This powers the progress dashboard, post-mortems, and lets the Orchestrator resume after a crash by replaying tail events.

### 3.7 Artifact Store (filesystem)
Task briefs, worker reports, test outputs, review notes — one folder per task: `artifacts/<task_id>/`. Reports are structured (see §4.3) so leads can machine-parse them.

---

## 4. Work Distribution

### 4.1 Task DAG
The master plan is a dependency graph, not a list. The scheduler releases a task only when: **(a)** all `depends_on` are DONE, **(b)** its file leases are grantable, **(c)** squad concurrency budget allows. Independent branches of the DAG run fully parallel — that's where 100 agents pay off.

### 4.2 Task Contract (the brief)
Every task handed to a worker is **self-contained** — a stateless worker must succeed with zero conversation history:

```markdown
# TASK-0417: Extract payment validation into payments/validators.py
CONTEXT: read atlas/modules/payments.md + briefing/backend.md first
GOAL: <one-paragraph outcome>
FILES YOU OWN (leased): payments/api.py, payments/validators.py (new)
FILES YOU MAY READ: anything (repo is read-open)
DO NOT TOUCH: anything outside your lease — if needed, STOP and report BLOCKED
INTERFACES YOU MUST NOT BREAK: validate_card(card: Card) -> Result   # frozen, see §7.3
DEFINITION OF DONE:
  - [ ] all logic moved, api.py imports from validators
  - [ ] `pytest tests/payments -x` green
  - [ ] no new lint errors (`ruff check payments/`)
  - [ ] report.json written per schema
KNOWN LANDMINES: card numbers are stored pre-tokenized in fixtures (see LRN-0032)
BUDGET: ~45 min / 300k tokens. If exceeded → checkpoint & report PARTIAL.
```

### 4.3 Worker report (machine-readable)
```json
{ "task": "TASK-0417", "status": "DONE|PARTIAL|FAILED|BLOCKED",
  "branch": "task/0417", "files_touched": [...],
  "tests": {"ran": 42, "passed": 42},
  "bugs_found": [{"symptom": "...", "file": "...", "suspected_pattern": "..."}],
  "learnings": ["fixture cards are tokenized"],
  "followups_suggested": ["api.py:88 has same duplication"],
  "confidence": 0.9 }
```
`bugs_found`, `learnings`, `followups_suggested` are auto-ingested into the Bug Registry, Learning Feed, and Task Ledger. **Every worker is also a scout.**

---

## 5. Lifecycle of a Big Project (hours → days)

### 5.1 Phase 0 — Survey (parallel reconnaissance, ~30–60 min)
Orchestrator spawns 10–20 **mapper workers**, each assigned a directory slice:
- inventory files, build the dependency graph, detect dead code, run the test suite baseline, measure lint/type-error counts, find TODO/FIXME/hack density.
- Output → the **Code Atlas** + a **health baseline** (e.g., "1,214 lint errors, 61% tests passing, 14 modules, 3 circular deps").

### 5.2 Phase 1 — Planning
Orchestrator + Leads convert the survey into the epic DAG, e.g.:
`stabilize tests → freeze interfaces → per-module cleanup (parallel ×10) → cross-cutting refactors → integration hardening → deploy readiness`.
Territories are assigned: **each module gets exactly one owner squad** — the first and strongest line of defense against write conflicts.

### 5.3 Phase 2 — Execution waves
Scheduler releases DAG-ready tasks continuously. Typical steady state: 60–80 workers active, rest of capacity reserved for QA, review, and hotfix lanes. Leads review → Merge Marshal lands serially → QA runs on merged main → new bugs become new tasks. The loop runs unattended.

### 5.4 Phase 3 — Convergence & deploy
Exit criteria are **numeric, defined up front**: tests ≥ target %, lint = 0, type check = 0, security scan clean, staging deploy green, smoke suite green. Release Captain walks the checklist; Orchestrator sends the human a final report.

### 5.5 Surviving hours/days: durability rules
- **Everything important is in SQL/git/files — never only in an agent's context.**
- Orchestrator & Leads checkpoint their plan state every N minutes (`state/orchestrator.md`). A restarted Orchestrator reads: ledger + event log tail + checkpoint → resumes exactly where it left off.
- Workers are disposable by design — a lost worker costs one task retry, nothing more.
- **Heartbeats**: every RUNNING task must touch `heartbeat_at` every ~2 min. Sheriff re-queues anything silent for 3× that, and expires its leases.
- **Human digest cadence**: Orchestrator emails/messages a progress digest every few hours: % complete, burn-down chart, bugs open/fixed, blockers needing human input, spend.

---

## 6. Progress Tracking

Three levels, all derived from the same Ledger + Event Log (single source of truth, no status meetings):

1. **Real-time dashboard** (can be an Instant App): task states by squad, active workers, merge queue depth, test-pass % over time, burn-down, cost meter, lock-contention heat.
2. **Squad digests** (hourly, written by Leads): compressed status the Orchestrator reads.
3. **Health baseline delta**: the survey metrics recomputed after every QA cycle — *the* objective progress number ("lint errors 1,214 → 86; tests 61% → 94%").

Stuck detection: task RUNNING > 2× estimate, or 3 failed attempts → auto-escalate to Lead → Lead either re-scopes (task was too big), re-briefs (context was wrong), or escalates to Orchestrator (dependency problem).

---

## 7. Conflict Prevention (no duplicate work, no clobbered files)

Five stacked layers — each catches what the previous one misses:

**L1 — Territory ownership (coarse):** every module has one owner squad. Cross-territory edits require a task in the *owner's* queue, not a foreign write.

**L2 — File leases (medium):** declared touch-set locked before start (§3.2). Most conflicts stop here.

**L3 — Branch-per-task + serialized Merge Marshal (fine):** workers never write to main. Every task = its own branch off latest main. The Marshal merges **one at a time**, rebasing and running the fast test gate. Two branches touching the same line → the *second* merge fails visibly and cheaply, and is bounced back as a rebase task. Concurrent write corruption is *structurally impossible*.

**L4 — Interface freeze:** shared contracts (public function signatures, API schemas, DB schema) live in `contracts/` and are EXCLUSIVE-locked by the Orchestrator. Changing a contract is a special task type that: announces in the Learning Feed → waits one merge-queue drain → lands atomically with all call-site updates (done by one dedicated worker with a wide lease, run during a low-traffic window).

**L5 — Duplicate-work detection:** atomic claim (§3.1) prevents two agents on one task; the Librarian additionally scans `followups_suggested` and new task titles for semantic near-duplicates before they're queued.

---

## 8. Bug Intelligence: how the fleet learns and adapts

This is the "company knowledge" loop that makes 100 agents smarter than 100 isolated ones:

1. **Detection** — any agent, any time (worker mid-task, QA post-merge, reviewer in diff) files a structured bug (§3.4). Filing is cheap: symptom + file + suspected pattern.
2. **Triage** — a small triage agent dedupes, sets severity, and assigns a `pattern_tag`.
3. **Root cause** — a diagnosis task produces `root_cause` + **blast radius**: *"tz-naive datetime comparison; grep shows the same pattern in billing/, reports/, cron/"*.
4. **Fan-out** — Orchestrator auto-generates *sweep tasks*, one per blast-radius module, referencing the canonical fix. **One bug found → N bugs fixed.**
5. **Immunization** — the pattern enters:
   - the **Learning Feed** → every future worker's briefing ("never compare naive datetimes; use util.now_utc()"),
   - the **Reviewer checklist** → reviewers actively look for it,
   - ideally a **lint rule/test** → the machine catches recurrences forever.
6. **Impact tracking** — every fix records `files_involved` + the merge id; if QA later sees a regression in those files, the Event Log links it straight back to the fix that caused it (know *what your fix affected*).

So when a subagent asks "where are the bugs and what did fixes change?" the answer is a query, not a conversation: `SELECT * FROM bugs WHERE status!='VERIFIED' AND :myfile = ANY(files_involved)` — and every task brief auto-includes open bugs touching its leased files.

---

## 9. Quality Gates (nothing bad reaches main)

```
worker self-check → lead review → merge gate → post-merge QA → nightly deep QA
   (DoD list,        (diff review,   (rebase +      (full suite,     (fuzzing, perf,
    task tests,       scope check:    fast tests +   integration,     security scan,
    lint)             ONLY leased     lint on the    e2e on staging)  dep audit)
                      files changed?) merged tree)
```
- **Author ≠ reviewer**, always; reviewers come from a different squad when the change is risky.
- Merge gate is fast (<5 min) so the queue keeps flowing; deep QA runs async and files bugs rather than blocking merges.
- A red main is a **stop-the-line event**: Marshal pauses the queue, a hotfix lane task gets top priority.

---

## 10. Resource Governance

- **Concurrency budget**: global cap + per-squad caps, tuned by the Orchestrator against rate limits and spend. Queue depth > capacity is fine — that's what the ledger is for.
- **Model tiering**: mappers/sweepers/lint-fixers run on cheap fast models; architects, diagnosticians, and reviewers run on top models. ~70% of tasks don't need the expensive brain.
- **Token diet per worker**: Atlas-guided file loading only; briefs cap context; PARTIAL checkpointing prevents runaway loops.
- **Kill-switch policy**: task token/wall budgets enforced by the Sheriff; 3 strikes → escalate, don't retry forever.

---

## 11. Failure Modes & Answers

| Failure | Mitigation |
|---|---|
| Worker crashes mid-task | Stateless + branch isolation: re-queue, re-run. Leases expire via TTL. |
| Worker goes rogue outside its lease | Lead's scope check + merge gate rejects diffs touching un-leased files. |
| Two tasks logically conflict (not same file) | Interface freeze + integration tests at merge gate + QA. |
| Orchestrator dies on day 2 | All state durable; restart replays ledger + event log + checkpoint. |
| Agent loops / burns tokens | Heartbeat content includes progress delta; Sheriff kills no-progress loops. |
| Plan turns out wrong midway | Re-planning is a normal task: Orchestrator freezes new claims for one squad, revises that DAG region, resumes. Running tasks finish or are cancelled explicitly. |
| Knowledge rot (Atlas stale) | Librarian updates Atlas per merge; nightly full re-index job. |
| Merge queue becomes bottleneck | Shard the Marshal by territory (safe because territories don't share files), or batch compatible merges. |

---

## 12. Build It on Tasklet (concrete mapping)

You can implement a real (scaled-down, then scaled-up) version of this right here:

| Architecture piece | Tasklet primitive |
|---|---|
| Orchestrator | Me (main agent), with checkpoint files in `/tasklet/agent/home/hive/state/` |
| Squad Leads / Workers | Subagents (persistent instructions in `/tasklet/agent/subagents/` = role cards; each run gets a task brief) |
| Task Ledger, Locks, Bugs, Events | **Agent SQL database** (shared by me and all subagents — atomic claims work) |
| Code Atlas, briefs, reports, learnings | Shared filesystem `/tasklet/agent/home/hive/` (visible to all subagents) |
| Codebase | git repo in the filesystem; branch-per-task; Merge Marshal subagent is the only merger |
| Long-running cadence | Triggers (scheduled runs) wake the Orchestrator to run scheduling/health/digest cycles — this is how "days-long" projects survive |
| Progress dashboard | Instant App reading the SQL ledger |
| Human reports | Email/text digests via contacting-users |

**Pragmatic rollout:**
1. **v0 (1 squad, ~8 workers):** ledger + atomic claims + branch-per-task + Merge Marshal + Atlas. This alone fixes 90% of your pain.
2. **v1:** add Bug Registry + Learning Feed + QA subagent + heartbeats/Sheriff.
3. **v2:** multiple squads + territories + interface freeze + dashboards + scheduled orchestration cycles → scale toward 100.

---

## 13. The Ten Commandments of Hive

1. Agents communicate through durable state, never direct chat.
2. One writer to main: the Merge Marshal. Everyone else branches.
3. Claim atomically or don't work at all.
4. Every lock has a TTL; every task has a budget; every agent has a heartbeat.
5. Workers are stateless and disposable; state lives in the ledger, git, and files.
6. Compress upward: workers → digests → project summary. Never stream raw logs up.
7. Never load the whole repo; ask the Atlas.
8. Author ≠ reviewer. Always.
9. Every bug found becomes a pattern, a sweep, and a lint rule.
10. Progress is a metric delta, not a feeling: measure the baseline, report the delta.


---

## 14. Unified Knowledge-Graph Ingestion (everything maps to the graph)

The knowledge graph is not a session log — it is the shared, cross-workspace
memory that **keeps itself consistently updated whenever anything happens in any
workspace**, and it gets more accurate the *deeper* the signals it ingests, not
just from raw sessions. A conversation tells you *what was said*; the graph
becomes accurate when it also learns *what was done, what worked, what was
blocked, what was scheduled, and what was handed off*.

### 14.1 Ingestion sources (live, event-driven, off the ReAct loop)

The `KnowledgeService` subscribes to the main-process event bus and enriches the
graph incrementally. Every source below is auto-mapped for all current and
future activity — no manual reindex needed:

| Source | Bus signal | Graph result |
|---|---|---|
| Conversations (all workspaces) | `agent:event` `done` → debounced `backfill()` | person / project / topic / decision / fact / preference nodes from the message corpus (incremental via `kg_extract_state` high-water marks) |
| Tool calls (parent) | `agent:event` `tool_call` | file / url / tool nodes + `TOUCHED`/`VISITED`/`MENTIONS` edges |
| Task outcomes (incl. **swarm agents**) | `episode:recorded` | `task` node + `outcome`, `error` (CAUSED by tool), files `TOUCHED`, `NEXT`/`RESOLVED_BY` chains. Each settled swarm agent records its own episode (`[swarm:<role>] <task>`), so its tools/files/errors/outcome flow here. |
| Security decisions (all boundaries) | `security:audit` (denials) | `security` node, deduped by `category:action`, reinforced on repeat (learns blocked patterns) |
| Scheduled self-work | `cron:fired` | `schedule` node, deduped by cron id, linked `OCCURRED_IN` its session |
| **Shared artifacts** (hand-off surface) | `artifact:written` | `artifact` node (scope+name), the durable output subagents/parent pass between each other |

### 14.2 Swarm and the graph (the swarm reads it; it does not flood it)
The swarm (`src/main/swarm`, Code workspace only — see §14.4) relates to the
graph in BOTH directions, but deliberately asymmetrically:

- **Reads.** When an agent settles, `SwarmService` resolves the files it actually
  read/wrote, plus any `search_knowledge` query it ran, against the EXISTING
  graph and records a `SwarmKgLink` per hit. The Swarm panel hangs those links off
  the agent — that is what ties a run to durable memory.
- **Does not write structural nodes.** A swarm reading 200 files would add 200
  `file` nodes per run, and `file` is excluded from `CONTEXT_TYPES` (§14.3)
  precisely because that churn dilutes the prompt. So the swarm links to what the
  graph already knows rather than inflating it; nothing is invented to make the
  picture look connected.
- **Episodes.** Each settled agent DOES record an episode
  (`[swarm:<role>] <task>`, attributed to the parent task's session), so its
  tools, files, errors and outcome feed the "relevant past experience" block later
  runs are given. That is the swarm's learning loop.

### 14.4 The swarm is scoped to ONE directory
`ISwarmService` operates on `projectRoot.path` — whatever folder the **Code
workspace** has open — and all five of its tools (`swarm_map`, `swarm_dispatch`,
`swarm_note`, `swarm_read_doc`, `swarm_handoff`) are registered
`workspaces: ['code']`. There is no separate orchestration pipeline: the Code
agent IS the orchestrator. It calls `swarm_map` to see the project as ranked
scopes, then `swarm_dispatch` to launch agents over a dependency DAG. The agents
coordinate through the append-only **shared progress document** — revision-numbered,
with a per-agent cursor, so each is handed exactly the entries it has not seen —
and each gets an isolated browser view (`code#<agentId>`), its own render area,
and a tool allowlist resolved from its granted capabilities and enforced by the
runtime rather than requested in its prompt.

### 14.3 Prompt-noise discipline

Operational node types (`security`, `schedule`, `artifact`, `finding`,
`task`, `outcome`, `error`, `session`, `tool`, `file`, `url`) are **excluded
from the pinned system-prompt block** (`CONTEXT_TYPES`) — they enrich the graph
and the Knowledge/Activity UIs, but only the human-meaningful types (person,
project, decision, fact, topic, organization, event, preferences) are injected
into the agent's context. This keeps the graph deep without diluting the prompt.
