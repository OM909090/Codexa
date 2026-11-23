# Codexa Collaborative Mode: Design Specification

| | |
|---|---|
| **Status** | Draft v2, revised from the original collaborative-mode concept |
| **Date** | 2026-11-17 |
| **Feature** | A "Collaborative" mode in the code workspace input box, next to "Default" |
| **Audience** | Engineers building the Codexa runtime, shared board, agent manager and UI |

**How to read this document.** Sections 1 to 5 explain the idea and the rules that never change. Sections 6 to 14 follow one run phase by phase. Sections 15 to 20 cover the orchestrator, failures, cost, safety, UX and rollout. Section 21 lists open decisions and Section 22 walks through a complete example. The appendices hold defaults, schemas, message types, permissions, role charters, pseudo-code and references. MUST, SHOULD and MAY are used in the usual specification sense. Every number in this document is a starting default to be tuned with measurements (Section 20), not a measured fact.

---

## Contents

1. [Summary, goals and non-goals](#1-summary-goals-and-non-goals)
2. [What changed from the original design](#2-what-changed-from-the-original-design)
3. [Roles and topology](#3-roles-and-topology)
4. [Core principles](#4-core-principles)
5. [Run lifecycle at a glance](#5-run-lifecycle-at-a-glance)
6. [Phase 0: triage and team sizing](#6-phase-0-triage-and-team-sizing)
7. [Phases 1-2: audit, report, hold](#7-phases-1-2-audit-report-hold)
8. [The shared board](#8-the-shared-board)
9. [Phase 3: planning council](#9-phase-3-planning-council)
10. [Phases 4-5: worker review, refine, freeze](#10-phases-4-5-worker-review-refine-freeze)
11. [Phase 6: lead selection and mobilization](#11-phase-6-lead-selection-and-mobilization)
12. [Phase 7: execution in worktrees](#12-phase-7-execution-in-worktrees)
13. [Phase 8: integration (merge train)](#13-phase-8-integration-merge-train)
14. [Phases 9-10: verification and completion](#14-phases-9-10-verification-and-completion)
15. [The orchestrator after launch](#15-the-orchestrator-after-launch)
16. [Failure modes and recovery](#16-failure-modes-and-recovery)
17. [Token and cost model](#17-token-and-cost-model)
18. [Safety and security](#18-safety-and-security)
19. [User experience in Codexa](#19-user-experience-in-codexa)
20. [Evaluation and rollout roadmap](#20-evaluation-and-rollout-roadmap)
21. [Open decisions](#21-open-decisions)
22. [Worked example](#22-worked-example)

Appendices: [A Defaults](#appendix-a-defaults) · [B Schemas](#appendix-b-schemas) · [C Message catalog](#appendix-c-message-catalog) · [D Permissions](#appendix-d-permissions) · [E Role charters](#appendix-e-role-charters) · [F Pseudo-code](#appendix-f-pseudo-code) · [G References](#appendix-g-references)

---

## 1. Summary, goals and non-goals

### 1.1 Summary

In Collaborative mode, a task is carried out by a team instead of a single agent.

1. The **orchestrator** sizes the team from the shape of the codebase, launches it, and steps back. After launch it receives status events only: never code, and never summaries of code.
2. **Workers** each own one area of the codebase. They audit their area in parallel, write a durable dossier, send a report to their planner, and hold.
3. **Planners** each supervise up to five workers. They discuss the plan on a shared board while workers only watch. They then open one structured feedback round in which every worker can challenge the plan, refine the plan, and freeze it.
4. The planners choose a **lead worker**: the worker whose area contains most of the files to change. The lead recruits every worker whose area is affected. Planners go quiet and the board belongs to the workers.
5. The lead publishes exact interfaces and per-file work orders. Every worker edits in its **own git worktree**. A merge train integrates the branches in dependency order, running automatic checks after every merge.
6. A fresh **verifier** audits completeness against evidence. The orchestrator receives a completion report built from that evidence.

### 1.2 Goals

| ID | Goal |
|---|---|
| G1 | Understand a large codebase without overloading any single context window. |
| G2 | Keep the orchestrator's context tiny for the whole run. |
| G3 | No duplicated or colliding work, and changes that fit together across areas. |
| G4 | Plan before editing, and let every worker challenge the plan once. |
| G5 | Predictable cost, with hard limits and visible estimates. |
| G6 | Recoverability: any agent can die and be replaced without losing the run. |

### 1.3 Non-goals

- Replacing Default mode. Small or tightly coupled tasks stay there.
- Free-form agent chat. All communication is typed, capped and logged.
- Merging into the user's branch without approval (default behavior).
- Running agents on several machines (single machine in v1).
- More than one active collaborative run per workspace (v1).

### 1.4 When to use it

Collaborative mode pays off when a task touches several areas that are loosely coupled (a feature that spans API, UI and exports; a rename across modules; a migration with many call sites) and the codebase is too large for one context. It is the wrong tool when the change is small or tightly coupled, for example rewriting one core abstraction or hunting a bug inside one module. The UI SHOULD say so and show the Phase 0 estimate before anything starts.

Published guidance from teams building multi-agent systems agrees on four points, and this design is built around them:

- Multi-agent runs cost several times the tokens of single-agent runs [1][2].
- Reads parallelize easily, while parallel writes need deliberate integration [5].
- Coding is less parallelizable than research [1].
- Teams running such systems in production still caution against swarms of parallel writers [3].

So this design uses parallelism mainly for reading, auditing and reviewing. It isolates writing per worker and integrates it with a deterministic merge train. See Appendix G.

### 1.5 Glossary

| Term | Meaning |
|---|---|
| Area | A disjoint slice of the codebase owned by exactly one worker. |
| Squad | Up to five workers supervised by one planner. |
| Dossier | The durable, versioned description of an area, written by its worker (levels L0, L1, L2). |
| Hold | Waiting for a command after delivering output. Cold hold saves state and releases the session. |
| Council | The planners' discussion, run in blind rounds on the board. |
| Plan | The frozen list of items, contracts and acceptance checks. |
| Lead | The worker accountable for executing a work package. The deputy is its backup. |
| Interface pack | Exact signatures, schemas and stubs committed before parallel editing starts (the contract commit). |
| Work order | The lead's per-worker instruction: what to change and which interfaces to use. |
| Merge train | The integrator's ordered, gated merging of worker branches. |
| Hot file | A shared file that conflicts even when areas are disjoint (lockfiles, route registries, barrel files). |
| Digest | A bounded summary delivered to an agent instead of a live stream. |
| Escalation | The only way to wake planners after mobilization. |

---

## 2. What changed from the original design

The original flow is preserved from the first step to the last. The revisions add the mechanics that a review found missing (Section 2.2). Tags: **KEPT** means the same as the original; **CHANGED** means the same intent with a different mechanism; **ADDED** means a new mechanism.

### 2.1 Traceability

| # | Original design | Tag | In this spec |
|---|---|---|---|
| 1 | New mode in the input box: Default and Collaborative | KEPT | §19 |
| 2 | Orchestrator decides the number of planners and workers from codebase complexity so that all areas are covered | CHANGED | The orchestrator still decides, but uses deterministic runtime tools (partitioner, coverage proof) instead of reading code. §6 |
| 3 | All subagents start exploring immediately | KEPT | Workers audit at once; planners idle. The audit writes a durable dossier and can be cached. §7 |
| 4 | After the audit, agents send a report and hold | CHANGED | "Hold" means persisted state (dossier plus resume note), not a sleeping process. §7.4 |
| 5 | Orchestrator receives only task status | KEPT | Status events are generated by the runtime without an LLM. §15 |
| 6 | Each planner handles at most 5 workers | KEPT | Plus a Chair, report token budgets and drill-down queries. §3, §7.3, §9.5 |
| 7 | Planners discuss on the board; workers only watch | KEPT | Workers get a digest by default (a stream is optional); roles are enforced by the runtime. §8 |
| 8 | After the plan is drafted, all workers give honest feedback, then planners reply | CHANGED | One structured round (ACK, GAP, RISK, OBJECT with evidence), with timeouts. §10 |
| 9 | Planners refine and finalize the plan | CHANGED | The plan has a fixed schema, acceptance checks and a Definition-of-Ready validator. §9.6 |
| 10 | Lead is the worker (or group) with the most affected files | KEPT | Deterministic scoring, plus a deputy and a bounded span of control. §11 |
| 11 | Lead posts a join request; related workers join | CHANGED | The request comes from impact analysis; other workers may offer to join. §11.2-11.3 |
| 12 | Planners hold; workers own the board | KEPT | Planners wake only on escalation. §11.4, §12.9 |
| 13 | Lead gathers facts, finalizes tasks, manages the team | KEPT | Interface pack first, then work orders: the lead defines what and which interfaces; workers decide how inside their files. §12 |
| 14 | Workers edit in their own worktrees | KEPT | Made concrete: branch model, environment profile, scope guard, merge train. §12.4-12.6, §13 |
| 15 | Lead verifies that nothing was missed | CHANGED | The runtime runs acceptance checks and an independent verifier audits. §14 |
| 16 | Orchestrator receives the lead's summary | CHANGED | The summary is assembled by the runtime from evidence, with the lead's commentary and the verifier's verdict. §14.4 |

### 2.2 Gaps found in review, and where each is handled

| Gap | Handled in |
|---|---|
| Parallel edits can still break each other semantically | §12.2 interface pack, §12.4 worktree model, §13 merge train |
| "Done" was self-reported | §14 |
| "Hold" has a real cost, and waiting agents lose context | §7.4 |
| The lead can become the new bottleneck, and there was no path back to the planners | §11.5-11.6, §12.9 |
| Team size was decided before anyone had read the code | §6 |
| Planner fan-in was limited by agent count, not by tokens | §7.3 |
| Watching the board and free debate are expensive | §8.5, §9 |
| The feedback round needed structure, timeouts and evidence | §10 |
| Who must join was unknown until work started | §11.2-11.3 |
| Roles were enforced only by prompts, and waits had no timeouts | §8.3, §16 |

### 2.3 Alternatives considered

| Alternative | Why not (for now) |
|---|---|
| One architect agent writes the whole spec | Cheapest and simplest, but one agent cannot hold a very large codebase. It remains the single-planner path (§9.8). |
| Workers edit one shared directory | A half-edited file breaks other workers' builds. Replaced by worktrees (§12.4). |
| Free-form chat among all agents | Cost grows with messages times readers, and drift is common. Replaced by typed channels and digests (§8). |
| The orchestrator reads audit summaries | Defeats the thin-orchestrator goal. Replaced by status events (§15). |
| The lead self-certifies completion | Self-reported completion is unreliable. Replaced by runtime checks and a verifier (§14). |

---

## 3. Roles and topology

### 3.1 Roles

| Role | Kind | Model tier | Active in phases | Responsibility | Must not |
|---|---|---|---|---|---|
| Orchestrator | LLM plus runtime hooks | Strongest | 0, alerts, final report | Size the team, launch it, handle alerts, relay the result to the user | Read code or board content; edit files |
| Worker | LLM | Strong (audit may use a mid tier) | 1-2, 4, and 6-9 if recruited | Own one area, maintain its dossier, answer questions, implement in its own worktree | Edit outside its work order; post in the council |
| Planner | LLM | Strongest | 3-5; wakes on escalation | Read its squad's reports, plan, refine, assign the lead | Edit files; stay active during execution |
| Chair | A planner | Strongest | 3-5; escalations | Run the council rounds, break ties, own the plan document | Override validator rules |
| Lead | A worker | Strongest available | 6-9 | Recruit, publish interfaces and work orders, manage the team | Change plan scope alone; read every diff; merge branches |
| Deputy | A worker | Same as lead | 6-9 | Back up the lead; coordinate cross-area fixes | n/a |
| Sub-lead | A worker | Same as lead | 7-9 | Manage a cluster of up to five members when the team is larger than five | Change interfaces alone |
| Verifier | LLM, fresh context | Strong | 9 | Independently audit completeness against evidence | Edit files; see the lead's reasoning |
| Runtime services | Deterministic code | None | All | Board, agent manager, worktree manager, integrator, status service, dossier store | n/a |

Phase numbers refer to the lifecycle in Section 5. A **critic planner** (Section 9.8) is a transient planner started only in single-planner runs.

### 3.2 Topology

```mermaid
flowchart TD
    U["User"] -->|"task and mode"| O["Orchestrator"]
    O -->|"launch, then status only"| RT["Runtime services: board, agent manager, worktrees, integrator, status"]
    subgraph PC["Planner council"]
        P1["Planner 1 (Chair)"]
        P2["Planner 2"]
    end
    subgraph SQ1["Squad 1: up to 5 workers"]
        W1["Worker: area A"]
        W2["Worker: area B"]
        W3["Worker: area C"]
    end
    subgraph SQ2["Squad 2: up to 5 workers"]
        W4["Worker: area D"]
        W5["Worker: area E"]
    end
    W1 -->|"report"| P1
    W2 -->|"report"| P1
    W3 -->|"report"| P1
    W4 -->|"report"| P2
    W5 -->|"report"| P2
    P1 <-->|"council"| P2
    RT --- PC
    RT --- SQ1
    RT --- SQ2
```

The runtime services are deterministic code, not agents. Every agent talks to the board through the runtime, which enforces permissions.

### 3.3 Spans of control

A role that reads too many reports loses its context, so every role has a bounded number of direct reports. The orchestrator talks to the runtime, not to agents. A planner reads at most 5 workers. A lead manages at most 5 direct reports. A council has at most 6 planners.

### 3.4 Model tiers

Use the strongest model for roles that decide: orchestrator, planners, leads and verifier. Workers can use a strong or mid tier for audit work, and cheap models are suitable for read-only drill-downs. A third-party write-up of Cohere's benchmark work reports that team gains depended mainly on the strength of the coordinating model, and that a weak lead with cheap workers scored worse than one strong agent working alone [6]. Treat that as directional and verify it on your own tasks.

---

## 4. Core principles

| ID | Principle | In practice |
|---|---|---|
| P1 | The orchestrator stays thin | After launch it sees status events and alerts only. Code and code summaries never reach it. |
| P2 | Knowledge lives in files, not in agent memory | Dossiers, the board log, the plan, branches and commits hold everything. Any agent can be rebuilt from them. |
| P3 | Roles are enforced by the runtime | Permissions are checked by the board service and the tool layer, not requested in prompts. A third-party summary of a failure taxonomy built from over 1,600 multi-agent traces reports that blurry role boundaries cause many failures, and that clarifying them raised one framework's success rate without changing the model [6][7]. |
| P4 | Every wait has a timeout and every agent is replaceable | No phase can stall forever because one agent is silent. |
| P5 | Interfaces first, instructions exact | Parallel workers code against real signatures, never guesses. |
| P6 | Evidence over claims | "Done" is established by checks the runtime runs and by an independent verifier, not by the agent that did the work. |
| P7 | Everything is budgeted | Messages, reports, rounds, agents and whole runs all have caps. |
| P8 | Reads parallelize freely; writes are isolated and integrated deliberately | Auditing, planning and reviewing run in parallel. Editing happens in separate worktrees and merges through a gated train. |

---

## 5. Run lifecycle at a glance

### 5.1 State machine

```mermaid
stateDiagram-v2
    [*] --> Triage
    Triage --> Audit: user confirms
    Audit --> Report: workers reported
    Report --> Council: squads complete
    Council --> Review: plan v1 ready
    Review --> Refine: barrier closed
    Refine --> Freeze: plan v2 valid
    Freeze --> Mobilize: frozen and approved
    Mobilize --> Execute: team formed
    Execute --> Integrate: all work orders ready
    Integrate --> Verify: integration green
    Verify --> Execute: gaps found
    Verify --> Complete: verified
    Complete --> [*]
```

### 5.2 Phases

| # | Phase | Active | Holding | Output | Exit criterion |
|---|---|---|---|---|---|
| 0 | Triage | Orchestrator and runtime tools | Everyone else (not yet started) | Team plan and estimate | User confirms, or auto-start |
| 1 | Audit | All workers | Planners; the orchestrator sees status only | Dossiers | Every worker has reported or timed out |
| 2 | Report | Workers to planners | Workers enter hold | L1 reports delivered | All squads complete |
| 3 | Council | Planners | Workers (read digests) | Plan v1 | Definition of Ready passes |
| 4 | Review | All workers, one round | Planners read after the barrier | Review responses | Barrier closes |
| 5 | Refine and freeze | Planners | Workers | Plan v2, frozen | Frozen and, if enabled, approved by the user |
| 6 | Mobilize | Lead and recruits | Planners (hold) | Team formed | `TEAM_FORMED` |
| 7 | Execute | Team members | Planners and other workers | Interface pack, work orders, READY branches | All work orders READY |
| 8 | Integrate | Integrator; owners fixing failures | Rest of the team | Integration branch | `INTEGRATION_GREEN` |
| 9 | Verify | Verifier and lead | Everyone else | Verdict | `VERIFIED` |
| 10 | Complete | Runtime and lead | Everyone | Completion report | Delivered to the user |

### 5.3 Who advances the state

The runtime owns the state machine. Agents propose transitions by posting typed messages, and the runtime checks each exit criterion before advancing. An escalation pauses only the affected work orders; the run stays in Execute (Section 12.9).

