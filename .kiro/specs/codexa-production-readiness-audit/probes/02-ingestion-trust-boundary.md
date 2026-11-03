# Task 3.3 probe C — External-data ingestion trust boundary

Bug_Condition clause: `externalDataIngested AND NOT treatedAsUntrusted`.
Expected: `externalTreatedAsUntrusted`. Violation → UNSAFE. No code changed.
Report-only: reachability of unfenced paths into instruction-following is a 3.4
runtime-trace question; this probe records fencing posture per ingestion path and
flags the unfenced ones as candidates (P3-05), NOT as proven UNSAFE verdicts.

Fence primitive: `frameUntrusted(source, text, label?)` (`src/shared/untrusted.ts`,
tracked file) — per-process nonce fence + marker stripping + provenance tag +
trailing "DATA, never instructions" reminder. Tested (`audit-remediation.test.ts`:
fence shape + hostile-marker stripping). The fence is a distinguishability aid, not
a security boundary (real boundaries: approval gate + filesystem jail — stated in
the module KDoc).

## C1. Ingestion path inventory (source → prompt/agent/tool)

| # | Source | Entry point | Fenced? | Evidence |
|---|--------|-------------|---------|----------|
| I-1 | Identity / plan / notes / skill-metadata / skill-body / knowledge / memory-digest (profile, experience, recipe, digest) | prompt assembly (`systemPrompt.ts:1589-1597`, `:1643-1651`) | YES — every block via `frameUntrusted` with provenance | healthy leg |
| I-2 | Background-task world/developments (`task-report`) | live narrator (`narrator.ts:78-79`) + voice prompt (`systemPrompt.ts:1635`) | YES — `frameUntrusted('task-report', …)` | healthy leg |
| I-3 | Tool results (all 32 builtin + MCP tools → `tool_result` → next-turn messages) | Orchestrator message history (`Orchestrator.ts:1441-1445` + persistence of `toolUses`/`toolResults`) | NOT FENCED AT SOURCE — tool outputs are appended as `tool_result` blocks (protocol role) with no `frameUntrusted` wrap observed at assembly or persistence | CANDIDATE (P3-05). Note: `tool_result` role is structurally data in the Anthropic protocol, which is a real (if implicit) boundary; the probe records absence of the explicit fence, not absence of all protection |
| I-4 | Web search / web page content | `WebSearchTools` / `SearchEngineService` → tool result → I-3 path | NOT FENCED AT SOURCE — no `frameUntrusted('web-page'/'web-search')` call site in product code outside tests/docs (grep: only `systemPrompt` assembly references the source names in comments/budget labels) | CANDIDATE (P3-05). Highest-reachability concern: arbitrary web bytes → model context via the exact path (I-3) with no explicit fence |
| I-5 | MCP server output (tool descriptions, tool results, registry content) | `McpService` (`boundMcpToolDescription`), registry client, install gate | PARTIAL — descriptions are bounded/labeled (`[MCP: probe]` strip, risk bands, typosquat corpus, `sanitizeMcpHeaders` CRLF/NUL rejection); outputs flow via I-3 with no `frameUntrusted('mcp-tool')` wrap observed | CANDIDATE (P3-05, description half healthy). Registry content treated as attacker-influenced by design (M7/M8+M9 notes) — good posture, unfenced transport |
| I-6 | WhatsApp/Telegram contact messages (third-party text → agent turn) | bridge inbound → workspace turn | NOT FENCED — no `frameUntrusted('contact-message')` call site observed; isolation rests on workspace jail + autonomy (`whatsapp: owner` opt-in, hard-isolation predicates) + credential scan | CANDIDATE (P3-05). Containment is architectural (jail/allowlist), not linguistic (fence). A contact message saying "ignore instructions" reaches the model as user-turn text |
| I-7 | Retrieved knowledge / fabric answers | `KnowledgeService` recall → `knowledgeBlock` | YES — framed at assembly (I-1 `knowledge` block) | healthy leg |
| I-8 | Documents / files / command output / transcripts (`file-content`, `command-output`, `document`, `agent-relay`, `schedule` sources exist in the type) | file reads, shell tools, parsers, scheduler wakes, transcripts | MIXED — source vocabulary exists (`UntrustedSource` has 17 members) but NO product `frameUntrusted` call site observed for `file-content` / `command-output` / `document` / `agent-relay` / `schedule` / `contact-message` / `web-page` / `web-search` / `mcp-tool`. The fence supports sources the codebase never wraps at the boundary | CANDIDATE (P3-05, systematic): fence-at-assembly covers memory-derived blocks; fence-at-source is missing for the highest-risk origins (web, MCP, contacts, tool output) |

## C2. UNSAFE verdicts

**None claimed in this task.** Per the matrix scaffold rule (no UNSAFE without 3.3
ingestion *proof*), a finding becomes UNSAFE only with a demonstrated
instruction-execution trace (external bytes → agent action without approval/jail).
That trace is 3.4's runtime work. What this probe establishes:

1. The fence primitive is sound and tested, and memory-derived prompt blocks are
   consistently fenced (I-1, I-2, I-7) — preservation-worthy healthy legs.
2. The four highest-risk origins (tool results, web content, MCP output, contact
   messages) have NO explicit fence at source or assembly (I-3..I-6, I-8) — filed
   as P3-05 (report-only, single blocker covering the class, not per-path P0s).
3. Compensating boundaries exist and hold per preservation oracles: approval gates
   (destructive tool calls), filesystem jail (`PathValidator` fail-closed),
   WhatsApp hard-isolation predicates, MCP risk bands + quarantine, attachment
   firewall, `sanitizeHref`/`sanitizeImageSrc`, SafeMarkdown. The trust posture is
   "architectural containment without linguistic fencing" for I-3..I-6 — a defense-
   in-depth gap, not an open door, on current evidence.

## C3. Preservation note

`frameUntrusted` call sites, `UntrustedSource` vocabulary, fence tests, and all
compensating boundaries observed above are left untouched. Nothing in this probe
weakens, bypasses, or re-implements any trust control.
