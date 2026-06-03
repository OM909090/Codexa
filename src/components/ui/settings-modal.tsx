import { useState, useEffect, useRef, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  X, KeyRound, Type, Palette, Zap, Keyboard, ChevronDown,
  Eye, EyeOff, Check, AlertCircle, Loader2
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useSettingsStore } from '@/stores/use-settings-store'
import { useThemeStore } from '@/stores/use-theme-store'
import { Button } from '@/components/ui/button'
import { setApiKeyForProvider, saveAgentConfig } from '@/lib/agent-config'

interface SettingsModalProps {
  open: boolean
  onClose: () => void
}

const isMac = typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac')
const mod = isMac ? 'Cmd' : 'Ctrl'

const SHORTCUTS = [
  { keys: [mod, 'P'], action: 'Quick file search' },
  { keys: [mod, 'S'], action: 'Save file' },
  { keys: [mod, 'W'], action: 'Close tab' },
  { keys: [mod, 'O'], action: 'Open folder' },
  { keys: [mod, 'B'], action: 'Toggle file tree' },
  { keys: [mod, 'J'], action: 'Toggle agent panel' },
  { keys: [mod, '`'], action: 'Toggle terminal' },
  { keys: [mod, ','], action: 'Open settings' },
]

const MODEL_OPTIONS = [
  'claude-sonnet-4-20250514',
  'claude-opus-4-20250514',
  'claude-haiku-4-20250514',
  'gpt-4o',
  'gpt-4o-mini',
  'o3-mini',
]

export function SettingsModal({ open, onClose }: SettingsModalProps) {
  const [activeSection, setActiveSection] = useState('providers')
  const [showAnthropicKey, setShowAnthropicKey] = useState(false)
  const [showOpenaiKey, setShowOpenaiKey] = useState(false)
  const [testStatus, setTestStatus] = useState<Record<string, 'idle' | 'loading' | 'success' | 'error'>>({
    anthropic: 'idle',
    openai: 'idle',
  })
  const overlayRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)

  // FIX: settings-modal-selective-subscribe: read each field via a stable
  // selector so the modal only re-renders when one of the inputs it cares
  // about actually changes (not on every settings mutation). The previous
  // `useSettingsStore()` subscription caused the modal to re-render on
  // unrelated settings writes.
  const anthropicApiKey = useSettingsStore((s) => s.anthropicApiKey)
  const openaiApiKey = useSettingsStore((s) => s.openaiApiKey)
  const defaultModel = useSettingsStore((s) => s.defaultModel)
  const settingsFontSize = useSettingsStore((s) => s.fontSize)
  const settingsTabSize = useSettingsStore((s) => s.tabSize)
  const settingsWordWrap = useSettingsStore((s) => s.wordWrap)
  const settingsCompletionsEnabled = useSettingsStore((s) => s.completionsEnabled)
  const settingsTheme = useSettingsStore((s) => s.theme)
  const settings = {
    anthropicApiKey,
    openaiApiKey,
    defaultModel,
    fontSize: settingsFontSize,
    tabSize: settingsTabSize,
    wordWrap: settingsWordWrap,
    theme: settingsTheme,
    completionsEnabled: settingsCompletionsEnabled,
  }
  // FIX: settings-modal-theme-selective: subscribe only to the theme field
  // rather than the entire theme store, so the modal doesn't re-render on
  // unrelated theme-store changes (there aren't any today, but this keeps
  // the perf boundary tight).
  const themeSetTheme = useThemeStore((s) => s.setTheme)
  const themeStore = { setTheme: themeSetTheme }

  const [local, setLocal] = useState({
    anthropicApiKey: settings.anthropicApiKey,
    openaiApiKey: settings.openaiApiKey,
    defaultModel: settings.defaultModel,
    fontSize: settings.fontSize,
    tabSize: settings.tabSize,
    wordWrap: settings.wordWrap,
    theme: settings.theme,
    completionsEnabled: settings.completionsEnabled,
  })

  useEffect(() => {
    if (open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLocal({
        anthropicApiKey: settings.anthropicApiKey,
        openaiApiKey: settings.openaiApiKey,
        defaultModel: settings.defaultModel,
        fontSize: settings.fontSize,
        tabSize: settings.tabSize,
        wordWrap: settings.wordWrap,
        theme: useThemeStore.getState().theme,
        completionsEnabled: settings.completionsEnabled,
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key === 'Escape') onClose()
    // Basic focus trap
    if (e.key === 'Tab' && dialogRef.current) {
      const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      )
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (e.shiftKey) {
        if (document.activeElement === first) { e.preventDefault(); last.focus() }
      } else {
        if (document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
  }, [onClose])

  useEffect(() => {
    if (open) {
      window.addEventListener('keydown', handleKeyDown)
      // Focus the dialog on open
      requestAnimationFrame(() => {
        dialogRef.current?.focus()
      })
      return () => window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, handleKeyDown])

  const handleOverlayClick = (e: React.MouseEvent) => {
    if (e.target === overlayRef.current) onClose()
  }

  const handleSave = () => {
    const store = useSettingsStore.getState()
    store.setAnthropicApiKey(local.anthropicApiKey)
    store.setOpenaiApiKey(local.openaiApiKey)
    store.setDefaultModel(local.defaultModel)
    store.setFontSize(local.fontSize)
    store.setTabSize(local.tabSize)
    store.setWordWrap(local.wordWrap)
    store.setTheme(local.theme)
    store.setCompletionsEnabled(local.completionsEnabled)
    themeStore.setTheme(local.theme)

    // Sync API keys and model to agent-config so the agent engine can use them
    if (local.anthropicApiKey) setApiKeyForProvider('claude', local.anthropicApiKey)
    if (local.openaiApiKey) setApiKeyForProvider('openai', local.openaiApiKey)
    saveAgentConfig({ model: local.defaultModel })

    onClose()
  }

  const handleThemeChange = (theme: 'dark' | 'light' | 'system') => {
    setLocal((prev) => ({ ...prev, theme }))
  }

  const testApiKey = async (provider: 'anthropic' | 'openai') => {
    setTestStatus((s) => ({ ...s, [provider]: 'loading' }))
    const key = provider === 'anthropic' ? local.anthropicApiKey : local.openaiApiKey
    if (!key) {
      setTestStatus((s) => ({ ...s, [provider]: 'error' }))
      setTimeout(() => setTestStatus((s) => ({ ...s, [provider]: 'idle' })), 2000)
      return
    }

    // FIX: settings-test-timeout: cap the network probe at 10s and let the
    // user click Test again immediately. Without this, a hanging fetch could
    // leave the button stuck in 'loading' forever.
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 10_000)
    try {
      if (provider === 'anthropic') {
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: local.defaultModel.startsWith('claude') ? local.defaultModel : 'claude-sonnet-4-20250514',
            max_tokens: 1,
            messages: [{ role: 'user', content: 'Hi' }],
          }),
          signal: controller.signal,
        })
        setTestStatus((s) => ({ ...s, [provider]: res.status === 200 ? 'success' : 'error' }))
      } else {
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: local.defaultModel.startsWith('gpt') || local.defaultModel.startsWith('o3') ? local.defaultModel : 'gpt-4o-mini',
            max_tokens: 1,
            messages: [{ role: 'user', content: 'Hi' }],
          }),
          signal: controller.signal,
        })
        setTestStatus((s) => ({ ...s, [provider]: res.status === 200 ? 'success' : 'error' }))
      }
    } catch {
      setTestStatus((s) => ({ ...s, [provider]: 'error' }))
    } finally {
      clearTimeout(timeoutId)
    }

    setTimeout(() => setTestStatus((s) => ({ ...s, [provider]: 'idle' })), 3000)
  }

  const sections = [
    { id: 'providers', label: 'AI Providers', icon: KeyRound },
    { id: 'model', label: 'Model', icon: Zap },
    { id: 'editor', label: 'Editor', icon: Type },
    { id: 'appearance', label: 'Appearance', icon: Palette },
    { id: 'shortcuts', label: 'Shortcuts', icon: Keyboard },
  ]

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={overlayRef}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={handleOverlayClick}
        >
          <motion.div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Settings"
            tabIndex={-1}
            className="w-[680px] max-w-[95vw] max-h-[85vh] bg-[#161b22] border border-border rounded-xl shadow-2xl overflow-hidden flex flex-col outline-none"
            initial={{ scale: 0.96, opacity: 0, y: 10 }}
            animate={{ scale: 1, opacity: 1, y: 0 }}
            exit={{ scale: 0.96, opacity: 0, y: 10 }}
            transition={{ type: 'spring', bounce: 0.1, duration: 0.4 }}
          >
            {/* Header */}
            <div className="flex items-center justify-between px-5 py-3 border-b border-border bg-[#0d1117]">
              <h2 className="text-sm font-semibold text-foreground">Settings</h2>
              <Button variant="ghost" size="icon" className="h-7 w-7 hover:bg-[#30363d]" onClick={onClose} aria-label="Close settings">
                <X className="size-4" />
              </Button>
            </div>

            {/* Body */}
            <div className="flex flex-1 min-h-0">
              {/* Sidebar */}
              <div className="w-44 border-r border-border bg-[#0d1117] flex flex-col py-2">
                {sections.map((section) => (
                  <button
                    key={section.id}
                    onClick={() => setActiveSection(section.id)}
                    className={cn(
                      'flex items-center gap-2.5 px-4 py-2 text-[12px] font-medium transition-colors cursor-pointer text-left',
                      activeSection === section.id
                        ? 'text-[#58a6ff] bg-[#58a6ff]/10'
                        : 'text-muted-foreground hover:text-foreground hover:bg-accent/40'
                    )}
                  >
                    <section.icon className="size-3.5" />
                    {section.label}
                  </button>
                ))}
              </div>

              {/* Content */}
              <div className="flex-1 overflow-y-auto p-5 space-y-6">
                {activeSection === 'providers' && (
                  <div className="space-y-5">
                    <div>
                      <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">AI Providers</h3>
                      <div className="space-y-4">
                        {/* Anthropic */}
                        <div className="space-y-1.5">
                          <label className="text-[12px] font-medium text-foreground">Anthropic API Key</label>
                          <div className="flex gap-2">
                            <div className="relative flex-1">
                              <input
                                type={showAnthropicKey ? 'text' : 'password'}
                                value={local.anthropicApiKey}
                                onChange={(e) => setLocal((prev) => ({ ...prev, anthropicApiKey: e.target.value }))}
                                placeholder="sk-ant-api03-..."
                                // FIX: settings-apikey-attrs: tell password managers
                                // and the browser not to autofill or persist these
                                // fields. `data-form-type="other"` keeps 1Password /
                                // LastPass from trying to save them.
                                autoComplete="off"
                                spellCheck={false}
                                data-form-type="other"
                                data-lpignore="true"
                                data-1p-ignore="true"
                                className="w-full h-8 bg-[#0d1117] border border-border rounded-md px-3 pr-8 text-[12px] text-foreground placeholder:text-muted-foreground/50 outline-none focus:border-[#58a6ff] transition-colors"
                              />
                              <button
                                type="button"
                                onClick={() => setShowAnthropicKey((v) => !v)}
                                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                                title={showAnthropicKey ? 'Hide key' : 'Show key'}
                              >
                                {showAnthropicKey ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                              </button>
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 text-[11px] px-3"
                              onClick={() => testApiKey('anthropic')}
                              disabled={testStatus.anthropic === 'loading'}
                            >
                              {testStatus.anthropic === 'loading' ? (
                                <Loader2 className="size-3 animate-spin" />
                              ) : testStatus.anthropic === 'success' ? (
                                <Check className="size-3 text-green-500" />
                              ) : testStatus.anthropic === 'error' ? (
                                <AlertCircle className="size-3 text-red-500" />
                              ) : (
                                'Test'
                              )}
                            </Button>
                          </div>
                          {testStatus.anthropic === 'error' && (
                            <p className="text-[11px] text-red-400">Invalid key or network error</p>
                          )}
                        </div>

                        {/* OpenAI */}
                        <div className="space-y-1.5">
                          <label className="text-[12px] font-medium text-foreground">OpenAI API Key</label>
                          <div className="flex gap-2">
                            <div className="relative flex-1">
                              <input
                                type={showOpenaiKey ? 'text' : 'password'}
                                value={local.openaiApiKey}
                                onChange={(e) => setLocal((prev) => ({ ...prev, openaiApiKey: e.target.value }))}
                                placeholder="sk-..."
                                // FIX: settings-apikey-attrs: see Anthropic above.
                                autoComplete="off"
                                spellCheck={false}
                                data-form-type="other"
                                data-lpignore="true"
                                data-1p-ignore="true"
                                className="w-full h-8 bg-[#0d1117] border border-border rounded-md px-3 pr-8 text-[12px] text-foreground placeholder:text-muted-foreground/50 outline-none focus:border-[#58a6ff] transition-colors"
                              />
                              <button
                                type="button"
                                onClick={() => setShowOpenaiKey((v) => !v)}
                                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                                title={showOpenaiKey ? 'Hide key' : 'Show key'}
                              >
                                {showOpenaiKey ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                              </button>
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 text-[11px] px-3"
                              onClick={() => testApiKey('openai')}
                              disabled={testStatus.openai === 'loading'}
                            >
                              {testStatus.openai === 'loading' ? (
                                <Loader2 className="size-3 animate-spin" />
                              ) : testStatus.openai === 'success' ? (
                                <Check className="size-3 text-green-500" />
                              ) : testStatus.openai === 'error' ? (
                                <AlertCircle className="size-3 text-red-500" />
                              ) : (
                                'Test'
                              )}
                            </Button>
                          </div>
                          {testStatus.openai === 'error' && (
                            <p className="text-[11px] text-red-400">Invalid key or network error</p>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {activeSection === 'model' && (
                  <div>
                    <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">Default Model</h3>
                    <div className="relative">
                      <select
                        value={local.defaultModel}
                        onChange={(e) => setLocal((prev) => ({ ...prev, defaultModel: e.target.value }))}
                        className="w-full h-8 bg-[#0d1117] border border-border rounded-md px-3 pr-8 text-[12px] text-foreground outline-none focus:border-[#58a6ff] transition-colors appearance-none cursor-pointer"
                      >
                        {MODEL_OPTIONS.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="absolute right-2.5 top-1/2 -translate-y-1/2 size-3 text-muted-foreground pointer-events-none" />
                    </div>
                    <p className="text-[11px] text-muted-foreground mt-1.5">
                      This model will be used for AI agent conversations.
                    </p>
                  </div>
                )}

                {activeSection === 'editor' && (
                  <div className="space-y-5">
                    <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">Editor</h3>

                    {/* Font Size */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <label className="text-[12px] font-medium text-foreground">Font Size</label>
                        <span className="text-[11px] text-muted-foreground tabular-nums">{local.fontSize}px</span>
                      </div>
                      <input
                        type="range"
                        min={10}
                        max={20}
                        step={1}
                        value={local.fontSize}
                        onChange={(e) => setLocal((prev) => ({ ...prev, fontSize: Number(e.target.value) }))}
                        className="w-full h-1.5 bg-border rounded-full appearance-none cursor-pointer accent-[#58a6ff]"
                      />
                      <div className="flex justify-between text-[10px] text-muted-foreground">
                        <span>10</span>
                        <span>20</span>
                      </div>
                    </div>

                    {/* Tab Size */}
                    <div className="space-y-2">
                      <label className="text-[12px] font-medium text-foreground">Tab Size</label>
                      <div className="flex gap-2">
                        {[2, 4, 8].map((size) => (
                          <button
                            key={size}
                            onClick={() => setLocal((prev) => ({ ...prev, tabSize: size }))}
                            className={cn(
                              'h-7 px-3 rounded-md text-[12px] font-medium border transition-colors cursor-pointer',
                              local.tabSize === size
                                ? 'border-[#58a6ff] bg-[#58a6ff]/10 text-[#58a6ff]'
                                : 'border-border bg-[#0d1117] text-muted-foreground hover:text-foreground'
                            )}
                          >
                            {size} spaces
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Word Wrap */}
                    <div className="flex items-center justify-between">
                      <label className="text-[12px] font-medium text-foreground">Word Wrap</label>
                      <button
                        onClick={() => setLocal((prev) => ({ ...prev, wordWrap: !prev.wordWrap }))}
                        className={cn(
                          'relative h-5 w-9 rounded-full transition-colors cursor-pointer',
                          local.wordWrap ? 'bg-[#58a6ff]' : 'bg-border'
                        )}
                      >
                        <span
                          className={cn(
                            'absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform',
                            local.wordWrap && 'translate-x-4'
                          )}
                        />
                      </button>
                    </div>
                  </div>
                )}

                {activeSection === 'appearance' && (
                  <div className="space-y-5">
                    <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">Appearance</h3>

                    {/* Theme */}
                    <div className="space-y-2">
                      <label className="text-[12px] font-medium text-foreground">Theme</label>
                      <div className="flex gap-2">
                        {(['dark', 'light', 'system'] as const).map((t) => (
                          <button
                            key={t}
                            onClick={() => handleThemeChange(t)}
                            className={cn(
                              'h-8 px-3 rounded-md text-[12px] font-medium border capitalize transition-colors cursor-pointer flex-1',
                              local.theme === t
                                ? 'border-[#58a6ff] bg-[#58a6ff]/10 text-[#58a6ff]'
                                : 'border-border bg-[#0d1117] text-muted-foreground hover:text-foreground'
                            )}
                          >
                            {t}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Completions */}
                    <div className="flex items-center justify-between">
                      <label className="text-[12px] font-medium text-foreground">AI Completions</label>
                      <button
                        onClick={() => setLocal((prev) => ({ ...prev, completionsEnabled: !prev.completionsEnabled }))}
                        className={cn(
                          'relative h-5 w-9 rounded-full transition-colors cursor-pointer',
                          local.completionsEnabled ? 'bg-[#58a6ff]' : 'bg-border'
                        )}
                      >
                        <span
                          className={cn(
                            'absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform',
                            local.completionsEnabled && 'translate-x-4'
                          )}
                        />
                      </button>
                    </div>
                  </div>
                )}

                {activeSection === 'shortcuts' && (
                  <div>
                    <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">Keyboard Shortcuts</h3>
                    <div className="border border-border rounded-md overflow-hidden">
                      {SHORTCUTS.map((shortcut, i) => (
                        <div
                          key={shortcut.action}
                          className={cn(
                            'flex items-center justify-between px-3 py-2',
                            i !== SHORTCUTS.length - 1 && 'border-b border-border',
                            i % 2 === 0 ? 'bg-[#0d1117]' : 'bg-[#161b22]'
                          )}
                        >
                          <span className="text-[12px] text-foreground">{shortcut.action}</span>
                          <div className="flex items-center gap-1">
                            {shortcut.keys.map((key, ki) => (
                              <span key={ki} className="flex items-center gap-1">
                                <kbd className="inline-flex items-center justify-center min-w-[22px] h-5 px-1 rounded bg-[#21262d] border border-border text-[10px] font-medium text-muted-foreground">
                                  {key}
                                </kbd>
                                {ki < shortcut.keys.length - 1 && (
                                  <span className="text-[10px] text-muted-foreground">+</span>
                                )}
                              </span>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Footer */}
            <div className="px-5 py-2.5 border-t border-border bg-[#0d1117] flex justify-end">
              <Button size="sm" className="h-7 text-[11px] px-4" onClick={handleSave}>
                Done
              </Button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
