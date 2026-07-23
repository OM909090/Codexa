<task id="ses_0896ea4ccffeDk6gV3k7NG8vu9" state="completed">
<task_result>
Now I have all the files. Let me compile the comprehensive documentation.

---

# Antigravity (Codexa) — Security Layer, Shared Modules & Configuration

## Table of Contents

1. [Security Layer](#security-layer)
   - [SecurityGateway](#11-securitygateway)
   - [McpCommandValidator](#12-mcpcommandvalidator)
   - [IpcSenderGuard](#13-ipcsenderguard)
   - [RateLimiter](#14-ratelimiter)
   - [PathValidator](#15-pathvalidator)
   - [SafeFetch](#16-safefetch)
   - [IpcGuard](#17-ipcguard)
   - [EnvScrubber](#18-envscrubber)
   - [InputSanitizer](#19-inputsanitizer)
   - [Security Barrel (index.ts)](#110-security-barrel-indexts)
2. [Shared Modules](#shared-modules)
   - [catalog.ts](#21-catalogts)
   - [ipc.ts](#22-ipcts)
   - [logger.ts](#23-loggerts)
   - [orchestration.ts](#24-orchestrationts)
   - [types.ts](#25-typests)
   - [settings.ts](#26-settingsts)
   - [events.ts](#27-eventsts)
3. [Configuration](#configuration)
   - [package.json](#31-packagejson)
   - [tsconfig.json](#32-tsconfigjson)
   - [electron.vite.config.ts](#33-electronviteconfigts)
   - [electron-builder.yml](#34-electron-builderyml)
   - [eslint.config.js](#35-eslintconfigjs)
   - [vitest.config.ts](#36-vitestconfigts)
   - [.gitignore](#37-gitignore)
   - [ARCHITECTURE.md](#38-architecturemd)
   - [AGENT.md](#39-agentmd)

---

# Security Layer

The security layer is a comprehensive, multi-pronged defense system implemented in `src/main/security/`. It enforces filesystem path validation, input sanitization, rate limiting, SSRF prevention, environment scrubbing, MCP command allow-listing, IPC sender verification, and IPC-time authorization. All primitives are composed via a single `SecurityGateway` facade that is frozen after construction to prevent tampering.

---

## 1.1 SecurityGateway

**File:** `src/main/security/SecurityGateway.ts` (224 lines)

### Purpose
The central security facade. Every domain in the main process depends on this single object rather than wiring individual validators. It composes `PathValidator`, `InputSanitizer`, `RateLimiter`, and `McpCommandValidator`, adding an audit trail (ring buffer), payload validation, and tamper resistance via `Object.freeze()`.

### Exports

| Export | Kind | Description |
|---|---|---|
| `SecurityGateway` | Class | The composed security facade |
| `SecurityDenialCategory` | Type | Union of denial categories |
| `SecurityAuditEntry` | Interface | Audit log entry shape |
| `SecurityGatewayError` | Class | Typed security error with category |

### Types

```typescript
type SecurityDenialCategory =
  | 'path_violation'
  | 'rate_exceeded'
  | 'payload_invalid'
  | 'command_rejected'
  | 'sender_untrusted'
  | 'input_overflow'

interface SecurityAuditEntry {
  timestamp: number
  category: SecurityDenialCategory | 'allowed'
  action: string
  detail?: string
  permitted: boolean
}
```

### Constants

| Name | Value | Description |
|---|---|---|
| `MAX_AUDIT_ENTRIES` | 1000 | Ring buffer capacity |
| `MAX_PAYLOAD_BYTES` | 10,485,760 (10 MiB) | Maximum payload for `validateIpcPayload` |

### Class: `SecurityGateway`

#### Constructor
```typescript
constructor(pathValidator: PathValidator)
```
Creates `InputSanitizer`, `RateLimiter`, `McpCommandValidator` internally. The `PathValidator` is injected (holds granted-root state owned elsewhere).

#### Properties

| Property | Type | Description |
|---|---|---|
| `paths` | `PathValidator` (readonly) | Path firewall |
| `sanitizer` | `InputSanitizer` (readonly) | Prototype-pollution sanitizer |
| `rateLimiter` | `RateLimiter` (readonly) | Sliding-window rate limiter |
| `mcpCommands` | `McpCommandValidator` (readonly) | MCP command allow-list |

#### Methods

| Method | Signature | Description |
|---|---|---|
| `seal()` | `(): this` | Freeze the instance to prevent property replacement. Must be called once after DI wiring. Sets `sealed = true` BEFORE `Object.freeze(this)`. |
| `validatePath(p)` | `(p: string): string` | Resolve + firewall a filesystem path. Throws on violation. Audit-logged. |
| `sanitize<T>(obj)` | `(obj: T): T` | Strip prototype-pollution keys recursively. |
| `clamp(s, max)` | `(s: string, max: number): string` | Truncate a string to `max` chars. |
| `rateOk(key, limit, windowMs, burstLimit?)` | `(key: string, limit: number, windowMs: number, burstLimit?: number): boolean` | Check rate limit. Records denial audit entry when exceeded. |
| `validateMcpCommand(command, args, env?)` | `(command: string, args: string[], env?: Record<string, string>): McpValidationResult` | Validate MCP launch command against allow-list. |
| `validateIpcPayload<T>(raw, channel)` | `(raw: T, channel: string): T` | Check payload size + sanitize. Throws `SecurityGatewayError` on overflow. |
| `getAuditLog(limit?)` | `(limit?: number): SecurityAuditEntry[]` | Recent audit entries, most recent first. |
| `getDenialCount(windowMs?)` | `(windowMs?: number): number` | Count of denials within a time window (for alerting). |
| `dispose()` | `(): void` | Stop the rate limiter GC timer. |

#### Audit Trail
- Stored as a ring buffer of `SecurityAuditEntry` (max 1000).
- Entries are overwritten in-place; `orderedAudit()` rotates around `auditIndex % MAX` to recover chronological order.
- Denials are logged at `warn` level via `createLogger('security:gateway')`.

### Class: `SecurityGatewayError`
```typescript
class SecurityGatewayError extends Error {
  constructor(message: string, readonly category: SecurityDenialCategory)
}
```
Typed error for downstream discrimination by category.

---

## 1.2 McpCommandValidator

**File:** `src/main/security/McpCommandValidator.ts` (227 lines)

### Purpose
Allow-list validator for MCP server launch commands. MCP servers are spawned as child processes; this gate ensures only known-safe launchers run and that no shell metacharacters or arbitrary binaries sneak through.

### Exports

| Export | Kind |
|---|---|
| `McpCommandValidator` | Class |
| `McpValidationResult` | Interface |

### Types
```typescript
interface McpValidationResult {
  ok: boolean
  reason?: string
}
```

### Constants

| Name | Value | Description |
|---|---|---|
| `ALLOWED_COMMANDS` | `Set{'npx','node','uvx','python','python3'}` | Only permitted launcher binaries |
| `SHELL_METACHARACTERS` | `[';', '\|', '&', '`', '$(', '>', '<', '\n', '\r']` | Blocked in command/args |
| `MAX_ARGS` | 64 | Arg-list bomb prevention |
| `MAX_ARG_LENGTH` | 4096 | Individual arg length cap |
| `EVAL_FLAG_RE` | `/^-e\|-c\|-p\|-r\|-eval\|-command\|-print\|-require\|-import\|-loader\|-experimental-loader\|-experimental-vm-modules(=\|$)/i` | Inline code-execution flags |
| `DEBUGGER_FLAG_RE` | `/^--inspect\|.../i` | Debugger/profiling flags |
| `EXPERIMENTAL_FLAG_RE` | `/^--harmony\|.../i` | Experimental/harmony flags |
| `PATH_TRAVERSAL_RE` | `/(^[\|[/\\])\.\.(?:[/\\]\|$)/` | Path traversal in args |
| `CREDENTIAL_URL_RE` | `/[a-z][a-z0-9+.-]*:\/\/[^@\s\/]+:[^@\s\/]+@/i` | URLs with embedded credentials |
| `DANGEROUS_ENV_KEYS` | 18 entries | `NODE_OPTIONS`, `PYTHONSTARTUP`, `LD_PRELOAD`, etc. |
| `DANGEROUS_ENV_PATTERNS` | 3 regexes | `_OPTIONS$`, `npm_config_*`, `GIT_EXEC_PATH` |

### Class: `McpCommandValidator`

#### Method: `validate`
```typescript
validate(command: string, args: string[], env?: Record<string, string>): McpValidationResult
```

**Validation chain (command):**
1. Reject null bytes
2. Reject command length > 256
3. Reject shell metacharacters
4. Reject absolute paths (`isAbsolute`)
5. Reject path separators (`/` or `\`)
6. Reject if not in `ALLOWED_COMMANDS`

**Validation chain (args):**
1. Max 64 args
2. Per-arg: null bytes, length > 4096, shell metacharacters, eval flags, debugger flags, experimental flags, path traversal, credential URLs

**Validation chain (env):**
1. Max 128 env keys
2. Per-key: dangerous key names, dangerous patterns, null bytes, value length > 8192, shell metacharacters in values

---

## 1.3 IpcSenderGuard

**File:** `src/main/security/IpcSenderGuard.ts` (191 lines)

### Purpose
Trusted-sender gate for privileged IPC handlers. Every `ipcMain.handle` channel exposes main-process capability; this guard verifies per-call that the invoking frame is alive, is the MAIN frame, is loaded from an app entry point, and is not from a guest WebContents.

### Exports

| Export | Kind |
|---|---|
| `configureTrustedSenderEntries` | Function |
| `isTrustedSenderUrl` | Function |
| `isValidWebContents` | Function |
| `senderFingerprint` | Function |
| `assertTrustedIpcSender` | Function |
| `getRecentViolations` | Function |

### Constants
| Name | Value |
|---|---|
| `APP_ENTRY_SUFFIXES` | `['/renderer/index.html', '/renderer/island.html']` |
| `MAX_VIOLATION_LOG` | 50 |

### Functions

#### `configureTrustedSenderEntries(hrefs: string[]): void`
Pin exact packaged entry file URLs at boot (production only). Sets `trustedFileHrefs`.

#### `isTrustedSenderUrl(url: string): boolean`
Returns true if `url` is a `file:` URL matching a pinned entry or a suffix fallback, OR the dev-server origin.

#### `isValidWebContents(wc: WebContents): boolean`
Checks: not destroyed, not crashed, type === `'window'` (rejects `<webview>` guests and `browserView`).

#### `senderFingerprint(e: IpcMainInvokeEvent): string`
Returns `wc=<id>:frame=<routingId>:pid=<processId>` for audit trail.

#### `assertTrustedIpcSender(e, channel): void`
The main guard function. Throws if:
1. WebContents is destroyed/crashed/guest
2. senderFrame is null
3. senderFrame is not mainFrame (subframe rejection)
4. Frame URL is untrusted
5. Frame origin doesn't match expected origin

#### `getRecentViolations()`
Returns recent violation records (url, channel, timestamp).

---

## 1.4 RateLimiter

**File:** `src/main/security/RateLimiter.ts` (110 lines)

### Purpose
Sliding-window rate limiter with automatic memory management. Records timestamps per key, prunes old entries lazily, and prevents hash-flooding DoS via a max tracked keys cap.

### Exports

| Export | Kind |
|---|---|
| `RateLimiter` | Class |

### Constants
| Name | Value | Description |
|---|---|---|
| `GC_INTERVAL_MS` | 60,000 | Background sweep interval |
| `MAX_TRACKED_KEYS` | 10,000 | Hash-flooding cap |
| `BURST_WINDOW_MS` | 1,000 | Burst detection micro-window |

### Class: `RateLimiter`

#### Constructor
Starts a `setInterval` GC timer (unref'd so it doesn't keep the process alive).

#### Methods

| Method | Signature | Description |
|---|---|---|
| `check(key, limit, windowMs, burstLimit?)` | `(key: string, limit: number, windowMs: number, burstLimit?: number): boolean` | Record a hit and check if within limit. Returns `false` when exceeded. Burst check applies a 1-second micro-window. Fails closed when key count is at capacity. |
| `reset(key?)` | `(key?: string): void` | Clear one key or all. |
| `size` (getter) | `(): number` | Number of tracked keys. |
| `dispose()` | `(): void` | Stop GC timer. |

#### GC
Runs every 60s. Removes keys not accessed within `GC_INTERVAL_MS`. Prevents unbounded memory growth from one-off keys.

---

## 1.5 PathValidator

**File:** `src/main/security/PathValidator.ts` (286 lines)

### Purpose
Filesystem path firewall. Every path crossing into a filesystem operation goes through `validate()`. Resolves symlinks, enforces granted roots, blocks protected system locations, rejects device files and sensitive filenames.

### Exports

| Export | Kind |
|---|---|
| `PathValidator` | Class |

### Constants

| Name | Description |
|---|---|
| `MAX_PATH_LENGTH` | 4096 (Linux PATH_MAX) |
| `MAX_ROOTS` | 32 granted roots |
| `PROTECTED_ABSOLUTE` | `/etc`, `/sys`, `/proc`, `/boot`, `/dev`, `/var/run`, `/run`, `/usr/sbin`, `/sbin` |
| `PROTECTED_HOME_RELATIVE` | 30 entries: `.ssh`, `.gnupg`, `.aws`, `.docker`, `.kube`, `.netrc`, `.git-credentials`, `.npmrc`, `.bash_history`, `.password-store`, `.vault-token`, etc. |
| `SENSITIVE_FILENAME_PATTERNS` | 9 regexes: `.env*`, `id_rsa*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `master.key`, `credentials.json`, `service-account*.json` |
| `CASE_INSENSITIVE_FS` | `true` on macOS/Windows |

### Class: `PathValidator`

#### Constructor
Computes protected home-relative paths from `homedir()`.

#### Methods

| Method | Signature | Description |
|---|---|---|
| `grantRoot(absPath)` | `(absPath: string): void` | Register an allowed project root (realpath-resolved). Max 32 roots. |
| `setSensitiveFilenameChecks(enabled)` | `(enabled: boolean): void` | Toggle sensitive filename checks (for testing). |
| `validate(p)` | `(p: string): string` | Full validation pipeline. Returns safe resolved path or throws. |
| `validateForListing(p)` | `(p: string): string` | Relaxed validation for file listing (skips sensitive filename check). |

#### Validation Pipeline (`validate`)
1. Reject null bytes
2. Reject length > 4096
3. Detect percent-encoded traversal (`%00`, `%2f`, `%5c`, `%2e%2e`)
4. Normalize + resolve (realpathSync for existing, walk-up for not-yet-created)
5. Reject protected system locations
6. Reject paths outside granted roots
7. Reject device files, FIFOs, sockets
8. Reject sensitive filenames (`.env`, `id_rsa`, `*.pem`, etc.)

#### `toRealPath(absPath)`
Walks up the directory tree to find the deepest existing ancestor, realpath-resolves it, then re-attaches the non-existent tail. Defeats symlink games while validating paths for files about to be created.

---

## 1.6 SafeFetch

**File:** `src/main/security/SafeFetch.ts` (539 lines)

### Purpose
SSRF-hardened HTTP(S) fetch for agent web tooling. Defends against DNS rebinding, private IP pivoting, protocol smuggling, credential exfiltration, and OOM via large responses.

### Exports

| Export | Kind |
|---|---|
| `safeFetch` | Function |
| `safeFetchBinary` | Function |
| `assertPublicHost` | Function |
| `SafeFetchError` | Class |
| `SafeFetchOptions` | Interface |
| `SafeFetchResult` | Interface |
| `SafeFetchBinaryResult` | Interface |

### Types

```typescript
interface SafeFetchOptions {
  method?: string
  headers?: Record<string, string>
  signal?: AbortSignal
  timeoutMs?: number           // default: 15,000
  maxBytes?: number            // default: 4 MiB (text) / 16 MiB (binary)
  allowHosts?: string[]        // hosts bypassing private IP firewall
  maxRedirects?: number        // default: 4
}

interface SafeFetchResult {
  status: number
  finalUrl: string
  contentType: string
  body: string
  truncated: boolean
}

interface SafeFetchBinaryResult {
  status: number
  finalUrl: string
  contentType: string
  buffer: Buffer
  truncated: boolean
}

class SafeFetchError extends Error {
  readonly code: 'protocol' | 'ssrf' | 'dns' | 'redirect' | 'size' | 'timeout' | 'network' | 'input'
}
```

### Functions

#### `safeFetch(rawUrl, opts?)`
1. Parse URL, enforce `http:`/`https:` scheme
2. Block embedded credentials (`user:pass@host`)
3. Block hostnames > 253 chars
4. Block internal service ports (Redis, MongoDB, PostgreSQL, MySQL, Elasticsearch, etcd, Consul, Kubernetes, SMTP, etc.)
5. DNS resolve + IP firewall (public unicast only)
6. Connection pinning via undici Agent to prevent DNS rebinding
7. Manual redirect following with per-hop re-validation
8. Hard body-size cap (streamed) + wall-clock timeout

#### `safeFetchBinary(rawUrl, opts?)`
Same defenses as `safeFetch` but returns raw `Buffer` instead of UTF-8 text. 16 MiB default cap.

#### `assertPublicHost(hostname, allow?)`
Resolves hostname, checks every address is public unicast. Returns the IP for connection pinning, or `null` for allow-listed hosts (trusted by name). Blocks: loopback, private (`10.*`, `172.16-31.*`, `192.168.*`), link-local (`169.254.*`), CGNAT, multicast, `localhost`, `.local`, `.internal`.

### Internal Service Ports Blocked
6379 (Redis), 27017 (MongoDB), 5432 (PostgreSQL), 3306 (MySQL), 9200/9300 (Elasticsearch), 2379/2380 (etcd), 8500/8600 (Consul), 11211 (Memcached), 6443 (Kubernetes), 10250/10255 (Kubelet), 4194 (cAdvisor), 25/587/465 (SMTP).

### Private IP Detection
- **IPv4:** `0.*`, `127.*`, `10.*`, `172.16-31.*`, `192.168.*`, `169.254.*`, `100.64-127.*`, `>=224`
- **IPv6:** `::1`, `::`, `fe80*`, `fc*`/`fd*`, `ff*`, `::ffff:*` (embedded v4 validated)

### DNS Rebinding Defense
Uses undici `Agent` with custom `lookup` hook to pin the TCP connection to the exact validated IP, preventing the socket from being rebound to a different address between validation and connect.

---

## 1.7 IpcGuard

**File:** `src/main/security/IpcGuard.ts` (231 lines)

### Purpose
IPC-time authorization guard. Enforces workspace ownership, per-window/per-channel rate limits, channel allow-lists, payload size limits, and automatic sender lockout after repeated violations.

### Exports

| Export | Kind |
|---|---|
| `IpcGuard` | Class |
| `ChannelRateConfig` | Interface |

### Types

```typescript
interface ChannelRateConfig {
  limit: number
  windowMs: number
  burstLimit?: number
  maxPayloadBytes?: number
}
```

### Constants
| Name | Value |
|---|---|
| `DEFAULT_RATE_LIMIT` | 60 calls/window |
| `DEFAULT_RATE_WINDOW_MS` | 60,000ms |
| `DEFAULT_MAX_PAYLOAD_BYTES` | 5,242,880 (5 MiB) |
| `LOCKOUT_THRESHOLD` | 10 denials |
| `LOCKOUT_WINDOW_MS` | 60,000ms |
| `LOCKOUT_DURATION_MS` | 300,000ms (5 min) |

### Class: `IpcGuard`

#### Constructor
```typescript
constructor(private readonly rateLimiter: RateLimiter)
```

#### Methods

| Method | Description |
|---|---|
| `registerChannel(channel, config?)` | Register a channel as allowed with optional rate/payload config. |
| `registerChannels(channels[], config?)` | Register multiple channels. |
| `checkChannel(windowId, channel)` | Reject unregistered channels. |
| `checkLockout(windowId)` | Reject if sender is locked out. |
| `checkOwnership(windowId, workspace, expected)` | Reject workspace mismatch. |
| `checkRate(windowId, channel, limit?, windowMs?)` | Check rate via `RateLimiter`. |
| `checkPayloadSize(windowId, channel, bytes)` | Reject oversized payloads. |
| `checkAll(windowId, channel, workspace?, expected?, payloadBytes?)` | Combined check: lockout → channel → ownership → payload → rate. |
| `lockedOutCount` (getter) | Count of currently locked-out senders. |
| `resetLockouts()` | Clear all lockouts and denial history. |

#### Lockout Mechanism
When a sender accumulates ≥ 10 denials within 60 seconds, they are locked out for 5 minutes. The denial counter resets after a fresh window.

---

## 1.8 EnvScrubber

**File:** `src/main/security/EnvScrubber.ts` (240 lines)

### Purpose
Secret-shaped environment scrubbing for child processes the agent spawns. Removes credential-bearing env vars (API keys, tokens, cloud creds) that a prompt-injected model could exfiltrate.

### Exports

| Export | Kind |
|---|---|
| `scrubSecretEnv` | Function |
| `isSecretEnvKey` | Function |
| `isSecretEnvValue` | Function |
| `redactSecretsInText` | Function |
| `listScrubbed` | Function (internal) |

### Detection Layers

#### 1. Segment-Based Key Matching (`SECRET_SEGMENTS`)
19 segments: `KEY`, `APIKEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `CREDENTIALS`, `AUTH`, `BEARER`, `PRIVATE`, `CERT`, `CERTIFICATE`, `PEM`, `RSA`, `DSA`, `ECDSA`, `SIGNING`, `ENCRYPTION`, `HMAC`, `HASH`, `SALT`.

#### 2. Exact-Key Matching (`SECRET_EXACT`)
58 entries including: `AWS_SESSION_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`, `GH_TOKEN`, `GITLAB_TOKEN`, `KUBECONFIG`, `VAULT_TOKEN`, `DATABASE_URL`, `REDIS_URL`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `STRIPE_SECRET_KEY`, `SSH_PRIVATE_KEY`, `JWT_SECRET`, `SESSION_SECRET`, etc.

#### 3. Prefix Matching (`SECRET_PREFIXES`)
`AZURE_*`, `GCP_*`, `GCLOUD_*`, `FIREBASE_*`, `SUPABASE_*`.

#### 4. Heuristic Value Matching (`SECRET_VALUE_PATTERNS`)
- JWTs (`eyJ...eyJ...`)
- URLs with credentials (`scheme://user:pass@host`)
- AWS keys (`AKIA...`)
- Long hex strings (>40 chars)
- High-entropy base64 (>40 chars)

#### 5. Text Redaction (`redactSecretsInText`)
Global regex patterns for redacting secrets within free text:
- Provider tokens: `sk-proj-*`, `sk-or-v1-*`, `sk-ant-*`, `ghp_*`, `gho_*`, `AKIA*`, `AIza*`
- JWTs
- Credential URLs
- `<credential-word> = : <value>` patterns

### Functions

```typescript
function isSecretEnvKey(key: string): boolean
function isSecretEnvValue(value: string): boolean
function scrubSecretEnv(env?: NodeJS.ProcessEnv, strictValues?: boolean): Record<string, string>
function redactSecretsInText(text: string): string
function listScrubbed(env?: NodeJS.ProcessEnv): string[]
```

---

## 1.9 InputSanitizer

**File:** `src/main/security/InputSanitizer.ts` (139 lines)

### Purpose
Defensive scrubbing for untrusted structured input. Primary job is prototype-pollution safety: recursively strips `__proto__`, `constructor`, and `prototype` keys. Also enforces depth limits, node count caps, string length limits, and control character stripping.

### Exports

| Export | Kind |
|---|---|
| `InputSanitizer` | Class |

### Constants
| Name | Value |
|---|---|
| `FORBIDDEN_KEYS` | `Set{'__proto__', 'constructor', 'prototype'}` |
| `MAX_DEPTH` | 64 |
| `MAX_NODES` | 50,000 |
| `MAX_STRING_LENGTH` | 1,048,576 (1 MiB) |
| `CONTROL_CHAR_RE` | `/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g` |

### Class: `InputSanitizer`

| Method | Description |
|---|---|
| `sanitizeObject<T>(obj): T` | Recursively clone with prototype-pollution keys removed. Uses `WeakMap` for cycle detection. Rebuilds every object into a null-prototype (`Object.create(null)`). |
| `clampString(s, max): string` | Truncate string to max chars. |
| `stripControlChars(s): string` | Remove C0/C1 control characters (preserves `\t`, `\n`, `\r`). |
| `isPayloadSizeAcceptable(raw, maxBytes?): boolean` | Check byte size before deserialization. |

### Prototype-Pollution Defense
- Rebuilds ALL objects from `Object.keys(value)` into `Object.create(null)`.
- Drops `__proto__`, `constructor`, `prototype` at every depth.
- `Date` → ISO string, `RegExp` → source string.
- Cycles detected via `WeakMap`.

---

## 1.10 Security Barrel (index.ts)

**File:** `src/main/security/index.ts` (21 lines)

### Purpose
Re-exports all security primitives for clean imports from other domains.

### Exports
```typescript
export { PathValidator } from './PathValidator'
export { InputSanitizer } from './InputSanitizer'
export { RateLimiter } from './RateLimiter'
export { McpCommandValidator, type McpValidationResult } from './McpCommandValidator'
export { IpcGuard } from './IpcGuard'
export { assertTrustedIpcSender, isTrustedSenderUrl } from './IpcSenderGuard'
export { scrubSecretEnv, isSecretEnvKey, redactSecretsInText } from './EnvScrubber'
export { SecurityGateway } from './SecurityGateway'
export {
  safeFetch, safeFetchBinary, assertPublicHost, SafeFetchError,
  type SafeFetchOptions, type SafeFetchResult, type SafeFetchBinaryResult
} from './SafeFetch'
```

---

# Shared Modules

Shared modules live in `src/shared/` and are imported by both main and renderer processes via the `@shared/*` path alias.

---

## 2.1 catalog.ts

**File:** `src/shared/catalog.ts` (106 lines)

### Purpose
Curated MCP server catalog — the starter set of well-known official servers users can one-click install. Each entry specifies a launch spec using allow-listed launchers (`npx`, `uvx`).

### Exports

| Export | Kind |
|---|---|
| `MCP_CATALOG` | `MarketplaceItem[]` (const) |

### Catalog Entries

| ID | Name | Command | Requires |
|---|---|---|---|
| `mcp.filesystem` | Filesystem | `npx -y @modelcontextprotocol/server-filesystem .` | node |
| `mcp.github` | GitHub | `npx -y @modelcontextprotocol/server-github` | node, GITHUB_TOKEN |
| `mcp.memory` | Memory (Knowledge Graph) | `npx -y @modelcontextprotocol/server-memory` | node |
| `mcp.fetch` | Fetch | `uvx mcp-server-fetch` | uvx |
| `mcp.sqlite` | SQLite | `uvx mcp-server-sqlite --db-path ./data.db` | uvx |
| `mcp.time` | Time | `uvx mcp-server-time` | uvx |
| `mcp.puppeteer` | Puppeteer | `npx -y @modelcontextprotocol/server-puppeteer` | node |
| `mcp.sequential-thinking` | Sequential Thinking | `npx -y @modelcontextprotocol/server-sequential-thinking` | node |

---

## 2.2 ipc.ts

**File:** `src/shared/ipc.ts` (838 lines)

### Purpose
The renderer ↔ main IPC contract. Defines channel-name constants, DTO payload shapes, and the typed `CodexaApi` surface exposed by preload. This is the frozen contract — preload, every IPC handler, and the renderer all import from here.

### Exports

| Export | Kind |
|---|---|
| `IPC` | Const object (channel constants) |
| `IpcChannel` | Type (union of all channel values) |
| `CodexaApi` | Interface (preload API surface) |
| `DeepPartial<T>` | Utility type |
| Various DTOs | Interfaces |

### IPC Channel Categories & Names

#### App
| Key | Value |
|---|---|
| `appPing` | `app:ping` |
| `appError` | `app:error` |

#### Settings
| Key | Value |
|---|---|
| `settingsGet` | `settings:get` |
| `settingsSave` | `settings:save` |
| `settingsChanged` | `settings:changed` |

#### Window/Island
| Key | Value |
|---|---|
| `windowControl` | `window:control` |
| `islandSetMode` | `island:set-mode` |
| `islandState` | `island:state` |

#### Chat
| Key | Value |
|---|---|
| `chatSend` | `chat:send` |
| `chatSendToWorkspace` | `chat:send-to-workspace` |
| `chatCancel` | `chat:cancel` |
| `chatCancelWorkspace` | `chat:cancel-workspace` |
| `agentEvent` | `agent:event` |
| `agentControl` | `agent:control` |

#### Workspace
| Key | Value |
|---|---|
| `workspaceSwitch` | `workspace:switch` |
| `workspaceActiveChanged` | `workspace:active-changed` |

#### Permissions
| Key | Value |
|---|---|
| `permissionsGet` | `permissions:get` |
| `permissionsSet` | `permissions:set` |

#### Sessions
| Key | Value |
|---|---|
| `sessionList` | `session:list` |
| `sessionListState` | `session:list-state` |
| `sessionMessages` | `session:messages` |
| `sessionNew` | `session:new` |
| `sessionRestore` | `session:restore` |
| `sessionDelete` | `session:delete` |
| `sessionCreated` | `session:created` |
| `sessionHistory` | `session:history` |

#### Usage
| Key | Value |
|---|---|
| `usageTotal` | `usage:total` |
| `usageSession` | `usage:session` |
| `usageLastTurn` | `usage:lastTurn` |
| `usageStats` | `usage:stats` |

#### Episodic Memory / Subagents / Artifacts
| Key | Value |
|---|---|
| `episodesList` | `episodes:list` |
| `subagentPrompt` | `subagent:prompt` |
| `artifactsList` | `artifacts:list` |

#### Marketplace
| Key | Value |
|---|---|
| `marketplaceCatalog` | `marketplace:catalog` |
| `marketplaceInstall` | `marketplace:install` |
| `marketplaceUninstall` | `marketplace:uninstall` |
| `marketplaceSetEnabled` | `marketplace:set-enabled` |
| `marketplaceAddMcp` | `marketplace:add-mcp` |
| `marketplaceBrowseSkills` | `marketplace:browse-skills` |
| `marketplaceInstallSkill` | `marketplace:install-skill` |
| `marketplaceChanged` | `marketplace:changed` |

#### Models / Apps / Files
| Key | Value |
|---|---|
| `modelsList` | `models:list` |
| `appsList` | `apps:list` |
| `projectOpen` | `project:open` |
| `fileRead` | `file:read` |
| `fileWrite` | `file:write` |
| `fileTree` | `file:tree` |

#### Terminal
| Key | Value |
|---|---|
| `terminalCreate` | `terminal:create` |
| `terminalInput` | `terminal:input` |
| `terminalResize` | `terminal:resize` |
| `terminalKill` | `terminal:kill` |
| `terminalData` | `terminal:data` |

#### Voice (12 channels)
| Key | Value |
|---|---|
| `voiceControl` | `voice:control` |
| `voiceState` | `voice:state` |
| `voiceAudio` | `voice:audio` |
| `voiceAudioInterim` | `voice:audio-interim` |
| `voiceSpeak` | `voice:speak` |
| `voiceTranscript` | `voice:transcript` |
| `voiceListVoices` | `voice:list-voices` |
| `voiceCatalog` | `voice:catalog` |
| `voicePreview` | `voice:preview` |
| `voicePlay` | `voice:play` |
| `voiceFlush` | `voice:flush` |
| `voiceNotice` | `voice:notice` |
| `voicePlaybackIdle` | `voice:playback-idle` |

#### MCP / Browser / Tool Approval / WhatsApp / Knowledge Graph / Orchestration / System Stability
(Plus 30+ additional channels for browser control, tool approval, WhatsApp workspace, knowledge graph CRUD, multi-agent orchestration, and system-stability spine signals.)

### Key DTOs

| Interface | Description |
|---|---|
| `AppEntry` | Installed desktop app (id, name, exec, icon, categories) |
| `SessionEntry` | Session header (id, title, workspace, platform, createdAt) |
| `SessionStateEntry` | Live session status (status, toolCount) |
| `SessionMessage` | Chat turn with optional tool trail (toolUses, toolResults) |
| `UsageSummary` | Token/cost totals |
| `LastTurnUsage` | Per-turn token counts for context gauge |
| `Artifact` | Named, versioned work product shared across agents |
| `ArtifactVersion` | Superseded artifact version |
| `MarketplaceItem` | MCP server or skill catalog/installed entry |
| `McpInstallSpec` | Launch spec (command+args or remote URL) |
| `ClawSkill` / `ClawSkillPage` | ClawHub skill entries |
| `Episode` | Completed agent task record |
| `ModelInfo` | Model metadata (context length, vision, reasoning, kind) |
| `FileNode` | File tree node |
| `ChatAttachment` | User attachment (image/text) |
| `ClipInspect` | DevTools-grade element info for visual clip |
| `ToolApprovalRequest` | Tool approval prompt |
| `KgNode` / `KgEdge` / `KgSource` / `KgGraph` / `KgFilter` / `KgNodeDetail` / `KgStats` | Knowledge graph DTOs |

### `CodexaApi` Interface
The typed `window.codexa` surface. ~80 methods covering:
- App lifecycle (ping, error subscription)
- Settings (get/save/subscribe)
- Window/island control
- Chat (send, cancel, agent events)
- Workspace switching
- Sessions (list, create, restore, delete)
- Usage tracking
- Episodes, subagents, artifacts
- Marketplace (MCP + skills)
- Model listing
- App listing
- File operations
- Terminal management
- Voice (control, state, audio, TTS, STT)
- MCP server listing
- Embedded browser (navigate, screenshot, inspect)
- Tool approval
- WhatsApp workspace
- Knowledge graph
- Orchestration (swarm)
- System stability (tool failures, channel health, activity, agent comm)

---

## 2.3 logger.ts

**File:** `src/shared/logger.ts` (64 lines)

### Purpose
Tiny structured logger shared by main, preload, and renderer. Zero dependencies. Console output always written; main process may register a file sink for persistence.

### Exports

| Export | Kind |
|---|---|
| `Logger` | Interface |
| `LogLevel` | Type |
| `LogSink` | Type |
| `setLogSink` | Function |
| `createLogger` | Function |

### Types

```typescript
interface Logger {
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
  debug: (...args: unknown[]) => void
  child: (sub: string) => Logger
}

type LogLevel = 'info' | 'warn' | 'error' | 'debug'
type LogSink = (level: LogLevel, scope: string, args: unknown[]) => void
```

### Configuration
- Format: `[codexa:<scope>] ...args`
- Debug level: only emitted to console when `CODEXA_DEBUG` env is set; always emitted to file sink.
- `setLogSink(fn)`: Register a persistent file sink (main process only). Pass `null` to detach.
- `child(sub)`: Creates a nested logger with scope `parent:sub`.

---

## 2.4 orchestration.ts

**File:** `src/shared/orchestration.ts` (184 lines)

### Purpose
Multi-agent orchestration contract between main-process OrchestrationService and the renderer's Swarm view. Defines phases, slices, findings, edges, locks, runs, state, and streaming events.

### Exports

| Export | Kind |
|---|---|
| `OrchPhase` | Type |
| `ORCH_PHASE_ORDER` | Const array |
| `ORCH_PHASE_LABEL` | Const record |
| `SliceStatus` | Type |
| `OrchSlice` | Interface |
| `FindingSeverity` | Type |
| `FindingStatus` | Type |
| `OrchFinding` | Interface |
| `OrchEdge` | Interface |
| `OrchLock` | Interface |
| `OrchLogLevel` | Type |
| `OrchLogEntry` | Interface |
| `OrchRun` | Interface |
| `OrchState` | Interface |
| `OrchStartOptions` | Interface |
| `OrchEvent` | Type (discriminated union) |

### Types

```typescript
type OrchPhase = 'idle' | 'bootstrap' | 'mapping' | 'analysis' | 'fixing' | 'verifying' | 'report' | 'done' | 'error' | 'cancelled'
type SliceStatus = 'pending' | 'mapping' | 'analyzing' | 'fixing' | 'verifying' | 'done' | 'blocked'
type FindingSeverity = 'info' | 'low' | 'medium' | 'high' | 'regression'
type FindingStatus = 'open' | 'fixing' | 'fixed' | 'verified' | 'wontfix' | 'blocked'
type OrchLogLevel = 'info' | 'success' | 'warn' | 'error'
```

### `OrchEvent` (discriminated union)
```typescript
type OrchEvent =
  | { type: 'run'; run: OrchRun }
  | { type: 'phase'; runId: string; phase: OrchPhase; message?: string }
  | { type: 'slice'; runId: string; slice: OrchSlice }
  | { type: 'finding'; runId: string; finding: OrchFinding }
  | { type: 'edge'; runId: string; edge: OrchEdge }
  | { type: 'lock'; runId: string; lock: OrchLock }
  | { type: 'unlock'; runId: string; file: string }
  | { type: 'log'; runId: string; entry: OrchLogEntry }
  | { type: 'done'; runId: string; phase: 'done' | 'error' | 'cancelled'; report?: string }
```

### `OrchStartOptions`
| Option | Description |
|---|---|
| `deep?` | Run LLM mapping + analysis waves |
| `fix?` | Run fixing + verifying waves (implies `deep`) |
| `commit?` | Create atomic git commits per fix (implies `fix`) |

---

## 2.5 types.ts

**File:** `src/shared/types.ts` (526 lines)

### Purpose
Core domain types shared across main/preload/renderer. Part of the frozen contract — every domain builds against these shapes.

### Exports

#### Workspace Types
| Export | Kind |
|---|---|
| `WorkspaceId` | Type: `'assistant' \| 'code' \| 'telegram' \| 'whatsapp'` |
| `WORKSPACE_IDS` | Const array |
| `isWorkspaceId(v)` | Type guard |
| `makeSessionId(workspace, uuid)` | `ws:<workspace>-<uuid>` |
| `parseSessionWorkspace(sessionId)` | Extract workspace from session id |
| `sessionBelongsToWorkspace(sessionId, workspace)` | Boolean check |

#### Chat Types
| Export | Kind |
|---|---|
| `ChatRole` | Type: `'user' \| 'assistant' \| 'system'` |
| `ToolUseBlock` | Interface (id, name, input) |
| `ToolResultPayload` | Interface (toolUseId, content, isError?, images?) |
| `ChatMessage` | Interface (role, content, images?, toolUses?, reasoning?, toolResults?) |
| `Rect` | Interface (x, y, width, height) |
| `BrowserState` | Interface (url, title, canGoBack, canGoForward, loading) |
| `BrowserAction` | Interface (kind: click/scroll/type/key, coordinates) |

#### Agent Event Stream
`AgentEvent` — discriminated union with 14 variants:

| `type` | Key Fields |
|---|---|
| `started` | taskId, workspace, title, hidden? |
| `thought` | taskId, workspace, text |
| `text_delta` | taskId, workspace, text |
| `tool_call` | taskId, workspace, toolId, name, input |
| `tool_result` | taskId, workspace, toolId, result, isError?, images? |
| `diff` | taskId, workspace, toolId, path, added, removed |
| `frame` | taskId, workspace, image, source (desktop/browser) |
| `usage` | taskId, workspace, inputTokens, outputTokens, costUsd?, model?, latencyMs?, cachedTokens?, reasoningTokens? |
| `error` | taskId, workspace, message |
| `notice` | taskId, workspace, text, level? |
| `todos` | taskId, workspace, items: TodoItem[] |
| `done` | taskId, workspace, reason (9 possible reasons) |
| `session_status` | workspace, status, title?, toolCount? |
| `subagent` | taskId, workspace, subAgentId, role, title, status, detail?, toolName?, error? |

`SubAgentStatus`: `'spawned' | 'working' | 'blocked' | 'completed' | 'failed'`

#### Island
| Export | Type |
|---|---|
| `IslandStatus` | `'idle' \| 'listening' \| 'thinking' \| 'speaking' \| 'acting'` |
| `IslandMode` | `'hidden' \| 'compact' \| 'persistent'` |
| `IslandState` | Interface (status, mode, accent, label?) |

#### Voice
| Export | Description |
|---|---|
| `VoiceStatus` | `'idle' \| 'listening' \| 'processing' \| 'speaking'` |
| `VoiceState` | Interface (status, transcript?, autoCapture?, followUp?, continuous?, queued?, island?) |
| `VoiceOption` | TTS voice (id, label, gender?, lang?, grade?, downloaded?, available?, install?) |
| `VoiceEngineInfo` | Engine discovery (id, label, available, error?, voices[]) |
| `VoiceNotice` | Health notice (level, reason, message, hint?) |

#### Inter-Agent Communication
| Export | Description |
|---|---|
| `AgentCommStatus` | `'sent' \| 'responded' \| 'timeout' \| 'failed' \| 'declined'` |
| `AgentCommRecord` | Directed message between workspace agents |

#### Error Contract
| Export | Description |
|---|---|
| `AppErrorSeverity` | `'info' \| 'warning' \| 'error' \| 'fatal'` |
| `AppError` | Single error envelope (code, source, severity, userMessage, technicalDetail?, recoverable?, suggestedAction?, at) |

#### System Stability
| Export | Description |
|---|---|
| `ChannelHealth` | Live channel health (channel, status, detail?, at) |
| `ToolFailure` | Distinct tool failure (taskId, workspace, toolId, name, message, at) |
| `ActivitySnapshot` | Per-workspace/channel activity (workspace, sessionId?, status, title?, activity?, channel?, updatedAt) |

#### Platforms
| Export | Description |
|---|---|
| `PlatformId` | `'desktop' \| 'code_editor' \| 'telegram'` |
| `AgentControl` | Layout signal (surface: browser/desktop, active, taskId, workspace, prompt?) |

#### WhatsApp
| Export | Description |
|---|---|
| `WhatsAppStatus` | `'disconnected' \| 'connecting' \| 'qr' \| 'connected' \| 'logged_out'` |
| `WhatsAppContact` | Contact bucket (jid, name, status, lastActiveAt?, paused?, quarantined?, unread?, phone?, country?, flag?) |
| `WhatsAppState` | Connection state (status, qr?, me?, autoReply, contactCount) |
| `WhatsAppMessage` | Live message (jid, direction, text, createdAt) |
| `WhatsAppDeadLetter` | Failed inbound turn (jid, text, reason, attempts, createdAt) |

#### Knowledge Graph
| Export | Description |
|---|---|
| `KG_NODE_TYPES` | 13 seed types: person, project, file, topic, decision, fact, organization, tool, url, event, task, error, outcome |
| `KG_EDGE_TYPES` | 20 seed relations: RELATED_TO, MENTIONS, DISCUSSED_IN, WORKS_ON, PART_OF, TOUCHED, VISITED, DECIDED, PREFERS, ABOUT, OCCURRED_IN, SAME_AS, PRODUCED, FAILED_WITH, RESOLVED_BY, CAUSED, NEXT, USED, INTERESTED_IN |
| `KgNodeType` | Union type of node types |
| `KgEdgeType` | Union type of edge types |

---

## 2.6 settings.ts

**File:** `src/shared/settings.ts` (419 lines)

### Purpose
Settings schema (Zod) — the single source of truth for persisted config. Stored at `~/.config/codexa/settings.json`. Secrets are redacted before being sent to the renderer.

### Exports

| Export | Kind |
|---|---|
| `Settings` | Zod schema + type |
| `defaultSettings()` | Function |
| `SECRET_PATHS` | Const array |
| `REDACTED` | Const `'***'` |
| `SettingsChange` | Interface |
| `SettingsChangeEntry` | Interface |
| `DeepPartialSettings` | Type |
| Various sub-schemas | Zod schemas + types |

### Top-Level Schema

```typescript
Settings = z.object({
  provider: ProviderSettings
  voice: VoiceSettings
  appearance: AppearanceSettings
  island: IslandSettings
  telegram: TelegramSettings
  whatsapp: WhatsAppSettings
  search: SearchSettings
  retrieval: RetrievalSettings
  limits: OperationalLimits
})
```

### ProviderSettings
```typescript
{
  type: 'nvidia' | 'custom'           // default: 'custom'
  baseURL: string                      // default: 'https://openrouter.ai/api/v1'
  apiKey: string                       // default: ''
  model: string                        // default: '' (auto-resolve)
  wireFormat: 'auto' | 'anthropic' | 'openai'  // default: 'auto'
  maxTokens: number                    // 0 = auto, default: 0
  temperature: number                  // 0-2, default: 0.7
  reasoningEffort: ReasoningEffort     // default: 'off'
  subAgentModel: string                // default: ''
  subAgentReasoningEffort: ReasoningEffort  // default: 'low'
  promptCache: boolean                 // default: true
}
```

### VoiceSettings
30+ fields covering:
- TTS engine selection (default: `kokoro`)
- Voice selection per engine
- Speaking rate, wake word, address name
- Continuous listening, STT model
- Piper noise, per-workspace profiles
- Personality (jarvis/friday/plain)
- Narration, follow-up, earcons, barge-in
- Endpointing, aggregation, max segment
- Wake queue, STT timeout, keep listening
- Island welcome, speak-all-replies

### OperationalLimits
Runtime knobs (historical constants now configurable):
- `commandTimeoutMs`: 600,000 (10 min)
- `commandOutputBytes`: 1 MiB
- `fileReadMaxBytes`: 10 MiB
- `treeMaxDepth`: 8
- `treeMaxNodes`: 4,000
- `providerMaxRetries`: 6
- `providerRetryBudgetMs`: 90,000
- `maxSteps`: 500
- `subAgentMaxParallel`: 4
- `subAgentMaxSteps`: 60
- `subAgentInterventionMs`: 600,000
- `subAgentTokenBudget`: 4,000,000
- `providerMaxConcurrent`: 6
- `memoryWindowSize`: 400
- `memoryDigestTokenBudget`: 1,200
- `knowledgeContextTokenBudget`: 800
- `experienceTokenBudget`: 500
- `voiceAudioMaxBytes`: 9 MiB

### Additional Sub-Schemas
- **AppearanceSettings**: accent color, reducedMotion
- **IslandSettings**: mode (hidden/compact/persistent)
- **TelegramSettings**: enabled, botToken, allowedChatIds, allowAll
- **WhatsAppSettings**: enabled, autoReply, allowedJids, allowAll
- **SearchSettings**: enabled, endpoint (localhost:8888 SearXNG), engines, maxResults
- **RetrievalSettings**: enabled, embedModel, baseURL, apiKey, maxResults, minScore

### Secret Paths
```typescript
SECRET_PATHS = ['provider.apiKey', 'telegram.botToken', 'retrieval.apiKey']
```

### SettingsChange
```typescript
interface SettingsChange {
  at: number
  changed: string[]
  entries: SettingsChangeEntry[]
}
interface SettingsChangeEntry {
  path: string
  secret: boolean
  from: unknown  // REDACTED for secrets
  to: unknown    // REDACTED for secrets
}
```

---

## 2.7 events.ts

**File:** `src/shared/events.ts` (133 lines)

### Purpose
Internal main-process event bus contract. Services emit these; `RendererFanout` subscribes and forwards renderer-facing ones over IPC. The frozen pub/sub spine.

### Exports

| Export | Kind |
|---|---|
| `BusEvents` | Interface |
| `BusEventName` | Type (keyof BusEvents) |

### BusEvents Map

| Event Name | Payload | Description |
|---|---|---|
| `agent:event` | `AgentEvent` | Multiplexed agent event stream |
| `agent:control` | `AgentControl` | Browser split / desktop minimize mode |
| `island:state` | `IslandState` | Dynamic pill state |
| `voice:state` | `VoiceState` | Voice pipeline state |
| `voice:speak` | `string` | TTS text |
| `voice:audio` | `string` (data-URL) | Synthesized audio |
| `voice:transcript` | `string` | Live transcript |
| `voice:flush` | `void` | Barge-in: clear audio queue |
| `voice:say` | `string` | Agent-chosen spoken line |
| `voice:notice` | `VoiceNotice` | Pipeline health notice |
| `settings:changed` | `Settings` | Settings updated |
| `app:error` | `AppError` | Unified error contract |
| `workspace:active-changed` | `WorkspaceId` | Active workspace changed |
| `mcp:tools-changed` | `void` | MCP tool list changed |
| `browser:state` | `BrowserState` | Browser navigation state |
| `browser:action` | `BrowserAction` | Agent browser action |
| `tool:approval-request` | `ToolApprovalRequest` | Tool needs approval |
| `tool:approval-resolved` | `(taskId, toolId)` | Approval resolved server-side |
| `terminal:data` | `{ id, data }` | Terminal output |
| `dep:check-result` | `{ missing[], present[] }` | Dependency check |
| `session:created` | `sessionId` | New session |
| `session:history` | `(sessionId, messages[])` | Session history |
| `session:deleted` | `sessionId` | Session permanently deleted |
| `whatsapp:state` | `WhatsAppState` | WhatsApp state |
| `whatsapp:contacts` | `WhatsAppContact[]` | Contact list |
| `whatsapp:message` | `WhatsAppMessage` | Live message |
| `knowledge:changed` | `void` | Knowledge graph changed |
| `episode:recorded` | `Episode` | Task recorded as episode (internal) |
| `marketplace:changed` | `void` | Marketplace changed |
| `orchestration:event` | `OrchEvent` | Swarm progress update |
| `tool:failed` | `ToolFailure` | Tool returned isError |
| `channel:health` | `ChannelHealth` | Channel liveness changed |
| `activity:changed` | `ActivitySnapshot` | Workspace activity changed |
| `agent:comm` | `AgentCommRecord` | Inter-agent communication |
| `artifact:changed` | `string` (scope) | Artifact written/overwritten |
| `browser:clickmap-stale` | `string` (reason) | Click-map invalidated |

---

# Configuration

---

## 3.1 package.json

**File:** `package.json`

### Identity
| Field | Value |
|---|---|
| `name` | `codexa` |
| `version` | `0.0.0` |
| `description` | Codexa — personal AI desktop assistant (Electron + React, Linux) |
| `author` | OM PRAKASH |
| `license` | MIT |
| `main` | `./out/main/index.js` |

### Scripts
| Script | Command |
|---|---|
| `dev` | `electron-vite dev` |
| `start` | `electron-vite preview` |
| `build` | `electron-vite build` |
| `typecheck` | `tsc --noEmit -p tsconfig.json` |
| `lint` | `eslint src/` |
| `lint:fix` | `eslint src/ --fix` |
| `setup:voice` | `bash scripts/setup-voice.sh` |
| `rebuild` | `electron-rebuild -f -w better-sqlite3` |
| `postinstall` | `electron-rebuild -f -w better-sqlite3 \|\| echo 'skipped'` |
| `package` | `electron-vite build && electron-builder --linux` |
| `test` | `vitest run` |

### Key Dependencies
| Package | Version | Purpose |
|---|---|---|
| `electron` | ^42.0.0 | Desktop framework |
| `react` | ^19.0.0 | UI framework |
| `better-sqlite3` | ^12.4.1 | Embedded database |
| `@modelcontextprotocol/sdk` | ^1.29.0 | MCP protocol |
| `@whiskeysockets/baileys` | ^6.7.23 | WhatsApp bridge |
| `grammy` | ^1.44.0 | Telegram bot |
| `playwright-core` | ^1.61.0 | Browser automation |
| `undici` | 7.28.0 | HTTP client (pinned for SSRF pinning) |
| `zod` | ^4.1.5 | Schema validation |
| `zustand` | ^5.0.14 | State management |
| `monaco-editor` | ^0.55.1 | Code editor |
| `@xterm/xterm` | ^6.0.0 | Terminal emulator |
| `execa` | ^9.6.1 | Process execution |
| `eventemitter3` | ^5.0.4 | Event bus |
| `framer-motion` | ^12.40.0 | Animations |
| `ws` | ^8.21.0 | WebSocket |

### Overrides
```json
{ "dompurify": "3.4.11" }
```

---

## 3.2 tsconfig.json

**File:** `tsconfig.json`

### Configuration

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "jsx": "react-jsx",
    "strict": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "exactOptionalPropertyTypes": false,
    "noUncheckedIndexedAccess": true,
    "noFallthroughCasesInSwitch": true,
    "noImplicitReturns": true,
    "strictBindCallApply": true,
    "strictFunctionTypes": true,
    "strictNullChecks": true,
    "strictPropertyInitialization": true,
    "esModuleInterop": true,
    "allowSyntheticDefaultImports": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "noEmit": true,
    "baseUrl": ".",
    "paths": { "@shared/*": ["src/shared/*"] },
    "types": ["node", "vite/client"]
  },
  "include": ["src", "electron.vite.config.ts", "vitest.config.ts"]
}
```

### Key Settings
- **Strict mode** fully enabled (all strict flags on)
- **noUncheckedIndexedAccess**: Array/object indexing returns `T | undefined`
- **Bundler module resolution**: correct for Vite/Rollup
- **Path alias**: `@shared/*` → `src/shared/*`
- **noEmit**: TypeScript is type-checking only; Vite handles bundling

---

## 3.3 electron.vite.config.ts

**File:** `electron.vite.config.ts` (45 lines)

### Purpose
electron-vite configuration for three targets: main, preload, and renderer.

### Main Process
```typescript
main: {
  plugins: [externalizeDepsPlugin()],
  resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } }
}
```
- `externalizeDepsPlugin()` keeps native deps (better-sqlite3) as runtime requires.

### Preload
```typescript
preload: {
  resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
  build: {
    rollupOptions: {
      external: ['electron'],
      input: { index: resolve(__dirname, 'src/preload/index.ts') }
    }
  }
}
```
- Single bundled preload reused for both windows (main shell + island).
- Only `electron` is external.

### Renderer
```typescript
renderer: {
  root: resolve(__dirname, 'src/renderer'),
  resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
  plugins: [react()],
  build: {
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'src/renderer/index.html'),
        island: resolve(__dirname, 'src/renderer/island.html')
      }
    }
  }
}
```
- Two HTML entry points: `index.html` (main workspace) and `island.html` (dynamic pill).
- React plugin enabled.

---

## 3.4 electron-builder.yml

**File:** `electron-builder.yml`

```yaml
appId: com.codexa.assistant
productName: Codexa
directories:
  output: release
  buildResources: resources
files:
  - out/**/*
  - package.json
linux:
  target:
    - AppImage
    - deb
  category: Utility
  icon: resources/icon.png
  synopsis: Personal AI desktop assistant
  description: Codexa is a personal AI desktop assistant powered by large language models...
npmRebuild: true
```

- **Targets:** Linux only (AppImage + deb)
- **npmRebuild:** true (rebuilds native modules like better-sqlite3)
- **Output:** `release/` directory

---

## 3.5 eslint.config.js

**File:** `eslint.config.js` (52 lines)

### Purpose
ESLint 9+ flat config replacing legacy `.eslintrc.js`.

### Ignores
```
dist/**, node_modules/**, release/**, *.config.*,
out/**, src/__tests__/**, eslint.config.js, electron.vite.config.ts
```

### Plugins
- `@typescript-eslint` (parser + plugin)
- `eslint-plugin-react`
- `eslint-plugin-react-hooks`

### Rules

| Rule | Severity | Notes |
|---|---|---|
| `no-console` | warn | Allow `console.warn` and `console.error` |
| `@typescript-eslint/no-unused-vars` | error | `_` prefix ignored |
| `@typescript-eslint/no-explicit-any` | warn | |
| `@typescript-eslint/no-empty-function` | error | |
| `@typescript-eslint/no-this-alias` | error | |
| `@typescript-eslint/consistent-type-imports` | warn | Prefer `type` imports |
| `@typescript-eslint/no-non-null-assertion` | warn | |
| `react/react-in-jsx-scope` | off | React 18+ JSX transform |
| `react/prop-types` | off | TypeScript handles this |
| `react-hooks/rules-of-hooks` | error | |
| `react-hooks/exhaustive-deps` | warn | |
| `prefer-const` | error | |
| `no-var` | error | |
| `eqeqeq` | error | `always`, null ignored |
| `no-duplicate-imports` | error | |
| `no-undef` | off | TypeScript handles this |

---

## 3.6 vitest.config.ts

**File:** `vitest.config.ts` (12 lines)

```typescript
export default defineConfig({
  resolve: {
    alias: { '@shared': resolve(__dirname, 'src/shared') }
  },
  test: {
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts']
  }
})
```

- **Environment:** Node
- **Test files:** `src/__tests__/**/*.test.ts`
- **Path alias:** `@shared/*` resolved

---

## 3.7 .gitignore

**File:** `.gitignore` (51 lines)

### Ignored Categories
| Category | Patterns |
|---|---|
| Dependencies | `node_modules/`, `.pnp`, `.pnp.js` |
| Build output | `out/`, `dist/`, `release/`, `build/`, `*.tsbuildinfo`, `.vite/` |
| Python runtime | `venv/`, `.venv/`, `__pycache__/`, `*.pyc`, `*.pyo` |
| Databases | `*.db`, `*.db-journal`, `*.sqlite`, `*.sqlite3`, `data.db` |
| Logs | `*.log`, `logs/`, `npm-debug.log*` |
| Environment | `.env`, `.env.*` (except `.env.example`) |
| Editor/OS | `.DS_Store`, `Thumbs.db`, `.idea/`, `.kilo/`, etc. |
| Reference | `Agent-Skills-for-Context Engineering/` |

---

## 3.8 ARCHITECTURE.md

**File:** `ARCHITECTURE.md` (341 lines)

### Purpose
Documents "Hive" — a 100-agent software engineering system design. Covers:
- Design goals & core problems solved
- Topology (Orchestrator → Squad Leads → Workers)
- Shared State Layer (Task Ledger, Lock Table, Code Atlas, Bug Registry, Learning Feed, Event Log, Artifact Store)
- Work distribution (Task DAG, Task Contract, Worker reports)
- Lifecycle phases (Survey → Planning → Execution → Convergence)
- Progress tracking (dashboard, squad digests, health delta)
- Conflict prevention (5 layers: territory, file leases, branch-per-task, interface freeze, duplicate detection)
- Bug intelligence loop
- Quality gates
- Resource governance
- Failure modes & mitigations

---

## 3.9 AGENT.md

**File:** `AGENT.md` (2000+ lines)

### Purpose
Build spec for the initial MVP. Defines:
- Technology stack (Electron 32, React 18, TypeScript 5, Vite 5, TailwindCSS 3, Monaco, xterm.js, Zustand, better-sqlite3, execa)
- Repository structure
- 8-phase build plan:
  - Phase 0: Project scaffold
  - Phase 1: Layout + file system (FileTree, Monaco, IPC handlers, preload)
  - Phase 2: AI chat + streaming (AIService, system prompt, chat panel)
  - Phase 3: Terminal + inline completions
  - Phase 4: Agent mode (ReAct loop with tool_use)
  - Phases 5-8: (continuation of build)

Each phase includes step-by-step code, verification criteria, and git commit instructions.
</task_result>
</task>