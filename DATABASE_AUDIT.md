# Codexa Database Audit

## 1. Engine & Configuration Summary

- **Engine**: Embedded SQLite via `better-sqlite3` (`^12.4.1`) managed exclusively by `DatabaseService` (`src/main/core/DatabaseService.ts`, 1,765 LOC).
- **Schema Version**: `43` (`SCHEMA_VERSION = 43`), migrated atomically inside a single SQLite transaction (`migrateTxn`).
- **Runtime Pragmas**:
  - `journal_mode = WAL` (concurrent readers + crash resilience)
  - `foreign_keys = ON` (referential integrity enforcement)
  - `busy_timeout = 5000` (5-second lock contention wait)
- **Inventory**: **54 tables**, **86 indexes**, **21 repositories** (`src/main/db/repositories/` + `src/main/calls/CallRepository.ts`).
- **Dynamic DDL Guard**: All migration helpers (`addColumnIfMissing`, etc.) validate table/column names against `SAFE_IDENTIFIER_RE` (`^[a-zA-Z_][a-zA-Z0-9_]*$`).

## 2. Repository & Transaction Audit

| Repository | Atomic Transactions Used | Query Parametrization | Key Notes |
| --- | --- | --- | --- |
| `ArtifactRepository` | `putTxn` | Prepared statements | Safe |
| `AgentCommRepository` | `recordTxn` | Prepared statements | Safe |
| `CallRepository` | **`insertCallWithEventTxn` & `recordTransitionTxn` (Added in Audit)** | Prepared statements | Previously executed `insertCall`+`appendEvent` and `appendEvent`+`updateStatus` as separate non-atomic writes despite docstring asserting single-transaction writes. **Remediated.** |
| `EmbeddingRepository` | `upsertTx` | Prepared statements | Safe |
| `EpisodeRepository` | `insertTxn` | Prepared statements | Safe |
| `KnowledgeRepository` | `insertNodeTx`, bulk merge/delete txns | Prepared statements | Safe |
| `ProfileRepository` | `recordTxn` | Prepared statements | Safe |
| `RecipeRepository` | `upsertTxn` | Prepared statements | Safe |
| `TelegramRepository` | `replaceOutboundTxn` | Prepared statements | Safe |
| `WhatsAppRepository` | `insertMessageTxn`, `insertDeadLetterTxn`, `replaceOutboundTxn`, `clearAllTxn` | Prepared statements | Safe |
| `WhatsAppMasterRepository` | Multi-step task/worker txns | Prepared statements | Safe |
| `SessionRepository`, `MessageRepository`, `MemoryLibraryRepository`, `LiveTaskRepository`, `ContextStateRepository`, etc. | Single-statement atomic writes | Prepared statements | Verified parameterized; zero SQL injection vectors found. |

## 3. Verified Findings & Remediations

### DB-01 (Medium): Non-Atomic Call Creation & State Transitions — FIXED
- **Location**: `src/main/calls/CallRepository.ts` & `src/main/calls/CallOrchestrator.ts`.
- **Issue**: `CallOrchestrator.requestCall()` called `repo.insertCall()` followed by `repo.appendEvent()` outside a transaction, and `CallOrchestrator.transition()` called `repo.appendEvent()` followed by `repo.updateStatus()` outside a transaction. A process crash or disk error between the two writes could leave a call status out of sync with its authoritative event log.
- **Fix**: Added `CallRepository.insertCallWithEvent()` and `CallRepository.recordTransition()` wrapped in `raw.transaction(...)` (with a `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK` fallback for lightweight `node:sqlite` test harnesses). Updated `CallOrchestrator` to use both transactional methods.
- **Verification**: Atomic commit and full rollback verified in `src/__tests__/backend-audit-hardening.test.ts`.

### DB-02 (Medium): Missing Foreign Key Constraints on `call_events` and `call_transcripts` — OPEN (Schema v44 Candidate)
- **Location**: `src/main/core/DatabaseService.ts` (schema v34 call tables).
- **Evidence**: Discovered empirically while testing atomic rollback with `PRAGMA foreign_keys = ON`: `call_events.call_id` and `call_transcripts.call_id` do not declare `REFERENCES calls(call_id) ON DELETE CASCADE`, allowing orphan child rows if a parent `calls` row is ever deleted or written out of order.
- **Recommendation**: Add a non-destructive v44 migration (create replacement tables with `FOREIGN KEY (call_id) REFERENCES calls(call_id) ON DELETE CASCADE`, copy valid rows where `call_id IN (SELECT call_id FROM calls)`, swap tables inside `migrateTxn`). Left out of this pass to avoid modifying existing persisted user DB schemas without explicit rollout approval.

### DB-03 (Low): Native ABI Drift Between Node.js Test Runner and Electron Runtime — DOCUMENTED
- **Location**: `better-sqlite3` native binding (`scripts/ensure-native-abi.mjs`).
- **Evidence**: Running `vitest` directly when `better-sqlite3` is compiled for Electron ABI 146 causes all 16 SQLite-backed test suites to fail with `NODE_MODULE_VERSION` mismatch. `npm test` automatically runs `pretest: node scripts/ensure-native-abi.mjs node`, and `predev`/`prepackage` rebuild for Electron ABI.
- **Guidance**: Always run tests via `npm test` (or run `node scripts/ensure-native-abi.mjs node` first), and let `predev`/`prepackage` restore the Electron ABI before launching Electron.

## 4. Index & Query Safety Assessment

- Hot paths (`calls.correlation_id`, `calls.workspace + created_at`, `messages.session_id`, `episodes`, `kg_nodes`, `kg_edges`, `whatsapp_messages`) are all covered by dedicated indexes (86 total).
- Zero unparameterized SQL interpolations of user input found across `DatabaseService.ts` and all 21 repositories.
- Dynamic `IN (?, ?, ...)` placeholders in `CallRepository.inFlightStmt` and `KnowledgeRepository` bind only typed parameter arrays, never concatenated values.
