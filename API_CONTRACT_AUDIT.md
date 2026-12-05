# Codexa API & IPC Contract Audit

## 1. Electron IPC Surface (`src/shared/ipc.ts` ↔ `src/main/backend/ipc.ts` ↔ `src/preload/index.ts` ↔ `RendererFanout.ts`)

| Contract Check | Verified Count | Status |
| --- | --- | --- |
| Declared `IPC` channel keys (`src/shared/ipc.ts`) | 265 | Single source of truth |
| Request/Response handlers (`ipcMain.handle` in `src/main/backend/ipc.ts`) | 220 | 100% matched by preload `invoke()` |
| Push event forwarders (`RendererFanout.ts`) | 45 | 100% matched by preload `on()` |
| Missing main handlers for preload `invoke()` | **0** | Verified by `ipc-contract-completeness.test.ts` |
| Orphan main handlers unreachable from preload | **0** | Verified by `ipc-contract-completeness.test.ts` |
| Dangling declared `IPC` channels | **0** | Verified by `ipc-contract-completeness.test.ts` |
| Overlapping invoke + push channel names | **0** | Verified by `ipc-contract-completeness.test.ts` |
| Window sender & role policy (`IpcWindowPolicy.ts`) | All 220 handlers | Verified by `ipc-window-security.test.ts` |

### IPC Security & Validation Posture
- Every `handle(IPC.x, ...)` handler passes through `ipc.ts`'s centralized wrapper enforcing window origin (`main` vs `island` allowlists) and per-channel `SecurityGateway` rate limits.
- Input payload bounds (e.g. max file sizes, bounded string/array lengths, `PathValidator` root checks) are enforced in main process handlers and never delegated to the renderer.
- **Note on source-inspection tests**: `ipc-contract-completeness.test.ts`, `ipc-window-security.test.ts`, and `agent-workspace-ipc.test.ts` statically inspect `src/main/backend/ipc.ts`. Any future splitting of `ipc.ts` into domain route files must update those test readers in lockstep.

## 2. Mobile Voice Gateway HTTP & WebSocket API (`CallGatewayServer.ts`, default `:8787`)

### Endpoint Inventory & Security Verification

| Method & Path | Auth Required | Input / Rate Controls | Audit Changes Applied |
| --- | --- | --- | --- |
| `OPTIONS *` | No | No wildcard origin grant | Removed `Access-Control-Allow-Origin: *`; returns `204` with `Cache-Control: no-store` & `X-Content-Type-Options: nosniff`. |
| `GET /v1/health` | No | Read-only status (`ok`, `devices`) | Wildcard CORS removed; `no-store` / `nosniff` headers added. |
| `POST /v1/devices/pair` | Single-use 32-hex code | Body cap (`MAX_BODY_BYTES`), **10 req / 60s per IP rate limit → 429**, expired-code pruning (max 64) | **Hardened** against LAN brute-force and memory growth. |
| `GET /v1/me/workspaces` | `x-codexa-device` + `Authorization: Bearer` | SHA-256 + `timingSafeEqual` | Wildcard CORS removed. |
| `GET /v1/me/sessions?limit=` | Device Bearer auth | **`limit` clamped to integer `[1, 200]` (default 50)** | **Fixed** negative limit pass-through bug (`?limit=-5`). |
| `DELETE /v1/devices/:id` | Device Bearer auth | Self-revoke or owner gate; closes live sockets | Verified intact. |
| `POST /v1/devices/register` | Device Bearer auth | Body cap + non-empty `pushToken` | Verified intact. |
| `GET/POST /v1/calls*` | Device Bearer auth | Idempotent `correlationId`, workspace + agent directory verification | Verified intact (`call-gateway.test.ts` passes). |
| `WS /v1/stream` | **`x-codexa-device` + `Authorization: Bearer` headers** (query fallback) | Ping/pong heartbeat sweep (`PONG_TIMEOUT_MS`); binary PCM frame opcode validation | **Hardened** to accept header-based auth while retaining backward compatibility. |

## 3. External Outbound Integrations

| Integration | File | Transport Protection |
| --- | --- | --- |
| Agent web fetch/extract | `src/main/security/SafeFetch.ts` | Scheme allowlist, DNS + IPv4/IPv6 firewall, `undici` IP pinning, manual redirect re-validation, cross-origin credential stripping, streaming byte cap. |
| Cloud TTS (`ChatterboxCloudPlugin`) | `src/main/voice/plugins/ChatterboxCloudPlugin.ts` | **`validateConfiguredEndpoint()` + `redirect: 'error'` + 32 MiB streaming byte cap (Added).** |
| Cloud STT (`transcribeCloud`) | `src/main/voice/stt/SpeechToText.ts` | **`validateConfiguredEndpoint()` + `redirect: 'error'` + 2 MiB streaming byte cap (Added).** |
| Knowledge Fabric (`LightRagBackend`) | `src/main/knowledge/fabric/LightRagBackend.ts` | **`redirect: 'error'` on `X-API-Key` requests (Added).** |
| Telegram Inbound Media | `src/main/services/TelegramBridge.ts` | **`redirect: 'error'` + streaming `MAX_INBOUND_IMAGE_BYTES` cap (Added).** |
