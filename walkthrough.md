# Security Summary

During this backend audit and refactoring pass, several security and reliability gaps were identified and closed across the local mobile call gateway, outbound voice/sidecar/messaging requests, database persistence, and backend lifecycle teardown:

- **Mobile Call Gateway Hardening (`CallGatewayServer.ts`)**: Removed wildcard cross-origin access (`Access-Control-Allow-Origin: *`) from the LAN-facing HTTP server so untrusted browser pages on the local network cannot silently probe or hit gateway endpoints; added `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`; added per-IP rate limiting (10 attempts per minute, HTTP 429) and automatic pruning of expired codes on `POST /v1/devices/pair`; added header-based WebSocket authentication (`Authorization: Bearer` and `x-codexa-device`) while keeping query-param fallback for older mobile clients; clamped `/v1/me/sessions?limit=` to `[1, 200]` so negative values cannot pass through; and unsubscribed the orchestrator state listener and disposed the pairing rate limiter on `stop()`.
- **Authenticated Outbound Request Hardening (`SafeFetch.ts`, `ChatterboxCloudPlugin.ts`, `SpeechToText.ts`, `LightRagBackend.ts`, `TelegramBridge.ts`)**: Added shared URL validation (`validateConfiguredEndpoint`) blocking non-HTTP(S) schemes, embedded credentials in URLs, and link-local / cloud metadata addresses (`169.254.169.254`, `fe80::/10`, `::ffff:169.254.169.254`, `metadata.google.internal`); disabled automatic redirect following (`redirect: 'error'`) on all Bearer-token, API-key, and Telegram bot-token fetches so credentials cannot be forwarded to redirect targets; and enforced streaming byte caps (`readResponseCapped`) to prevent memory exhaustion from oversized responses.
- **Transactional Call Persistence (`CallRepository.ts`, `CallOrchestrator.ts`)**: Wrapped call creation + initial event logging and status updates + lifecycle event logging in atomic SQLite transactions so a crash or write failure cannot leave call state out of sync with its event history.
- **Lifecycle & Supply-Chain Cleanup (`createBackend.ts`, `package.json`)**: Registered `SecurityGateway.dispose()` on the backend container so its rate-limiter cleanup timer is released on shutdown, removed 8 unused runtime packages from `package.json`, removed ~11.5 MB of committed scratch/tool-output artifacts, and added `.codexa-tool-outputs/` to `.gitignore`.

## PoC Verification

All remediations were verified with automated tests in `src/__tests__/backend-audit-hardening.test.ts` and the existing regression suites:

1. **Cross-Origin Isolation & Brute-Force Throttling on `CallGatewayServer`**:
   - Started a live HTTP + WebSocket `CallGatewayServer` on loopback (`127.0.0.1:0`).
   - Verified `GET /v1/health` and `OPTIONS /v1/health` omit `Access-Control-Allow-Origin` and include `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
   - Verified sending >10 pairing attempts to `POST /v1/devices/pair` from the same IP is throttled with HTTP `429`.
   - Verified `GET /v1/me/sessions?limit=-5` clamps safely to `50` instead of passing `-5`.
   - Verified WebSocket `/v1/stream` authenticates cleanly using `Authorization: Bearer` + `x-codexa-device` headers without placing credentials in the URL.
2. **Metadata Endpoint Blocking, Redirect Rejection & Streaming Size Cap**:
   - Verified `validateConfiguredEndpoint` rejects `file:///etc/passwd`, `javascript:alert(1)`, `http://user:secret@example.com`, `http://169.254.169.254/latest/meta-data`, `http://[::ffff:169.254.169.254]`, `http://[fe80::1]:8080`, and `http://metadata.google.internal`, while still allowing valid local/LAN/tunnel endpoints (`http://127.0.0.1:9621`, `http://cloud-gpu.local:8000`, `https://gpu.trycloudflare.com`).
   - Verified `ChatterboxCloudPlugin.initialize()` and `transcribeCloud()` reject `http://169.254.169.254` before calling `fetch`, and pass `redirect: 'error'` on legitimate requests.
   - Verified `readResponseCapped()` cancels the stream and rejects responses exceeding the byte ceiling with `SafeFetchError('size')`.
3. **Atomic Transaction Rollback in `CallRepository`**:
   - Verified `insertCallWithEvent()` and `recordTransition()` commit both call and event rows atomically on an in-memory `better-sqlite3` database, and verified that a `NOT NULL` failure on the event write rolls back the parent `calls` insert completely (`getCall('call_tx_2') === null`).
4. **Read-Only Git Merge Feasibility on Git 2.34.1**:
   - Verified `GitService.checkMergeFeasibility()` and `parseLegacyMergeTreeConflicts()` pass all 10 previously failing tests across `agent-workspace-defect-regressions.test.ts`, `agent-workspace-isolation.test.ts`, `agent-workspace-regressions-round2.test.ts`, and `integration-pipeline.test.ts`.
