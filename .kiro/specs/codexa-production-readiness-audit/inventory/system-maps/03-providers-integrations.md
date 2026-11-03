# System-map shells — Providers & integrations (SM-07 … SM-09)

## SM-07 model-provider-infra

- purpose: Multi-provider model access — resolve, stream, cost, resilience.
- owner: `src/main/provider/` (ProviderService, gateway, anthropic, openai,
  modelRegistry, registry.data, resolve/resolveDefaultModel, complete,
  conversation, stream, wire, reasoning, image, profile, cost, TokenService,
  ProviderCooldown, adaptiveWindow, warmWithin, hostBreaker, semaphore,
  errorKind).
- inputs: assembled context + model ref + provider creds (redacted).
- outputs: streamed completions, token/cost usage, error classifications.
- deps: network fetch (SafeFetch), settings (baseURL/model/temperature).
- state: owned — cooldowns, breakers, semaphores, caches (prefix cache);
  observed — channel health.
- events: usage/cost events, `channel:health` (voice/provider), stream rows.
- IPC: provider controls (`useProviderControls.ts`), usage stats
  (`useUsage*.ts`).
- DB: UsageRepository (`usage-cost.test.ts`).
- filesystem: none (in-memory caches).
- external: OpenAI/Anthropic-compatible endpoints, image remotes.
- failure: 4xx/5xx, stream stall/idle, cooldown, host outage, URL confusion.
- recovery: cooldown + breaker + retry, stream honesty/idle/resilience
  handling, model override, fallback.
- tests: `provider-*.test.ts` (cache-prefix, cooldown, error-classification,
  error-spine, gateway, image-remote, model-override, registry, resilience,
  stream-honesty, stream-idle, stream-resilience, tool-escalation,
  url-heuristics, wire-validation), `usage-cost.test.ts`,
  `settings-preservation.test.ts`.
- UI: provider controls, usage stats, error toasts.
- security: apiKey redacted (`SECRET_PATHS` pins `provider.apiKey`);
  `logEvent` redacts; EnvScrubber scrubs shapes.
- perf: adaptive window, warm-within, semaphore concurrency; cost tracked.
- findings: F-03 (shared) — CONNECTED must prove HEALTHY via
  heartbeat/reconnect/media-flow/supervision (3.3 liveness probes).
- evidence: `src/main/provider/` (24 modules); preservation 3.5 redaction.

## SM-08 mcp-integration

- purpose: MCP servers/tools discovery, risk gating, env hardening.
- owner: `src/main/agent/mcp/McpService.ts`,
  `marketplace/McpDiscoveryService.ts`, `mcpRegistryClient.ts`,
  `mcpRisk.ts`, `tools/builtin/McpDiscoveryTools.ts`,
  `db/repositories/McpRegistryRepository.ts`,
  `security/McpCommandValidator.ts`.
- inputs: registry catalog, server configs, discovery queries.
- outputs: namespaced tools, risk verdicts, status.
- deps: marketplace skill sources, subprocess transport.
- state: owned — registry rows, catalog cache; observed — channel health.
- events: `mcp:tools-changed`, `channel:health`.
- IPC: marketplace/MCP handlers; MarketplaceView.
- DB: McpRegistryRepository (`mcp-registry-migration.test.ts`).
- filesystem: server working dirs (sandboxed).
- external: MCP servers (untrusted output → `frameUntrusted('mcp-tool')`).
- failure: incompatible server, probe failure, risky command, env leak.
- recovery: compat shims, probe hardening, risk deny, env hardening.
- tests: `mcp-*.test.ts` (catalog-validates, command-validator, compat-shims,
  discovery-pipeline, discovery-tools, domain-partition, env-hardening,
  hardening, probe-hardening, registry-client, registry-migration, risk,
  tool-description), `browser-mcp-routing.test.ts`,
  `skills-progressive-disclosure.test.ts`.
- UI: MarketplaceView, MCP status surfaces.
- security: command validator, domain partition, env hardening, risk gates —
  ingestion treated as untrusted (review continues 3.3).
- perf: MISSING → F-09 (server probe timeouts/supervision budgets).
- evidence: `src/main/marketplace/mcpRisk.ts`; `oc-registry.runtime.test.ts`.

## SM-09 swarm

- purpose: Multi-agent work on the Code workspace's open project (DAG runs).
- owner: `src/main/swarm/` (SwarmService, AgentRunner, dag, git, modelSelect,
  projectCommands, prompts, repoIndex, scan, toolPolicy, SwarmDoc),
  `tools/builtin/SwarmTools.ts`, `db/repositories/SwarmRepository.ts`,
  `renderer/views/swarm/` (SwarmPanel, SwarmGraph, AgentInspector,
  ProgressDoc, labels).
- inputs: project goal, repo index, agent policies.
- outputs: run graphs, agent traces, shared docs, KG links.
- deps: git, repo scanner, tool policy, provider.
- state: owned — runs/agents/messages/docs/traces.
- events: `swarm:event` (run/agent/message/doc/KG-link/trace rows).
- IPC: swarm handlers; `useSwarm.ts`, drill-in (`useDrillIn.ts`).
- DB: SwarmRepository.
- filesystem: project checkout (git policy).
- external: none beyond provider.
- failure: failed run, agent stall, policy violation.
- recovery: failed-run recovery (`swarm-failed-run-recovery.test.ts`).
- tests: `swarm.test.ts`, `swarm-failed-run-recovery.test.ts`,
  `swarm-browser-tools.test.ts`, `subagent-*.test.ts` (drillin, inherits,
  sessions, trace-fold).
- UI: SwarmPanel/Graph/Inspector/ProgressDoc; SM-06-class cards N/A.
- security: toolPolicy; repo scoping; MISSING → F-10 (swarm tool-policy
  vs approvals cross-check deferred to 3.4).
- perf: MISSING → F-09 (run fanout/concurrency budgets).
- evidence: `src/main/swarm/`; `renderer/views/swarm/`.
