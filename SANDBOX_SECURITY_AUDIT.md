# Execution boundaries and trust

**Decision:** Codexa is a desktop application with scoped tools and several host execution paths. It is not a single isolated virtual machine. No sandbox or compliance certification follows from this review.

## Authority map

| Surface | Enforcement in source | Limits |
|---|---|---|
| Renderer to main | Preload API, IPC validation, `security/IpcSenderGuard`, `IpcWindowPolicy`, `SecurityGateway` | Renderer visibility is not execution permission. Direct desktop operations are not agent tools. |
| Conversation | `ChatService.ownedSession`, session binding and task correlation | A workspace is not a user account. Stable channel IDs and backing session IDs have different meanings. |
| Tool invocation | `sanitizeModelToolInput`, frozen execution context, `ApprovalService`, team hooks, registry workspace checks | `__` fields supplied by the model are removed. Legacy trusted direct registry callers still have an input-field compatibility route. Authorization is distributed across these layers, not provided by `execute` alone. |
| Files | Workspace roots, `PathValidator`, `FileTools`, scoped write/revision and ownership checks | Live sandbox root takes precedence, then worktree, then pinned project/workspace. Structured file policy is not confinement for arbitrary native processes. |
| Shell | `ShellTools`, `EnvScrubber`, `commandSandbox`, process group and output limits | Default Linux wrapper hides selected credential locations, **not** all host writes. Strict profile uses a read-only root with writable grants and temporary storage. Real host support is required. |
| Network and secrets | `SafeFetch` for its callers, MCP transport validation, scrubbed child environments, result redaction | Not a universal network proxy or DLP boundary. User-configured integration credentials remain available to their intended services. Treat logs, journals, spill files, attachments and captures as sensitive. |
| MCP | Configured workspace/name policy, local read-only classification, registration revision checks, size/rate limits, provenance | External processes and remote servers have independent authority. Descriptions, suggestions and results are data. A local grant is a trust decision, not a proof of behavior. |
| Code Mode | Strict declarative read grammar and normal per-operation dispatch | No arbitrary JavaScript, shell or new interpreter. The host still runs native file operations. |

## Execution modes

`createBackend.isFullAccess` excludes sandboxed tasks and hard-isolated workspaces. An owner can opt into wider desktop authority. `ApprovalService.request` treats interactive destructive operations differently from owner channels and non-privileged external contacts. Pending requests are correlated by task and tool, expire after five minutes, and deny on cancellation. The approval contract now passes trusted conversation, scope and relay fields directly instead of casting an incompatible object or inspecting model arguments. A user's Full Access choice is not equivalent to independent per-operation confirmation.

Live workers run on autopilot. Their role and grants must be enforced without relying on a visible confirmation modal. The background shell now checks for an actual wrapped invocation immediately before spawn as well as checking availability earlier. A missing wrapper refuses that command. Ordinary desktop and team verification paths may still run without OS-level isolation where the wrapper is unavailable. The prompt no longer promises universal OS or network isolation. The team verifier uses the configured approval policy; no injected approver, a denial or a cancellation means no command. Its process helper is distinct from the general agent shell.

## Evidence and release limitations

`agent-core-reliability`, `approval-service`, `tool-authorization`, `mcp-*`, `team-service`, `live-runtime`, `live-liveness` and `agent-code-mode` test contracts with local doubles and disposable files. The review did not execute arbitrary server software, use production credentials, validate every platform's process teardown or observe a deployed operating-system boundary. Do not enable unattended workloads that require hard host or egress isolation on this evidence. Require local policy review of MCP grants, verification commands and the host deployment configuration first.
