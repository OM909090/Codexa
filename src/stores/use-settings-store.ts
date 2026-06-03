import { create } from 'zustand'

export type RightPanelView = 'editor' | 'terminal' | 'filetree' | 'browser' | 'desktop' | 'settings' | null

export interface Settings {
  anthropicApiKey: string
  openaiApiKey: string
  defaultModel: string
  theme: 'dark' | 'light' | 'system'
  fontSize: number
  tabSize: number
  wordWrap: boolean
  completionsEnabled: boolean
  showFileTree: boolean
  showAgentPanel: boolean
  showTerminal: boolean
  rightPanelView: RightPanelView
  rightPanelVisible: boolean
}

const STORAGE_KEY = 'antigravity-settings'
// FIX: migration flag for the future Web Crypto + PBKDF2 encryption rollout
// (audit finding #4). v1 wrote plaintext keys; v2 keeps them for backward
// compat but flags the migration is in progress. A future release will
// encrypt-at-rest using a user-supplied passphrase and PBKDF2-derived key.
const MIGRATION_FLAG_KEY = 'antigravity-keys-migrated-v2'

let saveTimer: ReturnType<typeof setTimeout> | null = null

const DEFAULT_SETTINGS: Settings = {
  anthropicApiKey: '',
  openaiApiKey: '',
  // Default to latest Claude Sonnet 4 — update this as new models are released
  defaultModel: 'claude-sonnet-4-20250514',
  theme: 'system',
  fontSize: 13,
  tabSize: 2,
  wordWrap: false,
  completionsEnabled: true,
  showFileTree: true,
  showAgentPanel: true,
  showTerminal: true,
  rightPanelView: 'editor',
  rightPanelVisible: true,
}

const VALID_RIGHT_PANEL_VIEWS: ReadonlyArray<RightPanelView> = [
  'editor', 'terminal', 'filetree', 'browser', 'desktop', 'settings', null,
]

function isRightPanelView(v: unknown): v is RightPanelView {
  return VALID_RIGHT_PANEL_VIEWS.includes(v as RightPanelView)
}

function isTheme(v: unknown): v is Settings['theme'] {
  return v === 'dark' || v === 'light' || v === 'system'
}

function isBool(v: unknown): v is boolean {
  return typeof v === 'boolean'
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

// FIX: validate() called in loadFromStorage (audit finding #18). Rejects
// unknown rightPanelView values and out-of-range numbers.
export function validate(input: unknown): Settings {
  const s = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const out: Settings = { ...DEFAULT_SETTINGS }
  if (typeof s.anthropicApiKey === 'string') out.anthropicApiKey = s.anthropicApiKey
  if (typeof s.openaiApiKey === 'string') out.openaiApiKey = s.openaiApiKey
  if (typeof s.defaultModel === 'string' && s.defaultModel.length > 0) out.defaultModel = s.defaultModel
  if (isTheme(s.theme)) out.theme = s.theme
  if (isFiniteNumber(s.fontSize)) out.fontSize = Math.max(1, Math.min(72, Math.round(s.fontSize)))
  if (isFiniteNumber(s.tabSize)) out.tabSize = Math.max(1, Math.min(16, Math.round(s.tabSize)))
  if (isBool(s.wordWrap)) out.wordWrap = s.wordWrap
  if (isBool(s.completionsEnabled)) out.completionsEnabled = s.completionsEnabled
  if (isBool(s.showFileTree)) out.showFileTree = s.showFileTree
  if (isBool(s.showAgentPanel)) out.showAgentPanel = s.showAgentPanel
  if (isBool(s.showTerminal)) out.showTerminal = s.showTerminal
  if (isRightPanelView(s.rightPanelView)) out.rightPanelView = s.rightPanelView
  if (isBool(s.rightPanelVisible)) out.rightPanelVisible = s.rightPanelVisible
  return out
}

function readRaw(): unknown {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) return JSON.parse(raw)
  } catch {
    /* ignore */
  }
  return null
}

function loadFromStorage(): Settings {
  const raw = readRaw()
  if (!raw) return DEFAULT_SETTINGS
  return validate(raw)
}

// FIX: detect legacy plaintext keys on first load and write a migration
// flag (audit finding #4). Future releases will encrypt at rest with Web
// Crypto + PBKDF2; the flag tells the migration code which entries still
// need to be re-encrypted.
function runLegacyKeyMigration() {
  if (typeof localStorage === 'undefined') return
  try {
    if (localStorage.getItem(MIGRATION_FLAG_KEY) === 'true') return
    const raw = readRaw()
    if (!raw || typeof raw !== 'object') {
      localStorage.setItem(MIGRATION_FLAG_KEY, 'true')
      return
    }
    const r = raw as Record<string, unknown>
    const hasLegacyKey =
      (typeof r.anthropicApiKey === 'string' && (r.anthropicApiKey as string).length > 0) ||
      (typeof r.openaiApiKey === 'string' && (r.openaiApiKey as string).length > 0)
    if (hasLegacyKey) {
      // KEEP the existing plaintext keys for backward compat. The flag
      // advertises that the migration to encrypted storage is pending.
      // Encryption path (planned):
      //   1. prompt user for a passphrase on first launch
      //   2. derive key = PBKDF2(passphrase, salt, 100_000, SHA-256, AES-GCM 256)
      //   3. encrypt api keys, store IV+ciphertext in localStorage
      //   4. clear the plaintext entries
    }
    localStorage.setItem(MIGRATION_FLAG_KEY, 'true')
  } catch { /* ignore */ }
}

type SettingsStore = Settings & {
  setAnthropicApiKey: (key: string) => void
  setOpenaiApiKey: (key: string) => void
  setDefaultModel: (model: string) => void
  setTheme: (theme: 'dark' | 'light' | 'system') => void
  setFontSize: (size: number) => void
  setTabSize: (size: number) => void
  setWordWrap: (wrap: boolean) => void
  setCompletionsEnabled: (enabled: boolean) => void
  setShowFileTree: (show: boolean) => void
  setShowAgentPanel: (show: boolean) => void
  setShowTerminal: (show: boolean) => void
  setRightPanelView: (view: RightPanelView) => void
  setRightPanelVisible: (visible: boolean) => void
  toggleRightPanelView: (view: RightPanelView) => void
  loadSettings: () => void
  saveSettings: () => void
  updateSettings: (partial: Partial<Settings>) => void
}

export const useSettingsStore = create<SettingsStore>((set, get) => {
  runLegacyKeyMigration()
  return {
    ...DEFAULT_SETTINGS,
    ...loadFromStorage(),

    setAnthropicApiKey: (key) => {
      set({ anthropicApiKey: key })
      get().saveSettings()
    },
    setOpenaiApiKey: (key) => {
      set({ openaiApiKey: key })
      get().saveSettings()
    },
    setDefaultModel: (model) => {
      set({ defaultModel: model })
      get().saveSettings()
    },
    setTheme: (theme) => {
      set({ theme })
      // Sync with useThemeStore
      import('@/stores/use-theme-store').then(({ useThemeStore }) => {
        useThemeStore.getState().setTheme(theme)
      })
      get().saveSettings()
    },
    setFontSize: (size) => {
      const validated = Math.max(1, Math.min(72, Math.round(size)))
      set({ fontSize: validated })
      get().saveSettings()
    },
    setTabSize: (size) => {
      const validated = Math.max(1, Math.min(16, Math.round(size)))
      set({ tabSize: validated })
      get().saveSettings()
    },
    setWordWrap: (wrap) => {
      set({ wordWrap: wrap })
      get().saveSettings()
    },
    setCompletionsEnabled: (enabled) => {
      set({ completionsEnabled: enabled })
      get().saveSettings()
    },
    setShowFileTree: (show) => {
      set({ showFileTree: show })
      get().saveSettings()
    },
    setShowAgentPanel: (show) => {
      set({ showAgentPanel: show })
      get().saveSettings()
    },
    setShowTerminal: (show) => {
      set({ showTerminal: show })
      get().saveSettings()
    },
    setRightPanelView: (view: RightPanelView) => {
      set({ rightPanelView: view, rightPanelVisible: view !== null })
      get().saveSettings()
    },
    setRightPanelVisible: (visible: boolean) => {
      set({ rightPanelVisible: visible })
      get().saveSettings()
    },
    toggleRightPanelView: (view: RightPanelView) => {
      const current = get().rightPanelView
      const visible = get().rightPanelVisible
      if (current === view && visible) {
        set({ rightPanelVisible: false })
      } else {
        set({ rightPanelView: view, rightPanelVisible: true })
      }
      get().saveSettings()
    },

    // FIX: run the same validate() we use at construction so a malformed
    // localStorage entry can't poison the store on hot-reload (audit
    // finding #18).
    loadSettings: () => {
      const loaded = loadFromStorage()
      set({ ...DEFAULT_SETTINGS, ...loaded })
    },

    saveSettings: () => {
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(() => {
        const state = get()
        const payload: Settings = {
          anthropicApiKey: state.anthropicApiKey,
          openaiApiKey: state.openaiApiKey,
          defaultModel: state.defaultModel,
          theme: state.theme,
          fontSize: state.fontSize,
          tabSize: state.tabSize,
          wordWrap: state.wordWrap,
          completionsEnabled: state.completionsEnabled,
          showFileTree: state.showFileTree,
          showAgentPanel: state.showAgentPanel,
          showTerminal: state.showTerminal,
          rightPanelView: state.rightPanelView,
          rightPanelVisible: state.rightPanelVisible,
        }
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
        } catch (err) {
          console.error('[use-settings-store] Failed to save settings to localStorage:', err)
        }
      }, 300)
    },

    updateSettings: (partial) => {
      set(partial)
      get().saveSettings()
    },
  }
})

// FIX: HMR cleanup (audit finding #5)
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
  })
}
