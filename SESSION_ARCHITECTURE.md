# Sessions, task ownership and restart

## Identity and ordering

| Identity | Owner | What it controls |
|---|---|---|
| Workspace | shared workspace definitions, desktop/bridge entrypoint | policy and current view, **not** exclusive ownership of a transcript |
| Conversation/memory key | `chat/ChatService` | start queue, history, digest, loaded groups, context state. Desktop sessions generally use `workspace#sessionId`; named channels may use a stable external conversation ID instead. |
| Session ID | `chat/SessionService`, `SessionRepository` | durable transcript, title, parent/child link, usage, context anchors. A channel key is not a database ID. |
| Task ID | run initiator, `bindTask` | cancellation, event accounting, row attribution, approval correlation |
| Tool ID | provider adapter/turn assembler | local use/result pairing; nested read IDs have a sequence suffix |

`ChatService.start` checks explicit session ownership **before** queue selection. When the known owner disagrees, create a fresh session. Within a named channel `startQueued` uses the ID returned by `adoptConversation`, not the rejected candidate. A changed binding resets the live scope before seeding it. Legacy sessions without ownership evidence still use the existing lookup/ensure path. The channel key remains stable when its backing session changes.

The start queue takes its slot before asynchronous attachment preparation. It serializes starts for a key, not all conversations globally. Replacement quiesces the previous generation. Visible user input is appended once; hidden prompts and child sessions have separate entrypoint rules. A task cannot be rebound to a different session while bound. `started` selects the running task on its record. A stale completion releases its own binding without clearing another task's activity. `usage` resolves by binding or explicitly attributed auxiliary session; no fallback to the active pane. Cancellation and step exhaustion are idle presentation states, not successful objectives.

## What survives

1. `append` and `appendForTask` share `appendTurn`. The in-memory row retains the message; `buildMeta` encodes optional trail, source and run metadata. The optional JSONL `SessionJournal` appends before the database insert. Attachments can be offloaded via the backend store adapter.
2. `MessageRepository` caps content at 512 KiB and metadata at 256 KiB, reading the newest 2,000 rows in ID order. Oversized metadata loses diff sides and images first, then shrinks result previews together, retaining IDs, errors and receipts where feasible. Huge input bodies can become omissions. This is a bounded transcript, **not** a byte-perfect archive of provider traffic.
3. A digest and watermark are separate from the original rows. `rehydrateWindow` uses a watermark only for the matching session. `recoverToolTrail` looks for adjacent, task-compatible tool results. Missing outcomes become error results in the **memory projection only**. No handler runs during restoration; no invented success or extra journal row. Repeated rehydration does not append duplicate synthetic turns.
4. `SessionService` tracks store divergence and can use the journal for missing history. Revert, clearing and deletion deliberately invalidate recovery history. The SQLite, filesystem and external-service writes are not a single transaction. An unavailable DB or journal, a process kill during a write, and a remote effect without an acknowledgement are distinct cases.

## Reproduction

`agent-core-reliability.test.ts`, `session-isolation.test.ts`, `session-event-attribution.test.ts`, `session-divergence.test.ts`, `session-restore.test.ts`, `context-watermark.test.ts`, `message-repository.test.ts` and `context-state-repository.test.ts` exercise local state, projections and repositories. A process crash is simulated by an unpaired assistant row, not by killing Electron. The next safe action for an uncertain mutation is to inspect its system of record. Exactly-once execution and resumable external transactions are not implemented.

## Session-addressed relays and WhatsApp Master sessions

Every WhatsApp Master session is a real `SessionService` session in the `whatsapp` workspace (`ws:whatsapp-<uuid>`), addressed by conversation id `wa-master:<sessionId>` and conversation key `whatsapp#wa-master:<sessionId>`. The legacy `sessions.json` manifest is migrated once (messages imported, file renamed `.migrated`). `masterChat` and `runMasterTask` run through `ChatService` on that key — no manual JSON transcript, no carryover injection and no `resetConversation` reuse — so each master session has its own transcript, memory scope, compaction state and single-flight lane. Workspace relays to WhatsApp without a target session use a stable per-origin relay master session (`wa-master:relay-<hash>`); `toSession` may name a real master session, and `newProject` creates one and returns its id. `masterChat` keeps the shared master workspace folder (files/notes persist across sessions) while context stays per session.

`message_agent` accepts `toSession` for any real session owned by the target workspace (assistant/code sessions, Telegram's bound chat session, WhatsApp master sessions only — contact chats remain addressed by `conversationId` JID). Assistant/code relays without a target reuse one stable per-origin relay session (`<workspace>#relay:<hash>`) rather than the owner's open session or a fresh session per relay. `newProject` creates a fresh real session and returns its id; `list_workspace_sessions` discovers ids. Report-backs target the originating session via `fromSession` → `toSession` (channel chats keep their conversation id). WhatsApp relay turns harvest produced/fetched media paths as `RelayFile` proof, and `wa_master_assign_task` accepts `relay_id` so relay files are scoped into the worker's chat folder before its turn starts.
