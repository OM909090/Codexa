import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyResolvedTheme,
  applyThemePreference,
  isThemePreference,
  readStoredThemePreference,
  resolveTheme,
  safeAccent,
  THEME_STORAGE_KEY
} from '../renderer/main/lib/theme'
import { AppearanceSettings, defaultSettings } from '@shared/settings'

/**
 * Regression guards for UI fix batches 1–3 (dialogs, theme, responsive shell).
 *
 * This suite runs under the project's node test environment (vitest.config.ts:
 * `environment: 'node'`, include test files under `src/__tests__`) with NO jsdom
 * and NO @testing-library/react in package.json. So — following the established
 * pattern in ui-controls-audit.test.ts / render-dock.test.ts — React behaviour
 * is pinned by asserting against the SOURCE, while the pieces that are plain
 * modules (lib/theme.ts, the settings schema) are tested by behaviour.
 *
 * Deliberately NOT covered here (CSS-only, untestable in jsdom, and not
 * asserted by brittle source regexes either):
 *   - Dashboard dock stacking below 1100px and the 960px reading-column cap
 *   - CodeWorkspace / Telegram / Knowledge drawers at their breakpoints
 *   - Git split-pane stacking at 900px, WhatsApp/Master stacking,
 *     Marketplace tab scrolling, Settings/Control Room wrapping
 *   - Whether light mode actually LOOKS right (no visual check exists here)
 * Those need a real window (Electron / Playwright), not this suite.
 */

const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

/** Stub the browser globals lib/theme.ts reads, with a controllable OS theme. */
function installDomStubs(osLight: boolean) {
  const store = new Map<string, string>()
  const dataset: Record<string, string> = {}
  const setProperty = vi.fn()
  vi.stubGlobal('window', {
    matchMedia: (query: string) => ({
      matches: osLight && query.includes('light'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    })
  })
  vi.stubGlobal('document', {
    documentElement: { dataset, style: { setProperty } }
  })
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v)
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
    clear: () => store.clear()
  })
  return { store, dataset, setProperty }
}

// ── Theme: lib/theme.ts behaviour ───────────────────────────────────────────

describe('theme — resolveTheme / applyThemePreference (lib/theme.ts)', () => {
  beforeEach(() => installDomStubs(false))
  afterEach(() => vi.unstubAllGlobals())

  it('resolves dark and light directly', () => {
    expect(resolveTheme('dark')).toBe('dark')
    expect(resolveTheme('light')).toBe('light')
  })

  it("resolves 'system' from the OS (light OS → light, dark OS → dark)", () => {
    expect(resolveTheme('system')).toBe('dark')
    vi.unstubAllGlobals()
    installDomStubs(true)
    expect(resolveTheme('system')).toBe('light')
  })

  it('recognises only dark/light/system as a stored preference', () => {
    expect(isThemePreference('dark')).toBe(true)
    expect(isThemePreference('light')).toBe(true)
    expect(isThemePreference('system')).toBe(true)
    expect(isThemePreference('sepia')).toBe(false)
    expect(isThemePreference(null)).toBe(false)
    expect(isThemePreference(42)).toBe(false)
  })

  it('reads the stored mirror, ignoring garbage', () => {
    const { store } = installDomStubs(false)
    expect(readStoredThemePreference()).toBeNull()
    store.set(THEME_STORAGE_KEY, 'light')
    expect(readStoredThemePreference()).toBe('light')
    store.set(THEME_STORAGE_KEY, 'bogus')
    expect(readStoredThemePreference()).toBeNull()
    expect(THEME_STORAGE_KEY).toBe('cdx.theme')
  })

  it('applies the theme to the document root and mirrors the PREFERENCE', () => {
    const { store, dataset } = installDomStubs(false)
    expect(applyThemePreference('light')).toBe('light')
    expect(dataset.theme).toBe('light')
    expect(store.get(THEME_STORAGE_KEY)).toBe('light')
    // 'system' stores the preference, not the resolved value, so a later boot
    // still follows the OS instead of being pinned to one resolved theme.
    expect(applyThemePreference('system')).toBe('dark')
    expect(dataset.theme).toBe('dark')
    expect(store.get(THEME_STORAGE_KEY)).toBe('system')
  })

  it('applyResolvedTheme only ever writes dark/light to dataset.theme', () => {
    const { dataset } = installDomStubs(false)
    applyResolvedTheme('dark')
    expect(dataset.theme).toBe('dark')
    applyResolvedTheme('light')
    expect(dataset.theme).toBe('light')
  })
})

// ── Theme: settings schema ──────────────────────────────────────────────────

describe('theme — AppearanceSettings schema', () => {
  it('defaults to dark with the near-white accent (the historical behaviour)', () => {
    expect(defaultSettings().appearance.theme).toBe('dark')
    expect(defaultSettings().appearance.accent).toBe('#EDEDF0')
    expect(AppearanceSettings.parse({})).toEqual({
      accent: '#EDEDF0',
      theme: 'dark',
      reducedMotion: false
    })
  })

  it('accepts light and system', () => {
    expect(AppearanceSettings.parse({ theme: 'light' }).theme).toBe('light')
    expect(AppearanceSettings.parse({ theme: 'system' }).theme).toBe('system')
  })

  it('rejects an unknown theme instead of persisting it', () => {
    expect(() => AppearanceSettings.parse({ theme: 'sepia' })).toThrow()
  })
})

// ── Theme: wiring (source guards) ───────────────────────────────────────────

describe('theme — wiring from settings to the document', () => {
  const app = src('../renderer/main/App.tsx')
  const main = src('../renderer/main/main.tsx')
  const themeCss = src('../renderer/theme.css')

  it('App applies the setting and the theme-aware accent on every settings load', () => {
    expect(app).toMatch(/applyThemePreference\(settings\.appearance\.theme \?\? 'dark'\)/)
    expect(app).toMatch(/setProperty\('--cdx-accent', safeAccent\(settings\.appearance\.accent, theme\)\)/)
  })

  it('the near-white default accent becomes dark slate in light mode; a custom accent is kept', () => {
    // safeAccent lives in lib/theme.ts (exported) and App imports it — it is
    // tested by behaviour here, not by a source regex over App.tsx.
    expect(safeAccent('#EDEDF0', 'light')).toBe('#1f2937')
    expect(safeAccent('#EDEDF0', 'dark')).toBe('#EDEDF0')
    expect(safeAccent('#8b5cf6', 'light')).toBe('#8b5cf6')
    expect(safeAccent('#8b5cf6', 'dark')).toBe('#8b5cf6')
    expect(safeAccent('not-a-colour', 'light')).toBe('#1f2937')
    expect(safeAccent(undefined, 'dark')).toBe('#EDEDF0')
    expect(app).toMatch(/import \{[^}]*safeAccent[^}]*\} from '\.\/lib\/theme'/)
    expect(app).not.toMatch(/function safeAccent/)
    expect(app).not.toMatch(/const DEFAULT_ACCENT_LIGHT/)
  })

  it("App re-resolves 'system' when the OS theme flips", () => {
    expect(app).toMatch(/settings\.appearance\.theme !== 'system'/)
    expect(app).toMatch(/window\.matchMedia\('\(prefers-color-scheme: light\)'\)/)
    expect(app).toMatch(/mq\.addEventListener\('change', onChange\)/)
  })

  it('main.tsx applies the stored theme BEFORE React renders (no dark flash)', () => {
    expect(main).toMatch(/applyThemePreference\(readStoredThemePreference\(\) \?\? 'dark'\)/)
    expect(main.indexOf('applyThemePreference(')).toBeLessThan(main.indexOf('createRoot('))
  })

  it('light tokens exist and are real light values, not the dark ones', () => {
    const light = themeCss.slice(themeCss.indexOf(":root[data-theme='light']"))
    expect(light).toMatch(/--cdx-bg-base: #f8fafc/)
    expect(light).toMatch(/--cdx-text-primary: #0f172a/)
    expect(light).toMatch(/--cdx-accent-600: #111827/)
    expect(light).toMatch(/--cdx-text-inverse: #ffffff/)
  })
})

// ── Dialogs: shared Modal ───────────────────────────────────────────────────

describe('dialogs — shared Modal', () => {
  const modal = src('../renderer/main/components/Modal.tsx')

  it('always renders a close button, even for untitled dialogs', () => {
    // The header (with Dialog.Close) is unconditional — previously it only
    // existed when a title or description was given.
    expect(modal).toMatch(/<Dialog\.Close className="cdx-modal__close" aria-label="Close">/)
    const header = modal.slice(modal.indexOf('<header className="cdx-modal__header">'))
    expect(header).toMatch(/Dialog\.Close/)
  })

  it('never sets aria-describedby unconditionally (Radix links it only when a description renders)', () => {
    expect(modal).not.toMatch(/aria-describedby=\{/)
  })

  it('names untitled dialogs: explicit ariaLabel, then a string title, else "Dialog"', () => {
    expect(modal).toMatch(/ariaLabel \?\? \(typeof title === 'string' \? title : 'Dialog'\)/)
    expect(modal).toMatch(/!title && \(\s*<Dialog\.Title style=\{VISUALLY_HIDDEN\}>\{fallbackName\}<\/Dialog\.Title>/)
  })

  it('is a Radix dialog: Escape/backdrop close via onOpenChange, focus trap + return from Radix', () => {
    expect(modal).toMatch(/<Dialog\.Root open=\{open\} onOpenChange=\{\(o\) => !o && onClose\(\)\}>/)
    expect(modal).toMatch(/<Dialog\.Overlay asChild>/)
    expect(modal).toMatch(/<Dialog\.Content asChild>/)
  })
})

// ── Dialogs: AskModal dismiss semantics ─────────────────────────────────────

describe('dialogs — AskModal dismiss defers, it does not answer', () => {
  const ask = src('../renderer/main/components/AskModal.tsx')

  it('Escape / backdrop / X close via defer(), which sends nothing', () => {
    expect(ask).toMatch(/onClose=\{defer\}/)
    expect(ask).toMatch(/const defer = \(\): void => finish\(req, null\)/)
    // finish() only calls respondAsk when answers are non-null.
    expect(ask).toMatch(/if \(answers && hasBridge\) void codexa\.respondAsk\(req\.id, answers\)/)
  })

  it('only the explicit buttons answer: "Use recommended" and "Submit"', () => {
    expect(ask).toMatch(/const useRecommended = \(\): void => finish\(req, toAnswers\(req, recommendedDraft\(req\)\)\)/)
    expect(ask).toMatch(/const submit = \(\): void => finish\(req, toAnswers\(req, draft\)\)/)
    expect(ask).toMatch(/>Answer later<\/Button>/)
    expect(ask).toMatch(/>Use recommended<\/Button>/)
    expect(ask).toMatch(/>Submit<\/Button>/)
  })

  it('dismissing never submitted the recommended answers (the old bug)', () => {
    expect(ask).not.toMatch(/onClose=\{useRecommended\}/)
  })
})

// ── Dialogs: ImageViewer / ImageMarkerModal ────────────────────────────────

describe('dialogs — ImageViewer (Radix, fullscreen)', () => {
  const viewer = src('../renderer/main/components/ImageViewer.tsx')

  it('is a Radix dialog with overlay, trap and focus return — not a hand-rolled div', () => {
    expect(viewer).toMatch(/<Dialog\.Root open=\{src !== null\} onOpenChange=\{\(open\) => \{ if \(!open\) setSrc\(null\) \}\}>/)
    expect(viewer).toMatch(/<Dialog\.Overlay className="cdx-imgview__overlay" \/>/)
    expect(viewer).toMatch(/<Dialog\.Content/)
  })

  it('has a hidden accessible name and a labelled close button', () => {
    expect(viewer).toMatch(/<Dialog\.Title style=\{VISUALLY_HIDDEN\}>Image preview<\/Dialog\.Title>/)
    expect(viewer).toMatch(/<Dialog\.Close asChild>/)
    expect(viewer).toMatch(/aria-label="Close preview"/)
  })

  it('clicking the image itself does not close the viewer', () => {
    expect(viewer).toMatch(/onClick=\{\(e\) => e\.stopPropagation\(\)\}/)
  })
})

describe('dialogs — ImageMarkerModal (Radix, dirty-check)', () => {
  const marker = src('../renderer/main/components/ImageMarkerModal.tsx')

  it('is a Radix dialog that focuses the toolbar (Marker tool) on open', () => {
    expect(marker).toMatch(/<Dialog\.Root open onOpenChange=\{\(open\) => \{ if \(!open\) requestClose\(\) \}\}>/)
    expect(marker).toMatch(/onOpenAutoFocus=\{\(e\) => \{/)
    expect(marker).toMatch(/firstToolRef\.current\?\.focus\(\)/)
  })

  it('Escape with unsaved annotations is intercepted and asks first', () => {
    expect(marker).toMatch(/onEscapeKeyDown=\{\(e\) => \{/)
    const esc = marker.slice(marker.indexOf('onEscapeKeyDown'))
    expect(esc).toMatch(/if \(dirty\) \{/)
    expect(esc).toMatch(/e\.preventDefault\(\)/)
    expect(esc).toMatch(/setConfirmDiscard\(true\)/)
  })

  it('Cancel also asks when dirty, and the confirm offers Keep editing / Discard', () => {
    expect(marker).toMatch(/const requestClose = useCallback\(\(\): void => \{/)
    expect(marker).toMatch(/if \(dirty\) setConfirmDiscard\(true\)/)
    expect(marker).toMatch(/role="alertdialog" aria-label="Discard annotations\?"/)
    expect(marker).toMatch(/Discard your unsaved annotations on \{name\}\?/)
    expect(marker).toMatch(/>Keep editing<\/button>/)
  })

  it('the brush-size slider is labelled', () => {
    expect(marker).toMatch(/aria-label="Brush size"/)
  })
})

// ── Dialogs: Composer paste-preview, Marketplace, NotificationBell ─────────

describe('dialogs — Composer paste-preview is the shared Modal', () => {
  const composer = src('../renderer/main/components/Composer.tsx')

  it('renders the preview through <Modal> with Copy and Close footer buttons', () => {
    expect(composer).toMatch(/\{previewPaste !== null && \(\s*<Modal/)
    expect(composer).toMatch(/title="Pasted text"/)
    expect(composer).toMatch(/aria-label="Copy pasted text"/)
    expect(composer).toMatch(/aria-label="Close preview"/)
    expect(composer).toMatch(/<pre className="cdx-paste-preview__body">\{previewPaste\}<\/pre>/)
  })

  it('is no longer a hand-rolled portal dialog (no role="dialog" paste panel)', () => {
    const start = composer.indexOf('{previewPaste !== null')
    const preview = composer.slice(start, composer.indexOf('</Modal>', start))
    expect(preview).not.toMatch(/role="dialog"/)
  })
})

describe('dialogs — Marketplace Add-MCP dirty-check', () => {
  const mkt = src('../renderer/main/views/MarketplaceView.tsx')

  it('Add-MCP is the shared Modal whose close path asks before discarding a half-filled form', () => {
    const add = mkt.slice(mkt.indexOf('function AddMcpModal'), mkt.indexOf('// ── Skills tab'))
    expect(add).toMatch(/<Modal\s+open\s+onClose=\{requestClose\}/)
    expect(add).toMatch(/const requestClose = \(\): void => \{/)
    expect(add).toMatch(/if \(isDirty\) setConfirmDiscard\(true\)/)
    expect(add).toMatch(/role="alertdialog" aria-label="Discard this server\?"/)
    expect(add).toMatch(/Discard this half-filled server\? Nothing has been added yet\./)
  })

  it('dirty covers name, command, args, URL, workspaces, and mode', () => {
    const add = mkt.slice(mkt.indexOf('function AddMcpModal'), mkt.indexOf('// ── Skills tab'))
    const dirty = add.slice(add.indexOf('const isDirty'), add.indexOf('const requestClose'))
    expect(dirty).toMatch(/name\.trim\(\) !== ''/)
    expect(dirty).toMatch(/args\.trim\(\) !== ''/)
    expect(dirty).toMatch(/url\.trim\(\) !== ''/)
    expect(dirty).toMatch(/workspaces\.length > 0/)
    expect(dirty).toMatch(/mode !== 'stdio'/)
  })

  it('workspace toggles are real toggles (aria-pressed) and Name autofocuses', () => {
    const add = mkt.slice(mkt.indexOf('function AddMcpModal'), mkt.indexOf('// ── Skills tab'))
    expect(add).toMatch(/aria-pressed=\{workspaces\.includes\(w\.id\)\}/)
    expect(add).toMatch(/<input autoFocus value=\{name\}/)
  })

  it('SkillEditor is also the shared Modal (lg, Name autofocuses) with the Add-MCP dirty-check', () => {
    const ed = mkt.slice(mkt.indexOf('function SkillEditor'))
    expect(ed).toMatch(/<Modal\s+open\s+onClose=\{requestClose\}\s+title="Edit skill"/)
    expect(ed).toMatch(/size="lg"/)
    expect(ed).toMatch(/<input autoFocus value=\{name\}/)
  })

  it('SkillEditor asks before discarding unsaved edits (was a KNOWN GAP: silent discard)', () => {
    // Fixed with the Add-MCP pattern (isDirty → confirmDiscard): the old
    // guard asserted the gap; it now asserts the fix.
    const ed = mkt.slice(mkt.indexOf('function SkillEditor'))
    expect(ed).toMatch(/const isDirty =/)
    expect(ed).toMatch(/name !== skill\.name/)
    expect(ed).toMatch(/body !== skill\.body/)
    expect(ed).toMatch(/workspaces\.some\(\(w\) => !skill\.workspaces\.includes\(w\)\)/)
    expect(ed).toMatch(/const requestClose = \(\): void => \{/)
    expect(ed).toMatch(/if \(isDirty\) setConfirmDiscard\(true\)/)
    expect(ed).toMatch(/role="alertdialog" aria-label="Discard changes\?"/)
    expect(ed).toMatch(/Discard your unsaved changes to this skill\?/)
  })

  it('uninstall / delete use the shared Modal confirmation, not window.confirm()', () => {
    expect(mkt).not.toMatch(/window\.confirm\(/)
    expect(mkt).toMatch(/title=\{`Uninstall “\$\{item\.name\}”\?`\}/)
    expect(mkt).toMatch(/title=\{`Delete the skill “\$\{confirmDelete\.name\}”\?`\}/)
  })
})

describe('dialogs — NotificationBell menu', () => {
  const bell = src('../renderer/main/components/NotificationBell.tsx')

  it('is a menu, not a dialog, with the bell wired as its trigger', () => {
    expect(bell).toMatch(/role="menu" aria-label="Notifications"/)
    expect(bell).toMatch(/aria-haspopup="menu"/)
    expect(bell).toMatch(/aria-controls="cdx-notif-menu"/)
    expect(bell).toMatch(/aria-expanded=\{open\}/)
    expect(bell).toMatch(/aria-label="Notifications"/)
    expect(bell).not.toMatch(/role="dialog"/)
  })

  it('Escape closes and returns focus to the bell', () => {
    expect(bell).toMatch(/if \(e\.key === 'Escape'\) closeMenu\(true\)/)
    expect(bell).toMatch(/window\.setTimeout\(\(\) => btnRef\.current\?\.focus\(\), 0\)/)
  })

  it('Tab-out closes and returns focus to the bell once focus has left the menu', () => {
    expect(bell).toMatch(/else if \(e\.key === 'Tab'\) \{/)
    const tab = bell.slice(bell.indexOf("else if (e.key === 'Tab')"))
    expect(tab).toMatch(/menuRef\.current && !menuRef\.current\.contains\(active\)/)
    expect(tab).toMatch(/closeMenu\(true\)/)
  })

  it('an outside click closes WITHOUT yanking focus back to the bell', () => {
    const down = bell.slice(bell.indexOf('const onDown'), bell.indexOf('const onKey'))
    expect(down).toMatch(/setOpen\(false\)/)
    expect(down).not.toMatch(/closeMenu\(true\)/)
  })
})

// ── Responsive shell: JS-driven behaviour (CSS stacking is untestable here) ─

describe('responsive — sidebar drawer and Code restore (JS state)', () => {
  const sidebar = src('../renderer/main/components/Sidebar.tsx')
  const app = src('../renderer/main/App.tsx')

  it('below 1100px the sidebar is a rail and the chevron opens it as a drawer', () => {
    expect(sidebar).toMatch(/const NARROW_QUERY = '\(max-width: 1100px\)'/)
    expect(sidebar).toMatch(/const \[drawerOpen, setDrawerOpen\] = useState\(false\)/)
    expect(sidebar).toMatch(/const effectiveCollapsed = collapsed \|\| \(isNarrow && !drawerOpen\)/)
    expect(sidebar).toMatch(/cdx-sidebar--drawer/)
  })

  it('the drawer closes on Escape, on navigation, and when leaving narrow widths', () => {
    expect(sidebar).toMatch(/if \(e\.key === 'Escape'\) setDrawerOpen\(false\)/)
    expect(sidebar).toMatch(/if \(!isNarrow\) setDrawerOpen\(false\)/)
    expect(sidebar).toMatch(/const closeDrawer = \(\): void => setDrawerOpen\(false\)/)
  })

  it('opening the drawer moves focus into the sidebar', () => {
    expect(sidebar).toMatch(/if \(drawerOpen\) navRef\.current\?\.focus\(\)/)
  })

  it('the collapse chevron is labelled and exposes the drawer state', () => {
    expect(sidebar).toMatch(/'Open sidebar'/)
    expect(sidebar).toMatch(/'Close sidebar'/)
    expect(sidebar).toMatch(/aria-expanded=\{isNarrow \? drawerOpen : !collapsed\}/)
  })

  it('App auto-collapses the sidebar on entering Code', () => {
    expect(app).toMatch(/view === 'code' && prev !== 'code'/)
    expect(app).toMatch(/if \(!collapsed\) setCollapsed\(true\)/)
  })

  it('App restores the pre-Code state on exit (moved here from Sidebar.tsx)', () => {
    // Was a KNOWN SPLIT (batch 3 caveat): the restore lived in Sidebar.tsx
    // via codeAutoCollapsedRef while the collapse lived in App.tsx, and child
    // effects run before parent effects, so the halves were order-dependent.
    // Both halves now live in App.tsx, the single owner of `collapsed`.
    expect(app).toMatch(/codeAutoCollapsedRef\.current = !collapsed/)
    expect(app).toMatch(/if \(codeAutoCollapsedRef\.current && collapsed\) setCollapsed\(false\)/)
    expect(app).toMatch(/else if \(view !== 'code' && prev === 'code'\)/)
    expect(sidebar).not.toMatch(/codeAutoCollapsedRef/)
    // Sidebar still OWNS the chevron toggle (handleToggleCollapse → the prop);
    // only the Code enter/exit remember-and-restore moved to App.
  })
})

// ── Accessibility basics for the new controls ───────────────────────────────

describe('accessibility — new controls are named', () => {
  it('Theme select is labelled twice over (Field label + aria-label) with all three options', () => {
    const settings = src('../renderer/main/views/Settings.tsx')
    const theme = settings.slice(settings.indexOf('{tab === \'appearance\''))
    expect(theme).toMatch(/<Field label="Theme" hint="Dark is the default\. System follows/)
    expect(theme).toMatch(/aria-label="Theme"/)
    expect(theme).toMatch(/<option value="dark">Dark<\/option>/)
    expect(theme).toMatch(/<option value="light">Light<\/option>/)
    expect(theme).toMatch(/<option value="system">System<\/option>/)
    expect(theme).toMatch(/value=\{settings\.appearance\.theme\}/)
  })

  it('dialog close buttons all carry accessible names', () => {
    expect(src('../renderer/main/components/Modal.tsx')).toMatch(/aria-label="Close"/)
    expect(src('../renderer/main/components/ImageViewer.tsx')).toMatch(/aria-label="Close preview"/)
    expect(src('../renderer/main/components/ImageMarkerModal.tsx')).toMatch(/aria-label="Cancel"/)
    expect(src('../renderer/main/components/ImageMarkerModal.tsx')).toMatch(/aria-label="Save annotations"/)
  })

  it('sidebar session delete buttons name the session they delete', () => {
    // The label names the DISPLAY title (rename override / 'Untitled session'
    // fallback via displayTitle), not the raw stored title — it must match
    // the title the row actually shows.
    expect(src('../renderer/main/components/Sidebar.tsx')).toMatch(
      /aria-label=\{`Delete session: \$\{title\}`\}/
    )
  })
})
