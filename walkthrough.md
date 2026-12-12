# Security Summary

This walkthrough covers the security and sandbox re-audit performed across Codexa's workspaces, agent runtime, tool execution layer, and desktop renderer.

### Key Protections Verified
- **Per-workspace filesystem confinement**: File read/write tools are restricted to the active workspace's working directory and agent data directories in ask-mode, blocking directory traversal, percent-encoded escapes, symlink escapes outside approved roots, system directories (`/etc`, `/proc`, `/sys`), and sensitive credential files (`.env*`, SSH private keys, TLS keys, `credentials.json`, `codexa.db`, `mcp-servers.json`).
- **OS command isolation & environment scrubbing**: Shell execution strips secret-bearing environment variables before spawning processes, rejects unsafe shell escape chains in jailed mode, and wraps commands inside a read-only-root OS sandbox (`bubblewrap`) when installed on the host.
- **External channel isolation (WhatsApp)**: Third-party WhatsApp contact turns run in a strict boundary with no shell tool, no unapproved file writes, no browser or desktop control, no cross-workspace agent relays, and no access to other chats or owner-private memory. Outbound messaging from the owner-only Master console is enforced through chat workers at the dispatch gate rather than direct sends.
- **Trusted runtime channel integrity**: Before executing any tool call, the orchestrator strips all model-supplied `__`-prefixed arguments so prompt-injected payloads cannot forge workspace identity, conversation ownership, or owner-privilege flags.
- **Outbound network protection & secret redaction**: Outbound HTTP fetches block loopback, private LAN, IPv6-mapped private, link-local, and cloud metadata IP addresses. Secret-shaped tokens are redacted from tool outputs, UI stream events, logs, and persisted settings diagnostics.
- **Aligned workspace system instructions**: Removed an outdated prompt line claiming Codexa did not run in a sandbox and replaced it with accurate per-workspace environment sandbox rules across Assistant, Code, Telegram, WhatsApp, WhatsApp Master, Live Voice (main + background workers), and Team Subagents.

### Remaining Release Hardening Item
- **Transitive dev/packaging dependency lockfile refresh**: `bun audit` reported stale transitive advisories in `bun.lock` (`tar`, `tinypool`, `undici`, `vitest`, `minimatch`). Refreshing `bun.lock` before packaging production installers will align the lockfile with the updated overrides in `package.json`.

---

## PoC Verification

All security and isolation controls were verified directly against the live codebase using automated unit suites, static analysis, and headless browser checks:

1. **Workspace System Instructions & Sandbox Boundaries (`src/__tests__/workspace-system-instructions.test.ts` + `system-prompt-layers.test.ts` + `system-prompt-budget.test.ts` + `whatsapp-item7-prompt-safety.test.ts`)**
   - Verified all 4 typed workspaces (`assistant`, `code`, `telegram`, `whatsapp`), `wa-master`, Live Voice main + worker, and Team Subagents carry accurate environment sandbox rules and system principles while keeping full prompts under 22 KB and subagents under 13 KB.
   - Verified WhatsApp contact turns never receive desktop control, browser control, shell commands, or agent-network relay instructions.

2. **Filesystem Jail & Credential Protection (`src/__tests__/path-validator.test.ts`, 18 tests)**
   - Verified traversal (`../`), percent-encoded traversal (`%2e%2e`, `%2f`), symlink loops (`ELOOP`), protected system paths (`/etc/passwd`, `/proc/.../environ`, `/sys/kernel`), and credential filenames (`.env`, `.env.production`, `id_rsa`, `server.pem`, `app.key`, `credentials.json`) are denied fail-closed.

3. **Shell Jail, Network SSRF, Anti-Forging & Secret Redaction**
   - `src/__tests__/shell-jail.test.ts`: Verified jailed shell command restrictions and env scrubbing.
   - `src/__tests__/ssrf-ipv6-decoding.test.ts`: Verified loopback, private, and IPv6-mapped private targets are blocked.
   - `src/__tests__/tool-authorization.test.ts` (12 tests): Verified workspace tool gating and `__`-key stripping in `Orchestrator.ts` prevent privilege escalation from model arguments.
   - `src/__tests__/secret-redaction.test.ts` (16 tests) & `src/__tests__/safe-href.test.ts` (32 tests): Verified secret redaction in logs/outputs and safe link sanitization in the renderer.

4. **Static Analysis, Test Gate & Live UI Verification**
   - `npx tsc --noEmit`: 0 errors.
   - `npm run lint -- --max-warnings 510`: 0 errors (463 warnings).
   - 20 Vitest suites (396 passed) + `src/main/agent/tools/toolGroups.test.ts` (3/3 passed).
   - Live headless Chromium verification at `1440x900` across Assistant and WhatsApp views: 0 console errors, 0 warnings, legible WCAG AA sidebar shortcut badges, clean non-duplicated accessibility tab names, aligned `Codexa / Assistant` breadcrumb, and single primary onboarding CTA on WhatsApp.
