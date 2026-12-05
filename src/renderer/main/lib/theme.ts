/**
 * Theme preference handling for the main window.
 *
 * The preference lives in settings (`appearance.theme`) and is persisted by
 * the backend. A localStorage mirror (`cdx.theme`) exists only so the theme
 * can be applied before settings finish loading — see main.tsx. It is a
 * mirror, never the source of truth: App writes it whenever the setting
 * changes, and settings win whenever they load.
 *
 * No inline script in index.html: its CSP is `script-src 'self'` (no
 * 'unsafe-inline'), so an inline bootstrap script would be blocked. Applying
 * the mirror in main.tsx, before createRoot renders, is the early hook that
 * fits the existing CSP.
 */

export type ThemePreference = 'dark' | 'light' | 'system'
export type ResolvedTheme = 'dark' | 'light'

export const THEME_STORAGE_KEY = 'cdx.theme'

const PREFS: readonly ThemePreference[] = ['dark', 'light', 'system']

export function isThemePreference(value: unknown): value is ThemePreference {
  return typeof value === 'string' && (PREFS as readonly string[]).includes(value)
}

export function readStoredThemePreference(): ThemePreference | null {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY)
    return isThemePreference(raw) ? raw : null
  } catch {
    return null
  }
}

export function systemTheme(): ResolvedTheme {
  return typeof window !== 'undefined' &&
    window.matchMedia('(prefers-color-scheme: light)').matches
    ? 'light'
    : 'dark'
}

export function resolveTheme(pref: ThemePreference): ResolvedTheme {
  return pref === 'system' ? systemTheme() : pref
}

/** Apply a resolved theme to the document root. Light/dark only. */
export function applyResolvedTheme(theme: ResolvedTheme): void {
  document.documentElement.dataset.theme = theme
}

/** Apply a preference (resolving 'system' against the OS) and mirror it. */
export function applyThemePreference(pref: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(pref)
  applyResolvedTheme(resolved)
  try {
    localStorage.setItem(THEME_STORAGE_KEY, pref)
  } catch {
    // Private mode / unavailable storage: theme still applies this session.
  }
  return resolved
}

/** The default accent, used when the stored value is not a plain hex colour. */
export const DEFAULT_ACCENT = '#EDEDF0'
/** Dark accent used in light mode when the user never changed the default. */
export const DEFAULT_ACCENT_LIGHT = '#1f2937'

/**
 * The accent colour, or {@link DEFAULT_ACCENT} when the stored value is not a
 * literal hex colour.
 *
 * Theme-aware default: the stored default is near-white, which is invisible
 * on a light background. When the resolved theme is light and the stored
 * accent is still the untouched default, use a dark slate accent instead.
 * A user who explicitly picked a custom hex keeps it in both themes — the
 * tradeoff is that picking exactly `#EDEDF0` in light mode also gets the
 * dark accent, which is the visible outcome either way.
 *
 * Lives here (not in App.tsx) so it is importable — App and the regression
 * tests both use this one copy.
 */
export function safeAccent(value: unknown, theme: ResolvedTheme = 'dark'): string {
  const hex =
    typeof value === 'string' && /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value.trim())
      ? value.trim()
      : DEFAULT_ACCENT
  if (theme === 'light' && hex.toLowerCase() === DEFAULT_ACCENT.toLowerCase()) return DEFAULT_ACCENT_LIGHT
  return hex
}
