/**
 * The ONE definition of "this URL is one of our own renderer entry points".
 *
 * Two independent copies of this rule used to exist — `IpcSenderGuard`'s
 * `APP_ENTRY_SUFFIXES` (which the packaged build tightened to an exact href set)
 * and `windows/lockdown.ts`'s own `isAppUrl` (which never was tightened and still
 * suffix-matched). A suffix match trusts ANY local file whose path merely ENDS in
 * an entry name, so `file:///tmp/evil/renderer/index.html` — a page an attacker
 * can write with only user-level filesystem access — satisfied the navigation
 * allow-list and would have loaded WITH the privileged preload attached.
 *
 * Everything here is pure (no `electron` import, no process state) so both the
 * IPC gate and the navigation gate can share it and be unit-tested directly.
 */

/**
 * Canonical form used for comparison: the absolute URL with query and fragment
 * REMOVED.
 *
 * Query/hash must be ignored, not rejected: the renderer legitimately owns its
 * own fragment (hash routing, `#settings`) and query state, and re-entering the
 * app through `index.html?theme=dark#settings` must stay trusted. Comparing raw
 * hrefs made trust depend on UI state, which is how a pinned-exact-href check
 * ends up denying a real window mid-session.
 *
 * Returns null for anything unparseable — callers must treat that as untrusted.
 */
export function canonicalEntryUrl(raw: string): string | null {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const url = new URL(raw)
    url.search = ''
    url.hash = ''
    return url.href
  } catch (err) {
    // Unparseable → no canonical form → untrusted at every call site. Bound so a
    // blocked entry can be explained when debugging a denied window.
    void err
    return null
  }
}

/**
 * The renderer entry URLs served by electron-vite in development.
 *
 * `ELECTRON_RENDERER_URL` names the dev server ROOT, and the app loads exactly
 * two documents from it: `/` (the main window) and `/island.html`. Deriving the
 * pair — rather than accepting the whole origin — means a dev-server route like
 * `/admin`, or a Vite middleware page, is not automatically bridge-trusted.
 *
 * Returns an empty list for a malformed value, which fails every trust check
 * closed instead of silently widening it.
 */
export function rendererEntryUrlsForDev(devUrl: string): readonly string[] {
  const root = canonicalEntryUrl(devUrl)
  if (root === null) return []
  try {
    const main = new URL('/', root).href
    const island = new URL('/island.html', root).href
    return [main, island]
  } catch (err) {
    // A root that cannot be resolved against yields no entries, i.e. trusts
    // nothing — the correct fail-closed outcome for a malformed dev URL.
    void err
    return []
  }
}

/**
 * Exact (canonicalized) membership test against a pinned entry list.
 *
 * Exact — not prefix, not suffix, not "same origin". The entry list is computed
 * from the real app directory at boot (prod) or from the dev-server root (dev),
 * so a page that is not one of those documents is untrusted no matter what its
 * path happens to end with.
 */
export function isExactTrustedRendererUrl(candidate: string, entries: readonly string[]): boolean {
  const value = canonicalEntryUrl(candidate)
  if (value === null) return false
  for (const entry of entries) {
    if (canonicalEntryUrl(entry) === value) return true
  }
  return false
}
