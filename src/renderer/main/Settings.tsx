import { useEffect, useState, useRef, useCallback, useMemo } from 'react'
import type { AppPing, IslandState } from '@shared/types'
import type { Settings as SettingsType } from '@shared/settings'
import { KOKORO_VOICES, TTS_HTTP_URL } from '@shared/voice'
import { useUsage } from './useLiveTasks'
import { McpSettings } from './McpSettings'
// McpMarketplace removed in redesign
import { motion, AnimatePresence } from 'framer-motion'
import {
  Key, Mic, FolderOpen, Palette, Shield, Plug, Smartphone, Info,
  Search, X, ChevronRight, Download, Upload, Volume2, Loader2,
  Eye, EyeOff, ChevronDown, Check
} from 'lucide-react'
import './settings.css'

// ── Tab Registry ──────────────────────────────────────────────────────────
interface SettingsTab {
  id: string
  label: string
  icon: typeof Key
  badge?: number
}

const TABS: SettingsTab[] = [
  { id: 'provider', label: 'Provider', icon: Key },
  { id: 'voice', label: 'Voice', icon: Mic },
  { id: 'workspaces', label: 'Workspaces', icon: FolderOpen },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'permissions', label: 'Permissions', icon: Shield },
  { id: 'mcp', label: 'MCP', icon: Plug },
  { id: 'telegram', label: 'Telegram', icon: Smartphone },
  { id: 'about', label: 'About', icon: Info },
]

// ── Model Catalog ─────────────────────────────────────────────────────────
interface ModelInfo {
  id: string
  name: string
  provider: string
  tier: 'flagship' | 'fast' | 'reasoning' | 'embedding'
  contextWindow: number
  inputPricePer1M: number
  outputPricePer1M: number
  capabilities: string[]
  description: string
  recommended?: boolean
}

const MODEL_CATALOG: ModelInfo[] = [
  {
    id: 'anthropic/claude-sonnet-4',
    name: 'Claude Sonnet 4',
    provider: 'Anthropic',
    tier: 'flagship',
    contextWindow: 200_000,
    inputPricePer1M: 3.00,
    outputPricePer1M: 15.00,
    capabilities: ['vision', 'tools', 'json', 'stream', 'code', 'reason'],
    description: 'Best balance of intelligence and speed. Recommended for most tasks.',
    recommended: true,
  },
  {
    id: 'anthropic/claude-haiku-4.5',
    name: 'Claude Haiku 4.5',
    provider: 'Anthropic',
    tier: 'fast',
    contextWindow: 200_000,
    inputPricePer1M: 0.80,
    outputPricePer1M: 4.00,
    capabilities: ['vision', 'tools', 'json', 'stream', 'code'],
    description: 'Fast and affordable. Ideal for sub-agents and quick tasks.',
    recommended: true,
  },
  {
    id: 'anthropic/claude-opus-4',
    name: 'Claude Opus 4',
    provider: 'Anthropic',
    tier: 'flagship',
    contextWindow: 200_000,
    inputPricePer1M: 15.00,
    outputPricePer1M: 75.00,
    capabilities: ['vision', 'tools', 'json', 'stream', 'code', 'reason'],
    description: 'Most capable model for complex reasoning and multi-step tasks.',
  },
  {
    id: 'openai/gpt-4o',
    name: 'GPT-4o',
    provider: 'OpenAI',
    tier: 'flagship',
    contextWindow: 128_000,
    inputPricePer1M: 2.50,
    outputPricePer1M: 10.00,
    capabilities: ['vision', 'tools', 'json', 'stream', 'code'],
    description: 'Fast, multimodal flagship model from OpenAI.',
  },
  {
    id: 'openai/gpt-4o-mini',
    name: 'GPT-4o Mini',
    provider: 'OpenAI',
    tier: 'fast',
    contextWindow: 128_000,
    inputPricePer1M: 0.15,
    outputPricePer1M: 0.60,
    capabilities: ['vision', 'tools', 'json', 'stream', 'code'],
    description: 'Affordable and fast. Good for sub-agents.',
  },
  {
    id: 'google/gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    provider: 'Google',
    tier: 'reasoning',
    contextWindow: 1_000_000,
    inputPricePer1M: 1.25,
    outputPricePer1M: 10.00,
    capabilities: ['vision', 'tools', 'json', 'stream', 'code', 'reason'],
    description: 'Massive context window. Strong at code and reasoning.',
  },
]

// ── Settings Component ────────────────────────────────────────────────────
export function Settings() {
  const [ping, setPing] = useState<AppPing | null>(null)
  const [settings, setSettings] = useState<SettingsType | null>(null)
  const [island, setIsland] = useState<IslandState | null>(null)
  const [saved, setSaved] = useState(false)
  const [liveVoices, setLiveVoices] = useState<string[]>([])
  const [activeTab, setActiveTab] = useState('provider')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [savedLabel, setSavedLabel] = useState('')
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const { usage } = useUsage()

  // ── Load settings ─────────────────────────────────────────────────────
  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    }
  }, [])

  useEffect(() => {
    window.codexa.ping().then(setPing)
    window.codexa.getSettings().then(setSettings)
    void window.codexa.getVoiceProfiles?.().then((profiles) => {
      if (Array.isArray(profiles)) setLiveVoices(profiles.map((p) => p.name).filter(Boolean))
    }).catch(() => { /* server not running yet */ })
    const off1 = window.codexa.onIslandState(setIsland)
    const off2 = window.codexa.onSettingsChanged(setSettings)
    return () => { off1(); off2() }
  }, [])

  // ── Search keyboard shortcut ───────────────────────────────────────────
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        setSearchOpen(true)
      }
      if (e.key === 'Escape') setSearchOpen(false)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  useEffect(() => {
    if (searchOpen) setTimeout(() => searchInputRef.current?.focus(), 50)
  }, [searchOpen])

  // ── Tab with hash ──────────────────────────────────────────────────────
  useEffect(() => {
    const hash = window.location.hash.replace('#', '')
    if (TABS.some(t => t.id === hash)) setActiveTab(hash)
  }, [])
  useEffect(() => { window.location.hash = activeTab }, [activeTab])

  // ── Auto-save with debounce ────────────────────────────────────────────
  const debounceSave = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(async () => {
      const s = settingsRef.current
      if (!s) return
      const next = await window.codexa.saveSettings(s)
      setSettings(next)
      setSaved(true)
      setSavedLabel('Saved')
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
      savedTimerRef.current = setTimeout(() => { setSaved(false); setSavedLabel('') }, 1600)
    }, 300)
  }, [])

  const settingsRef = useRef(settings)
  useEffect(() => { settingsRef.current = settings }, [settings])

  // ── Generic patch helper ───────────────────────────────────────────────
  const patch = useCallback(<T,>(section: keyof SettingsType, key: string, value: T) => {
    setSettings((s) => {
      if (!s) return s
      const sec = s[section] as Record<string, unknown>
      return { ...s, [section]: { ...sec, [key]: value } }
    })
    debounceSave()
  }, [debounceSave])

  // ── Voice options (merge live + canonical) ─────────────────────────────
  const voiceOptions = useMemo(() => {
    const known = new Map(KOKORO_VOICES.map((v) => [v.id, v.label]))
    for (const id of liveVoices) if (!known.has(id)) known.set(id, id)
    return [...known].map(([id, label]) => ({ id, label }))
  }, [liveVoices])

  // ── Import / Export ────────────────────────────────────────────────────
  function handleExport() {
    if (!settings) return
    const blob = new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'codexa-settings.json'
    a.click()
    URL.revokeObjectURL(url)
  }

  function handleImport() {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json'
    input.onchange = async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0]
      if (!file) return
      try {
        const text = await file.text()
        const parsed = JSON.parse(text) as Partial<SettingsType>
        const merged = { ...settings, ...parsed } as SettingsType
        const next = await window.codexa.saveSettings(merged)
        setSettings(next)
        setSaved(true)
        setSavedLabel('Imported')
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
        savedTimerRef.current = setTimeout(() => { setSaved(false); setSavedLabel('') }, 2000)
      } catch { /* ignore invalid files */ }
    }
    input.click()
  }

  // ── Search filtering ───────────────────────────────────────────────────
  const searchResults = useMemo(() => {
    if (!searchQuery.trim()) return []
    const q = searchQuery.toLowerCase()
    const results: { tab: string; label: string }[] = []
    const tabLabels: Record<string, string[]> = {
      provider: ['api key', 'base url', 'model', 'sub-agent', 'optimizer', 'max tokens', 'temperature', 'openrouter'],
      voice: ['voice', 'tts', 'whisper', 'wake word', 'agent mode', 'speech'],
      workspaces: ['workspace', 'layout', 'editor', 'font', 'minimap'],
      appearance: ['accent', 'glass', 'theme', 'color'],
      permissions: ['tool approval', 'policy', 'destructive', 'auto approve'],
      mcp: ['mcp', 'server', 'marketplace', 'tool'],
      telegram: ['telegram', 'bot', 'webhook', 'polling'],
      about: ['version', 'environment', 'usage', 'tokens', 'island'],
    }
    for (const [tab, keywords] of Object.entries(tabLabels)) {
      if (keywords.some((k) => k.includes(q) || q.includes(k))) {
        const tabDef = TABS.find((t) => t.id === tab)
        if (tabDef) results.push({ tab, label: tabDef.label })
      }
    }
    return results
  }, [searchQuery])

  // ── Connected MCP count for badge ──────────────────────────────────────
  const [mcpCount, setMcpCount] = useState(0)
  useEffect(() => {
    window.codexa.listMCPServers().then((servers) => {
      setMcpCount(servers.filter((s) => s.status === 'connected').length)
    }).catch(() => { /* server not running */ })
    const off = window.codexa.onMcpStateChanged(() => {
      window.codexa.listMCPServers().then((servers) => {
        setMcpCount(servers.filter((s) => s.status === 'connected').length)
      }).catch(() => { /* server not running */ })
    })
    return off
  }, [])

  const tabsWithBadge = useMemo(
    () => TABS.map((t) => t.id === 'mcp' ? { ...t, badge: mcpCount } : t),
    [mcpCount]
  )

  return (
    <div className="settings-shell">
      {/* ── Sidebar ──────────────────────────────────────────────────────── */}
      <nav className="settings-sidebar" role="tablist" aria-label="Settings navigation">
        <div className="settings-sidebar-header">
          <h1 className="settings-sidebar-title">Settings</h1>
        </div>

        <button
          className="settings-search-trigger"
          onClick={() => setSearchOpen(true)}
          aria-label="Search settings (Ctrl+K)"
        >
          <Search size={14} />
          <span>Search settings...</span>
          <kbd>⌘K</kbd>
        </button>

        <div className="settings-sidebar-tabs">
          {tabsWithBadge.map((tab) => (
            <button
              key={tab.id}
              className={`settings-tab ${activeTab === tab.id ? 'active' : ''}`}
              role="tab"
              aria-selected={activeTab === tab.id}
              onClick={() => setActiveTab(tab.id)}
            >
              <tab.icon size={15} className="settings-tab-icon" />
              <span className="settings-tab-label">{tab.label}</span>
              {tab.badge != null && tab.badge > 0 && (
                <span className="settings-tab-badge">{tab.badge}</span>
              )}
            </button>
          ))}
        </div>

        <div className="settings-sidebar-footer">
          <div className="settings-sidebar-actions">
            <button className="settings-sidebar-action" onClick={handleImport} aria-label="Import settings">
              <Upload size={14} />
              <span>Import</span>
            </button>
            <button className="settings-sidebar-action" onClick={handleExport} aria-label="Export settings">
              <Download size={14} />
              <span>Export</span>
            </button>
          </div>
          <AnimatePresence>
            {saved && (
              <motion.div
                className="settings-save-toast"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 4 }}
                aria-live="polite"
              >
                <Check size={12} />
                <span>{savedLabel || 'Saved'}</span>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </nav>

      {/* ── Content ──────────────────────────────────────────────────────── */}
      <main className="settings-content" role="tabpanel">
        <AnimatePresence mode="wait">
          <motion.div
            key={activeTab}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
            className="settings-content-inner"
          >
            {activeTab === 'provider' && settings && (
              <ProviderPanel settings={settings} patch={patch} />
            )}
            {activeTab === 'voice' && settings && (
              <VoicePanel settings={settings} patch={patch} voiceOptions={voiceOptions} />
            )}
            {activeTab === 'workspaces' && settings && (
              <WorkspacesPanel settings={settings} patch={patch} />
            )}
            {activeTab === 'appearance' && settings && (
              <AppearancePanel settings={settings} patch={patch} />
            )}
            {activeTab === 'permissions' && settings && (
              <PermissionsPanel settings={settings} patch={patch} />
            )}
            {activeTab === 'mcp' && <McpPanel />}
            {activeTab === 'telegram' && settings && (
              <TelegramPanel settings={settings} patch={patch} />
            )}
            {activeTab === 'about' && (
              <AboutPanel ping={ping} usage={usage} island={island} />
            )}
          </motion.div>
        </AnimatePresence>
      </main>

      {/* ── Search overlay ───────────────────────────────────────────────── */}
      <AnimatePresence>
        {searchOpen && (
          <motion.div
            className="settings-search-overlay"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
            onClick={() => { setSearchOpen(false); setSearchQuery('') }}
          >
            <motion.div
              className="settings-search-modal"
              initial={{ opacity: 0, scale: 0.97, y: -8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: -8 }}
              transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="settings-search-input-wrap">
                <Search size={16} className="settings-search-icon" />
                <input
                  ref={searchInputRef}
                  className="settings-search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search settings..."
                  spellCheck={false}
                />
                <button className="settings-search-close" onClick={() => { setSearchOpen(false); setSearchQuery('') }}>
                  <X size={14} />
                </button>
              </div>
              {searchResults.length > 0 && (
                <div className="settings-search-results">
                  {searchResults.map((r) => (
                    <button
                      key={r.tab}
                      className="settings-search-result"
                      onClick={() => { setActiveTab(r.tab); setSearchOpen(false); setSearchQuery('') }}
                    >
                      <ChevronRight size={14} />
                      <span>{r.label}</span>
                    </button>
                  ))}
                </div>
              )}
              {searchQuery && searchResults.length === 0 && (
                <div className="settings-search-empty">No matching settings found</div>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// ── Provider Panel ─────────────────────────────────────────────────────────
function ProviderPanel({
  settings,
  patch,
}: {
  settings: SettingsType
  patch: <T>(section: keyof SettingsType, key: string, value: T) => void
}) {
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [showApiKey, setShowApiKey] = useState(false)
  const p = settings.provider

  return (
    <div className="settings-section">
      <div className="settings-section-header">
        <h2 className="settings-section-title">Provider</h2>
        <p className="settings-section-desc">
          Connect your LLM provider. Codexa uses OpenRouter by default, but works with any OpenAI-compatible API.
        </p>
      </div>

      <div className="settings-field-group">
        <div className="settings-field">
          <label className="settings-field-label">API Key</label>
          <div className="settings-input-wrap">
            <input
              className="settings-input"
              type={showApiKey ? 'text' : 'password'}
              placeholder="sk-or-..."
              value={p.apiKey}
              onChange={(e) => patch('provider', 'apiKey', e.target.value)}
            />
            <button
              type="button"
              className="settings-input-eye"
              onClick={() => setShowApiKey(!showApiKey)}
              tabIndex={-1}
            >
              {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>

        <div className="settings-field">
          <label className="settings-field-label">Base URL</label>
          <input
            className="settings-input"
            value={p.baseURL}
            onChange={(e) => patch('provider', 'baseURL', e.target.value)}
          />
        </div>
      </div>

      <hr className="settings-divider" />

      <div className="settings-field-group">
        <div className="settings-field-group-header">Model</div>

        <div className="settings-field">
          <label className="settings-field-label">Orchestrator Model</label>
          <ModelPicker value={p.model} onChange={(v) => patch('provider', 'model', v)} />
        </div>

        <div className="settings-slider">
          <div className="settings-slider-header">
            <span className="settings-slider-label">Max Tokens</span>
            <span className="settings-slider-value">{p.maxTokens.toLocaleString()}</span>
          </div>
          <div className="settings-slider-track">
            <div className="settings-slider-fill" style={{ width: `${((p.maxTokens - 256) / (128000 - 256)) * 100}%` }} />
            <input
              type="range"
              min={256}
              max={128000}
              step={256}
              value={p.maxTokens}
              onChange={(e) => patch('provider', 'maxTokens', Number(e.target.value))}
              className="settings-slider-input"
            />
          </div>
          <div className="settings-slider-ticks">
            <span>256</span>
            <span>128k</span>
          </div>
        </div>

        <div className="settings-slider">
          <div className="settings-slider-header">
            <span className="settings-slider-label">Temperature</span>
            <span className="settings-slider-value">{p.temperature.toFixed(1)}</span>
          </div>
          <div className="settings-slider-track">
            <div className="settings-slider-fill" style={{ width: `${(p.temperature / 2) * 100}%` }} />
            <input
              type="range"
              min={0}
              max={2}
              step={0.1}
              value={p.temperature}
              onChange={(e) => patch('provider', 'temperature', Number(e.target.value))}
              className="settings-slider-input"
            />
          </div>
          <div className="settings-slider-ticks">
            <span>Precise</span>
            <span>Creative</span>
          </div>
        </div>
      </div>

      <button
        className={`settings-advanced-toggle ${showAdvanced ? 'open' : ''}`}
        onClick={() => setShowAdvanced(!showAdvanced)}
      >
        <ChevronRight size={14} />
        <span>Advanced</span>
      </button>

      <AnimatePresence>
        {showAdvanced && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18 }}
            className="settings-advanced-content"
          >
            <div className="settings-field-group">
              <div className="settings-field">
                <label className="settings-field-label">Sub-agent Model</label>
                <ModelPicker value={p.subagentModel} onChange={(v) => patch('provider', 'subagentModel', v)} />
              </div>
              <div className="settings-field">
                <label className="settings-field-label">Optimizer Model</label>
                <ModelPicker value={p.optimizerModel} onChange={(v) => patch('provider', 'optimizerModel', v)} />
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// ── Voice Panel ────────────────────────────────────────────────────────────
function VoicePanel({
  settings,
  patch,
  voiceOptions,
}: {
  settings: SettingsType
  patch: <T>(section: keyof SettingsType, key: string, value: T) => void
  voiceOptions: { id: string; label: string }[]
}) {
  const [previewing, setPreviewing] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const audioRef = useRef<HTMLAudioElement | null>(null)

  async function playPreview() {
    if (previewing) {
      audioRef.current?.pause()
      setPreviewing(false)
      return
    }
    setPreviewing(true)
    setPreviewError('')
    try {
      const token = await window.codexa.getVoiceToken()
      const res = await fetch(`${TTS_HTTP_URL}/v1/audio/speech`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          model: 'kokoro',
          input: "Hello, I'm Codexa. How can I help you today?",
          voice: settings.voice.ttsVoice,
          speed: 1.0,
        }),
      })
      if (!res.ok) throw new Error(`TTS server returned ${res.status}`)
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const audio = new Audio(url)
      audioRef.current = audio
      audio.onended = () => { setPreviewing(false); URL.revokeObjectURL(url) }
      audio.onerror = () => { setPreviewing(false); setPreviewError('Playback failed'); URL.revokeObjectURL(url) }
      await audio.play()
    } catch {
      setPreviewing(false)
      setPreviewError('TTS server not running')
    }
  }

  return (
    <div className="settings-section">
      <div className="settings-section-header">
        <h2 className="settings-section-title">Voice</h2>
        <p className="settings-section-desc">
          Codexa uses local, private voice processing. Speech recognition (Whisper) and TTS (Kokoro) run entirely on your machine.
        </p>
      </div>

      <div className="settings-field-group">
        <ToggleField
          label="Voice replies"
          hint="Enable spoken responses from Codexa"
          checked={settings.voice.enabled}
          onChange={(v) => patch('voice', 'enabled', v)}
        />
        <ToggleField
          label='Wake word ("hey codexa")'
          hint="Listen for the wake word to activate voice mode"
          checked={settings.voice.wakeWord}
          onChange={(v) => patch('voice', 'wakeWord', v)}
        />
        <div className="settings-field">
          <label className="settings-field-label">Agent mode</label>
          <SelectField
            value={settings.voice.agentMode}
            options={[
              { value: 'auto', label: 'Auto', description: 'Run tasks hands-free' },
              { value: 'plan', label: 'Plan', description: 'Describe steps before executing' },
            ]}
            onChange={(v) => patch('voice', 'agentMode', v)}
          />
        </div>
      </div>

      <hr className="settings-divider" />

      <div className="settings-field-group">
        <div className="settings-field-group-header">Voice Profile</div>

        <div className="settings-field">
          <label className="settings-field-label">Profile</label>
          <SelectField
            value={settings.voice.ttsVoice}
            options={voiceOptions.map((v) => ({ value: v.id, label: v.label }))}
            onChange={(v) => patch('voice', 'ttsVoice', v)}
          />
        </div>

        <div className="voice-preview">
          <button
            className={`voice-preview-btn ${previewing ? 'playing' : ''}`}
            onClick={playPreview}
            aria-label={previewing ? 'Stop preview' : 'Play voice sample'}
          >
            {previewing ? <Loader2 size={14} className="spin" /> : <Volume2 size={14} />}
            <span>{previewing ? 'Stop sample' : 'Play sample'}</span>
          </button>
          <span className="voice-preview-text">"Hello, I'm Codexa. How can I help you today?"</span>
          {previewError && <span className="voice-preview-error">{previewError}</span>}
        </div>
      </div>

      <hr className="settings-divider" />

      <div className="settings-field-group">
        <div className="settings-field-group-header">Advanced</div>
        <div className="settings-field">
          <label className="settings-field-label">STT Model</label>
          <input
            className="settings-input"
            value={settings.voice.sttModel}
            onChange={(e) => patch('voice', 'sttModel', e.target.value)}
            placeholder="base.en"
          />
        </div>
      </div>
    </div>
  )
}

// ── Appearance Panel ───────────────────────────────────────────────────────
function AppearancePanel({
  settings,
  patch,
}: {
  settings: SettingsType
  patch: <T>(section: keyof SettingsType, key: string, value: T) => void
}) {
  return (
    <div className="settings-section">
      <div className="settings-section-header">
        <h2 className="settings-section-title">Appearance</h2>
        <p className="settings-section-desc">
          Customize the look and feel of Codexa.
        </p>
      </div>

      <div className="settings-field-group">
        <div className="settings-field">
          <label className="settings-field-label">Accent Color</label>
          <div className="settings-color-row">
            <input
              type="color"
              className="settings-color-input"
              value={settings.appearance.accent}
              onChange={(e) => patch('appearance', 'accent', e.target.value)}
            />
            <span className="settings-color-value">{settings.appearance.accent}</span>
          </div>
        </div>

        <ToggleField
          label="Glass effect"
          hint="Translucent glass panels with backdrop blur"
          checked={settings.appearance.glass}
          onChange={(v) => patch('appearance', 'glass', v)}
        />
      </div>
    </div>
  )
}

// ── Workspaces Panel ───────────────────────────────────────────────────────
function WorkspacesPanel({
  settings,
  patch,
}: {
  settings: SettingsType
  patch: <T>(section: keyof SettingsType, key: string, value: T) => void
}) {
  const eo = settings.codeWorkspace.editorOptions

  function patchEditor<K extends keyof typeof eo>(key: K, value: typeof eo[K]) {
    patch('codeWorkspace', 'editorOptions', { ...eo, [key]: value })
  }

  return (
    <div className="settings-section">
      <div className="settings-section-header">
        <h2 className="settings-section-title">Workspaces</h2>
        <p className="settings-section-desc">
          Configure workspace layout and editor preferences.
        </p>
      </div>

      <div className="settings-field-group">
        <div className="settings-field-group-header">Island Mode</div>
        <div className="settings-button-group">
          <button
            className={`settings-option-btn ${settings.island.mode === 'docked' ? 'active' : ''}`}
            onClick={() => { patch('island', 'mode', 'docked'); window.codexa.setIslandMode('docked') }}
          >
            <span className="settings-option-btn-label">Docked</span>
            <span className="settings-option-btn-desc">Minimize into island</span>
          </button>
          <button
            className={`settings-option-btn ${settings.island.mode === 'persistent' ? 'active' : ''}`}
            onClick={() => { patch('island', 'mode', 'persistent'); window.codexa.setIslandMode('persistent') }}
          >
            <span className="settings-option-btn-label">Persistent</span>
            <span className="settings-option-btn-desc">Always-visible companion</span>
          </button>
        </div>
      </div>

      <hr className="settings-divider" />

      <div className="settings-field-group">
        <div className="settings-field-group-header">Editor</div>
        <div className="settings-field">
          <label className="settings-field-label">Font Size</label>
          <div className="settings-slider">
            <div className="settings-slider-header">
              <span className="settings-slider-value">{eo.fontSize}px</span>
            </div>
            <div className="settings-slider-track">
              <div className="settings-slider-fill" style={{ width: `${((eo.fontSize - 10) / (24 - 10)) * 100}%` }} />
              <input
                type="range"
                min={10}
                max={24}
                step={1}
                value={eo.fontSize}
                onChange={(e) => patchEditor('fontSize', Number(e.target.value))}
                className="settings-slider-input"
              />
            </div>
            <div className="settings-slider-ticks">
              <span>10</span>
              <span>24</span>
            </div>
          </div>
        </div>

        <ToggleField label="Minimap" checked={eo.minimap} onChange={(v) => patchEditor('minimap', v)} />
        <ToggleField label="Word wrap" checked={eo.wordWrap} onChange={(v) => patchEditor('wordWrap', v)} />
        <ToggleField label="Format on save" checked={eo.formatOnSave} onChange={(v) => patchEditor('formatOnSave', v)} />
        <ToggleField
          label="Auto-refresh on agent write"
          hint="Reload files when the agent modifies them"
          checked={eo.autoRefreshOnAgentWrite}
          onChange={(v) => patchEditor('autoRefreshOnAgentWrite', v)}
        />
      </div>
    </div>
  )
}

// ── Permissions Panel ──────────────────────────────────────────────────────
function PermissionsPanel({
  settings,
  patch,
}: {
  settings: SettingsType
  patch: <T>(section: keyof SettingsType, key: string, value: T) => void
}) {
  return (
    <div className="settings-section">
      <div className="settings-section-header">
        <h2 className="settings-section-title">Permissions</h2>
        <p className="settings-section-desc">
          Control how Codexa handles tool calls and destructive operations.
        </p>
      </div>

      <div className="settings-field-group">
        <div className="settings-field">
          <label className="settings-field-label">Tool Approval Policy</label>
          <SelectField
            value={settings.permissions.toolApprovalPolicy}
            options={[
              { value: 'auto', label: 'Auto-approve', description: 'All tool calls run without confirmation' },
              { value: 'confirm-destructive', label: 'Confirm destructive', description: 'Ask before running destructive tools' },
              { value: 'confirm-all', label: 'Confirm all', description: 'Ask before every tool call' },
            ]}
            onChange={(v) => patch('permissions', 'toolApprovalPolicy', v)}
          />
        </div>
      </div>
    </div>
  )
}

// ── MCP Panel ──────────────────────────────────────────────────────────────
function McpPanel() {
  return (
    <div className="settings-section">
      <div className="settings-section-header">
        <h2 className="settings-section-title">MCP Servers</h2>
        <p className="settings-section-desc">
          Model Context Protocol servers extend Codexa with specialized tools for code, design, databases, and more.
        </p>
      </div>

      {/* McpMarketplace removed in redesign */}

      <hr className="settings-divider" />

      <McpSettings />
    </div>
  )
}

// ── Telegram Panel ─────────────────────────────────────────────────────────
function TelegramPanel({
  settings,
  patch,
}: {
  settings: SettingsType
  patch: <T>(section: keyof SettingsType, key: string, value: T) => void
}) {
  const t = settings.telegram

  return (
    <div className="settings-section">
      <div className="settings-section-header">
        <h2 className="settings-section-title">Telegram</h2>
        <p className="settings-section-desc">
          Connect Codexa to a Telegram bot for remote access.
        </p>
      </div>

      <div className="settings-field-group">
        <div className="settings-field">
          <label className="settings-field-label">Bot Token</label>
          <input
            className="settings-input"
            type="password"
            placeholder="From @BotFather"
            value={t.botToken}
            onChange={(e) => patch('telegram', 'botToken', e.target.value)}
          />
        </div>

        <div className="settings-field">
          <label className="settings-field-label">Allowed Chat IDs</label>
          <input
            className="settings-input"
            placeholder="Comma-separated user IDs"
            value={t.allowedChatIds.join(', ')}
            onChange={(e) => patch('telegram', 'allowedChatIds', e.target.value.split(',').map((s) => s.trim()).filter(Boolean))}
          />
        </div>

        <div className="settings-field">
          <label className="settings-field-label">Mode</label>
          <SelectField
            value={t.mode}
            options={[
              { value: 'polling', label: 'Polling', description: 'For local development' },
              { value: 'webhook', label: 'Webhook', description: 'For production use' },
            ]}
            onChange={(v) => patch('telegram', 'mode', v)}
          />
        </div>

        {t.mode === 'webhook' && (
          <>
            <div className="settings-field">
              <label className="settings-field-label">Webhook URL</label>
              <input
                className="settings-input"
                placeholder="https://..."
                value={t.webhookUrl}
                onChange={(e) => patch('telegram', 'webhookUrl', e.target.value)}
              />
            </div>
            <div className="settings-field">
              <label className="settings-field-label">Webhook Secret</label>
              <input
                className="settings-input"
                type="password"
                placeholder="Secret token"
                value={t.webhookSecret}
                onChange={(e) => patch('telegram', 'webhookSecret', e.target.value)}
              />
            </div>
          </>
        )}

        <ToggleField
          label="Verbose tool calls"
          hint="Show tool call details in Telegram replies"
          checked={t.verboseToolCalls}
          onChange={(v) => patch('telegram', 'verboseToolCalls', v)}
        />
        <ToggleField
          label="Auto-approve all tools"
          hint="Skip inline keyboard prompts"
          checked={t.autoApprove}
          onChange={(v) => patch('telegram', 'autoApprove', v)}
        />
      </div>
    </div>
  )
}

// ── About Panel ────────────────────────────────────────────────────────────
function AboutPanel({
  ping,
  usage,
  island,
}: {
  ping: AppPing | null
  usage: { inputTokens: number; outputTokens: number }
  island: IslandState | null
}) {
  return (
    <div className="settings-section">
      <div className="settings-section-header">
        <h2 className="settings-section-title">About</h2>
        <p className="settings-section-desc">
          Codexa version info, environment, and usage stats.
        </p>
      </div>

      <div className="settings-field-group">
        <div className="settings-field-group-header">Environment</div>
        <div className="settings-kvs">
          {ping && Object.entries(ping.versions).map(([k, v]) => (
            <div className="settings-kv" key={k}>
              <span className="settings-kv-key">{k}</span>
              <span className="settings-kv-value">{v}</span>
            </div>
          ))}
        </div>
      </div>

      <hr className="settings-divider" />

      <div className="settings-field-group">
        <div className="settings-field-group-header">Usage</div>
        <div className="settings-usage-cards">
          <div className="settings-usage-card">
            <span className="settings-usage-label">Input</span>
            <span className="settings-usage-value">{usage.inputTokens.toLocaleString()}</span>
            <span className="settings-usage-unit">tokens</span>
          </div>
          <div className="settings-usage-card">
            <span className="settings-usage-label">Output</span>
            <span className="settings-usage-value">{usage.outputTokens.toLocaleString()}</span>
            <span className="settings-usage-unit">tokens</span>
          </div>
          <div className="settings-usage-card">
            <span className="settings-usage-label">Total</span>
            <span className="settings-usage-value">{(usage.inputTokens + usage.outputTokens).toLocaleString()}</span>
            <span className="settings-usage-unit">tokens</span>
          </div>
        </div>
      </div>

      <hr className="settings-divider" />

      <div className="settings-field-group">
        <div className="settings-field-group-header">Island</div>
        <div className="settings-kvs">
          <div className="settings-kv">
            <span className="settings-kv-key">Mode</span>
            <span className="settings-kv-value">{island?.mode ?? 'docked'}</span>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Shared Sub-Components ──────────────────────────────────────────────────

function ToggleField({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  label: string
  hint?: string
}) {
  return (
    <div className="settings-toggle-row">
      <div className="settings-toggle-text">
        <span className="settings-toggle-label">{label}</span>
        {hint && <span className="settings-toggle-hint">{hint}</span>}
      </div>
      <button
        role="switch"
        aria-checked={checked}
        className={`settings-toggle ${checked ? 'on' : 'off'}`}
        onClick={() => onChange(!checked)}
      >
        <span className="settings-toggle-thumb" />
      </button>
    </div>
  )
}

function SelectField({
  value,
  options,
  onChange,
}: {
  value: string
  options: { value: string; label: string; description?: string }[]
  onChange: (v: string) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const selected = options.find((o) => o.value === value)

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  return (
    <div className="settings-select-wrap" ref={ref}>
      <button
        className={`settings-select-trigger ${open ? 'open' : ''}`}
        onClick={() => setOpen(!open)}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="settings-select-value">{selected?.label ?? 'Select...'}</span>
        <ChevronDown size={14} className="settings-select-chevron" />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            className="settings-select-dropdown"
            role="listbox"
            initial={{ opacity: 0, y: -4, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.98 }}
            transition={{ duration: 0.12 }}
          >
            {options.map((opt) => (
              <div
                key={opt.value}
                className={`settings-select-option ${opt.value === value ? 'selected' : ''}`}
                role="option"
                aria-selected={opt.value === value}
                onClick={() => { onChange(opt.value); setOpen(false) }}
              >
                <div className="settings-select-option-text">
                  <span className="settings-select-option-label">{opt.label}</span>
                  {opt.description && <span className="settings-select-option-desc">{opt.description}</span>}
                </div>
                {opt.value === value && <Check size={14} className="settings-select-check" />}
              </div>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function ModelPicker({
  value,
  onChange,
}: {
  value: string
  onChange: (v: string) => void
}) {
  const [search, setSearch] = useState('')
  const [customMode, setCustomMode] = useState(false)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  const isInCatalog = MODEL_CATALOG.some((m) => m.id === value)

  const filtered = useMemo(() => {
    if (!search) return MODEL_CATALOG
    const q = search.toLowerCase()
    return MODEL_CATALOG.filter(
      (m) => m.name.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)
    )
  }, [search])

  const selectedModel = MODEL_CATALOG.find((m) => m.id === value)

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  if (customMode) {
    return (
      <div className="model-picker-custom">
        <input
          className="settings-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="org/model-name"
          autoFocus
        />
        <button className="model-picker-custom-exit" onClick={() => setCustomMode(false)}>
          Back to picker
        </button>
      </div>
    )
  }

  return (
    <div className="model-picker" ref={ref}>
      <button
        className={`settings-select-trigger ${open ? 'open' : ''}`}
        onClick={() => setOpen(!open)}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="settings-select-value">
          {selectedModel ? (
            <span className="model-picker-selected">
              <span className={`model-picker-tier ${selectedModel.tier}`}>{selectedModel.tier}</span>
              {selectedModel.name}
            </span>
          ) : value ? (
            <span className="model-picker-custom-id">{value}</span>
          ) : (
            'Select a model...'
          )}
        </span>
        <ChevronDown size={14} className="settings-select-chevron" />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            className="settings-select-dropdown model-picker-dropdown"
            role="listbox"
            initial={{ opacity: 0, y: -4, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.98 }}
            transition={{ duration: 0.12 }}
          >
            <div className="model-picker-search">
              <Search size={13} />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search models..."
                autoFocus
              />
            </div>
            {filtered.map((m) => (
              <div
                key={m.id}
                className={`settings-select-option ${m.id === value ? 'selected' : ''}`}
                role="option"
                aria-selected={m.id === value}
                onClick={() => { onChange(m.id); setOpen(false); setSearch('') }}
              >
                <div className="model-picker-option">
                  <div className="model-picker-option-top">
                    <span className="model-picker-option-name">{m.name}</span>
                    <span className={`model-picker-tier ${m.tier}`}>{m.tier}</span>
                    {m.recommended && <span className="model-picker-rec">Rec</span>}
                  </div>
                  <div className="model-picker-option-meta">
                    <span>{(m.contextWindow / 1000).toFixed(0)}k ctx</span>
                    <span>${m.inputPricePer1M.toFixed(2)} / ${m.outputPricePer1M.toFixed(2)} per 1M</span>
                  </div>
                  <div className="model-picker-caps">
                    {m.capabilities.map((c) => (
                      <span key={c} className="model-picker-cap">{c}</span>
                    ))}
                  </div>
                </div>
                {m.id === value && <Check size={14} className="settings-select-check" />}
              </div>
            ))}
          </motion.div>
        )}
      </AnimatePresence>

      {!isInCatalog && value && (
        <div className="model-picker-unknown">
          <span>Custom model:</span>
          <code>{value}</code>
          <button onClick={() => setCustomMode(true)}>Edit</button>
        </div>
      )}
      <button className="settings-advanced-toggle" onClick={() => setCustomMode(true)}>
        Enter model ID manually
      </button>
    </div>
  )
}

export default Settings
