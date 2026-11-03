# Task 3.4 approval↔execution separation matrix A-01 (read-only)

Requirement (design Fix §4): approval separated from execution in the trace — who approved, what was
executed, what was observed. All HEAD unless noted. No code changed.

## A-01.1 Typed turn path (owner at keyboard — the reference path)

1. `handleToolCall` classifies `destructive` per-input (`isDestructive` + `destructiveFor`, HEAD).
2. ALWAYS routes through `this.approval.request(req)` — never gated on `destructive` locally (HEAD
   comment: gating here silently degraded confirm-all to confirm-destructive; the SERVICE applies policy).
3. `ApprovalService.request`: non-destructive → allow (abort-honouring); `deny`-autonomy (whatsapp,
   unknown/injected) → REFUSE + warn-log; `owner`-autonomy (telegram) → auto-allow + audit log;
   Full-Access toggle → allow (never for `deny`); else park Promise + emit `tool:approval-request`
   (HEAD). Request carries `taskId/toolId/toolName/workspace/destructive/toolInput(public-only)/reason`.
4. Settle paths (each exactly-once, guarded `settled` flag): `respond(true/false)` → execute/deny;
   cancel → deny; abort mid-wait → deny + `tool:approval-resolved` (modal dismissed); supersede →
   stale denied + resolved-emit; 5-min timeout → deny + resolved-emit (HEAD).
5. AFTER approval: abort re-check (cancelled-during-wait must not execute), lease acquire (shared
   engines, deadlock-refusal), THEN `tools.execute` (HEAD).
6. Trace: `tool_call` emit → `tool:approval-request` → (`tool:approval-resolved` on non-answer settle)
   → `tool/start` → `tool/end|error` → `tool_result`. Who/what/observed are distinct events (HEAD).
- Verdict: SEPARATED (HEAD). Exemplary.

## A-01.2 Live autopilot path (voice island / worker — approval skipped BY POLICY)

- `if (live)` branch logs `live/autopilot_tool {role, tool, destructive}` and skips the service
  (HEAD). Safety comes from elsewhere: main-assistant allowlist (no device/file-write tools), worker
  filesystem + OS sandbox, every call audit-logged (HEAD comments + `live/prompts.ts` grants).
- Verdict: SEPARATION N/A BY DESIGN (HEAD) — recorded, not a finding. The policy decision (no human
  in the loop during speech) is explicit and logged per call. 3.8 may score the residual risk; this
  task only records it.

## A-01.3 Swarm path (`AgentRunner.dispatch` — NO approval call, scope-clamped instead)

- Gates in order: agent-allowlist → registry check → PARSE_ERROR → loop-guard (3-identical streak) →
  write-scope check (`inScope` subtree, docs-tools exempt) → `deps.tools.execute` (HEAD).
- No `approval.request` invocation on this path (verified: `SwarmService.ts` has no approval token;
  `AgentRunner.ts` approval-hits are absent — HEAD). Writes are bounded by: run-level
  `clampCapabilities` ceiling (`allowWrite/allowShell` switches gate ALL agents), per-agent grant
  narrowing, `swarm_dispatch.destructiveFor` (per-input approval at the PARENT typed turn), subtree
  scoping with cross-scope refusal redirecting to `swarm_note` (HEAD).
- Retry (`TOOL_RETRIES`, transient-only) reuses input through the same authorized `execute` (HEAD).
- Verdict: APPROVAL-BY-PROXY (HEAD) — the swarm NEVER prompts per tool call; its charter (parent
  approval + capability ceiling + scope jail) is the control. Whether that charter suffices for
  write/shell-capable swarms is a policy question → P4-05 (cross-check, report-only; extends F-10).

## A-01.4 Channel paths (WhatsApp / Telegram bridges)

- Agent-driven sends: go through messaging tools (`destructive:true`) → orchestrator approval path
  (A-01.1) with per-input `approvalReason` ("Sends … to …" / "LOCAL FILE … off-device" / status-visibility
  warnings) (HEAD). WhatsApp `deny`-autonomy refuses destructive tools from contact-driven turns (HEAD).
- Bridge-internal sends (receipts, apology messages, pause notices, relay plumbing
  `whatsapp:relay-sent`): transport operations, not tool calls — no approval event (HEAD). Correct by
  layering (the bridge is infrastructure, the agent's SEND is the gated action).
- `noteRelaySend` best-effort pin with swallow-on-failure (HEAD): a failed pin means the reply
  round-trip never completes (reported-back gap, not a send-integrity gap) — noted in T-01.6 E-04/E-05.
- Verdict: SEPARATED at the agent layer (HEAD); bridge internals correctly out of scope. HOLDS.

## A-01.5 Computer-use / browser-engine paths

- `computer_use_start/stop/status` tools: `destructive:false`, workspace-scoped
  (`COMPUTER_USE_MCP_WORKSPACES` = assistant/code/telegram — WhatsApp excluded), settings-gated
  (`enabled()`), lifecycle-managed (start→connect→`load_skill` playbook→stop with disconnect + tool
  unregister) (HEAD). The DRIVING tools (`mcp__cua-driver__*`) arrive via MCP registration with
  session-lifecycle denial + no-shell skill constraints (HEAD comments).
- Shared-engine leases: browser/computer/remotion are process singletons; runs take exclusive leases,
  wait visibly (`noteResourceWait`), refuse on deadlock (HEAD). Status tools never take leases (HEAD).
- F-11 carries (computer-use UI-wiring trace untraced — matrix row 18 UNTESTED); approval posture for
  driver tools follows the MCP path (server registration + workspace scoping, no per-call prompt
  observed) — recorded here, assessed with FC-08/P4-04.
- Verdict: SCOPED + LEASED (HEAD); per-call approval posture for driver tools = P4-04 scope.

## A-01.6 Separation synthesis

- Who approved: `tool:approval-request` (with public input + reason) / auto-allow log
  (`auto_owner_channel`) / deny log (`denied_third_party`) / autopilot log (`autopilot_tool`) (HEAD).
- What was executed: `tool/start {name}` + outcome `tool/end|error {name, ms, ok, error?}` (HEAD) +
  TREE `effect_unobserved` (unproven).
- What was observed: per E-01..E-13 in `00-runtime-trace.md` — HEAD-observed for sends/persist/seal;
  TREE-only for file write/edit; absent for the FC-02..FC-08 classes.
- The trace SEPARATES the three on every path except A-01.2 (by policy) and A-01.3 (by charter) —
  both explicitly recorded, neither a silent conflation. No path was found where approval and
  execution are the same event.
