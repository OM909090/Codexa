/**
 * Per-app adapters — the "get smarter per app" layer of the desktop-control
 * stack. Each adapter is a small DECLARATIVE profile for one application:
 *   • `shortcuts` — intent → keyboard combo (xdotool syntax). Keyboard is
 *     pixel-perfect by definition, so the agent should prefer a known shortcut
 *     over hunting for a control and clicking it.
 *   • `controls`  — friendly name → the element LABEL to find in a
 *     desktop_snapshot (then click via desktop_click_ref) when there is no
 *     shortcut.
 *   • `quirks`    — freeform notes the agent should know (e.g. "the export
 *     dialog takes a few seconds to appear").
 *   • `settleMs`  — a sensible default settle delay for this app.
 *
 * Adapters are matched to the FOCUSED window by title substring (most specific
 * wins). This module is PURE and dependency-free so it is trivially unit-tested;
 * it degrades gracefully — an app with no adapter simply falls back to the
 * universal shortcuts the tool surfaces instead.
 *
 * The seed set targets the Linux/X11 desktop this build drives (combos use the
 * same xdotool syntax as desktop_key: `ctrl+s`, `ctrl+shift+p`, `alt+Tab`). A
 * macOS variant set (Cmd-based) and USER/AGENT-authored adapters (learned over
 * time, injected via the tool's `appAdapters` seam) are natural follow-ups.
 */

export interface AppAdapter {
  /** Stable id (for logs / future persistence). */
  id: string
  /** Human-readable app name shown in the guide. */
  name: string
  /** Window-title substrings that identify this app (case-insensitive). The
   *  LONGEST substring that matches a title wins, so a specific app beats a
   *  generic family entry. */
  match: string[]
  /** Intent → keyboard combo (xdotool syntax). Prefer these — pixel-perfect. */
  shortcuts?: Record<string, string>
  /** Friendly name → the element LABEL to find via desktop_snapshot. */
  controls?: Record<string, string>
  /** Freeform gotchas worth knowing before acting. */
  quirks?: string[]
  /** Default settle delay (ms) after an action in this app. */
  settleMs?: number
}

/**
 * Built-in seed adapters (Linux/X11). Ordered generic → specific is NOT relied
 * upon: {@link matchAdapter} picks the most specific by matched-substring
 * length, so ordering only breaks exact-length ties.
 */
export const BUILTIN_APP_ADAPTERS: AppAdapter[] = [
  {
    id: 'firefox',
    name: 'Firefox',
    match: ['mozilla firefox', 'firefox'],
    shortcuts: {
      'address bar': 'ctrl+l',
      'new tab': 'ctrl+t',
      'close tab': 'ctrl+w',
      'reopen closed tab': 'ctrl+shift+t',
      reload: 'ctrl+r',
      find: 'ctrl+f',
      'new window': 'ctrl+n',
      'private window': 'ctrl+shift+p'
    },
    quirks: ['A "private window" chord (ctrl+shift+p) differs from a browser DevTools shortcut — do not confuse the two.'],
    settleMs: 500
  },
  {
    id: 'chrome',
    name: 'Google Chrome / Chromium',
    match: ['google chrome', 'chromium', 'chrome'],
    shortcuts: {
      'address bar': 'ctrl+l',
      'new tab': 'ctrl+t',
      'close tab': 'ctrl+w',
      'reopen closed tab': 'ctrl+shift+t',
      reload: 'ctrl+r',
      find: 'ctrl+f',
      'dev tools': 'ctrl+shift+i'
    },
    settleMs: 500
  },
  {
    id: 'vscode',
    name: 'Visual Studio Code',
    match: ['visual studio code', 'vscodium', 'vscode', ' - code'],
    shortcuts: {
      'command palette': 'ctrl+shift+p',
      'quick open': 'ctrl+p',
      save: 'ctrl+s',
      'save all': 'ctrl+k s',
      'toggle terminal': 'ctrl+grave',
      'toggle sidebar': 'ctrl+b',
      'toggle comment': 'ctrl+slash',
      find: 'ctrl+f',
      'find in files': 'ctrl+shift+f',
      'go to line': 'ctrl+g'
    },
    controls: { 'run and debug': 'Run and Debug', 'source control': 'Source Control', explorer: 'Explorer' },
    quirks: ['Almost everything is reachable from the Command Palette (ctrl+shift+p) — prefer it over clicking menus.'],
    settleMs: 300
  },
  {
    id: 'terminal',
    name: 'Terminal',
    match: ['gnome-terminal', 'konsole', 'xterm', 'terminal'],
    shortcuts: {
      copy: 'ctrl+shift+c',
      paste: 'ctrl+shift+v',
      'new tab': 'ctrl+shift+t',
      'close tab': 'ctrl+shift+w',
      'clear screen': 'ctrl+l',
      interrupt: 'ctrl+c'
    },
    quirks: [
      'Copy/paste are ctrl+SHIFT+c / ctrl+SHIFT+v here — a bare ctrl+c sends SIGINT to the running program.',
      'To run a command, desktop_type the command then desktop_key("Return").'
    ],
    settleMs: 200
  },
  {
    id: 'files',
    name: 'Files (Nautilus)',
    match: ['nautilus', 'file manager', 'files'],
    shortcuts: {
      'type a path': 'ctrl+l',
      'toggle hidden files': 'ctrl+h',
      rename: 'F2',
      'new folder': 'ctrl+shift+n',
      'select all': 'ctrl+a',
      'go up': 'alt+Up'
    },
    quirks: ['Prefer ctrl+l to TYPE a path directly instead of clicking through folders.'],
    settleMs: 300
  },
  {
    id: 'text-editor',
    name: 'Text Editor (gedit)',
    match: ['gedit', 'text editor'],
    shortcuts: { save: 'ctrl+s', 'save as': 'ctrl+shift+s', find: 'ctrl+f', replace: 'ctrl+h', 'go to line': 'ctrl+i' },
    settleMs: 200
  }
]

/**
 * Find the adapter whose title substring best matches `windowTitle`. "Best" =
 * the LONGEST matching substring, so "Visual Studio Code" beats a generic
 * "code" and a specific app beats its family. Case-insensitive. Returns null
 * when nothing matches (the caller then falls back to universal shortcuts).
 */
export function matchAdapter(windowTitle: string, adapters: AppAdapter[] = BUILTIN_APP_ADAPTERS): AppAdapter | null {
  const title = (windowTitle || '').toLowerCase()
  if (!title) return null
  let best: AppAdapter | null = null
  let bestLen = 0
  for (const a of adapters) {
    for (const m of a.match) {
      const needle = m.toLowerCase()
      if (needle && title.includes(needle) && needle.length > bestLen) {
        best = a
        bestLen = needle.length
      }
    }
  }
  return best
}

/** Result of resolving one intent against an adapter. */
export type IntentHit = { kind: 'shortcut'; value: string } | { kind: 'control'; value: string }

/**
 * Resolve a single free-text intent (e.g. "save", "command palette", "path")
 * to a concrete shortcut combo or control label. Shortcuts win over controls
 * (keyboard is pixel-perfect); within each, an exact key match wins over a
 * contains match. Returns null when nothing plausibly matches. Pure.
 */
export function resolveIntent(adapter: AppAdapter, intent: string): IntentHit | null {
  const q = (intent || '').toLowerCase().trim()
  if (!q) return null
  const find = (rec: Record<string, string> | undefined): string | null => {
    if (!rec) return null
    const entries = Object.entries(rec)
    for (const [k, v] of entries) if (k.toLowerCase() === q) return v // exact
    for (const [k, v] of entries) {
      const lk = k.toLowerCase()
      if (lk.includes(q) || (q.length >= 3 && q.includes(lk))) return v // contains (either way)
    }
    return null
  }
  const s = find(adapter.shortcuts)
  if (s) return { kind: 'shortcut', value: s }
  const c = find(adapter.controls)
  if (c) return { kind: 'control', value: c }
  return null
}

/** Render an adapter as a compact, action-oriented guide for the model. */
export function formatAdapterGuide(a: AppAdapter): string {
  const lines: string[] = [`App: ${a.name}`]
  const shortcuts = Object.entries(a.shortcuts ?? {})
  if (shortcuts.length > 0) {
    lines.push('Shortcuts (prefer these — pixel-perfect, no vision needed):')
    for (const [intent, combo] of shortcuts) lines.push(`  \u2022 ${intent} \u2192 desktop_key("${combo}")`)
  }
  const controls = Object.entries(a.controls ?? {})
  if (controls.length > 0) {
    lines.push('Known controls (find in desktop_snapshot, then desktop_click_ref):')
    for (const [name, label] of controls) lines.push(`  \u2022 ${name} \u2192 "${label}"`)
  }
  if (a.quirks && a.quirks.length > 0) {
    lines.push('Quirks:')
    for (const q of a.quirks) lines.push(`  \u2022 ${q}`)
  }
  if (a.settleMs && a.settleMs > 0) {
    lines.push(`After acting, allow ~${a.settleMs}ms to settle — prefer desktop_wait_for over a blind wait.`)
  }
  return lines.join('\n')
}
