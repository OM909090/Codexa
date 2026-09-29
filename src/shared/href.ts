/**
 * ONE URL-scheme gate for every link the app renders.
 *
 * WHY THIS FILE EXISTS: five separate renderer surfaces (`MessageList`,
 * `FileViewerPane`, `ArtifactPane`, `AgentInspector`, `WebSearchActivity`) each
 * passed a model- or file-supplied `href` straight into an `<a>`. In Electron a
 * `javascript:` URL in the renderer executes with the page's privileges, and the
 * page holds the `window.codexa` bridge — so ONE crafted markdown link in a tool
 * result was a full IPC-surface takeover. `rel="noreferrer"` does nothing about
 * this; the scheme is the vulnerability.
 *
 * The backend already dropped `javascript:` from stored markdown (there is a
 * regression test pinning it), which is exactly why this was easy to miss: the
 * dangerous path is content that reaches the renderer WITHOUT going through the
 * store — streaming deltas, tool-result panes, file previews.
 *
 * Fail CLOSED: anything not explicitly allowed returns `null`, and callers
 * render inert text instead of a link. Shared (not renderer-local) because the
 * main process needs the identical predicate before `shell.openExternal`.
 */

/** Schemes safe to hand to `shell.openExternal` / an `<a href>`. */
const ALLOWED_SCHEMES: readonly string[] = ['http:', 'https:', 'mailto:']

/**
 * Schemes that are *never* allowed, listed explicitly so the intent is greppable
 * even though the allowlist above already excludes them. `data:` is here because
 * `data:text/html` in an `<a>` inherits the opener's origin in some engines;
 * image `data:` URLs go through {@link isSafeImageSrc}, not this function.
 */
const DENIED_SCHEMES: readonly string[] = [
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'blob:',
  'about:',
  'chrome:',
  'chrome-extension:',
  'devtools:',
  'ws:',
  'wss:'
]

/**
 * Strip the characters a scheme filter can be smuggled through. Browsers ignore
 * ASCII whitespace and C0 controls *inside* a scheme, so `java\nscript:alert(1)`
 * and `\u0001javascript:` both execute while a naive `startsWith('javascript:')`
 * check passes them. Tab/newline/CR are the classic three; we drop the whole C0
 * range plus DEL and the Unicode BOM/zero-width joiners for good measure.
 */
function stripSchemeNoise(raw: string): string {
  // Backslashes are normalized to forward slashes by the URL parser, so
  // `\\evil.com\x` IS `//evil.com/x` — a protocol-relative URL wearing a
  // Windows-path disguise. Fold them here so the checks below see the real shape.
  return raw.replace(/[\u0000-\u0020\u007f\u200b-\u200f\ufeff]/g, '').replace(/\\/g, '/')
}

/**
 * The scheme of `raw` in lowercase (with trailing `:`), or `null` when the URL
 * is scheme-relative / path-relative (i.e. has no scheme at all).
 *
 * Deliberately hand-rolled instead of `new URL()`: `new URL('/a', base)` needs a
 * base we do not always have, and `new URL('javascript:x')` succeeds — so URL
 * parsing alone answers the wrong question. Per RFC 3986 a scheme is
 * `ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )` followed by `:`.
 */
function schemeOf(raw: string): string | null {
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(raw)
  return m?.[1] ? `${m[1].toLowerCase()}:` : null
}

/**
 * Return `href` when it is safe to navigate to, else `null`.
 *
 * Accepted:
 *  - absolute `http:`, `https:`, `mailto:`
 *  - fragment-only (`#section`) and root/path-relative (`/docs`, `./a`) links,
 *    which cannot change origin
 *
 * Rejected (→ `null`): every other scheme, protocol-relative `//host` (it
 * inherits the page scheme and reads as a path at a glance), and anything that
 * only *looks* relative after the control characters are removed.
 */
export function sanitizeHref(href: unknown): string | null {
  if (typeof href !== 'string') return null
  const trimmed = href.trim()
  if (!trimmed) return null

  const probe = stripSchemeNoise(trimmed).toLowerCase()
  // Check the de-noised form against the denylist first so `java\tscript:` is
  // caught even though its raw scheme does not parse.
  for (const bad of DENIED_SCHEMES) {
    if (probe.startsWith(bad)) return null
  }

  const scheme = schemeOf(probe)
  if (scheme) return ALLOWED_SCHEMES.includes(scheme) ? trimmed : null

  // No scheme: relative or fragment. Reject protocol-relative `//evil.com`.
  if (probe.startsWith('//')) return null
  if (probe.startsWith('#') || probe.startsWith('/') || probe.startsWith('./') || probe.startsWith('../')) {
    return trimmed
  }
  // A bare `foo/bar` or `foo.txt` is a legitimate relative link; anything with a
  // colon left in it after de-noising is a scheme we failed to parse — refuse.
  return probe.includes(':') ? null : trimmed
}

/** Convenience predicate for call sites that only need a yes/no. */
export function isSafeHref(href: unknown): boolean {
  return sanitizeHref(href) !== null
}

/**
 * Image `src` policy — separate from {@link sanitizeHref} because images have a
 * different threat model and a different allowlist:
 *  - `data:image/*` is SAFE (inline bytes, no network, no script) and is how the
 *    app renders generated/attached images, so it must be permitted;
 *  - `data:text/html` and `data:image/svg+xml` are NOT (SVG carries script);
 *  - `file:` is refused because a model-authored `<img src="file:///…">` is an
 *    existence oracle and, with a remote fallback, an exfiltration channel.
 *
 * Returns the src to use, or `null` to render a placeholder instead.
 */
export function sanitizeImageSrc(src: unknown): string | null {
  if (typeof src !== 'string') return null
  const trimmed = src.trim()
  if (!trimmed) return null
  const probe = stripSchemeNoise(trimmed).toLowerCase()

  if (probe.startsWith('data:')) {
    // Raster only. SVG is excluded here on purpose: it is a script carrier, and
    // the one place the app does render model SVG (`ArtifactPane`) sanitizes it
    // with DOMPurify first and does not use this helper.
    return /^data:image\/(png|jpe?g|gif|webp|avif|bmp|x-icon)[;,]/.test(probe) ? trimmed : null
  }

  const scheme = schemeOf(probe)
  if (!scheme) {
    if (probe.startsWith('//')) return null
    return probe.includes(':') ? null : trimmed
  }
  return scheme === 'http:' || scheme === 'https:' ? trimmed : null
}

/** Convenience predicate for image sources. */
export function isSafeImageSrc(src: unknown): boolean {
  return sanitizeImageSrc(src) !== null
}
