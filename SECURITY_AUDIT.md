# Codexa Backend Security Audit

## 1. Threat Model & Trust Boundaries

1. **Untrusted Renderer Boundary (Electron IPC)**: Two sandboxed renderers (`main`, `island`) communicate via `contextBridge` (`window.codexa`). Every handler in `src/main/backend/ipc.ts` is gated by `IpcWindowPolicy.ts` (verifying `event.senderFrame` and window role) and `SecurityGateway` rate limits.
2. **LAN Network Boundary (`CallGatewayServer` on `0.0.0.0:8787`)**: Exposed to the local network for the companion Android app. Unauthenticated surface is restricted to `GET /v1/health` and `POST /v1/devices/pair`; all other HTTP routes and `/v1/stream` WebSockets require paired device credentials (`x-codexa-device` + `Authorization: Bearer`, compared via SHA-256 + `timingSafeEqual`).
3. **Outbound Network Boundary (Agent Tools, Voice Cloud, Sidecars, Messaging)**: Agent web tools route through `SafeFetch.ts` (scheme allowlist, DNS resolution + private IP blocking across IPv4/IPv6 transition forms, `undici.Agent` IP pinning, manual redirect re-validation, credential stripping across cross-origin redirects).
4. **Filesystem & Command Execution Boundary**: `PathValidator` enforces root jails with `realpath` symlink resolution; `CommandPolicy` restricts shell execution; `EnvScrubber` redacts secrets from spawned subprocesses and agent logs.
5. **Secrets at Rest**: `ConfigService` encrypts leaf paths listed in `SECRET_PATHS` using Electron `safeStorage` (`enc:v1:<base64>`) and sets POSIX `0600` file permissions on `settings.json`.

## 2. Remediated Security Vulnerabilities

### SEC-01 (High): Wildcard CORS on LAN-Exposed Authenticated Gateway — FIXED
- **Location**: `src/main/calls/CallGatewayServer.ts` (previously line 1222).
- **Risk**: Server binds `0.0.0.0:8787` and previously sent `Access-Control-Allow-Origin: *` on every response including `/v1/health`, `/v1/devices/pair`, and authenticated routes, allowing malicious LAN web pages to probe the gateway or issue cross-origin pairing/token attacks.
- **Remediation**: Removed wildcard `Access-Control-Allow-Origin: *` from all HTTP and `OPTIONS` responses (native Android clients do not use browser CORS) and added `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- **Verification**: Proven in `src/__tests__/backend-audit-hardening.test.ts` (real HTTP server on loopback).

### SEC-02 (High): Unthrottled Pairing Endpoint & Unbounded Pending Map — FIXED
- **Location**: `src/main/calls/CallGatewayServer.ts` (`POST /v1/devices/pair`, `createPairingCode`, `redeemPairing`).
- **Risk**: No rate limiting on `/v1/devices/pair` allowed unlimited brute-force attempts over LAN; expired entries in `this.pairings` were never evicted.
- **Remediation**: Added per-IP sliding-window `RateLimiter` (`10` attempts / `60s`, returning HTTP `429`), disposed cleanly on `stop()`, plus `prunePairings()` (evicting expired/used entries and capping map size at 64).
- **Verification**: Proven in `src/__tests__/backend-audit-hardening.test.ts` (11th attempt returns HTTP 429).

### SEC-03 (High): Unvalidated Endpoints, Redirect Credential Leaks & Unbounded Bodies on Outbound Voice/Sidecar/Telegram Fetches — FIXED
- **Locations**:
  - `src/main/voice/plugins/ChatterboxCloudPlugin.ts` (`/health`, `/voices`, `/synth`, `/config`)
  - `src/main/voice/stt/SpeechToText.ts` (`transcribeCloud` → `/transcribe`)
  - `src/main/knowledge/fabric/LightRagBackend.ts` (`/health`, `/documents/text`, `/query`)
  - `src/main/services/TelegramBridge.ts` (`downloadInbound` → `https://api.telegram.org/file/bot<token>/...`)
- **Risk**:
  1. User-configured voice endpoints were not validated against non-HTTP schemes (`file:`), embedded credentials (`user:pass@host`), or cloud metadata / link-local IPs (`169.254.169.254`, `fe80::/10`, `::ffff:169.254.169.254`).
  2. Default `fetch()` followed 30x redirects automatically while sending `Authorization: Bearer`, `X-API-Key`, or bot-token URLs, allowing redirect-based token theft or SSRF pivoting.
  3. Unbounded `res.arrayBuffer()` / `res.text()` reads allowed a hostile endpoint to trigger main-process OOM.
- **Remediation**:
  - Added `validateConfiguredEndpoint()`, `isLinkLocalAddress()`, and streaming `readResponseCapped()` in `src/main/security/SafeFetch.ts`.
  - Applied `validateConfiguredEndpoint()` to `ChatterboxCloudPlugin` and `transcribeCloud`.
  - Enforced `redirect: 'error'` on all four modules' authenticated `fetch()` calls.
  - Enforced byte caps (`32 MiB` TTS WAV, `2 MiB` STT transcript, `MAX_INBOUND_IMAGE_BYTES` Telegram media) via streaming `readResponseCapped()`.
- **Verification**: Proven in `src/__tests__/backend-audit-hardening.test.ts` and existing `tts-fallback.test.ts` / `stt-source-dispatch.test.ts`.

### SEC-04 (Medium): WebSocket Credentials Restricted to URL Query String — FIXED
- **Location**: `src/main/calls/CallGatewayServer.ts` (`onSocket`).
- **Risk**: Passing `token` in URL query parameters risks accidental exposure in proxy/debug logs.
- **Remediation**: `onSocket()` now checks `x-codexa-device` and `Authorization: Bearer` headers first, retaining query-string fallback for backward compatibility with existing mobile builds.
- **Verification**: Proven with live `ws` header auth in `src/__tests__/backend-audit-hardening.test.ts`.

### SEC-05 (Medium): Unvalidated Negative Query Limit on `/v1/me/sessions` — FIXED
- **Location**: `src/main/calls/CallGatewayServer.ts:843`.
- **Remediation**: Clamped `limit` to integer `[1, 200]` with safe fallback `50` for non-positive or `NaN` values.

### SEC-06 (Medium): Undisposed SecurityGateway RateLimiter Timer — FIXED
- **Location**: `src/main/backend/createBackend.ts:263`.
- **Remediation**: Registered `container.registerDisposable('security', () => security.dispose())` so the 60s GC interval is cleanly torn down on backend shutdown.

## 3. Dependency Vulnerability Posture (`bun audit`)

- Removed **8 unused runtime dependencies** (`@grammyjs/transformer-throttler`, `@tsparticles/*`, `@xterm/addon-web-links`, `eventemitter3`, `execa`, `zustand`) to reduce attack surface.
- `package.json` already pins safe overrides for `dompurify` (`^3.4.14`), `js-yaml@<5` (`4.3.1`), `postcss` (`^8.5.23`), `tar@^7` (`7.5.22`), `fast-uri@<4` (`3.1.5`), `nanoid@^3` (`3.3.18`), and `brace-expansion`.
- **Remaining advisories (Dev/Transitive)**: `bun audit` still reports advisories in transitive packages reachable primarily through `eslint`, `electron-builder`, `mermaid` (`katex`), and `@modelcontextprotocol/sdk` (`glob`, `minimatch`, `brace-expansion`, `tar`, `js-yaml`, `fast-uri` in lockfile). Running `npm install` / lockfile regeneration after updating `package.json` overrides and upgrading `mermaid` / `electron-builder` / `eslint` when compatible is recommended before public distribution.

## 4. Hardening Controls Verified Intact

- `SecurityGateway.seal()` active in `createBackend.ts`.
- `IpcWindowPolicy` verified across all 220 IPC handlers (`ipc-window-security.test.ts` passes).
- `SafeFetch` DNS rebinding IP pinning + IPv6 transition range blocking verified (`safe-fetch` tests pass).
- `ConfigService` at-rest secret encryption (`config-secret-encryption.test.ts` passes).
- Zero `eval()`, `new Function()`, or SQL string interpolation with untrusted user inputs found in `src/main/`.
