<task id="ses_0896eb8bfffe6hYvyqnSxzMJjr" state="completed">
<task_result>
# Antigravity Service Documentation — Comprehensive Reference

---

## Table of Contents

1. [TelegramBridge.ts](#1-telegrambridgets)
2. [WhatsAppBridge.ts](#2-whatsappbridgets)
3. [FileService.ts](#3-fileservicets)
4. [TerminalService.ts](#4-terminalservicets)
5. [contactMessages.ts](#5-contactmessagests)
6. [phoneCountry.ts](#6-phonecountryts)
7. [signalLogFilter.ts](#7-signallogfilterts)
8. [SearchEngineService.ts](#8-searchengineservicets)
9. [AppIndexer.ts](#9-appindexerts)
10. [DesktopController.ts](#10-desktopcontrollerts)
11. [WorkspaceService.ts](#11-workspaceservicets)
12. [ChatService.ts](#12-chatservicets)
13. [SessionService.ts](#13-sessionservicets)
14. [ApprovalService.ts](#14-approvalservicets)
15. [IdentityService.ts](#15-identityservicets)
16. [IslandController.ts](#16-islandcontrollerts)

---

## 1. TelegramBridge.ts

**File:** `src/main/services/TelegramBridge.ts` (660 lines)

### Purpose
Telegram bot bridge that receives incoming text messages from Telegram chats, dispatches them as agent turns through the shared `ChatService`, collects streamed assistant replies, and sends them back to the originating Telegram chat. Implements the `ITelegramService` contract.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `Bot`, `GrammyError`, `HttpError`, `InputFile` | `grammy` | Telegram Bot API client |
| `run`, `RunnerHandle` | `@grammyjs/runner` | Long-polling runner |
| `createLogger` | `@shared/logger` | Structured logging |
| `AgentEvent`, `ChannelHealth` | `@shared/types` | Event and health types |
| `IChatService`, `IConfigService`, `IEventBus`, `ITelegramService` | `../contracts` | Dependency contracts |
| `PathValidator` | `../security/PathValidator` | File path firewall |
| `reportError` | `../core/ErrorReporter` | Error reporting |
| `emitChannelHealth` | `../core/channelHealth` | Channel health signal |
| `changedUnder` | `../core/settingsDiagnostics` | Settings change attribution |
| `CONTACT_ERROR_MESSAGE`, `contactStopNotice` | `./contactMessages` | User-facing messages |

### Class: `TelegramBotService`

#### State Management
| Field | Type | Purpose |
|-------|------|---------|
| `bot` | `Bot \| null` | Grammy bot instance |
| `runner` | `RunnerHandle \| null` | Long-polling runner |
| `unsubBus` | `(() => void) \| null` | Event bus unsubscribe handle |
| `taskChat` | `Map<string, number>` | taskId → chatId mapping |
| `taskBuf` | `Map<string, string>` | taskId → accumulated reply text |
| `lastChatId` | `number \| null` | Most recent inbound chat id |
| `activeToken` | `string` | Currently active bot token |
| `activeEnabled` | `boolean` | Whether the bridge is enabled |
| `restartTimer` | `ReturnType<typeof setTimeout> \| null` | Pending polling restart timer |
| `taskWatchdogs` | `Map<string, ReturnType<typeof setTimeout>>` | Per-task 5-min watchdog timers |
| `lastAllowAllWarn` | `number` | Throttle timestamp for security warning |
| `lastHealthKey` | `string` | Last emitted health status (dedup) |
| `lastCatchReport` | `number` | Throttle timestamp for bot.catch reports |

#### Constants
| Constant | Value | Purpose |
|----------|-------|---------|
| `TG_MAX` | `4096` | Telegram max message length |
| `MAX_INBOUND_CHARS` | `8000` | Clamp for inbound text to agent |
| `TASK_WATCHDOG_MS` | `300000` (5 min) | Watchdog timeout per task |
| `MAX_TASK_BUF_CHARS` | `64000` | Cap on per-task reply buffer |
| `TRUNCATION_MARKER` | `'\n…[reply truncated]'` | Marker when buffer overflows |

#### Methods

**`constructor(config: IConfigService, chat: IChatService, bus: IEventBus, paths?: PathValidator)`**
- Injects config, chat orchestrator, event bus, and optional path validator.

**`async start(): Promise<void>`**
- Reads `config.get().telegram` for `enabled` and `botToken`.
- Creates a `Bot` instance, registers handlers (`/start`, `/reset`/`/new`, `message:text`).
- Subscribes to `agent:event` on the bus.
- Starts long-polling via `run(bot)`.
- Sets channel health to `connected`.

**`async stop(): Promise<void>`**
- Clears restart timer, unsubscribes from bus, stops runner, nullifies bot.
- Clears all task maps and watchdog timers.
- Sets channel health to `disconnected`.

**`async reconfigure(): Promise<void>`**
- Compares current config token/enabled state with active state.
- If changed, stops and restarts the bridge.

**`private authorize(chatId: number): boolean`**
- Authorization logic:
  - If `allowAll` is on → warn and allow (dangerous, opt-in).
  - If `allowedChatIds` includes the id → allow.
  - If `allowedChatIds` is empty → auto-pair: record the first sender as owner.
  - Otherwise → reject.
- Fail-closed design.

**`isConnected(): boolean`**
- Returns `this.bot !== null`.

**`currentChatId(): number \| null`**
- Returns `this.lastChatId` (default recipient for media tools).

**`async sendMessage(chatId: number, text: string): Promise<void>`**
- Agent-initiated outbound text send. Trims and delegates to `send()`.

**`async sendMedia(chatId: number, opts: { type, source, caption? }): Promise<void>`**
- Sends image/video/audio/sticker/document to a chat.
- Resolves media input (http URL, file_id, data: URL, local file with PathValidator check).

**`private resolveMediaInput(source: string): InputFile \| string`**
- HTTP URLs and numeric Telegram file_ids pass through.
- `data:` URLs are decoded to `InputFile` buffers.
- Local paths go through `PathValidator.validate()`.

**`private onAgentEvent(ev: AgentEvent): void`**
- Handles `text_delta`: appends to `taskBuf` (bounded by `MAX_TASK_BUF_CHARS`).
- Handles `done`: dispatches accumulated reply, cleans up task.
- Handles `error`: reports degradation, sends generic error message, cleans up task.

**`private armWatchdog(taskId: string, chatId: number): void`**
- Arms a 5-minute timer; on fire, cancels the task and sends fallback reply.

**`private cleanupTask(taskId: string): void`**
- Deletes from `taskChat`, `taskBuf`, and clears watchdog timer.

**`private clearAllTasks(): void`**
- Clears ALL tracked tasks and watchdogs (used on `/reset`).

**`private setHealth(status, detail?): void`**
- De-duped channel health emit via `emitChannelHealth`.

**`private superviseRunner(runner: RunnerHandle): void`**
- Catches polling task rejections (409 Conflict = stale long-poll).
- Schedules restart with backoff.

**`private scheduleRestart(delayMs: number): void`**
- Debounced restart timer.

**`private async restartPolling(): Promise<void>`**
- Stops old runner, starts fresh one.

**`private async send(chatId: number, text: string): Promise<void>`**
- Chunks text by codepoints (surrogate-safe), retries each chunk 3 times with backoff.
- Reports send failures via error contract and degradation classification.
- Updates health based on delivery success.

**`private reportDegradation(site, detail): void`**
- Classifies failures into `provider-429`, `context-overflow`, or `unknown/other`.
- Reports through unified error contract.

**`private dispatchSend(chatId, text): void`**
- Fire-and-forget wrapper around `send()` with catch handler.

### Standalone Functions

**`classifyTelegramDegradation(message?: string): TelegramDegradationClass`**
- String-matches provider error text to classify failure type.

**`chunkByCodepoints(text: string, max: number): string[]`**
- Splits text into surrogate-pair-safe chunks.

### IPC Channels Handled
- None directly; all communication is via the `IEventBus` (`agent:event`).

### External API Integrations
- **Telegram Bot API** via `grammy`:
  - Long-polling (`getUpdates`)
  - `sendMessage`, `sendPhoto`, `sendVideo`, `sendAudio`, `sendSticker`, `sendDocument`
  - `replyWithChatAction` (typing indicator)
  - Bot commands: `/start`, `/reset`, `/new`

### Event Handling
- **Inbound:** `bot.on('message:text')` → `chat.start('telegram', text)`
- **Outbound:** `bus.on('agent:event')` → collects `text_delta` → sends on `done`/`error`
- **Health:** `emitChannelHealth` for connected/degraded/retrying/disconnected states

### Error Handling
- `bot.catch` handles GrammyError (API), HttpError (network), generic errors.
- Send retries with 3 attempts and backoff (800ms × attempt).
- Watchdog timers catch stalled tasks.
- Classification of degradation for diagnostics.

### Configuration Requirements
- `config.get().telegram.enabled` — must be `true`
- `config.get().telegram.botToken` — valid Telegram bot token
- `config.get().telegram.allowAll` — opt-in security escape hatch
- `config.get().telegram.allowedChatIds` — array of authorized chat IDs

### Inter-service Dependencies
- `IConfigService` — reads telegram settings
- `IChatService` — starts agent turns via `chat.start()`
- `IEventBus` — subscribes to/publishes agent events
- `PathValidator` — validates local file paths for media

---

## 2. WhatsAppBridge.ts

**File:** `src/main/services/WhatsAppBridge.ts` (1275 lines)

### Purpose
WhatsApp workspace connector built on Baileys (multi-device, no headless browser). Pairs the owner's phone via QR, syncs contacts, routes each inbound message through the shared Agent Core scoped per JID (one isolated conversation per contact). Different JIDs run in parallel; messages from the same JID are serialized (FIFO lane). Implements the `IWhatsAppService` contract.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `join` | `node:path` | Path joining |
| `homedir` | `node:os` | Home directory |
| `rm`, `readFile` | `node:fs/promises` | Filesystem ops |
| `createRequire` | `node:module` | Dynamic require for ESM package |
| `QRCode` | `qrcode` | QR code generation |
| `createLogger` | `@shared/logger` | Structured logging |
| `AgentEvent`, `WhatsAppContact`, `WhatsAppMessage`, `WhatsAppState`, `WhatsAppStatus` | `@shared/types` | Types |
| `IChatService`, `IConfigService`, `IEventBus`, `IWhatsAppService`, `WhatsAppPersistence` | `../contracts` | Contracts |
| `jidMeta` | `./phoneCountry` | JID → phone/country metadata |
| `installSignalLogFilter` | `./signalLogFilter` | Suppress libsignal noise |
| `PathValidator` | `../security/PathValidator` | File path firewall |
| `reportError` | `../core/ErrorReporter` | Error reporting |
| `emitChannelHealth`, `whatsAppStatusToHealth` | `../core/channelHealth` | Health signals |
| `changedUnder` | `../core/settingsDiagnostics` | Settings change tracking |
| `CONTACT_ERROR_MESSAGE`, `contactStopNotice` | `./contactMessages` | User-facing messages |

### Class: `WhatsAppBridge`

#### Constants
| Constant | Value | Purpose |
|----------|-------|---------|
| `WA_MAX` | `4000` | Max WhatsApp message chunk |
| `TAKEOVER_COOLDOWN_MS` | `300000` (5 min) | Pause auto-reply after owner replies |
| `MAX_INBOUND_CHARS` | `8000` | Clamp for inbound text |
| `SUSPECT_STREAK` | `2` | Failures before suspect state |
| `QUARANTINE_STREAK` | `3` | Failures before quarantine |
| `MAX_REPLIES_PER_WINDOW` | `8` | Rate limit per window |
| `RATE_WINDOW_MS` | `60000` (1 min) | Sliding window for rate limit |
| `LANE_WATCHDOG_MS` | `300000` (5 min) | Per-task lane watchdog |
| `MAX_QUEUED_PER_JID` | `20` | Max queued outbox per contact |
| `MAX_SENT_IDS` | `500` | Max tracked sent message IDs |

#### State Management
| Field | Type | Purpose |
|-------|------|---------|
| `sock` | `Sock \| null` | Baileys socket |
| `authDir` | `string` | Auth state directory (`~/.config/codexa/whatsapp-auth`) |
| `statusValue` | `WhatsAppStatus` | Current connection status |
| `qr` | `string \| undefined` | QR code data URL |
| `me` | `{ jid, name } \| undefined` | Connected account info |
| `connecting` | `boolean` | Connection in progress flag |
| `reconnectTimer` | timer | Reconnect scheduler |
| `backoff` | `number` | Exponential backoff (starts at 2000ms) |
| `reconnectAttempts` | `number` | Current attempt count |
| `contactMap` | `Map<string, WhatsAppContact>` | Contact registry |
| `paused` | `Set<string>` | Paused JIDs (no auto-reply) |
| `takeoverUntil` | `Map<string, number>` | Owner take-over expiry per JID |
| `failStreak` | `Map<string, number>` | Consecutive failure counter per JID |
| `quarantined` | `Set<string>` | Quarantined JIDs |
| `replyTimes` | `Map<string, number[]>` | Recent reply timestamps (rate limit) |
| `sentMessageIds` | `Set<string>` | IDs of messages we sent (echo filter) |
| `lanes` | `Map<string, Promise<void>>` | Per-JID serialization lanes |
| `taskChat` | `Map<string, string>` | taskId → JID |
| `taskBuf` | `Map<string, string>` | taskId → accumulated reply |
| `taskResolve` | `Map<string, () => void>` | Lane release callbacks |
| `laneWatchdogs` | `Map<string, timer>` | Per-task watchdogs |
| `outboundQueue` | `Map<string, string[]>` | Queued replies for reconnect |
| `reportedPersistenceErrors` | `Map<string, number>` | Throttle for persistence reports |
| `unsubBus` | `(() => void) \| null` | Bus unsubscribe |
| `activeEnabled` | `boolean` | Workspace enabled state |
| `giveUp` | `boolean` | Blocks auto-reconnect after deliberate stop |
| `flushing` | `boolean` | Re-entrancy guard for outbound flush |

#### Methods

**`constructor(config, chat, bus, store?, paths?)`**
- Injects all dependencies. `store` is the SQLite persistence layer.

**`async start(): Promise<void>`**
- Installs signal log filter, loads persisted contacts and outbox, subscribes to bus, auto-connects if enabled.

**`async stop(): Promise<void>`**
- Clears timers, unsubscribes bus, ends socket, cancels tracked tasks, sets status to `disconnected`.

**`async reconfigure(): Promise<void>`**
- Reacts to config changes: connects if newly enabled, stops if disabled.

**`async connect(): Promise<void>`**
- Manual connect: clears `giveUp`, resets backoff, opens socket.

**`async disconnect(): Promise<void`**
- Tears down socket, removes all listeners, wipes auth dir and persisted data. Prevents auto-reconnect.

**`private async openSocket(): Promise<void>`**
- Initializes Baileys auth state, creates socket with options (no full-history sync, no mark-online).
- Registers event handlers: `creds.update`, `connection.update`, `contacts.upsert`, `contacts.update`, `messaging-history.set`, `chats.upsert`, `messages.upsert`.
- Handles connection failures with exponential backoff (up to 10 attempts).

**`private async onConnectionUpdate(u): Promise<void>`**
- `u.qr` → generates QR data URL, resets backoff.
- `u.connection === 'open'` → records user info, flushes outbound queue.
- `u.connection === 'close` → handles disconnect reasons:
  - `loggedOut` → wipes auth dir.
  - `connectionReplaced` → gives up (stops fighting another client).
  - `restartRequired` → immediate reconnect.
  - Other → reconnects with backoff up to 10 attempts.

**`private ingestContacts(list): void`**
- Merges Baileys contacts into `contactMap`, persists each, emits contact list.

**`private markEngaged(jid?, name?): void`**
- Marks a contact as `engaged` when they send a message.

**`private ingestChats(list): void`**
- Merges Baileys chats into engaged contacts.

**`private onMessages(payload): void`**
- Processes inbound messages:
  - Skips groups, status broadcasts.
  - Filters own echoes via `sentMessageIds`.
  - Marks genuine owner replies as take-over.
  - For inbound text: marks engaged, emits message, enqueues to JID lane.

**`private enqueue(jid, text): void`**
- Per-JID FIFO lane: same contact serializes, different contacts parallelize.
- Error handling: logs, reports, sends apology, dead-letters the message.

**`private async process(jid, text): Promise<void>`**
- Checks: auto-reply enabled, not paused, not quarantined, not on cooldown, sender authorized (allowlist or `allowAll`).
- Rate limits (8 replies/minute per JID).
- Sends composing presence, clamps text, starts agent turn, holds lane with watchdog.

**`private onAgentEvent(ev: AgentEvent): void`**
- `text_delta` → appends to buffer.
- `done` → sends reply (or stop notice for abnormal stops), records success.
- `error` → sends generic error, records failure.

**`private finishTask(taskId): void`**
- Cleans up all task maps, clears watchdog, resolves lane promise.

**`private cancelTrackedTasks(): void`**
- Cancels all in-flight tasks during teardown.

**`private recordTurnFailure(jid, reason?): void`**
- Increments fail streak; quarantines at `QUARANTINE_STREAK` (3).

**`private recordTurnSuccess(jid): void`**
- Resets fail streak, lifts quarantine.

**`private quarantine(jid, reason?): void`**
- Suspends auto-reply, marks contact, reports quarantine, resets poisoned conversation context.

**`private clearQuarantine(jid): void`**
- Lifts quarantine hold.

**`private async send(jid, text, fromOutbox?): Promise<boolean>`**
- Chunks by codepoints, sends with 400-900ms human-ish pacing.
- On failure: queues unsent remainder for reconnect.
- Tracks sent message IDs to filter echoes.
- Emits outbound message.

**`private queueOutbound(jid, text): void`**
- Appends to bounded per-JID queue (max 20), persists, reports overflow.

**`private async flushOutbound(): Promise<void>`**
- Re-entrancy guarded. Sends all queued replies per JID on reconnect.

**`state(): WhatsAppState`**
- Returns status, QR, account info, autoReply, contactCount.

**`contacts(): WhatsAppContact[]`**
- Sorted by lastActiveAt descending.

**`messages(jid): WhatsAppMessage[]`**
- Returns persisted history for one thread.

**`isConnected(): boolean`**
- `statusValue === 'connected' && sock !== null`.

**`async sendMessage(jid, text): Promise<boolean>`**
- Agent-initiated outbound text send.

**`findContacts(query): Array<{ jid, name }>`**
- Search contacts by name or number (max 20 results).

**`async sendMedia(jid, opts): Promise<void>`**
- Sends image/video/document/audio/sticker via `loadMedia` → Baileys `sendMessage`.
- Supports local files (PathValidator-gated), HTTP URLs (safeFetchBinary), data: URLs.

**`setPaused(jid, paused): void`**
- Pauses/unpauses auto-reply. Unpausing also lifts quarantine.

**`setAutoReply(on): void`**
- Toggles auto-reply in config and broadcasts state.

#### Standalone Functions
- `isGroup(jid)` — checks for `@g.us` or `@broadcast`.
- `redactJid(jid)` — masks phone number for PII-safe logging.
- `delay(ms)` — promise-based sleep.
- `chunkByCodepoints(text, max)` — surrogate-safe text splitting.
- `extractText(message)` — extracts plain text or media description from Baileys message.
- `loadMedia(source, paths?)` — resolves media source to Buffer (safeFetchBinary for URLs, PathValidator for local).

### IPC Channels Handled
- None directly; via `IEventBus`:
  - `agent:event` — agent turn events
  - `whatsapp:state` — status/QR broadcasts
  - `whatsapp:contacts` — contact list updates
  - `whatsapp:message` — message log updates
  - `settings:changed` — config sync

### External API Integrations
- **WhatsApp via Baileys** (`@whiskeysockets/baileys`):
  - Multi-device WebSocket connection
  - QR code pairing
  - Contact/chat sync
  - Message send/receive
  - Presence updates (composing/paused)
  - Auth state persistence (`useMultiFileAuthState`)

### Error Handling
- Connection failures: exponential backoff (2s → 30s), max 10 attempts.
- Send failures: remainder queued for reconnect.
- Turn failures: quarantine after 3 consecutive failures per JID.
- Rate limiting: auto-pause at 8 replies/minute.
- Persistence errors: throttled reporting (once per 5 min per code).
- Corrupted sessions: quarantine state machine (healthy → suspect → quarantined → recovered).

### Configuration Requirements
- `config.get().whatsapp.enabled` — workspace enabled
- `config.get().whatsapp.autoReply` — auto-reply toggle
- `config.get().whatsapp.allowAll` — opt-in open access
- `config.get().whatsapp.allowedJids` — JID allowlist
- Auth dir: `~/.config/codexa/whatsapp-auth`

### Inter-service Dependencies
- `IConfigService` — whatsapp settings
- `IChatService` — starts agent turns with `conversationId: jid`
- `IEventBus` — event pub/sub
- `WhatsAppPersistence` (SQLite) — contacts, messages, outbound queue, dead-letters
- `PathValidator` — file path security for media

---

## 3. FileService.ts

**File:** `src/main/services/FileService.ts` (213 lines)

### Purpose
Main-process filesystem access for reading, writing, and building directory trees. Routes all paths through `PathValidator` for security. Implements the `IFileService` contract.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `readFile`, `writeFile`, `readdir`, `mkdir`, `stat`, `open` | `node:fs/promises` | Async filesystem ops |
| `Dirent` | `node:fs` | Directory entry type |
| `join`, `basename`, `dirname` | `node:path` | Path manipulation |
| `FileNode` | `@shared/ipc` | Tree node type |
| `OperationalLimits` | `@shared/settings` | Configurable limits |
| `createLogger` | `@shared/logger` | Logging |
| `IFileService` | `../contracts` | Contract |
| `PathValidator` | `../security/PathValidator` | Path firewall |

### Constants
| Constant | Value | Purpose |
|----------|-------|---------|
| `SKIP_DIRS` | `Set` of 15 dirs | Directories never descended into |
| `MAX_ENTRIES_PER_DIR` | `1000` | Per-directory entry cap |
| `BINARY_SNIFF_BYTES` | `8192` (8KB) | Bytes read for binary detection |
| `MAX_WRITE_BYTES` | `10485760` (10MB) | Max write content size |
| `MAX_CONCURRENT_OPS` | `50` | Max concurrent file operations |

### Class: `FileService`

#### State
| Field | Type | Purpose |
|-------|------|---------|
| `activeOps` | `number` | Current concurrent operation count |
| `paths` | `PathValidator` | Path security |
| `getLimits` | `() => OperationalLimits` | Runtime limits accessor |

#### Methods

**`constructor(paths: PathValidator, getLimits: () => OperationalLimits)`**

**`async read(p: string): Promise<string>`**
- Validates path via `PathValidator`.
- Rejects files exceeding `fileReadMaxBytes`.
- Rejects binary files (NUL-byte sniff).
- Returns file content as UTF-8 string.

**`async write(p: string, content: string): Promise<void>`**
- Validates path via `PathValidator`.
- Rejects content > 10MB.
- Rejects content containing null bytes (binary detection).
- Creates missing parent directories within validated root.
- Writes content as UTF-8.

**`async tree(root: string): Promise<FileNode[]>`**
- Validates root via `PathValidator`.
- Walks directory tree bounded by `treeMaxDepth`, `treeMaxNodes`, and per-dir caps.
- Skips `SKIP_DIRS`, symlinks.
- Signals truncation when limits hit.
- Returns sorted (dirs first, then alphabetical files).

**`private acquireOp(): void`**
- Semaphore check against `MAX_CONCURRENT_OPS`.

**`private releaseOp(): void`**
- Decrements active ops.

**`private async walk(dir, depth, budget, maxDepth): Promise<{ nodes, truncated }>`**
- Recursive directory walker with budget tracking.
- Signals truncation (not silent failure) per §2.7.

#### Standalone Functions
- `isBinary(path)` — NUL-byte sniff of file head.
- `compareNodes(a, b)` — sorts dirs first, then alphabetical.

### Error Handling
- Read: rejects oversized/binary files with clear error.
- Write: rejects oversized/null-byte content.
- Tree: gracefully handles `readdir` failures.
- Concurrent ops: semaphore prevents fd exhaustion.

### Configuration Requirements
- `OperationalLimits.fileReadMaxBytes` — max read size
- `OperationalLimits.treeMaxNodes` — max tree nodes
- `OperationalLimits.treeMaxDepth` — max tree depth

---

## 4. TerminalService.ts

**File:** `src/main/services/TerminalService.ts` (305 lines)

### Purpose
Manages interactive terminal sessions backed by real PTYs. Prefers `node-pty` for true PTY with resizable windows, falls back to util-linux `script`, then piped shell. Implements the `ITerminalService` contract.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `spawn`, `ChildProcessWithoutNullStreams` | `node:child_process` | Process spawning |
| `randomUUID` | `node:crypto` | Unique IDs |
| `createRequire` | `node:module` | Dynamic require for node-pty |
| `existsSync` | `node:fs` | Path existence check |
| `createLogger` | `@shared/logger` | Logging |
| `IPC` | `@shared/ipc` | IPC channel names |
| `IEventBus`, `ITerminalService` | `../contracts` | Contracts |

### Constants
| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_TERMINALS` | `24` | Max concurrent PTYs |
| `MAX_INPUT_BYTES` | `65536` (64KB) | Max input write size |
| `MAX_OUTPUT_BUFFER` | `5242880` (5MB) | Max output buffer before throttle |
| `IDLE_TIMEOUT_MS` | `1800000` (30 min) | Idle session cleanup timeout |
| `MAX_INPUT_RATE` | `100` | Max input writes per second |
| `INPUT_RATE_WINDOW_MS` | `1000` | Input rate window |

### Interfaces
- `Term` — uniform handle: `write(data)`, `resize(cols, rows)`, `kill()`
- `TermMeta` — metadata: `term`, `createdAt`, `lastActivityAt`, `inputCount`, `inputWindowStart`, `outputBytes`, `outputWindowStart`, `throttled`

### Class: `TerminalService`

#### State
| Field | Type | Purpose |
|-------|------|---------|
| `procs` | `Map<string, TermMeta>` | Active terminal sessions |
| `idleTimer` | `ReturnType<typeof setInterval> \| null` | Idle cleanup sweep timer |

#### Methods

**`constructor(bus: IEventBus)`**
- Starts 60-second idle cleanup sweep (unref'd).

**`create(cwd?: string): { id: string }`**
- Enforces `MAX_TERMINALS` cap.
- Priority: node-pty → `script -qfc <shell> /dev/null` → piped interactive shell.
- Sets `TERM=xterm-256color`.
- Output handler: tracks bytes, throttles at `MAX_OUTPUT_BUFFER`, emits to bus via `IPC.terminalData`.
- Process exit: removes from `procs`, emits exit code.
- Kill strategy: `process.kill(-pid)` for whole process group (detached), escalates to SIGKILL after 2s.

**`input(id: string, data: string): void`**
- Enforces `MAX_INPUT_BYTES` (truncates).
- Enforces `MAX_INPUT_RATE` (drops excess).
- Updates `lastActivityAt`.

**`resize(id: string, cols: number, rows: number): void`**
- Bounds dimensions (max 500 cols, 200 rows).
- Only works with node-pty.

**`kill(id: string): void`**
- Kills process and removes from map.

**`killAll(): void`**
- Kills all terminals.

**`dispose(): void`**
- Clears idle timer, kills all terminals.

**`get count(): number`**
- Returns active terminal count.

**`private cleanupIdle(): void`**
- Sweeps and kills terminals idle > 30 minutes.

### Error Handling
- Terminal cap exceeded: emits error message, returns dummy id.
- Input too large: truncates silently.
- Rate exceeded: drops input silently.
- Output flood: throttles and emits notice.
- Process errors/exits: logged and emitted to bus.

---

## 5. contactMessages.ts

**File:** `src/main/services/contactMessages.ts` (49 lines)

### Purpose
Generic, non-technical messages for external contacts (Telegram/WhatsApp). Prevents leaking operator-facing error details to remote contacts.

### Exports

**`CONTACT_ERROR_MESSAGE: string`**
- Generic error message: `"⚠ Sorry, I'm temporarily unavailable right now. Please try again in a little while."`

**`contactStopNotice(reason: DoneReason): string | null`**
- Maps `AgentEvent` done reasons to user-friendly messages:
  - `end_turn`, `cancelled` → `null` (no message)
  - `rate_limited` → overloaded message
  - `context_exhausted` → conversation too long
  - `max_steps` → rephrase/break into steps
  - `tool_failure`, `model_error`, `crashed`, `error` → generic retry message

### Type
- `DoneReason` — extracted from `AgentEvent<{ type: 'done' }>['reason']`

---

## 6. phoneCountry.ts

**File:** `src/main/services/phoneCountry.ts` (154 lines)

### Purpose
Maps WhatsApp JIDs to phone number + country metadata using longest-prefix calling code matching.

### Exports

**`JidMeta` interface**
```typescript
{
  isLid: boolean       // true for @lid (privacy ID)
  phone?: string       // bare digits
  country?: string     // country name
  flag?: string        // emoji flag
  display: string      // formatted display string
}
```

**`jidMeta(jid: string): JidMeta`**
- Extracts user part from JID.
- For `@lid` JIDs: returns `isLid: true, display: 'WhatsApp ID'`.
- For phone JIDs: extracts digits, matches country via `matchCountry()`.
- Returns formatted `+<digits>` display.

### Internal Data
- `CALLING_CODES: Record<string, Country>` — 100+ calling code → `{ name, flag }` mappings.
- `matchCountry(digits)` — tries 3, then 2, then 1 digit prefix match.

---

## 7. signalLogFilter.ts

**File:** `src/main/services/signalLogFilter.ts` (84 lines)

### Purpose
Suppresses libsignal's hardcoded benign crypto chatter ("Bad MAC", "Session error:", etc.) that bypasses Baileys' silent pino logger. Redirects matched lines to debug-level logging.

### Exports

**`isSignalNoise(args: unknown[]): boolean`**
- Checks if the first argument starts with a known benign libsignal signature.

**`installSignalLogFilter(): () => void`**
- Idempotent. Patches `console.error/warn/info/log`.
- Returns a disposer that restores originals.
- Known noise prefixes:
  - `"Failed to decrypt message with any known session"`
  - `"Session error:"`
  - `"Closing open session in favor of incoming prekey bundle"`
  - `"Closing session:"`
  - `"Bad MAC"`
  - `"Key used already or never filled"`

---

## 8. SearchEngineService.ts

**File:** `src/main/search/SearchEngineService.ts` (258 lines)

### Purpose
Lifecycle-managed local search engine (SearXNG in Podman/Docker). Auto-starts a JSON-enabled SearXNG container on boot if no existing endpoint is reachable and a container runtime is available.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `execFile` | `node:child_process` | Run container commands |
| `crypto` | `node:crypto` | Secret key generation |
| `os` | `node:os` | Home directory |
| `path` | `node:path` | Path manipulation |
| `fs` | `node:fs` | Filesystem (sync) |
| `createLogger` | `@shared/logger` | Logging |
| `IConfigService` | `../contracts` | Configuration |

### Constants
| Constant | Value | Purpose |
|----------|-------|---------|
| `CONTAINER` | `'searxng'` | Container name |
| `IMAGE` | `'docker.io/searxng/searxng:latest'` | Image reference |
| `READY_POLL_MS` | `2500` | Readiness poll interval |
| `READY_MAX_TRIES` | `48` (~2 min) | Max poll attempts |

### Class: `SearchEngineService`

#### State
| Field | Type | Purpose |
|-------|------|---------|
| `managed` | `boolean` | Whether we started the container |
| `ready` | `boolean` | Endpoint answered a probe |
| `starting` | `boolean` | Start in progress |
| `engine` | `'podman' \| 'docker' \| null` | Detected runtime |
| `configDir` | `string` | `~/.config/codexa/searxng` |

#### Methods

**`constructor(config: IConfigService)`**

**`isReady(): boolean`**
- Whether endpoint is reachable.

**`async start(): Promise<void>`**
- Probes configured endpoint; if already up, reuses it.
- Detects Podman (preferred) or Docker.
- Launches SearXNG container in background (fire-and-forget).
- Only manages local endpoints.

**`async stop(): Promise<void>`**
- Stops and force-removes the container (only if we started it).

**`private async launch(endpoint): Promise<void>`**
- Writes minimal `settings.yml` (JSON format, limiter off).
- Clears stale container, runs new one with port mapping.
- Polls readiness in background.

**`private async pollReady(endpoint): Promise<void>`**
- Polls `/search?q=ping&format=json` every 2.5s up to 48 times.

**`private writeSettings(): void`**
- Writes minimal SearXNG config with JSON format enabled, limiter disabled, random secret key.

**`private async detectEngine(): Promise<'podman' | 'docker' | null>`**
- Prefers Podman, falls back to Docker.

**`private async probe(endpoint): Promise<boolean>`**
- Fetches `/search?q=ping&format=json` with 3s timeout.

**`private runEngine(args, timeoutMs)`**
- Executes container commands via `execFile`.

### Error Handling
- Missing runtime: logs warning, degrades gracefully.
- Slow image pull: non-blocking, polls in background.
- Probe failure: returns false, container may still be starting.

### Configuration Requirements
- `config.get().search.enabled` — must be true
- `config.get().search.endpoint` — SearXNG URL (default `http://localhost:8888`)

---

## 9. AppIndexer.ts

**File:** `src/main/system/AppIndexer.ts` (81 lines)

### Purpose
Indexes installed Linux desktop applications by parsing freedesktop `.desktop` files. Best-effort; unreadable entries skipped. Implements the `IAppIndexer` contract.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `readdirSync`, `readFileSync` | `node:fs` | Sync filesystem ops |
| `join` | `node:path` | Path joining |
| `homedir` | `node:os` | Home directory |
| `createLogger` | `@shared/logger` | Logging |
| `AppEntry` | `@shared/ipc` | Entry type |
| `IAppIndexer` | `../contracts` | Contract |

### Constants
- `APP_DIRS` — standard freedesktop `.desktop` search paths on Linux.

### Class: `AppIndexer`

#### State
- `apps: AppEntry[]` — cached sorted app list.

#### Methods

**`refresh(): AppEntry[]`**
- Scans all `APP_DIRS` for `.desktop` files.
- Parses each, deduplicates by `id`, sorts alphabetically.
- Returns and caches the list.

**`list(query?: string): AppEntry[]`**
- Returns cached list, optionally filtered by name (case-insensitive substring).

**`private parse(path: string): AppEntry | null`**
- Parses `[Desktop Entry]` section.
- Extracts `Name`, `Exec`, `Icon`, `Categories`.
- Skips `NoDisplay=true` and non-`Application` types.
- Strips `%`-substitutions from `Exec`.

---

## 10. DesktopController.ts

**File:** `src/main/system/DesktopController.ts` (446 lines)

### Purpose
Linux/X11 desktop automation (the UI-TARS "computer" surface). Drives input via `xdotool`, screenshots via ImageMagick `import`. All pointer coordinates normalized `[0,1]` and scaled to live display geometry. Implements the `IDesktopController` contract.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `execFile` | `node:child_process` | Run external commands |
| `createLogger` | `@shared/logger` | Logging |
| `DesktopElement`, `DesktopElementTree`, `DesktopShot`, `IDesktopController` | `../contracts` | Types and contract |
| `scrubSecretEnv` | `../security/EnvScrubber` | Strip secrets from env |

### Interfaces
- `DesktopA11yBridge` — injectable accessibility bridge: `available(): boolean`, `enumerate(): Promise<DesktopElement[]>`

### Constants
| Constant | Value | Purpose |
|----------|-------|---------|
| `BUTTON_CODE` | `{ left: '1', middle: '2', right: '3' }` | xdotool button codes |
| `MAX_WAIT_MS` | `10000` | Max explicit wait |
| `MAX_KEY_LEN` | `64` | Max key combo string length |
| `TYPE_STRIP` | regex | Strip C0/C1 control chars (keep tab/newline) |
| `KEY_MODIFIERS` | `Set` | Allowed xdotool modifiers |
| `KEY_TOKEN` | regex | Valid keysym tokens |
| `KEY_PUNCT` | `Set` | Single punctuation keysyms |

### Class: `DesktopController`

#### State
- `geometry: { width, height } | null` — cached display dimensions.
- `a11y: DesktopA11yBridge` — accessibility bridge (default: unavailable).

#### Methods

**`constructor(a11y?: DesktopA11yBridge)`**

**`async screenshot(): Promise<DesktopShot>`**
- Uses ImageMagick `import -window root png:-`.
- Parses PNG header for actual dimensions.
- Falls back to `xdotool getdisplaygeometry`.
- Returns base64 data URL + dimensions.

**`async click(nx, ny, opts?): Promise<void>`**
- Converts normalized → pixels, runs `xdotool mousemove --sync ... click`.
- Supports left/middle/right, double-click.

**`async move(nx, ny): Promise<void>`**
- `xdotool mousemove --sync`.

**`async drag(fromNx, fromNy, toNx, toNy, opts?): Promise<void>`**
- 8-step interpolated drag with mousedown/mouseup.

**`async mouseDown(button?): Promise<void>`**
**`async mouseUp(button?): Promise<void>`**
- Direct xdotool mousedown/mouseup.

**`async cursorPosition(): Promise<{ x, y }>`**
- Returns normalized cursor position from `xdotool getmouselocation --shell`.

**`async type(text): Promise<void>`**
- Strips control chars, types with 12ms inter-key delay.

**`async key(combo): Promise<void>`**
- Validates against structural allowlist (known modifiers + valid keysym).
- Rejects session-seizing combos (super+l, ctrl+alt+Fn, ctrl+alt+delete).

**`async scroll(nx, ny, amount): Promise<void>`**
- Moves to position, clicks button 4 (up) or 5 (down) with bounded ticks.

**`async wait(ms): Promise<void>`**
- Bounded sleep (max 10s).

**`async listWindows(): Promise<string>`**
- Uses `wmctrl -l`.

**`async focusWindow(query): Promise<boolean>`**
- Uses `wmctrl -a`.

**`async activeWindow(): Promise<string>`**
- Uses `xdotool getactivewindow getwindowname`.

**`elementSourceAvailable(): boolean`**
- Delegates to accessibility bridge.

**`async elementTree(): Promise<DesktopElementTree>`**
- Non-throwing; returns `{ available: false }` if bridge unavailable.

### Security
- `validateKeyCombo` — structural allowlist against arg injection and session-seizing.
- `desktopEnv()` — scrubs secret env vars, augments PATH.
- `TYPE_STRIP` — strips control chars from typed text.

---

## 11. WorkspaceService.ts

**File:** `src/main/workspace/WorkspaceService.ts` (151 lines)

### Purpose
Tracks the active workspace and announces switches. Enforces per-workspace tool policies, rate-limits switches, maintains an audit trail. Implements `IWorkspaceService`.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `WorkspaceId` | `@shared/types` | Workspace identifiers |
| `IEventBus`, `IWorkspaceService` | `../contracts` | Contracts |
| `createLogger` | `@shared/logger` | Logging |

### Constants
| Constant | Value | Purpose |
|----------|-------|---------|
| `VALID_WORKSPACES` | `Set(['assistant', 'code', 'telegram', 'whatsapp'])` | Valid IDs |
| `MIN_SWITCH_INTERVAL_MS` | `500` | Minimum switch interval |
| `MAX_SWITCHES_PER_WINDOW` | `10` | Max switches per window |
| `SWITCH_WINDOW_MS` | `60000` | Switch rate window |

### Tool Policies (`WORKSPACE_TOOL_POLICIES`)
| Workspace | Allowed | Denied |
|-----------|---------|--------|
| `assistant` | `*` (all) | none |
| `code` | `*` (all) | none |
| `telegram` | `*` (all) | none |
| `whatsapp` | `*` (all) | none |

### Class: `WorkspaceService`

#### State
- `current: WorkspaceId` — defaults to `'assistant'`
- `lastSwitchAt: number` — last switch timestamp
- `switchHistory` — audit trail (bounded to 100)
- `switching: boolean` — concurrency guard
- `onBeforeSwitch?: (old: WorkspaceId) => void` — pre-switch hook

#### Methods

**`active(): WorkspaceId`**

**`switch(workspace: WorkspaceId): void`**
- Validates workspace ID.
- Rate-limits (500ms min, 10/minute max).
- Concurrency guard.
- Calls `onBeforeSwitch`, emits `workspace:active-changed`.

**`isToolAllowed(workspace, toolFamily): boolean`**
- Checks allowed/denied sets.

**`getDeniedTools(workspace): ReadonlySet<string>`**

**`getHistory(): readonly { from, to, at }[]`**

---

## 12. ChatService.ts

**File:** `src/main/chat/ChatService.ts` (424 lines)

### Purpose
Entry point for user-initiated agent turns. Owns per-task AbortControllers and the active session per conversation. Hands work to the orchestrator. Memory is scoped to the conversation key. Implements `IChatService`.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `crypto` | `node:crypto` | UUID generation |
| `createLogger` | `@shared/logger` | Logging |
| `makeSessionId`, `parseSessionWorkspace`, `WorkspaceId` | `@shared/types` | Session/workspace types |
| `SessionMessage`, `ChatAttachment` | `@shared/ipc` | Message types |
| `IChatService`, `IEventBus`, `IMemoryService`, `IOrchestrator`, `ISessionService` | `../contracts` | Contracts |

### Class: `ChatService`

#### State
| Field | Type | Purpose |
|-------|------|---------|
| `tasks` | `Map<string, AbortController>` | taskId → abort controller |
| `workspaceTasks` | `Map<WorkspaceId, Set<string>>` | workspace → task set |
| `sessionByKey` | `Map<string, string>` | conversation key → sessionId |
| `activeTaskByKey` | `Map<string, string>` | conversation key → in-flight taskId |
| `orchestrator` | `IOrchestrator` | Agent loop runner |
| `memory` | `IMemoryService` | Short-term memory |
| `session` | `ISessionService` | Session persistence |
| `bus` | `IEventBus` | Event bus |
| `reindexKnowledge` | `() => Promise<unknown>` | Knowledge graph backfill |

#### Methods

**`constructor(orchestrator, memory, session, bus, reindexKnowledge?)`**
- Subscribes to `session:history`, `session:created`, `session:deleted`.

**`async start(workspace, text, opts?): Promise<{ taskId }>`**
- Single-flight per conversation (cancels in-flight task).
- Resolves session: in-memory → durable binding → voice permanent session → create new.
- Handles attachments (images as vision content, text files inlined).
- Appends to memory and session transcript.
- Dispatches to `orchestrator.run()` (fire-and-forget).

**`cancel(taskId): void`**
- Aborts via AbortController, cleans up all maps.

**`cancelWorkspace(workspace): void`**
- Cancels all tasks for a workspace.

**`resetConversation(workspace, conversationId?, opts?): string`**
- For telegram/whatsapp: reuses existing session, resets memory.
- For assistant/code: creates new session.
- `fresh: true`: maps old transcript to knowledge graph, then wipes.
- Returns the session ID.

**`clearSessionMemory(workspace): void`**
- Clears bare workspace key AND all `workspace#*` conversation keys.

**`openVoiceSession(): void`**
- Ensures the permanent voice session exists and opens it in the frontend.

**`private adoptConversation(key, sessionId, workspace): void`**
- Hydrates session messages into memory window.

**`private adoptRestored(sessionId, messages): void`**
- Handles `session:history` events for assistant/code/telegram.

**`private onSessionCreated(sessionId): void`**
- Rebinds active session, resets memory.

**`private onSessionDeleted(sessionId): void`**
- Drops all cache entries pointing at deleted session.

**`private bindConversationResilient(key, sessionId, workspace): string`**
- Self-healing FK binding; creates fresh session on failure.

### Event Handling
- `session:history` — adopts restored sessions
- `session:created` — adopts new sessions
- `session:deleted` — drops stale mappings

---

## 13. SessionService.ts

**File:** `src/main/chat/SessionService.ts` (650 lines)

### Purpose
Owns chat sessions, their transcripts, and per-workspace status. Dual-writes to in-memory registry and optional SQLite persistence. Records streamed agent text + token usage. Emits `session_status` and `activity:changed`. Implements `ISessionService`.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `crypto` | `node:crypto` | UUID generation |
| `createLogger` | `@shared/logger` | Logging |
| `LastTurnUsage`, `SessionEntry`, `SessionMessage`, `SessionStateEntry`, `UsageStats`, `UsageSummary` | `@shared/ipc` | Types |
| `makeSessionId`, `WORKSPACE_IDS`, `ActivitySnapshot`, `AgentEvent`, `ChatMessage`, `WorkspaceId` | `@shared/types` | Types |
| `IDatabaseService`, `IEventBus`, `ISessionService`, `SessionPersistence` | `../contracts` | Contracts |
| `reportError` | `../core/ErrorReporter` | Error reporting |

### Constants
- `DIVERGENCE_TOLERANCE = 1` — tolerated gap between in-memory and persisted message counts.

### Class: `SessionService`

#### State
| Field | Type | Purpose |
|-------|------|---------|
| `records` | `Map<string, SessionRecord>` | sessionId → session data |
| `activeByWorkspace` | `Map<WorkspaceId, string>` | workspace → active sessionId |
| `taskSession` | `Map<string, string>` | taskId → sessionId |
| `usage` | `UsageSummary` | Global usage totals |
| `activityByWorkspace` | `Map<WorkspaceId, string>` | workspace → current tool name |
| `lastActivitySig` | `Map<WorkspaceId, string>` | Debounce signatures |
| `expectedPersisted` | `Map<string, number>` | Expected persisted message count |
| `divergenceReported` | `Set<string>` | Sessions already reported divergent |

#### Methods

**`list(limit): SessionEntry[]`**
- Returns most recent sessions (from store or memory).

**`latestForWorkspace(workspace): string | undefined`**
- Most recent session id for a workspace (targeted store query).

**`sessionForConversation(key): string | undefined`**
- Durable conversation → session binding.

**`bindConversation(key, sessionId, workspace): void`**

**`listState(): SessionStateEntry[]`**
- Per-workspace active session status.

**`activitySnapshot(): ActivitySnapshot[]`**
- Live per-workspace activity (S4/S11 fix).

**`restoreActiveSessions(): void`**
- Boot-time restore: re-registers most recent persisted session per workspace.

**`messages(sessionId): SessionMessage[]`**

**`create(workspace): { sessionId }`**
- Creates new session, emits `session:created`.

**`ensure(sessionId, workspace): void`**
- Hydrates a permanent session from store if needed (no emit).

**`bindTask(taskId, sessionId): void`**
**`sessionForTask(taskId): string | undefined`**

**`appendForTask(taskId, message): void`**
- Persists orchestrator-produced turns with tool trail in `messages.meta`.

**`append(sessionId, message): void`**
- Appends user message, auto-titles session from first user line.

**`deleteSession(sessionId): void`**
- Deletes from memory + store, emits `session:deleted`.

**`clearTranscript(sessionId): void`**
- Clears messages but keeps session row.

**`async restore(sessionId): Promise<void>`**
- Hydrates and emits `session:history`.

**`private emitHistory(sessionId): void`**
- Single source for `session:history` emission.

**`private persistMessage(row): void`**
- Dual-write to store with divergence check.

**`private checkDivergence(sessionId): void`**
- O(1) consistency check between in-memory and persisted counts.

**`usageTotal(): UsageSummary`**
**`usageForSession(sessionId): UsageSummary`**
**`lastTurnUsage(sessionId): LastTurnUsage`**
**`usageStats(): UsageStats`**

**`private record(ev: AgentEvent): void`**
- Handles `started`, `tool_call`, `usage`, `done` events.

**`private setStatus(workspace, sid, status): void`**
- Updates status and emits `session_status` + `activity:changed`.

**`private emitActivity(workspace): void`**
- Debounced `activity:changed` emission.

### Error Handling
- Divergence detection: reports once per session, does not repair.
- Store write failures: swallowed (surfaced via divergence check).

---

## 14. ApprovalService.ts

**File:** `src/main/chat/ApprovalService.ts` (124 lines)

### Purpose
Gatekeeper for tool execution. Destructive tools in UI-driven workspaces (assistant/code) require approval; non-destructive tools and all tools on device-driven bridges (telegram/whatsapp) run without prompting. Full-Access mode bypasses prompts. Implements `IApprovalService`.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `createLogger` | `@shared/logger` | Logging |
| `ToolApprovalRequest` | `@shared/ipc` | Request type |
| `WorkspaceId` | `@shared/types` | Workspace type |
| `IApprovalService`, `IEventBus` | `../contracts` | Contracts |

### Class: `ApprovalService`

#### State
- `pending: Map<string, { resolve, cleanup }>` — keyed by `${taskId}:${toolId}`

#### Methods

**`constructor(bus: IEventBus, isFullAccess?: (ws: WorkspaceId) => boolean)`**

**`request(req: ToolApprovalRequest, signal?: AbortSignal): Promise<boolean>`**
- UI-driven workspaces (assistant/code) + destructive tools → prompt.
- Full-Access mode → auto-approve.
- Bridges (telegram/whatsapp) → auto-approve.
- Honors abort signal.

**`respond(taskId, toolId, approved): void`**
- Resolves the pending promise, removes abort listener.

**`private prompt(req, signal?): Promise<boolean>`**
- Handles stale request supersession.
- Guards all settle paths (respond, abort, supersede) for at-most-once resolution.
- Emits `tool:approval-request` on bus.
- Abort handler resolves false and emits `tool:approval-resolved`.

**`private key(taskId, toolId): string`**
- Returns `${taskId}:${toolId}`.

### Event Handling
- Emits `tool:approval-request` when a prompt is needed.
- Emits `tool:approval-resolved` on abort/supersede to dismiss renderer modal.

---

## 15. IdentityService.ts

**File:** `src/main/identity/IdentityService.ts` (384 lines)

### Purpose
Long-term identity + memory store. Manages owner profile, per-conversation contact profiles, rolling conversation summaries, and durable free-form memories. Pins identity context into system prompts. Implements `IIdentityService`.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `mkdirSync`, `readFileSync`, `writeFileSync`, `readdirSync`, `renameSync`, `chmodSync` | `node:fs` | Sync filesystem ops |
| `join` | `node:path` | Path manipulation |
| `randomUUID` | `node:crypto` | UUID generation |
| `homedir` | `node:os` | Home directory |
| `createLogger` | `@shared/logger` | Logging |
| `WorkspaceId` | `@shared/types` | Workspace type |
| `IIdentityService`, `MemoryNote` | `../contracts` | Contract |
| `tokenService` | `../provider/TokenService` | Token counting |

### Interfaces

**`OwnerProfile`**
- `name?`, `callMe?`, `about?`, `updatedAt?`

**`ContactProfile`**
- `scope`, `name?`, `callThem?`, `relation?`, `notes?`, `firstSeenAt?`, `updatedAt?`

### Constants
| Constant | Value | Purpose |
|----------|-------|---------|
| `MEMORY_BLOCK_TOKEN_BUDGET` | `600` | Token budget for memory block in prompt |
| `FORGET_MIN_FRAGMENT` | `4` | Min substring length for `forget` |
| `MAX_MEMORY_TEXT_LENGTH` | `8000` | Max single memory note length |
| `MAX_MEMORIES` | `2000` | Total memory cap |

### Storage Layout
```
~/.config/codexa/
  identity/
    owner.json              ← owner profile
    contacts/<scope>.json   ← per-person profiles
    memories.json           ← durable memories
  summaries/<scope>.md      ← rolling conversation digest
```

### Class: `IdentityService`

#### State
- `owner: OwnerProfile`
- `contacts: Map<string, ContactProfile>`
- `memories: MemoryNote[]`

#### Methods

**`constructor()`**
- Creates directories with `0o700` permissions.
- Loads owner, contacts, memories from disk.

**`getOwner(): OwnerProfile`**
**`setOwner(patch): void`**

**`getProfile(scope): ContactProfile | undefined`**
**`updateProfile(scope, patch): ContactProfile`**

**`getSummary(scope): string`**
**`saveSummary(scope, text): void`**

**`addMemory(text, opts?): MemoryNote`**
- De-duplicates, caps at `MAX_MEMORY_TEXT_LENGTH`, evicts oldest at `MAX_MEMORIES`.

**`listMemories(scope?): MemoryNote[]`**
- Global memories + optionally scope-specific.

**`forgetMemory(idOrText): number`**
- Exact id match or substring match (with `FORGET_MIN_FRAGMENT` guard).

**`contextFor(scope, workspace): string`**
- Builds system-prompt identity block:
  - Owner info (name, callMe, about).
  - Durable memories (token-budgeted, most-recent-first).
    - Owner workspaces: global + scoped memories.
    - WhatsApp (isolated): only scoped memories (no secrets leak).
  - Contact profile (WhatsApp only):
    - Known → inject profile.
    - Unknown → "learn who they are" prompt.

### Error Handling
- Corrupt JSON: backs up file with `.corrupt-<timestamp>`, logs loudly.
- Write failures: logged, not thrown.

### Security
- Directories: `0o700` (owner-only).
- Files: `0o600` (owner read/write).
- Atomic writes: temp file → rename.
- Corrupt file backup instead of silent overwrite.

---

## 16. IslandController.ts

**File:** `src/main/island/IslandController.ts` (31 lines)

### Purpose
Owns the dynamic-island state and broadcasts changes on the bus. The renderer fanout forwards these to the island window.

### Imports
| Import | Source | Purpose |
|--------|--------|---------|
| `IslandState`, `IslandMode` | `@shared/types` | State types |
| `IEventBus`, `IIslandController` | `../contracts` | Contracts |

### Class: `IslandController`

#### State
- `current: IslandState` — `{ status, mode, accent }`

#### Methods

**`constructor(bus: IEventBus, mode: IslandMode, accent: string)`**
- Initializes with `{ status: 'idle', mode, accent }`.

**`setMode(mode: IslandMode): void`**
- Updates mode, emits state.

**`setState(patch: Partial<IslandState>): void`**
- Merges patch into current, emits `island:state`.

**`state(): IslandState`**
- Returns copy of current state.

### Event Handling
- Emits `island:state` on every state change.

---

## Cross-Cutting Patterns

### Error Reporting
All services use `reportError(bus, { code, source, severity, userMessage, error, recoverable })` for unified error surfacing through `AppError`.

### Channel Health
Telegram and WhatsApp emit typed health signals (`connected`, `degraded`, `retrying`, `disconnected`) via `emitChannelHealth`. The renderer shows a live status dot.

### Security Model
- **Telegram:** Chat ID allowlist + fail-closed authorization + optional `allowAll`.
- **WhatsApp:** JID allowlist + auto-reply toggle + per-contact pause + quarantine.
- **File:** `PathValidator` firewall on every read/write/tree.
- **Desktop:** Key combo validation, env scrubbing, control char stripping.
- **Identity:** Restrictive file permissions (0o700/0o600), atomic writes, scope-isolated memories.

### Persistence
- **Sessions:** Dual-writed to in-memory + SQLite (`SessionPersistence`), with divergence detection.
- **WhatsApp:** Contacts, messages, outbound queue, dead-letters via `WhatsAppPersistence`.
- **Identity:** JSON files on disk with atomic writes.

### Rate Limiting
- Telegram: Throttled security warnings (60s).
- WhatsApp: 8 replies/minute per JID, auto-pause.
- Workspace switches: 500ms min, 10/minute max.
- Terminal: 100 inputs/second per session, 5MB output buffer.
</task_result>
</task>