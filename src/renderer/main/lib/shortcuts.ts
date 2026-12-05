/**
 * Single source of truth for global keyboard shortcuts.
 *
 * Both the Help view and the global keydown handler in App.tsx read from
 * SHORTCUTS, so the list the user sees is the list that actually works.
 * One shortcut is remappable: the command palette, via
 * `settings.shortcuts.palette` (see {@link effectiveShortcut}). The others
 * are fixed until each is migrated to the schema one at a time — the schema
 * holds no field for them yet, so nothing promises a remap the handler does
 * not honour.
 *
 * Modifier display is platform-correct: Cmd (⌘) on macOS, Ctrl on
 * Linux/Windows. Never render a ⌘ label on Linux/Windows.
 */

export type ShortcutId =
  | 'palette'
  | 'new-task'
  | 'settings'
  | 'dashboard'
  | 'code'
  | 'browser'
  | 'telegram'
  | 'whatsapp'
  | 'knowledge'
  | 'close'

export interface ShortcutDef {
  id: ShortcutId
  /** Short name shown in Help and tooltips. */
  label: string
  /** Plain-language description of what it does. */
  description: string
  /** The non-modifier key, as KeyboardEvent.key (lowercase). */
  key: string
  /** True when the shortcut requires Cmd (macOS) / Ctrl (other platforms). */
  mod: boolean
  category: 'navigation' | 'actions' | 'dialogs'
}

export const SHORTCUTS: readonly ShortcutDef[] = [
  { id: 'palette', label: 'Command palette', description: 'Open or close the command palette', key: 'k', mod: true, category: 'actions' },
  { id: 'new-task', label: 'New task', description: 'Start a new task in the Assistant', key: 'n', mod: true, category: 'actions' },
  { id: 'settings', label: 'Settings', description: 'Open Settings', key: ',', mod: true, category: 'navigation' },
  { id: 'dashboard', label: 'Assistant', description: 'Go to the Assistant (Dashboard)', key: '1', mod: true, category: 'navigation' },
  { id: 'code', label: 'Code', description: 'Go to the Code workspace', key: '2', mod: true, category: 'navigation' },
  { id: 'browser', label: 'Browser', description: 'Go to the standalone Browser view', key: '3', mod: true, category: 'navigation' },
  { id: 'telegram', label: 'Telegram', description: 'Go to Telegram', key: '4', mod: true, category: 'navigation' },
  { id: 'whatsapp', label: 'WhatsApp', description: 'Go to WhatsApp', key: '5', mod: true, category: 'navigation' },
  { id: 'knowledge', label: 'Knowledge', description: 'Go to Knowledge', key: '6', mod: true, category: 'navigation' },
  { id: 'close', label: 'Close', description: 'Close the open dialog, palette, or drawer', key: 'Escape', mod: false, category: 'dialogs' }
]

export const SHORTCUT_BY_ID: Record<ShortcutId, ShortcutDef> = Object.fromEntries(
  SHORTCUTS.map((s) => [s.id, s])
) as Record<ShortcutId, ShortcutDef>

/**
 * A user-remapped binding for one shortcut, mirroring
 * `settings.shortcuts.<id>`: the non-modifier key (KeyboardEvent.key,
 * lowercase) and whether Cmd (macOS) / Ctrl (Linux/Windows) is required.
 * An empty `key` disables the shortcut.
 */
export interface ShortcutBinding {
  key: string
  mod: boolean
}

/**
 * The effective definition for a shortcut: the stored remap when one exists,
 * else the built-in default. Only `palette` is remappable today (see
 * settings.shortcuts) — every other id returns its SHORTCUTS entry
 * unchanged. The key is lowercased here so a hand-edited settings.json
 * ('K') still matches the lowercased keydown event.
 */
export function effectiveShortcut(
  id: ShortcutId,
  bindings?: { palette?: ShortcutBinding } | null
): ShortcutDef {
  const base = SHORTCUT_BY_ID[id]
  if (id === 'palette' && bindings?.palette) {
    return { ...base, key: bindings.palette.key.toLowerCase(), mod: bindings.palette.mod }
  }
  return base
}

/** True on macOS (where the modifier is Cmd); false on Linux/Windows (Ctrl). */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const platform = navigator.platform ?? ''
  const userAgent = navigator.userAgent ?? ''
  return /Macintosh|Mac OS|iPhone|iPad/.test(platform) || /Mac/.test(userAgent)
}

/** The modifier label for this platform: '⌘' on macOS, 'Ctrl' elsewhere. */
export function modLabel(): string {
  return isMacPlatform() ? '⌘' : 'Ctrl'
}

/**
 * Display label for a shortcut, e.g. '⌘K' on macOS and 'Ctrl+K' on
 * Linux/Windows; 'Escape' for the close shortcut. An empty key (a disabled
 * remap) displays as 'Disabled' rather than a dangling 'Ctrl+'.
 */
export function formatShortcut(def: ShortcutDef): string {
  if (!def.key) return 'Disabled'
  if (!def.mod) return def.key
  const key = def.key.length === 1 ? def.key.toUpperCase() : def.key
  return isMacPlatform() ? `${modLabel()}${key}` : `${modLabel()}+${key}`
}

export function formatShortcutById(id: ShortcutId, bindings?: { palette?: ShortcutBinding } | null): string {
  return formatShortcut(effectiveShortcut(id, bindings))
}

/**
 * True when keyboard focus is inside an editable element — an input,
 * textarea, select, or contentEditable region. Global shortcuts (except the
 * palette toggle) must not fire while the user is typing there.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return target.closest('[contenteditable="true"]') !== null
}

/** Find the shortcut definition matching a keydown event, if any. */
export function matchShortcut(e: KeyboardEvent): ShortcutDef | undefined {
  const mod = e.metaKey || e.ctrlKey
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
  return SHORTCUTS.find((s) => s.mod === mod && s.key.toLowerCase() === key)
}
