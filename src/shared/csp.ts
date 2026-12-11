/**
 * Single source of truth for the renderer Content Security Policy shared across
 * Electron response-header lockdown (`src/main/windows/lockdown.ts`) and the
 * renderer HTML entry points (`src/renderer/index.html`, `src/renderer/island.html`).
 *
 * Tightening rationale:
 *   - `script-src 'self'` — omits both `'unsafe-inline'` and `'unsafe-eval'`.
 *   - `img-src 'self' data: blob:` — blocks zero-click external image beacons
 *     from untrusted markdown/tool output.
 *   - `connect-src 'self' data: blob:` — renderer talks to providers via IPC
 *     (never direct external fetch); only same-origin, `data:`, and `blob:`
 *     (e.g. voice playback / clipboard blob decoding) are needed.
 *   - `worker-src 'self' blob:` — allows Monaco editor web workers.
 *   - `font-src 'self' data:` — local/system fonts only (no external font CDN).
 *   - `frame-src 'self' data: blob:` — local sandboxed file viewer iframes.
 *   - `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`.
 */
export const RENDERER_CSP_DIRECTIVES: readonly string[] = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "media-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "frame-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  'upgrade-insecure-requests'
]

export const RENDERER_CSP_POLICY: string = RENDERER_CSP_DIRECTIVES.join('; ')
