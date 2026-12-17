import { useCallback, useEffect, useRef, useState, useId, isValidElement, cloneElement, type ReactElement } from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import {
  Key,
  Mic,
  Palette,
  Send,
  Info,
  Eye,
  EyeOff,
  Loader2,
  Check,
  RefreshCw,
  Play,
  Volume2,
  Search,
  Download,
  AlertTriangle,
  Lock,
  MessageCircle,
  Cpu,
  Video,
  Brain,
  Sparkles,
  Code2,
  Keyboard
} from 'lucide-react'
import type {
  CallDeviceEntry,
  CallListEntry,
  CallStateChange,
  ModelInfo,
  DeepPartial,
  EmbeddingsTestResult,
  EmbeddingsStats
} from '@shared/ipc'
import type { VoiceOption, VoiceEngineInfo, CloudTtsProbe } from '@shared/types'
import { VoiceBenchmarkPanel } from './VoiceBenchmarkPanel'
import { isSecretSet, type Settings as SettingsType } from '@shared/settings'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../lib/api'
import { errorText } from '../lib/format'
import { useSettings } from '../hooks/useSettings'
import { effectiveShortcut, formatShortcut } from '../lib/shortcuts'
import { pushToast } from '../components/Toast'
import { Toggle } from '../components/Toggle'
import './Settings.css'

// Bounded self-heal backoff (ms) for model discovery. A custom/local provider is
// frequently unreachable at the instant this view loads — the inference server is
// still starting, or the Base URL was just corrected — so rather than stranding
// the picker on a one-shot empty result, discovery is retried a few times and the
// list fills itself in once the endpoint answers.
const MODEL_RETRY_MS = [2000, 4000, 8000, 15000]

type TabId =
  | 'provider'
  | 'voice'
  | 'appearance'
  | 'telegram'
  | 'whatsapp'
  | 'search'
  | 'memory'
  | 'computer'
  | 'code'
  | 'shortcuts'
  | 'about'

const TABS: { id: TabId; label: string; icon: typeof Key }[] = [
  { id: 'provider', label: 'Provider', icon: Key },
  { id: 'voice', label: 'Voice', icon: Mic },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'telegram', label: 'Telegram', icon: Send },
  { id: 'whatsapp', label: 'WhatsApp', icon: MessageCircle },
  { id: 'search', label: 'Search', icon: Search },
  { id: 'memory', label: 'Memory', icon: Info },
  { id: 'computer', label: 'Computer', icon: Cpu },
  { id: 'code', label: 'Code', icon: Code2 },
  { id: 'shortcuts', label: 'Shortcuts', icon: Keyboard },
  { id: 'about', label: 'About', icon: Info }
]

/** NVIDIA NIM's OpenAI-compatible inference endpoint (all hosted NIM models). */
const NIM_BASE_URL = 'https://integrate.api.nvidia.com/v1'
/** Neutral fallback for the "Custom / OpenRouter" preset. */
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
/** OpenCode inference endpoint (documented free + paid catalog). */
const OPENCODE_BASE_URL = 'https://opencode.ai/inference/v1'
/** Is the active provider NVIDIA NIM? (matches the hosted-inference host). */
function isNimBase(url: string): boolean {
  return url.toLowerCase().includes('integrate.api.nvidia.com')
}
/** Is this OpenCode's inference endpoint? */
function isOpencodeBase(url: string): boolean {
  return url.toLowerCase().includes('opencode.ai/inference')
}

/**
 * Slider state that tracks every intermediate position but SAVES only once, when
 * the drag ends.
 *
 * A range input emits `change` on every step, so wiring `onChange` straight to a
 * save meant one drag of the 0–65536 / step-1024 "max output" slider wrote
 * settings to disk — and broadcast `settings:changed` — up to 65 times.
 *
 * `value` is the committed value; `draft` is what the thumb and label should
 * show. While dragging, `draft` is local (60fps, no I/O); `commitNow()` returns
 * the value to save, or null when nothing changed, so dragging back to where you
 * started saves nothing at all. A null internal draft means "not dragging", which
 * lets a change made elsewhere show through immediately.
 *
 * Declared at module scope and called unconditionally from the component body:
 * calling it inside the tab-conditional JSX would be a rules-of-hooks violation.
 */
function useSliderDraft(value: number): { draft: number; onChange: (v: number) => void; commitNow: () => number | null } {
  const [draft, setDraft] = useState<number | null>(null)
  return {
    draft: draft ?? value,
    onChange: setDraft,
    commitNow: () => {
      const v = draft
      setDraft(null)
      return v !== null && v !== value ? v : null
    }
  }
}

export function Settings() {
  const { settings, loading, error: settingsError, retry: retrySettings, save } = useSettings()
  const [tab, setTab] = useState<TabId>('provider')
  const [models, setModels] = useState<ModelInfo[]>([])
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState(0)
  // (Secret fields keep their own drafts — see SecretField.)
  // baseURL commits on blur (not per keystroke) so we don't refetch models on
  // every character; seeded from settings once loaded.
  const [baseUrlDraft, setBaseUrlDraft] = useState('')
  const providerBaseURL = settings?.provider.baseURL
  // The model picker is a SEARCHABLE combobox (text input + <datalist>), not a
  // plain <select>: a gateway/aggregator can serve hundreds of models (this
  // provider returns 634), and in a bare dropdown a specific id is unfindable —
  // the user has to scroll past hundreds of entries. Typing filters the list
  // natively, and any id can still be entered by hand. Draft-then-commit so a
  // half-typed id is never saved as the active model.
  const modelListId = useId()
  const subAgentModelListId = useId()
  const [modelDraft, setModelDraft] = useState('')
  const [subAgentModelDraft, setSubAgentModelDraft] = useState('')
  const [embedTesting, setEmbedTesting] = useState(false)
  const [embedTestResult, setEmbedTestResult] = useState<EmbeddingsTestResult | null>(null)
  const [embedStats, setEmbedStats] = useState<EmbeddingsStats | null>(null)
  const [reindexing, setReindexing] = useState(false)
  const [reindexResult, setReindexResult] = useState<string | null>(null)
  const providerModel = settings?.provider.model
  const providerSubAgentModel = settings?.provider.subAgentModel
  // The chat/subagent model dropdowns list CHAT models only — a provider like
  // NVIDIA NIM returns embedding/image/rerank models in the same /models list.
  const chatModels = models.filter((m) => (m.kind ?? 'chat') === 'chat')

  // Retry budget for discovery self-heal (see MODEL_RETRY_MS). Kept in a ref so
  // scheduling a retry never re-renders and the pending timer can be cancelled.
  const modelRetry = useRef<{ timer: number | null; attempts: number }>({ timer: null, attempts: 0 })
  const clearModelRetry = useCallback(() => {
    if (modelRetry.current.timer !== null) {
      window.clearTimeout(modelRetry.current.timer)
      modelRetry.current.timer = null
    }
  }, [])

  const loadModels = useCallback(
    async (isRetry = false): Promise<void> => {
      if (!hasBridge) return
      // A fresh load (mount, settings change, focus, manual Refresh) restarts the
      // retry budget so the self-heal always gets its full window; a scheduled
      // retry keeps counting down the existing budget.
      if (!isRetry) {
        clearModelRetry()
        modelRetry.current.attempts = 0
      }
      setModelsLoading(true)
      setModelsError(null)
      let ok = false
      try {
        const list = await codexa.listModels()
        setModels(list)
        if (list.length === 0) setModelsError('No models returned — check the Base URL and API key.')
        else ok = true
      } catch (err) {
        swallow(err, 'ui.settings_list_models_failed')
        setModelsError('Could not reach the provider — check the Base URL and API key.')
      } finally {
        setModelsLoading(false)
      }
      if (ok) {
        modelRetry.current.attempts = 0
        return
      }
      // Empty/failed: schedule the next bounded retry so a provider that comes up
      // shortly after load populates the picker without a manual refresh.
      const i = modelRetry.current.attempts
      if (i < MODEL_RETRY_MS.length) {
        modelRetry.current.attempts = i + 1
        clearModelRetry()
        modelRetry.current.timer = window.setTimeout(() => {
          void loadModels(true).catch((err) => swallow(err, 'ui.settings_list_models_retry_failed'))
        }, MODEL_RETRY_MS[i] ?? 8000)
      }
    },
    [clearModelRetry]
  )

  useEffect(() => {
    void loadModels().catch((err) => swallow(err, 'ui.settings_list_models_mount_failed'))
    return () => clearModelRetry()
  }, [loadModels, clearModelRetry])

  const handleTestEmbeddings = useCallback(async () => {
    if (!hasBridge || typeof codexa.testEmbeddings !== 'function') return
    setEmbedTesting(true)
    setEmbedTestResult(null)
    try {
      const res = await codexa.testEmbeddings()
      setEmbedTestResult(res)
      if (typeof codexa.getEmbeddingsStats === 'function') {
        const stats = await codexa.getEmbeddingsStats()
        setEmbedStats(stats)
      }
    } catch (err) {
      setEmbedTestResult({ reachable: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setEmbedTesting(false)
    }
  }, [])

  const handleReindex = useCallback(async () => {
    if (!hasBridge || typeof codexa.reindexKnowledge !== 'function') return
    setReindexing(true)
    setReindexResult(null)
    try {
      const stats = await codexa.reindexKnowledge()
      setReindexResult(`Re-indexed ${stats.nodes} nodes, ${stats.edges} edges.`)
    } catch (err) {
      setReindexResult(`Re-index failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setReindexing(false)
    }
  }, [])

  // Re-fetch the model list when the provider CONNECTION changes (type, base URL,
  // or whether a key is set) — not on every settings change.
  //
  // This listener used to call `loadModels()` unconditionally, so ANY save
  // triggered a `/models` HTTP request. Combined with sliders that commit on
  // every `onChange` tick, one drag of the 0–65536/step-1024 "max tokens" slider
  // fired up to 65 saves AND 65 model fetches — for a value that has nothing to
  // do with the model list. Comparing a connection signature makes the refetch
  // fire exactly when the answer could actually differ.
  // Called unconditionally, BEFORE the loading/error early returns below, so the
  // hook order is stable. The `?? ` fallbacks cover the pre-load render.
  const maxTokensSlider = useSliderDraft(settings?.provider.maxTokens ?? 0)
  const temperatureSlider = useSliderDraft(settings?.provider.temperature ?? 0)
  const micSensitivitySlider = useSliderDraft(settings?.voice.micSensitivity ?? 1)

  const connSig = useRef<string | null>(null)
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onSettingsChanged((s) => {
      // `isSecretSet`, not the value: the renderer only sees a redacted copy, and
      // "a key is now present" is the part that changes what /models returns.
      const sig = `${s.provider.type}\u0000${s.provider.baseURL}\u0000${isSecretSet(s.provider.apiKey)}`
      if (connSig.current === sig) return
      connSig.current = sig
      void loadModels().catch((err) => swallow(err, 'ui.settings_list_models_change_failed'))
    })
    return () => unsub()
  }, [loadModels])

  // Re-fetch when the window regains focus — the natural moment after the user
  // starts or fixes the provider server in a terminal and returns to Codexa.
  useEffect(() => {
    if (!hasBridge) return
    const onFocus = (): void => {
      void loadModels().catch((err) => swallow(err, 'ui.settings_list_models_focus_failed'))
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [loadModels])

  // Seed the baseURL draft from settings (and after each committed change).
  useEffect(() => {
    if (providerBaseURL != null) setBaseUrlDraft(providerBaseURL)
  }, [providerBaseURL])

  // Seed the model draft from settings, so the box shows the ACTIVE model and
  // re-syncs whenever it changes elsewhere (a provider switch resets it to '').
  useEffect(() => {
    if (providerModel != null) setModelDraft(providerModel)
  }, [providerModel])

  // The delegated-model preference is independent of the main model draft.
  // Empty means inherit the orchestrator's effective model; exact chat-model ids
  // are committed immediately when selected from the searchable list.
  useEffect(() => {
    if (providerSubAgentModel != null) setSubAgentModelDraft(providerSubAgentModel)
  }, [providerSubAgentModel])

  // Resolves whether the save landed, so a field can put its draft back when it
  // did not (otherwise the box keeps showing a value that was never stored).
  const commit = async (patch: Parameters<typeof save>[0]): Promise<boolean> => {
    setSaving(true)
    try {
      await save(patch)
      setSavedAt(Date.now())
      return true
    } catch (err) {
      // The real reason (a validation message, a locked keyring) — one generic
      // "Failed to save" gave the user nothing to act on.
      pushToast(`Couldn't save settings: ${errorText(err, 'unknown error')}`, 'error')
      return false
    } finally {
      setSaving(false)
    }
  }

  // Clear the "Saved" confirmation after a beat so it doesn't linger forever.
  useEffect(() => {
    if (!savedAt) return
    const t = window.setTimeout(() => setSavedAt(0), 2000)
    return () => window.clearTimeout(t)
  }, [savedAt])

  // A FAILED load is its own state. This used to fall into the branch below and
  // show "Loading settings…" forever, which is indistinguishable from a slow load
  // and offers the user nothing to do about it.
  if (!loading && !settings) {
    return (
      <div className="cdx-settings__loading" role="alert">
        <AlertTriangle size={20} />
        <div>
          <div>Could not load settings.</div>
          {settingsError && <div className="cdx-settings__loadErr">{settingsError}</div>}
        </div>
        <button className="cdx-btn" onClick={retrySettings}>
          Retry
        </button>
      </div>
    )
  }
  if (loading || !settings) {
    return (
      <div className="cdx-settings__loading">
        <Loader2 className="cdx-spin" size={20} /> Loading settings…
      </div>
    )
  }

  // When NIM is the active provider, surface a live connection state derived
  // purely from the existing model-fetch signals (no extra probe).
  const nimActive = settings.provider.type === 'nvidia'
  const opencodeActive = settings.provider.type === 'opencode'
  const customActive = settings.provider.type === 'custom'
  const nimStatus = modelsLoading
    ? { kind: 'loading' as const, text: 'Connecting to NVIDIA NIM…' }
    : models.length > 0
      ? { kind: 'ok' as const, text: `Connected · ${models.length} models` }
      : modelsError
        ? { kind: 'error' as const, text: modelsError }
        : { kind: 'idle' as const, text: 'Add your API key to load models.' }

  return (
    <div className="cdx-settings">
      <nav className="cdx-settings__nav" role="tablist" aria-label="Settings sections">
        <h1 className="cdx-settings__title">Settings</h1>
        {TABS.map((t) => {
          const Icon = t.icon
          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={`cdx-settings__tab ${tab === t.id ? 'active' : ''}`}
              onClick={() => setTab(t.id)}
            >
              <Icon size={15} />
              <span>{t.label}</span>
            </button>
          )
        })}
        <div className="cdx-settings__saveind">
          {saving ? (
            <>
              <Loader2 className="cdx-spin" size={12} /> Saving…
            </>
          ) : savedAt ? (
            <>
              <Check size={12} /> Saved
            </>
          ) : null}
        </div>
      </nav>

      <div className="cdx-settings__content" role="tabpanel">
        {tab === 'provider' && (
          <Section title="Provider" subtitle="Model provider and inference parameters.">
            <div className="cdx-provider-presets" role="group" aria-label="Provider presets">
              <button
                type="button"
                className={`cdx-preset ${nimActive ? 'active' : ''}`}
                aria-pressed={nimActive}
                onClick={() => {
                  // Switching provider invalidates the stored model + subagent
                  // model (they belong to the previous provider); reset to auto so
                  // the new provider's own default resolves instead of sending an
                  // unknown id that would 404 in every workspace. Skip the reset on
                  // a no-op click (already NVIDIA).
                  const switching = settings.provider.type !== 'nvidia'
                  setBaseUrlDraft(NIM_BASE_URL)
                  void commit({
                    provider: {
                      type: 'nvidia',
                      baseURL: NIM_BASE_URL,
                      wireFormat: 'openai',
                      ...(switching ? { model: '', subAgentModel: '' } : {})
                    }
                  })
                }}
              >
                <span className="cdx-preset__icon cdx-preset__icon--nim"><Cpu size={16} /></span>
                <span className="cdx-preset__body">
                  <span className="cdx-preset__name">NVIDIA NIM</span>
                  <span className="cdx-preset__meta">integrate.api.nvidia.com</span>
                </span>
              </button>
              <button
                type="button"
                className={`cdx-preset ${customActive ? 'active' : ''}`}
                aria-pressed={customActive}
                onClick={() => {
                  // Preserve an existing custom endpoint; only reset to the
                  // neutral default when switching away from NVIDIA's fixed URL
                  // or the 9Router gateway.
                  const nextBase = isNimBase(settings.provider.baseURL) || isOpencodeBase(settings.provider.baseURL)
                    ? OPENROUTER_BASE_URL
                    : settings.provider.baseURL
                  // Reset the stored model when the provider identity actually
                  // changes (type nvidia/opencode→custom, or the base URL changes) so a
                  // now-invalid id can't be sent to the new endpoint.
                  const switching =
                    settings.provider.type !== 'custom' || nextBase !== settings.provider.baseURL
                  setBaseUrlDraft(nextBase)
                  void commit({
                    provider: {
                      type: 'custom',
                      baseURL: nextBase,
                      wireFormat: 'auto',
                      ...(switching ? { model: '', subAgentModel: '' } : {})
                    }
                  })
                }}
              >
                <span className="cdx-preset__icon"><Sparkles size={16} /></span>
                <span className="cdx-preset__body">
                  <span className="cdx-preset__name">Custom / OpenRouter</span>
                  <span className="cdx-preset__meta">Any OpenAI-compatible endpoint</span>
                </span>
              </button>
              <button
                type="button"
                className={`cdx-preset ${opencodeActive ? 'active' : ''}`}
                aria-pressed={opencodeActive}
                onClick={() => {
                  // OpenCode inference (Console). Pins the documented base; the
                  // model catalog is public but chat needs a Console Bearer key
                  // (free models bill $0). Reset stored models on switch so a
                  // previous provider's id can't 404 the new endpoint.
                  const switching = settings.provider.type !== 'opencode' || settings.provider.baseURL !== OPENCODE_BASE_URL
                  setBaseUrlDraft(OPENCODE_BASE_URL)
                  void commit({
                    provider: {
                      type: 'opencode',
                      baseURL: OPENCODE_BASE_URL,
                      wireFormat: 'auto',
                      ...(switching ? { model: '', subAgentModel: '' } : {})
                    }
                  })
                }}
              >
                <span className="cdx-preset__icon"><Cpu size={16} /></span>
                <span className="cdx-preset__body">
                  <span className="cdx-preset__name">OpenCode</span>
                  <span className="cdx-preset__meta">opencode.ai/inference · free models $0</span>
                </span>
              </button>
            </div>
            {nimActive && (
              <div className={`cdx-nim-status cdx-nim-status--${nimStatus.kind}`} role="status">
                {nimStatus.kind === 'loading' ? (
                  <Loader2 size={14} className="cdx-spin" />
                ) : nimStatus.kind === 'ok' ? (
                  <Check size={14} />
                ) : nimStatus.kind === 'error' ? (
                  <AlertTriangle size={14} />
                ) : (
                  <Key size={14} />
                )}
                <span className="cdx-nim-status__text">{nimStatus.text}</span>
                <button
                  type="button"
                  className="cdx-nim-status__refresh"
                  onClick={() => void loadModels()}
                  disabled={modelsLoading}
                  title="Refresh models"
                  aria-label="Refresh models"
                >
                  <RefreshCw size={13} className={modelsLoading ? 'cdx-spin' : ''} />
                </button>
              </div>
            )}
            <SecretField
              label="API Key"
              hint="Stored locally and encrypted. Leave blank to keep the saved key; the box empties once a new key is saved."
              saved={isSecretSet(settings.provider.apiKey)}
              placeholder="sk-or-…"
              revealable
              onCommit={(v) => commit({ provider: { apiKey: v } })}
            />
            <Field
              label="Base URL"
              hint={
                nimActive
                  ? 'Locked to NVIDIA NIM’s hosted inference endpoint.'
                  : opencodeActive
                    ? 'Model list is public; chat needs a Console key (opencode.ai/console) — free models bill $0, paid need credits. Jev uses /systemone, which Codexa does not speak.'
                    : 'Any OpenAI-compatible endpoint (must expose /models and /messages).'
              }
            >
              <input
                className="cdx-input"
                value={nimActive ? NIM_BASE_URL : baseUrlDraft}
                placeholder="https://your-provider.example/v1"
                disabled={nimActive}
                readOnly={nimActive}
                onChange={(e) => setBaseUrlDraft(e.target.value)}
                onBlur={() => {
                  if (nimActive) return
                  const saved = settings.provider.baseURL
                  const v = baseUrlDraft.trim()
                  // Clearing the box is not "no endpoint" (nothing is saved for
                  // an empty value) — put the saved URL back rather than leaving
                  // an empty box that looks like the setting was wiped.
                  if (!v) {
                    setBaseUrlDraft(saved)
                    return
                  }
                  // A new endpoint has its own models — reset the stored model +
                  // subagent model to auto so a stale id isn't sent to it.
                  if (v !== saved) {
                    void commit({ provider: { baseURL: v, model: '', subAgentModel: '' } })
                      .then((ok) => {
                        if (!ok) setBaseUrlDraft(saved)
                      })
                      .catch((err) => {
                        swallow(err, 'ui.settings_commit_base_url_failed')
                        setBaseUrlDraft(saved)
                      })
                  }
                }}
              />
            </Field>
            <Field
              label="Model"
              hint={
                modelsError
                  ? modelsError
                  : chatModels.length > 0
                    ? `${chatModels.length} models available — start typing to search (or paste any id). Refresh re-fetches the provider's current list.`
                    : 'Auto-fetched from your provider. Refresh to load the list, or type a model id.'
              }
            >
              <div className="cdx-model-row">
                {/* Searchable combobox: type to filter hundreds of models, or
                    paste an id the provider hasn't listed. Picking a suggestion
                    (an exact id match) commits immediately; free text commits on
                    blur / Enter so a partial id is never saved. */}
                <input
                  className="cdx-input"
                  list={modelListId}
                  value={modelDraft}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={
                    chatModels.length > 0
                      ? `Type to search ${chatModels.length} models (e.g. muse)…`
                      : 'Set API key + Base URL, then Refresh'
                  }
                  onChange={(e) => {
                    const v = e.target.value
                    setModelDraft(v)
                    // An exact id match means the user chose a suggestion.
                    if (chatModels.some((m) => m.id === v) && v !== settings.provider.model) {
                      void commit({ provider: { model: v } })
                    }
                  }}
                  onBlur={() => {
                    const saved = settings.provider.model
                    const v = modelDraft.trim()
                    if (v !== saved) {
                      void commit({ provider: { model: v } })
                        .then((ok) => {
                          if (!ok) setModelDraft(saved)
                        })
                        .catch((err) => {
                          swallow(err, 'ui.settings_commit_model_failed')
                          setModelDraft(saved)
                        })
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur()
                  }}
                />
                <datalist id={modelListId}>
                  {chatModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.contextLength ? `${Math.round(m.contextLength / 1000)}k` : ''}
                      {m.vision ? ' · vision' : ''}
                    </option>
                  ))}
                </datalist>
                <button
                  className="cdx-model-refresh"
                  onClick={() => { void loadModels().catch((err) => swallow(err, 'ui.settings_list_models_manual_failed')) }}
                  disabled={modelsLoading}
                  aria-label="Refresh model list"
                  title="Fetch models from the provider"
                >
                  {modelsLoading ? <Loader2 size={14} className="cdx-spin" /> : <RefreshCw size={14} />}
                </button>
              </div>
            </Field>
            <Field
              label="Delegated model (optional)"
              hint="Empty inherits the orchestrator's effective model. Choose a chat model to use as the default for new subagents; individual agents can still override it in their Team panel."
            >
              <div className="cdx-model-row">
                <input
                  className="cdx-input"
                  list={subAgentModelListId}
                  value={subAgentModelDraft}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={chatModels.length > 0 ? 'Inherit orchestrator model' : 'Set API key + Base URL, then Refresh'}
                  onChange={(e) => {
                    const v = e.target.value
                    setSubAgentModelDraft(v)
                    if (chatModels.some((m) => m.id === v) && v !== settings.provider.subAgentModel) {
                      void commit({ provider: { subAgentModel: v } })
                    }
                  }}
                  onBlur={() => {
                    const saved = settings.provider.subAgentModel
                    const v = subAgentModelDraft.trim()
                    if (v !== saved) {
                      void commit({ provider: { subAgentModel: v } })
                        .then((ok) => { if (!ok) setSubAgentModelDraft(saved) })
                        .catch((err) => {
                          swallow(err, 'ui.settings_commit_subagent_model_failed')
                          setSubAgentModelDraft(saved)
                        })
                    }
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                />
                <datalist id={subAgentModelListId}>
                  {chatModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.contextLength ? `${Math.round(m.contextLength / 1000)}k` : ''}
                      {m.vision ? ' · vision' : ''}
                    </option>
                  ))}
                </datalist>
              </div>
            </Field>
            <Field label="API format" hint="How to talk to this provider. Auto picks Anthropic for OpenRouter/Anthropic URLs, OpenAI-compatible otherwise.">
              <select
                className="cdx-input"
                value={settings.provider.wireFormat}
                onChange={(e) => commit({ provider: { wireFormat: e.target.value as typeof settings.provider.wireFormat } })}
              >
                <option value="auto">Auto-detect</option>
                <option value="anthropic">Anthropic (/messages)</option>
                <option value="openai">OpenAI-compatible (/chat/completions)</option>
              </select>
            </Field>
            <Field
              // Reads the DRAFT so the number tracks the thumb while dragging —
              // the committed value only updates once, on release.
              label={`Max output tokens — ${maxTokensSlider.draft === 0 ? 'Auto (model decides)' : maxTokensSlider.draft}`}
              hint="Auto lets the agent/model use its full output budget. Set a number to cap it."
            >
              <div className="cdx-model-row">
                <input
                  className="cdx-range"
                  type="range"
                  min={0}
                  max={65536}
                  step={1024}
                  value={maxTokensSlider.draft}
                  onChange={(e) => maxTokensSlider.onChange(Number(e.target.value))}
                  // One save per DRAG, not per step. Pointer-up covers the mouse /
                  // touch drag, key-up the arrow keys, blur the tab-away.
                  onPointerUp={() => {
                    const v = maxTokensSlider.commitNow()
                    if (v !== null) void commit({ provider: { maxTokens: v } })
                  }}
                  onKeyUp={() => {
                    const v = maxTokensSlider.commitNow()
                    if (v !== null) void commit({ provider: { maxTokens: v } })
                  }}
                  onBlur={() => {
                    const v = maxTokensSlider.commitNow()
                    if (v !== null) void commit({ provider: { maxTokens: v } })
                  }}
                />
                <button
                  className="cdx-model-refresh"
                  style={{ width: 'auto', padding: '0 12px', fontSize: 12 }}
                  onClick={() => commit({ provider: { maxTokens: settings.provider.maxTokens === 0 ? 8192 : 0 } })}
                  title="Toggle automatic output length"
                >
                  {settings.provider.maxTokens === 0 ? 'Set cap' : 'Auto'}
                </button>
              </div>
            </Field>
            <Field label={`Temperature — ${temperatureSlider.draft.toFixed(2)}`}>
              <input
                className="cdx-range"
                type="range"
                min={0}
                max={2}
                step={0.05}
                value={temperatureSlider.draft}
                onChange={(e) => temperatureSlider.onChange(Number(e.target.value))}
                onPointerUp={() => {
                  const v = temperatureSlider.commitNow()
                  if (v !== null) void commit({ provider: { temperature: v } })
                }}
                onKeyUp={() => {
                  const v = temperatureSlider.commitNow()
                  if (v !== null) void commit({ provider: { temperature: v } })
                }}
                onBlur={() => {
                  const v = temperatureSlider.commitNow()
                  if (v !== null) void commit({ provider: { temperature: v } })
                }}
              />
            </Field>
            <ToggleField
              label="Prompt caching"
              hint="Send provider prompt-cache hints so the large system prompt + tool schemas aren't re-billed every step — cuts input-token cost dramatically on long runs (Anthropic cache_control; OpenAI-compatible endpoints cache automatically)."
              checked={settings.provider.promptCache}
              onChange={(v) => commit({ provider: { promptCache: v } })}
            />
            <Field
              label="Prompt cache lifetime"
              hint="Anthropic cache TTL. 1h keeps the cache warm across think-pauses and tool runs (writes ~2×, reads ~0.1×, so it pays off after ~3 reuses); 5m is the provider default. Ignored when caching is off or on OpenAI-compatible endpoints."
            >
              <select
                className="cdx-input"
                value={settings.provider.promptCacheTtl}
                onChange={(e) => commit({ provider: { promptCacheTtl: e.target.value as '5m' | '1h' } })}
              >
                <option value="1h">1 hour (recommended)</option>
                <option value="5m">5 minutes (provider default)</option>
              </select>
            </Field>
            {nimActive && (
              <NimCapabilityPanel
                models={models}
                activeModel={settings.provider.model}
                onPick={(id) => void commit({ provider: { model: id } })}
              />
            )}
          </Section>
        )}

        {tab === 'voice' && (
          <Section title="Voice" subtitle="Local by default — everything runs offline. You can independently send speech-to-text and/or the voice (TTS) to your own Chatterbox GPU server (Kaggle): pick the STT source and the TTS engine below — they share one server connection.">
            <ToggleField
              label="Enable voice"
              hint="Master switch. When off, the island mic, wake word, and spoken replies are all disabled."
              checked={settings.voice.enabled}
              onChange={(v) => commit({ voice: { enabled: v } })}
            />
            <VoiceStudio voice={settings.voice} commit={commit} />
            <ToggleField
              label="Auto-greet on island"
              hint="When you switch to the island, the agent greets you and starts listening automatically — no mic click."
              checked={settings.voice.islandWelcome}
              onChange={(v) => commit({ voice: { islandWelcome: v } })}
            />
            <ToggleField
              label={'Wake word ("Hey Jarvis")'}
              hint="Always-listening, fully offline (openWakeWord). Say “Hey Jarvis”, then your request — hands-free."
              checked={settings.voice.wakeWord}
              onChange={(v) => commit({ voice: { wakeWord: v } })}
            />
            <ToggleField
              label="Barge-in"
              hint="Talk over a reply to stop it and take the floor. On by default; three echo-cancellation layers keep the assistant from interrupting itself. Turn off only if your mic still self-triggers."
              checked={settings.voice.bargeIn}
              onChange={(v) => commit({ voice: { bargeIn: v } })}
            />
            <ToggleField
              label="Earcons (sound cues)"
              hint="Short offline chimes for listening, done, and errors — instant audible acknowledgement."
              checked={settings.voice.earcons}
              onChange={(v) => commit({ voice: { earcons: v } })}
            />
            <Field
              label={`Mic sensitivity — ${micSensitivitySlider.draft.toFixed(2)}×`}
              hint="Microphone gain for the island's voice detection. 1× is normal; raise it if a quiet mic never trips listening, lower it if loud sounds clip or self-trigger. Takes effect on the next capture start. 0.5–2×."
            >
              <input
                className="cdx-range"
                type="range"
                min={0.5}
                max={2}
                step={0.05}
                value={micSensitivitySlider.draft}
                onChange={(e) => micSensitivitySlider.onChange(Number(e.target.value))}
                onPointerUp={() => {
                  const v = micSensitivitySlider.commitNow()
                  if (v !== null) void commit({ voice: { micSensitivity: v } })
                }}
                onKeyUp={() => {
                  const v = micSensitivitySlider.commitNow()
                  if (v !== null) void commit({ voice: { micSensitivity: v } })
                }}
                onBlur={() => {
                  const v = micSensitivitySlider.commitNow()
                  if (v !== null) void commit({ voice: { micSensitivity: v } })
                }}
              />
            </Field>
            <Field
              label="Speech-to-text source"
              hint="Where your speech is transcribed — chosen INDEPENDENTLY of the TTS engine above. Local runs offline on your CPU. Cloud uses your Chatterbox GPU server (set the endpoint in the engine panel above) for faster, higher-quality transcription, and falls back to local automatically if the server is unreachable."
            >
              <select
                className="cdx-input"
                value={settings.voice.sttSource}
                onChange={(e) => commit({ voice: { sttSource: e.target.value === 'cloud' ? 'cloud' : 'local' } })}
              >
                <option value="local">Local — offline Whisper (default)</option>
                <option value="cloud">Cloud — Chatterbox GPU server (falls back to local)</option>
              </select>
            </Field>
            {/* The `.en` group is a LANGUAGE commitment, not a size choice — same
                weights class, English only. Grouping them apart is the whole point:
                picking one silently forces every conversation into English, because
                the voice takes its language from the script of the text it is given,
                and an English-only ear can only ever produce English text. */}
            <Field
              label="STT model (local source)"
              hint="The LOCAL faster-whisper model — used when Speech-to-text source is Local (falls back to whisper.cpp). Multilingual models understand Hindi and English — the .en models understand English ONLY, whatever voice you pick. Cloud STT uses the model configured on the server instead. Run 'Measure all ears' below to see what each one costs on this CPU before choosing — `small` and above can saturate the machine."
            >
              <select
                className="cdx-input"
                value={settings.voice.sttModel}
                onChange={(e) => commit({ voice: { sttModel: e.target.value } })}
              >
                <optgroup label="Multilingual — Hindi + English">
                  <option value="tiny">tiny — fastest, roughest</option>
                  <option value="base">base — fast (recommended)</option>
                  <option value="small">small — more accurate (best for Hindi) — heavy on CPU</option>
                  <option value="medium">medium — slower, accurate — very heavy on CPU</option>
                  <option value="large-v3">large-v3 — best, slowest — far too heavy for this CPU</option>
                </optgroup>
                <optgroup label="English only — cannot transcribe Hindi">
                  <option value="tiny.en">tiny.en — fastest</option>
                  <option value="base.en">base.en — fast</option>
                  <option value="small.en">small.en — more accurate — heavy on CPU</option>
                  <option value="medium.en">medium.en — slower, accurate — very heavy on CPU</option>
                </optgroup>
              </select>
            </Field>
            <NumberField
              label="Endpoint silence (ms)"
              hint="Silence after you stop talking before your words are sent. Shorter = snappier replies. If you were only pausing, keep talking: the reply waits and your next words take it over, so a short value never cuts you off. 250–5000."
              value={settings.voice.endpointMs}
              min={250}
              max={5000}
              onCommit={(n) => commit({ voice: { endpointMs: n } })}
            />
            <NumberField
              label="Max clip length (ms)"
              hint="Hard cap on one recorded utterance so a stuck mic can't record forever. 5000–60000."
              value={settings.voice.maxSegmentMs}
              min={5000}
              max={60000}
              onCommit={(n) => commit({ voice: { maxSegmentMs: n } })}
            />
            <NumberField
              label="STT timeout (ms)"
              hint="Per-utterance transcription timeout. Larger Whisper models need more time. 15000–180000."
              value={settings.voice.sttTimeoutMs}
              min={15000}
              max={180000}
              onCommit={(n) => commit({ voice: { sttTimeoutMs: n } })}
            />
          </Section>
        )}

        {tab === 'voice' && (
          <Section title="Voice calls" subtitle="When an agent may ring your paired Android phone, and for how long. Takes effect on the next call — never interrupts a live one.">
            <ToggleField
              label="Agent-initiated calls"
              hint="Master switch. When off, every agent call request is refused with an explanation — the agent carries on without calling."
              checked={settings.calls.agentCallsEnabled}
              onChange={(v) => commit({ calls: { agentCallsEnabled: v } })}
            />
            <Field
              label="Workspaces allowed to call"
              hint="Comma-separated workspace ids (e.g. assistant, code). Empty = every workspace may call. Unknown ids are ignored."
            >
              <input
                className="cdx-input"
                value={(settings.calls.allowedWorkspaces ?? []).join(', ')}
                placeholder="empty = all workspaces"
                onBlur={(e) => {
                  const list = e.target.value.split(',').map((w) => w.trim()).filter((w) => w.length > 0)
                  void commit({ calls: { allowedWorkspaces: list } })
                }}
              />
            </Field>
            <ToggleField
              label="Quiet hours"
              hint="Suppress agent calls during a local-time window, e.g. overnight. Urgent calls still wait unless the bypass below is on."
              checked={settings.calls.quietHours !== null}
              onChange={(v) => commit({ calls: { quietHours: v ? { start: 22, end: 7 } : null } })}
            />
            {settings.calls.quietHours !== null && (
              <>
                <NumberField
                  label="Quiet from (hour, 0–23)"
                  hint="Local hour calls stop being placed. 22 = 10pm."
                  value={settings.calls.quietHours.start}
                  min={0}
                  max={23}
                  onCommit={(n) => commit({ calls: { quietHours: { start: n, end: settings.calls.quietHours?.end ?? 7 } } })}
                />
                <NumberField
                  label="Quiet until (hour, 0–23)"
                  hint="Local hour calls resume. 7 = 7am. A window like 22→7 wraps past midnight."
                  value={settings.calls.quietHours.end}
                  min={0}
                  max={23}
                  onCommit={(n) => commit({ calls: { quietHours: { start: settings.calls.quietHours?.start ?? 22, end: n } } })}
                />
                <ToggleField
                  label="Urgent calls bypass quiet hours"
                  hint="Off by default: an agent that can mark everything urgent has no quiet hours at all."
                  checked={settings.calls.allowUrgentBypassQuietHours}
                  onChange={(v) => commit({ calls: { allowUrgentBypassQuietHours: v } })}
                />
              </>
            )}
            <NumberField
              label="Max concurrent calls"
              hint="How many calls may hold audio at once; extras queue. 1–8."
              value={settings.calls.maxConcurrentCalls}
              min={1}
              max={8}
              onCommit={(n) => commit({ calls: { maxConcurrentCalls: n } })}
            />
            <NumberField
              label="Max call duration (minutes)"
              hint="A live call is ended after this long. 1–240 minutes."
              value={Math.round(settings.calls.maxCallDurationMs / 60_000)}
              min={1}
              max={240}
              onCommit={(n) => commit({ calls: { maxCallDurationMs: n * 60_000 } })}
            />
            <NumberField
              label="Cooldown between calls (seconds)"
              hint="Minimum gap between two agent calls in one workspace. 0 = no cooldown."
              value={Math.round(settings.calls.cooldownMs / 1000)}
              min={0}
              max={3600}
              onCommit={(n) => commit({ calls: { cooldownMs: n * 1000 } })}
            />
            <NumberField
              label="Rate limit: max calls"
              hint="At most this many agent calls per workspace in the window below, regardless of priority. 1–1000."
              value={settings.calls.rateLimitMax}
              min={1}
              max={1000}
              onCommit={(n) => commit({ calls: { rateLimitMax: n } })}
            />
            <NumberField
              label="Rate limit window (minutes)"
              hint="Sliding window for the cap above. 1–1440 minutes."
              value={Math.round(settings.calls.rateLimitWindowMs / 60_000)}
              min={1}
              max={1440}
              onCommit={(n) => commit({ calls: { rateLimitWindowMs: n * 60_000 } })}
            />
            <NumberField
              label="Ring timeout (seconds)"
              hint="How long the phone rings before it counts as missed. 5–300 seconds."
              value={Math.round(settings.calls.ringTimeoutMs / 1000)}
              min={5}
              max={300}
              onCommit={(n) => commit({ calls: { ringTimeoutMs: n * 1000 } })}
            />
            <ToggleField
              label="Retain call transcripts"
              hint="When off, no transcript rows are stored at all — the conversation still happens, but nothing is kept."
              checked={settings.calls.retainTranscripts}
              onChange={(v) => commit({ calls: { retainTranscripts: v } })}
            />
          </Section>
        )}

        {tab === 'voice' && (
          <CallsPanel />
        )}

        {tab === 'appearance' && (
          <Section title="Appearance" subtitle="Theme, accent color and motion preferences.">
            <Field label="Theme" hint="Dark is the default. System follows your operating system's light/dark preference.">
              <select
                className="cdx-input"
                value={settings.appearance.theme}
                onChange={(e) =>
                  void commit({ appearance: { theme: e.target.value as typeof settings.appearance.theme } })
                }
                aria-label="Theme"
              >
                <option value="dark">Dark</option>
                <option value="light">Light</option>
                <option value="system">System</option>
              </select>
            </Field>
            <AccentField value={settings.appearance.accent} onCommit={(v) => commit({ appearance: { accent: v } })} />
            <ToggleField
              label="Reduced motion"
              hint="Minimize animations across the app."
              checked={settings.appearance.reducedMotion}
              onChange={(v) => commit({ appearance: { reducedMotion: v } })}
            />
            <Field label="Island mode">
              <select
                className="cdx-input"
                value={settings.island.mode}
                onChange={(e) => {
                  const mode = e.target.value as typeof settings.island.mode
                  // Applies the mode to the island window (and persists it).
                  codexa
                    .setIslandMode(mode)
                    .catch((err) => pushToast(`Couldn't switch the island: ${errorText(err, 'unknown error')}`, 'error'))
                  void commit({ island: { mode } })
                }}
              >
                <option value="hidden">Hidden</option>
                <option value="compact">Compact</option>
                <option value="persistent">Persistent</option>
              </select>
            </Field>
          </Section>
        )}

        {tab === 'telegram' && (
          <Section title="Telegram" subtitle="Control the Telegram bot bridge.">
            <ToggleField
              label="Enable Telegram bot"
              checked={settings.telegram.enabled}
              onChange={(v) => commit({ telegram: { enabled: v } })}
            />
            <SecretField
              label="Bot token"
              hint="Stored locally and encrypted. Leave blank to keep the saved token; the box empties once a new token is saved."
              saved={isSecretSet(settings.telegram.botToken)}
              placeholder="123456:ABC-…"
              onCommit={(v) => commit({ telegram: { botToken: v } })}
            />
            <DangerousToggleField
              label="Answer everyone (disable allowlist)"
              confirmLabel="CONFIRM: answer EVERY Telegram user?"
              hint="DANGEROUS: serves every Telegram user who finds the bot. Leave off and add owner chat ids below. Requires a second confirming click."
              checked={settings.telegram.allowAll}
              onChange={(v) => commit({ telegram: { allowAll: v } })}
              onConfirmed={() => pushToast('Allowlist disabled — anyone can now drive this agent', 'error')}
            />
            <ListField
              label="Allowed chat ids"
              hint="Numeric Telegram chat ids permitted to drive the agent. Empty + allowlist on is fail-closed (the first sender is auto-paired)."
              placeholder="123456789"
              items={settings.telegram.allowedChatIds.map(String)}
              onAdd={(raw) => {
                const n = Number(raw)
                if (!Number.isInteger(n)) {
                  pushToast('Enter a numeric chat id', 'error')
                  return
                }
                if (settings.telegram.allowedChatIds.includes(n)) return
                void commit({ telegram: { allowedChatIds: [...settings.telegram.allowedChatIds, n] } })
              }}
              onRemove={(value) => {
                const n = Number(value)
                void commit({ telegram: { allowedChatIds: settings.telegram.allowedChatIds.filter((id) => id !== n) } })
              }}
            />
          </Section>
        )}

        {tab === 'whatsapp' && (
          <Section title="WhatsApp" subtitle="Control the WhatsApp bridge and its contact allowlist.">
            <ToggleField
              label="Enable WhatsApp bridge"
              hint="Master switch for the WhatsApp channel."
              checked={settings.whatsapp.enabled}
              onChange={(v) => commit({ whatsapp: { enabled: v } })}
            />
            <ToggleField
              label="Auto-reply"
              hint="When off, inbound messages are logged but not auto-answered."
              checked={settings.whatsapp.autoReply}
              onChange={(v) => commit({ whatsapp: { autoReply: v } })}
            />
            <DangerousToggleField
              label="Answer everyone (disable allowlist)"
              confirmLabel="CONFIRM: answer EVERY WhatsApp contact?"
              hint="DANGEROUS: auto-answers every contact who messages you. Leave off and add JIDs below. Requires a second confirming click."
              checked={settings.whatsapp.allowAll}
              onChange={(v) => commit({ whatsapp: { allowAll: v } })}
              onConfirmed={() => pushToast('Allowlist disabled — anyone can now drive this agent', 'error')}
            />
            <ListField
              label="Allowed contacts (JIDs)"
              hint="Bare WhatsApp JIDs (e.g. 15551234567@s.whatsapp.net) allowed to drive the agent. Empty + allowlist on is fail-closed."
              placeholder="15551234567@s.whatsapp.net"
              items={settings.whatsapp.allowedJids}
              onAdd={(raw) => {
                const jid = raw.trim()
                if (!jid || settings.whatsapp.allowedJids.includes(jid)) return
                void commit({ whatsapp: { allowedJids: [...settings.whatsapp.allowedJids, jid] } })
              }}
              onRemove={(value) => {
                void commit({ whatsapp: { allowedJids: settings.whatsapp.allowedJids.filter((j) => j !== value) } })
              }}
            />
            <TextField
              label="Group agent tag"
              hint='Mention this in a group (e.g. "@jarvis do X" or "@jarvis_message do X") to summon the agent. "@jarvis_hold" pauses it there; "@jarvis_resume" brings it back.'
              value={settings.whatsapp.agentTag}
              placeholder="jarvis"
              onCommit={(v) => commit({ whatsapp: { agentTag: v.trim() } })}
            />
            <ToggleField
              label="Let anyone summon the agent in groups"
              hint="Off (recommended): only YOU can @-tag the agent in a group. On: any participant can summon it."
              checked={settings.whatsapp.groupAllowAnyone}
              onChange={(v) => commit({ whatsapp: { groupAllowAnyone: v } })}
            />
            <NumberField
              label="Group context depth"
              hint="How many recent group messages seed the agent when summoned (0–500, default 500 = full thread). DMs always carry the full conversation; later turns add everything since the last reply."
              value={settings.whatsapp.groupContextDepth}
              min={0}
              max={500}
              onCommit={(n) => commit({ whatsapp: { groupContextDepth: n } })}
            />
          </Section>
        )}

        {tab === 'search' && (
          <Section title="Search" subtitle="Free, unlimited web search via a local SearXNG instance — no API keys, no rate limits.">
            <ToggleField
              label="Enable web search"
              hint="Master switch for the parallel_web_search tool."
              checked={settings.search.enabled}
              onChange={(v) => commit({ search: { enabled: v } })}
            />
            <TextField
              label="SearXNG endpoint"
              hint="Local SearXNG JSON API. The host is added to the SSRF allow-list so only this local target is reachable."
              value={settings.search.endpoint}
              placeholder="http://localhost:8888"
              onCommit={(v) => commit({ search: { endpoint: v } })}
            />
            <TextField
              label="Default engines"
              hint="Optional comma-list of SearXNG engines (empty = all engines)."
              value={settings.search.engines}
              placeholder="google,brave,duckduckgo"
              onCommit={(v) => commit({ search: { engines: v } })}
            />
            <NumberField
              label="Max results per query"
              hint="Cap on results returned per query (1–50). The agent may request fewer."
              value={settings.search.maxResults}
              min={1}
              max={50}
              onCommit={(n) => commit({ search: { maxResults: n } })}
            />
            <TextField
              label="Crawl4AI endpoint"
              hint="Local Crawl4AI extraction engine for web_extract (rendered, boilerplate-free markdown). Empty disables it and web_extract falls back to direct fetch."
              value={settings.search.extractEndpoint}
              placeholder="http://localhost:11235"
              onCommit={(v) => commit({ search: { extractEndpoint: v } })}
            />
            <SecretField
              label="Crawl4AI token"
              hint="Stored locally and encrypted. Auto-generated when the managed container launches; paste your own container's token if you run Crawl4AI yourself."
              saved={isSecretSet(settings.search.extractToken)}
              placeholder="paste the Crawl4AI API token"
              revealable
              onCommit={(v) => commit({ search: { extractToken: v } })}
            />
          </Section>
        )}

        {tab === 'memory' && (
          <>
          <Section title="Memory" subtitle="Conversation memory and the local embedding layer that makes recall match by meaning, not just keywords.">
            <ToggleField
              label="Semantic recall (local embeddings)"
              hint="Blend a LOCAL embedding-similarity score into knowledge recall so relevant facts surface even when worded differently. Fully offline (BAAI/bge-small-en-v1.5) — no provider, no cost. Off or uninstalled ⇒ pure keyword recall."
              checked={settings.limits.semanticRecall}
              onChange={(v) => commit({ limits: { semanticRecall: v } })}
            />
            <ToggleField
              label="Knowledge fabric (Qdrant ingest)"
              hint="Optional. Ingests conversation content into a LOCAL Qdrant vector index (free, local embeddings) — recall itself runs on the built-in SQLite graph either way. Off by default; self-disabling when unreachable. The LightRAG graph leg costs your connected model's tokens and has no query door wired yet, so it ships off (knowledgeFabric.lightrag.ingest in settings.json) and is only worth enabling with a cheap dedicated model. Turn the fabric on only after npm run setup:knowledge-fabric."
              checked={settings.knowledgeFabric.enabled}
              onChange={(v) => commit({ knowledgeFabric: { enabled: v } })}
            />
            <TextField
              label="Qdrant URL"
              hint="Local Qdrant instance (loopback). Collection defaults to codexa_knowledge."
              value={settings.knowledgeFabric.qdrant.url}
              placeholder="http://127.0.0.1:6333"
              onCommit={(v) => commit({ knowledgeFabric: { qdrant: { url: v } } })}
            />
            <TextField
              label="LightRAG host:port"
              hint="Local LightRAG server (managed sidecar when autostart is on)."
              value={`${settings.knowledgeFabric.lightrag.host}:${settings.knowledgeFabric.lightrag.port}`}
              placeholder="127.0.0.1:9621"
              onCommit={(v) => {
                const [host, port] = v.split(':')
                commit({
                  knowledgeFabric: {
                    lightrag: {
                      ...(host?.trim() ? { host: host.trim() } : {}),
                      ...(port && Number.isFinite(Number(port)) ? { port: Number(port) } : {})
                    }
                  }
                })
              }}
            />
            <NumberField
              label="Knowledge context budget (tokens)"
              hint="Token budget for the cross-session knowledge block pinned into the prompt. Larger = more recall, higher cost."
              value={settings.limits.knowledgeContextTokenBudget}
              min={0}
              max={8000}
              onCommit={(n) => commit({ limits: { knowledgeContextTokenBudget: n } })}
            />
            <NumberField
              label="Past-experience budget (tokens)"
              hint="Token budget for the prior successes/failures block. 0 disables it."
              value={settings.limits.experienceTokenBudget}
              min={0}
              max={4000}
              onCommit={(n) => commit({ limits: { experienceTokenBudget: n } })}
            />
          </Section>
          <Section
            title="Cloud embeddings (future)"
            subtitle="Reserved for a future integration. Today semantic recall runs on the LOCAL offline embedder (384-dim); no ingestion or retrieval path embeds through a cloud provider yet — this section configures the shared registry (and the Test connection button exercises it) but changing the provider here alone does NOT affect recall and does not re-index. Sources are always archived first — an embedding outage never loses a message."
          >
            <Field label="Embedding provider" hint="Local = built-in offline model (384-dim, no key, no cost). Cloud providers need a key + matching dimension.">
              <select
                className="cdx-input"
                value={settings.embeddings.provider}
                onChange={(e) =>
                  commit({ embeddings: { provider: e.target.value as SettingsType['embeddings']['provider'] } })
                }
              >
                <option value="local">Local (offline, default)</option>
                <option value="openai">OpenAI</option>
                <option value="azure-openai">Azure OpenAI</option>
                <option value="voyage">Voyage AI</option>
                <option value="cohere">Cohere</option>
                <option value="ollama">Ollama (local server)</option>
                <option value="custom">Custom (OpenAI-compatible)</option>
              </select>
            </Field>
            {settings.embeddings.provider !== 'local' && (
              <>
                <TextField
                  label="Embedding model"
                  hint="Model id for the provider (e.g. text-embedding-3-small, voyage-3, embed-english-v3.0, nomic-embed-text)."
                  value={settings.embeddings.model}
                  placeholder="text-embedding-3-small"
                  onCommit={(v) => commit({ embeddings: { model: v.trim() || 'text-embedding-3-small' } })}
                />
                <SecretField
                  label="API key"
                  hint="Stored locally and encrypted, never logged. Leave blank to keep the saved key (Ollama needs none)."
                  saved={isSecretSet(settings.embeddings.apiKey)}
                  placeholder="sk-…"
                  revealable
                  onCommit={(v) => commit({ embeddings: { apiKey: v } })}
                />
                <TextField
                  label="Base URL (optional)"
                  hint="Custom endpoint. Blank ⇒ provider default (Azure: your resource endpoint; Ollama: http://localhost:11434)."
                  value={settings.embeddings.baseUrl}
                  placeholder="https://api.openai.com"
                  onCommit={(v) => commit({ embeddings: { baseUrl: v.trim() } })}
                />
                {settings.embeddings.provider === 'azure-openai' && (
                  <TextField
                    label="Deployment id"
                    hint="Azure OpenAI deployment name for the embedding model."
                    value={settings.embeddings.deploymentId}
                    placeholder="text-embedding-3-small"
                    onCommit={(v) => commit({ embeddings: { deploymentId: v.trim() } })}
                  />
                )}
                <NumberField
                  label="Vector dimension"
                  hint="Must match the model's output (e.g. 1536 for text-embedding-3-small, 1024 for Voyage/Cohere, 384 for local). Mismatched writes are refused — changing models requires a re-index."
                  value={settings.embeddings.dim}
                  min={1}
                  max={8192}
                  onCommit={(n) => commit({ embeddings: { dim: n } })}
                />
                <NumberField
                  label="Batch size"
                  hint="Texts per embed request. Lower it on rate-limit errors."
                  value={settings.embeddings.batchSize}
                  min={1}
                  max={2048}
                  onCommit={(n) => commit({ embeddings: { batchSize: n } })}
                />
                <ToggleField
                  label="Local fallback"
                  hint="Fall back to the local embedder + lexical retrieval when the cloud provider is unreachable. Off ⇒ retrieval waits for the cloud (not recommended)."
                  checked={settings.embeddings.localFallback}
                  onChange={(v) => commit({ embeddings: { localFallback: v } })}
                />
                <ToggleField
                  label="Allow insecure (non-HTTPS) endpoint"
                  hint="Only for private-network endpoints (e.g. LAN Ollama over HTTP). Never enable for public providers — keys would travel in cleartext."
                  checked={settings.embeddings.allowInsecure}
                  onChange={(v) => commit({ embeddings: { allowInsecure: v } })}
                />
                <div style={{ display: 'flex', gap: 10, marginTop: 14, alignItems: 'center', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="cdx-btn"
                    disabled={embedTesting}
                    onClick={() => void handleTestEmbeddings()}
                  >
                    {embedTesting ? 'Testing connection…' : 'Test connection'}
                  </button>
                  <button
                    type="button"
                    className="cdx-btn"
                    disabled={reindexing}
                    onClick={() => void handleReindex()}
                  >
                    {reindexing ? 'Re-indexing graph…' : 'Re-index Knowledge Graph'}
                  </button>
                  {embedTestResult && (
                    <span
                      style={{
                        padding: '4px 8px',
                        borderRadius: 4,
                        fontSize: 12,
                        background: embedTestResult.reachable ? 'rgba(34, 197, 94, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                        color: embedTestResult.reachable ? '#22c55e' : '#ef4444'
                      }}
                    >
                      {embedTestResult.reachable
                        ? `Connected (${embedTestResult.latencyMs}ms, dim: ${embedTestResult.dim})`
                        : `Failed: ${embedTestResult.error || 'unreachable'}`}
                    </span>
                  )}
                  {reindexResult && (
                    <span style={{ fontSize: 12, opacity: 0.85 }}>{reindexResult}</span>
                  )}
                </div>
                {embedStats && (
                  <div style={{ marginTop: 10, fontSize: 12, opacity: 0.75 }}>
                    Embedding provider stats: {Number(embedStats.calls ?? 0)} calls, {Number(embedStats.successes ?? 0)} successes, avg latency: {Number(embedStats.avgLatencyMs ?? 0)}ms
                  </div>
                )}
              </>
            )}
          </Section>
          </>
        )}

        {tab === 'computer' && (
          <Section
            title="Computer control"
            subtitle="How the agent controls your machine. Native desktop control (apps, windows, mouse, keyboard, screenshots, AT-SPI element reads) runs through the external Cua Driver MCP server — the agent opens it on demand with computer_use_start."
          >
            <ToggleField
              label="Enable computer control"
              hint="Master switch. When on, the agent can start Cua Driver and drive the desktop with its mcp__cua-driver__* tools. It works in the background (AT-SPI + XTEST), without taking over your cursor or keyboard focus. When off, computer_use_start refuses to launch it."
              checked={settings.computerUse.enabled}
              onChange={(v) => commit({ computerUse: { enabled: v } })}
            />
            {/* No shell toggle: Cua Driver runs in its standard mode, which has no
                shell, and the old "Allow shell commands" switch was not wired to
                anything — flipping it changed nothing while claiming to grant the
                highest-risk capability. The agent's own shell is run_command. */}
            <p className="cdx-field__hint">
              Requires a Linux desktop session and the <code>cua-driver</code> binary, installed once with{' '}
              <code>curl -fsSL https://cua.ai/driver/install.sh | bash</code>. If it is missing, computer_use_start
              replies with that command; <code>cua-driver doctor</code> checks the daemon and display. Ask the
              assistant to control your computer and it opens the driver automatically.
            </p>
          </Section>
        )}

        {tab === 'code' && (
          <Section title="Code Workspace" subtitle="Layout defaults and change-review behaviour for the Code workspace.">
            <Field label="Default layout">
              <select
                className="cdx-input"
                value={settings.code.defaultLayout}
                onChange={(e) => {
                  const defaultLayout = e.target.value as typeof settings.code.defaultLayout
                  void commit({ code: { defaultLayout } })
                }}
              >
                <option value="default">Default — rail, sidebar, editor, agent, terminal</option>
                <option value="developer">Developer — hide the agent panel</option>
                <option value="agent">Agent — hide sidebar + terminal, widen the agent column</option>
              </select>
            </Field>
            <p className="cdx-hint">Applied to projects that don&rsquo;t yet have their own saved layout. Per-project layouts always win.</p>
            <Field label="Change review">
              <select
                className="cdx-input"
                value={settings.code.reviewDefault}
                onChange={(e) => {
                  const reviewDefault = e.target.value as typeof settings.code.reviewDefault
                  void commit({ code: { reviewDefault } })
                }}
              >
                <option value="review">Always review agent changes (per-file approve/reject)</option>
                <option value="auto-approved">Auto-approve (review UI remains available)</option>
              </select>
            </Field>
            <ToggleField
              label="Code Mode"
              hint="Load MCP tools on demand in the Code workspace: the agent sees a short index of MCP tools and loads only the one it needs, instead of loading every MCP tool at once. Off = previous behaviour. Takes effect on the next run — no restart needed."
              checked={settings.code.codeMode}
              onChange={(v) => commit({ code: { codeMode: v } })}
            />
          </Section>
        )}
        {tab === 'shortcuts' && (
          <Section title="Keyboard shortcuts" subtitle="Remap the command palette shortcut. The other shortcuts are fixed for now — they are listed in Help.">
            <TextField
              label={`Command palette key — ${settings.shortcuts.palette.key ? formatShortcut(effectiveShortcut('palette', settings.shortcuts)) : 'Disabled'}`}
              hint="One character (the key itself, without Ctrl/Cmd). Leave empty to disable the shortcut entirely. Takes effect immediately — no restart needed."
              value={settings.shortcuts.palette.key}
              placeholder="k"
              onCommit={(v) => {
                const key = v.trim().toLowerCase()
                // Empty disables the shortcut. Anything longer than one
                // character is not a key the handler can match — reject it so
                // the box reverts instead of silently binding its first char.
                if (key === '') return commit({ shortcuts: { palette: { ...settings.shortcuts.palette, key: '' } } })
                if (key.length !== 1) return Promise.resolve(false)
                return commit({ shortcuts: { palette: { ...settings.shortcuts.palette, key } } })
              }}
            />
            <ToggleField
              label="Require Ctrl / Cmd"
              hint="On — the shortcut needs Ctrl (Linux/Windows) or Cmd (macOS) plus the key. Off — the key alone opens the palette (it will not fire while you are typing)."
              checked={settings.shortcuts.palette.mod}
              onChange={(mod) => commit({ shortcuts: { palette: { ...settings.shortcuts.palette, mod } } })}
            />
            {(settings.shortcuts.palette.key !== 'k' || settings.shortcuts.palette.mod !== true) && (
              <button
                type="button"
                className="cdx-btn"
                onClick={() => commit({ shortcuts: { palette: { key: 'k', mod: true } } })}
              >
                Reset to Ctrl/Cmd+K
              </button>
            )}
          </Section>
        )}
        {tab === 'about' && (
          <Section title="About Codexa" subtitle="Personal AI desktop assistant.">
            <p className="cdx-about__text">
              Codexa is a local-first AI assistant that can see, think, and build for you. The renderer talks to the
              backend exclusively through a typed bridge.
            </p>
            <div className="cdx-about__grid">
              {/* An empty model id means "let the provider pick" — say so instead of a blank card. */}
              <AboutCard title="Provider" value={settings.provider.model || 'Auto (provider default)'} />
              <AboutCard title="Island" value={settings.island.mode} />
            </div>
            <ToggleField
              label="Check for updates on launch"
              hint="Poll the configured feed shortly after each launch and show a banner when a newer version exists. Detection only — nothing is ever downloaded or installed. Off (or an empty feed URL) means the app never contacts the feed."
              checked={settings.updates.checkOnLaunch}
              onChange={(v) => commit({ updates: { checkOnLaunch: v } })}
            />
            <Field label="Update channel" hint="Which release track to check against.">
              <select
                className="cdx-input"
                value={settings.updates.channel}
                onChange={(e) => commit({ updates: { channel: e.target.value as 'stable' | 'beta' } })}
              >
                <option value="stable">Stable</option>
                <option value="beta">Beta</option>
              </select>
            </Field>
            <NumberField
              label="Re-check interval (hours)"
              hint="Also re-check every N hours while running. 0 = check only on launch. Max 168 (weekly)."
              value={settings.updates.intervalHours}
              min={0}
              max={168}
              onCommit={(n) => commit({ updates: { intervalHours: n } })}
            />
            <TextField
              label="Update feed URL"
              hint="JSON manifest endpoint to poll. Empty (default) disables update checks entirely — the app never calls an unconfigured host."
              value={settings.updates.feedUrl}
              placeholder="https://your-endpoint.example/latest.json"
              onCommit={(v) => commit({ updates: { feedUrl: v.trim() } })}
            />
          </Section>
        )}
      </div>
    </div>
  )
}

function Section({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="cdx-section">
      <header className="cdx-section__head">
        <h2 className="cdx-section__title">{title}</h2>
        {subtitle && <p className="cdx-section__subtitle">{subtitle}</p>}
      </header>
      <div className="cdx-section__body">{children}</div>
    </section>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  // Associate the visible label with its control so screen readers announce the
  // field name and clicking the label focuses the input. When the single child
  // element already carries an id we reuse it; otherwise we inject a generated
  // one and point htmlFor at it.
  const autoId = useId()
  const el = isValidElement(children) ? (children as ReactElement<{ id?: string }>) : null
  const id = el?.props.id ?? autoId
  const control = el && el.props.id === undefined ? cloneElement(el, { id }) : children
  return (
    <div className="cdx-field">
      <label className="cdx-field__label" htmlFor={el ? id : undefined}>{label}</label>
      {control}
      {hint && <p className="cdx-field__hint">{hint}</p>}
    </div>
  )
}

function ToggleField({
  label,
  hint,
  checked,
  onChange
}: {
  label: string
  hint?: string
  checked: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <div className="cdx-field cdx-field--row">
      <div className="cdx-field__rowtext">
        <label className="cdx-field__label">{label}</label>
        {hint && <p className="cdx-field__hint">{hint}</p>}
      </div>
      <Toggle checked={checked} onChange={onChange} label={label} />
    </div>
  )
}

/**
 * A toggle whose ON state is dangerous (audit MEDIUM: `telegram/whatsapp.allowAll`
 * flipped to "serve EVERYONE" with a single click). Turning it ON requires TWO
 * deliberate clicks: the first ARMS the field (label swaps to an explicit
 * confirmation, auto-disarms after 10s so a stray tap can't linger armed), the
 * second commits. Turning OFF is always one click — making the system SAFER must
 * never be harder. No dialog/modal, so nothing can overlap or trap focus.
 */
function DangerousToggleField({
  label,
  confirmLabel,
  hint,
  checked,
  onChange,
  onConfirmed
}: {
  label: string
  confirmLabel: string
  hint?: string
  checked: boolean
  onChange: (v: boolean) => void
  onConfirmed?: () => void
}) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(false), 10_000)
    return () => clearTimeout(timer)
  }, [armed])
  // Disarm whenever the setting flips under us (e.g. saved by another surface).
  useEffect(() => {
    if (checked) return
    setArmed(false)
  }, [checked])
  const handle = (next: boolean): void => {
    if (!next) {
      setArmed(false)
      onChange(false)
      return
    }
    if (!armed) {
      setArmed(true)
      return
    }
    setArmed(false)
    onChange(true)
    onConfirmed?.()
  }
  return (
    <ToggleField
      label={armed ? confirmLabel : label}
      hint={hint}
      checked={checked}
      onChange={handle}
    />
  )
}

function AboutCard({ title, value }: { title: string; value: string }) {
  return (
    <div className="cdx-about__card">
      <span className="cdx-about__card-title">{title}</span>
      <span className="cdx-about__card-value">{value}</span>
    </div>
  )
}

/**
 * Numeric setting with a local draft committed on blur, clamped to the schema's
 * [min, max] so a mid-typing keystroke never persists an out-of-bounds value
 * (which zod would reject). Mirrors the baseURL draft-on-blur pattern. Re-seeds
 * from `value` when the persisted setting changes underneath it.
 */
function NumberField({
  label,
  hint,
  value,
  min,
  max,
  onCommit
}: {
  label: string
  hint?: string
  value: number
  min?: number
  max?: number
  /** May resolve `false` when the save was rejected — the draft then reverts. */
  onCommit: (n: number) => void | Promise<boolean>
}) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => {
    setDraft(String(value))
  }, [value])
  const flush = (): void => {
    // An emptied box is "no value", not zero: `Number('')` is 0, so clearing a
    // field used to save its MINIMUM (e.g. "Max results" → 1).
    const n = draft.trim() === '' ? Number.NaN : Number(draft)
    if (!Number.isFinite(n)) {
      setDraft(String(value))
      return
    }
    let next = Math.round(n)
    if (min != null) next = Math.max(min, next)
    if (max != null) next = Math.min(max, next)
    setDraft(String(next))
    if (next === value) return
    const saved = onCommit(next)
    if (saved instanceof Promise) {
      void saved
        .then((ok) => {
          if (!ok) setDraft(String(value))
        })
        .catch((err) => {
          swallow(err, 'ui.settings_number_field_commit_failed', { label })
          setDraft(String(value))
        })
    }
  }
  return (
    <Field label={label} hint={hint}>
      <input
        className="cdx-input"
        type="number"
        min={min}
        max={max}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={flush}
      />
    </Field>
  )
}

/**
 * One capability pill — three honest states mirroring the resolver's contract:
 * `true` = supported, `false` = KNOWN not-supported, `undefined` = unknown
 * (never a fabricated negative). Rendered muted for the unknown case.
 */
function CapPill({ icon, label, state }: { icon: ReactElement; label: string; state?: boolean }) {
  const mod = state === true ? 'on' : state === false ? 'off' : 'unknown'
  const title =
    state === true ? `${label}: supported` : state === false ? `${label}: not supported` : `${label}: unknown`
  return (
    <span className={`cdx-cap-pill cdx-cap-pill--${mod}`} title={title}>
      {icon}
      <span>{label}</span>
    </span>
  )
}

/** Format a context window as `128K` / `~200K` / `1M`, marking inferred sizes. */
function formatContext(m: ModelInfo): string | null {
  if (!m.contextLength) return null
  const n = m.contextLength
  const size = n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M` : `${Math.round(n / 1000)}K`
  return `${m.contextInferred ? '~' : ''}${size}`
}

/** A single model card: name, id, context badge, and (for chat models) the
 *  capability pills + reasoning-effort ladder, plus a "use this model" action. */
function NimModelCard({
  m,
  active,
  onPick
}: {
  m: ModelInfo
  active: boolean
  onPick: (id: string) => void
}) {
  const ctx = formatContext(m)
  const isChat = (m.kind ?? 'chat') === 'chat'
  const efforts = (m.efforts ?? []).filter((e) => e !== 'off')
  return (
    <div className={`cdx-nim-card ${active ? 'active' : ''}`}>
      <div className="cdx-nim-card__top">
        <span className="cdx-nim-card__name" title={m.id}>{m.name}</span>
        {active && <Check size={14} className="cdx-nim-card__check" />}
      </div>
      <span className="cdx-nim-card__id">{m.id}</span>
      <div className="cdx-nim-card__ctx">
        {ctx ? (
          <span
            className="cdx-nim-ctx"
            title={m.contextInferred ? 'Inferred context window' : 'Provider-reported context window'}
          >
            {ctx} context{m.contextInferred ? ' (est.)' : ''}
          </span>
        ) : (
          <span className="cdx-nim-ctx cdx-nim-ctx--unknown">context unknown</span>
        )}
      </div>
      {isChat && (
        <div className="cdx-nim-caps">
          <CapPill icon={<Eye size={12} />} label="Vision" state={m.vision} />
          <CapPill icon={<Volume2 size={12} />} label="Audio" state={m.audio} />
          <CapPill icon={<Video size={12} />} label="Video" state={m.video} />
          <CapPill icon={<Brain size={12} />} label="Reasoning" state={m.reasoning} />
        </div>
      )}
      {isChat && m.reasoning && efforts.length > 0 && (
        <div className="cdx-nim-efforts" aria-label="Reasoning effort levels">
          {efforts.map((e) => (
            <span key={e} className="cdx-nim-effort">{e}</span>
          ))}
        </div>
      )}
      <button type="button" className="cdx-nim-use" onClick={() => onPick(m.id)} disabled={active}>
        {active ? 'In use' : 'Use this model'}
      </button>
    </div>
  )
}

/**
 * Live capability display for the active NIM provider. Lists every fetched model
 * grouped by kind (Chat / Image / Embedding / Rerank) with a search filter. All
 * data comes straight from `ModelInfo` (resolved by the provider layer), so what
 * the user sees is exactly what the agent will honor — accurate, not hardcoded.
 */
function NimCapabilityPanel({
  models,
  activeModel,
  onPick
}: {
  models: ModelInfo[]
  activeModel: string
  onPick: (id: string) => void
}) {
  const [query, setQuery] = useState('')
  if (models.length === 0) return null

  const q = query.trim().toLowerCase()
  const filtered = q ? models.filter((m) => `${m.name} ${m.id}`.toLowerCase().includes(q)) : models
  const KIND_ORDER: { key: NonNullable<ModelInfo['kind']>; label: string }[] = [
    { key: 'chat', label: 'Chat' },
    { key: 'image', label: 'Image' },
    { key: 'embedding', label: 'Embedding' },
    { key: 'rerank', label: 'Rerank' }
  ]
  const groups = KIND_ORDER.map((g) => ({
    ...g,
    items: filtered.filter((m) => (m.kind ?? 'chat') === g.key)
  })).filter((g) => g.items.length > 0)

  return (
    <div className="cdx-nim-panel">
      <div className="cdx-nim-panel__head">
        <h3 className="cdx-nim-panel__title"><Cpu size={14} /> Model capabilities</h3>
        <span className="cdx-nim-panel__sub">Live from your NIM catalog · {models.length} models</span>
      </div>
      {models.length > 6 && (
        <div className="cdx-vsearch cdx-nim-search">
          <Search size={14} />
          <input
            className="cdx-input"
            placeholder={`Search ${models.length} models…`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
      <div className="cdx-nim-groups">
        {groups.length === 0 ? (
          <span className="cdx-voice-empty">No models match “{query}”.</span>
        ) : (
          groups.map((g) => (
            <div key={g.key} className="cdx-nim-group">
              <div className="cdx-vgroup-head">
                {g.label}
                <span className="cdx-vgroup-count">{g.items.length}</span>
              </div>
              <div className="cdx-nim-grid">
                {g.items.map((m) => (
                  <NimModelCard key={m.id} m={m} active={m.id === activeModel} onPick={onPick} />
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

/**
 * Text setting with a local draft committed on blur, so a save doesn't fire on
 * every keystroke. Seeded from the persisted value and re-seeded on change.
 */
function TextField({
  label,
  hint,
  value,
  placeholder,
  onCommit
}: {
  label: string
  hint?: string
  value: string
  placeholder?: string
  /** May resolve `false` when the save was rejected — the draft then reverts. */
  onCommit: (v: string) => void | Promise<boolean>
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => {
    setDraft(value)
  }, [value])
  return (
    <Field label={label} hint={hint}>
      <input
        className="cdx-input"
        value={draft}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft === value) return
          const saved = onCommit(draft)
          // A rejected save left the box showing text that was never stored.
          if (saved instanceof Promise) {
            void saved
              .then((ok) => {
                if (!ok) setDraft(value)
              })
              .catch((err) => {
                swallow(err, 'ui.settings_text_field_commit_failed', { label })
                setDraft(value)
              })
          }
        }}
      />
    </Field>
  )
}

/**
 * A credential input. The renderer only ever holds the REDACTED value, so the
 * box starts empty with a "(saved)" placeholder, keeps what is typed in a local
 * draft, saves on blur, and empties once the save lands — the placeholder then
 * confirms it, and the typed secret does not linger on screen or in state. A
 * rejected save keeps the draft so nothing typed is lost.
 *
 * Why not TextField: fed the redacted value, it SHOWED `***` as if it were the
 * token, and editing that text saved `***abc` as the new credential.
 */
function SecretField({
  label,
  hint,
  saved,
  placeholder,
  revealable,
  onCommit
}: {
  label: string
  hint?: string
  /** A value is stored (the redacted copy is non-empty). */
  saved: boolean
  placeholder: string
  /** Offer a show/hide toggle. */
  revealable?: boolean
  onCommit: (v: string) => Promise<boolean>
}) {
  const [draft, setDraft] = useState('')
  const [show, setShow] = useState(false)
  const flush = (): void => {
    const v = draft.trim()
    if (!v) return
    void onCommit(v)
      .then((ok) => {
        // Only clear if nothing new was typed while the save was in flight.
        if (ok) setDraft((d) => (d.trim() === v ? '' : d))
      })
      .catch((err) => {
        swallow(err, 'ui.settings_secret_field_commit_failed', { label })
      })
  }
  const input = (
    <input
      className="cdx-input"
      type={revealable && show ? 'text' : 'password'}
      value={draft}
      placeholder={saved ? '•••••••• (saved)' : placeholder}
      autoComplete="off"
      spellCheck={false}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={flush}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
      }}
    />
  )
  return (
    <Field label={label} hint={hint}>
      {revealable ? (
        <div className="cdx-input-wrap">
          {input}
          <button
            type="button"
            className="cdx-input-icon"
            // Keep focus in the input: a blur here would save (and clear) the
            // draft the user is trying to look at.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setShow((v) => !v)}
            aria-label={show ? 'Hide key' : 'Show key'}
          >
            {show ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        </div>
      ) : (
        input
      )}
    </Field>
  )
}

/** `#rgb` / `#rrggbb` — what the accent box accepts (App renders the same shapes). */
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
const HEX6_RE = /^#[0-9a-f]{6}$/i

/**
 * Accent colour: live draft while picking or typing, ONE save once the value
 * settles. The colour picker streams an input event per pixel dragged and the
 * text box saved per keystroke — each one a disk write plus a settings broadcast,
 * and a half-typed `#1` was saved as the accent along the way.
 */
function AccentField({ value, onCommit }: { value: string; onCommit: (v: string) => void | Promise<boolean> }) {
  const [draft, setDraft] = useState(value)
  const timer = useRef<number | null>(null)
  useEffect(() => {
    setDraft(value)
  }, [value])
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    []
  )
  const change = (raw: string): void => {
    const v = raw.trim()
    setDraft(v)
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
    if (!HEX_COLOR_RE.test(v) || v.toLowerCase() === value.toLowerCase()) return
    timer.current = window.setTimeout(() => {
      timer.current = null
      void Promise.resolve(onCommit(v)).catch((err) => {
        swallow(err, 'ui.settings_accent_commit_failed')
      })
    }, 350)
  }
  return (
    <Field label="Accent color" hint="A hex colour (#rgb or #rrggbb). Saved a moment after you stop picking or typing.">
      <div className="cdx-accent-row">
        <input
          className="cdx-color"
          type="color"
          // A colour input only takes #rrggbb; show the saved colour while the
          // box holds anything else (a 3-digit or half-typed value).
          value={HEX6_RE.test(draft) ? draft : HEX6_RE.test(value) ? value : '#000000'}
          onChange={(e) => change(e.target.value)}
          aria-label="Accent color"
        />
        <input
          className="cdx-input"
          value={draft}
          spellCheck={false}
          onChange={(e) => change(e.target.value)}
          // Leaving an invalid value shows the saved colour again.
          onBlur={() => {
            if (!HEX_COLOR_RE.test(draft)) setDraft(value)
          }}
          aria-label="Accent color hex value"
        />
      </div>
    </Field>
  )
}

/**
 * A range setting that SAVES once per drag (see {@link useSliderDraft}) — the
 * rate / expressiveness sliders used to save on every step, i.e. up to ~40
 * writes and settings broadcasts per drag.
 */
function RangeField({
  label,
  hint,
  value,
  min,
  max,
  step,
  onCommit
}: {
  /** Label for the current (draft) value, so it tracks the thumb. */
  label: (v: number) => string
  hint?: string
  value: number
  min: number
  max: number
  step: number
  onCommit: (v: number) => void
}) {
  const slider = useSliderDraft(value)
  const done = (): void => {
    const v = slider.commitNow()
    if (v !== null) onCommit(v)
  }
  return (
    <Field label={label(slider.draft)} hint={hint}>
      <input
        className="cdx-range"
        type="range"
        min={min}
        max={max}
        step={step}
        value={slider.draft}
        onChange={(e) => slider.onChange(Number(e.target.value))}
        onPointerUp={done}
        onKeyUp={done}
        onBlur={done}
      />
    </Field>
  )
}

/**
 * Allowlist editor — renders the current entries as removable chips plus an
 * add-row. Values are displayed as strings; the parent validates/maps them
 * (numeric chat ids vs JIDs) and persists via `commit`.
 */
function ListField({
  label,
  hint,
  items,
  placeholder,
  onAdd,
  onRemove
}: {
  label: string
  hint?: string
  items: string[]
  placeholder?: string
  onAdd: (raw: string) => void
  onRemove: (value: string) => void
}) {
  const [draft, setDraft] = useState('')
  const add = (): void => {
    const v = draft.trim()
    if (!v) return
    onAdd(v)
    setDraft('')
  }
  return (
    <div className="cdx-field">
      <label className="cdx-field__label">{label}</label>
      <div className="cdx-list-editor">
        {items.length === 0 ? (
          <span className="cdx-list-empty">None yet.</span>
        ) : (
          items.map((it) => (
            <span key={it} className="cdx-list-chip">
              {it}
              <button type="button" onClick={() => onRemove(it)} aria-label={`Remove ${it}`}>
                ×
              </button>
            </span>
          ))
        )}
      </div>
      <div className="cdx-list-add">
        <input
          className="cdx-input"
          value={draft}
          placeholder={placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              add()
            }
          }}
        />
        <button
          className="cdx-model-refresh"
          style={{ width: 'auto', padding: '0 12px', fontSize: 12 }}
          type="button"
          onClick={add}
        >
          Add
        </button>
      </div>
      {hint && <p className="cdx-field__hint">{hint}</p>}
    </div>
  )
}

/** The remote engine id — kept in one place so the cloud panel + gating agree. */
const CLOUD_ENGINE_ID = 'chatterbox-cloud'

/**
 * VoiceStudio — the engine + voice control, built ENTIRELY from runtime
 * discovery (`getVoiceCatalog`). It lists the engines actually installed on this
 * machine, and each engine's real voices grouped by language with quality-grade
 * and downloaded badges, a search filter, live preview, and a rate control.
 * Nothing is hardcoded — a new local model shows up here automatically.
 */
function VoiceStudio({ voice, commit }: { voice: SettingsType['voice']; commit: (patch: DeepPartial<SettingsType>) => Promise<boolean> }) {
  const [catalog, setCatalog] = useState<VoiceEngineInfo[] | null>(null)
  // A failed discovery is reported as such; it used to become an empty catalog,
  // which rendered as "no engines installed" with no way to retry.
  const [catalogError, setCatalogError] = useState<string | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const reduce = useReducedMotion()

  const loadCatalog = useCallback(() => {
    if (!hasBridge) return
    setCatalogError(null)
    void codexa
      .getVoiceCatalog()
      .then(setCatalog)
      .catch((err) => {
        setCatalog((prev) => prev ?? [])
        setCatalogError(errorText(err, 'discovery failed'))
      })
  }, [])

  useEffect(() => {
    loadCatalog()
    return () => {
      try { audioRef.current?.pause() } catch (err) { swallow(err, 'ui.voice_audio_pause_failed') }
      try { window.speechSynthesis?.cancel() } catch (err) { swallow(err, 'ui.voice_synth_cancel_failed') }
    }
  }, [loadCatalog])

  const engines = catalog ?? []
  const active = engines.find((e) => e.id === voice.engine)
  const allVoices = active?.voices ?? []
  // The cloud engine keeps its selected voice in its own config block; local
  // engines keep it in the per-engine map. The voices the server DISCOVERS flow
  // through the SAME grid + preview as local voices, so it feels identical — the
  // panel below adds only the connection + model + parameter controls.
  const isCloud = voice.engine === CLOUD_ENGINE_ID
  const selected = isCloud
    ? voice.cloud.voice || allVoices[0]?.id || ''
    : voice.voices[voice.engine] || allVoices[0]?.id || ''

  const q = query.trim().toLowerCase()
  const filtered = q
    ? allVoices.filter((v) => `${v.label} ${v.lang ?? ''} ${v.id} ${v.grade ?? ''}`.toLowerCase().includes(q))
    : allVoices
  const groups = new Map<string, VoiceOption[]>()
  for (const v of filtered) {
    const key = v.lang ?? 'Other'
    const arr = groups.get(key) ?? []
    arr.push(v)
    groups.set(key, arr)
  }
  const orderedGroups = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)

  const setEngine = (id: string): void => void commit({ voice: { engine: id } })

  // Fallback candidates: every engine that can actually speak right now, minus
  // the remote one (it cannot fall back to itself) and the selected one. A
  // stored value that is no longer in this list (engine uninstalled) is still
  // rendered — silently rewriting it would erase a choice the user may want back
  // — but it is flagged, because the runtime will go quiet rather than guess.
  const fallbackChoices = engines.filter((e) => e.available && e.id !== CLOUD_ENGINE_ID && e.id !== voice.engine)
  const fallbackEngine = voice.ttsFallbackEngine || 'none'
  const fallbackStale =
    fallbackEngine !== 'none' && !engines.some((e) => e.id === fallbackEngine && e.available)

  const speakDemoFallback = (id: string): boolean => {
    if (typeof window === 'undefined' || !window.speechSynthesis) return false
    const v = allVoices.find((x) => x.id === id)
    try {
      window.speechSynthesis.cancel()
      const utter = new SpeechSynthesisUtterance(`Hi, I'm ${v?.label ?? id}. This is how I sound.`)
      utter.onend = () => setPlaying(null)
      utter.onerror = () => setPlaying(null)
      setPlaying(id)
      window.speechSynthesis.speak(utter)
      return true
    } catch (err) {
      swallow(err, 'ui.voice_demo_fallback_failed', { id })
      return false
    }
  }

  const preview = async (id: string): Promise<void> => {
    if (!hasBridge) return
    setPlaying(id)
    try {
      const url = await codexa.previewVoice(id)
      if (url) {
        const audio = audioRef.current ?? new Audio()
        audioRef.current = audio
        audio.src = url
        audio.onended = () => setPlaying(null)
        audio.onerror = () => { if (!speakDemoFallback(id)) setPlaying(null) }
        await audio.play().catch((err) => {
          swallow(err, 'ui.voice_preview_play_failed', { id })
          if (!speakDemoFallback(id)) setPlaying(null)
        })
        return
      }
      if (!speakDemoFallback(id)) {
        pushToast('This engine is unavailable — run: npm run setup:voice', 'info')
        setPlaying(null)
      }
    } catch (err) {
      swallow(err, 'ui.voice_preview_failed', { id })
      if (!speakDemoFallback(id)) setPlaying(null)
    }
  }

  const chooseVoice = (v: VoiceOption): void => {
    if (v.available === false) {
      pushToast(`${v.label} (${v.lang ?? 'this language'}) needs a language pack — ${v.install ?? 'run npm run setup:voice'}`, 'info')
      return
    }
    if (isCloud) void commit({ voice: { cloud: { voice: v.id } } })
    else void commit({ voice: { voices: { ...voice.voices, [voice.engine]: v.id } } })
    void preview(v.id).catch((err) => {
      swallow(err, 'ui.voice_preview_unhandled', { id: v.id })
      setPlaying(null)
    })
  }

  return (
    <div className="cdx-vstudio">
      <Field label="TTS engine" hint="Discovered from your machine. Unavailable engines need install (npm run setup:voice).">
        <div className="cdx-vengines">
          {catalogError && engines.length === 0 ? (
            <span className="cdx-voice-empty">
              <AlertTriangle size={14} /> Couldn’t discover voice engines: {catalogError}{' '}
              <button type="button" className="cdx-model-refresh" style={{ width: 'auto', padding: '0 10px', fontSize: 12 }} onClick={loadCatalog}>
                Retry
              </button>
            </span>
          ) : catalog === null ? (
            <span className="cdx-voice-empty"><Loader2 size={14} className="cdx-spin" /> Discovering engines…</span>
          ) : (
            engines.map((e) => {
              const isActive = e.id === voice.engine
              // The cloud engine earns availability by CONNECTING (below), not by a
              // terminal install — so it must stay selectable even while unavailable,
              // otherwise its connect panel could never be reached. Local engines that
              // need `npm run setup:voice` stay disabled until installed.
              const isCloudEngine = e.id === CLOUD_ENGINE_ID
              const selectable = e.available || isCloudEngine
              return (
                <button
                  key={e.id}
                  type="button"
                  className={`cdx-vengine ${isActive ? 'active' : ''} ${selectable ? '' : 'disabled'}`}
                  onClick={() => selectable && setEngine(e.id)}
                  disabled={!selectable}
                  title={e.available ? `${e.voices.length} voices` : isCloudEngine ? 'Configure and connect below' : e.error}
                  aria-pressed={isActive}
                >
                  {isActive && !reduce && (
                    <motion.span layoutId="vengine-active" className="cdx-vengine-bg" transition={{ type: 'spring', stiffness: 400, damping: 32 }} />
                  )}
                  <span className="cdx-vengine-label">{e.label}</span>
                  <span className="cdx-vengine-meta">
                    {e.available ? (
                      `${e.voices.length} voices`
                    ) : isCloudEngine ? (
                      'configure below'
                    ) : (
                      <><AlertTriangle size={11} /> not installed</>
                    )}
                  </span>
                </button>
              )
            })
          )}
        </div>
      </Field>

      {active && !active.available && !isCloud && (
        <p className="cdx-field__hint cdx-vwarn">{active.error}</p>
      )}

      {/* The TTS half of the cloud story. Speech-to-text has always fallen back to
          local Whisper when the server is down; speech did not, so a dead tunnel
          meant silence. The substitute is chosen from the same discovered catalog
          as the engine itself — which is the whole point: Kokoro speaks Hindi and
          Kitten does not, so only the user knows which trade-off they want. */}
      {isCloud && (
        <Field
          label="Fallback engine"
          hint="If the cloud server is unreachable, speak this line with the engine chosen here instead of going silent. It is retried per line, so a server that comes back is picked up on the next sentence. Leave as None to keep replies silent while the server is down."
        >
          <select
            className="cdx-input"
            value={fallbackEngine}
            onChange={(e) => commit({ voice: { ttsFallbackEngine: e.target.value } })}
          >
            <option value="none">None — stay silent while the server is down</option>
            {fallbackChoices.map((e) => (
              <option key={e.id} value={e.id}>{e.label}</option>
            ))}
          </select>
          {fallbackStale && (
            <p className="cdx-field__hint cdx-vwarn">
              The saved fallback “{voice.ttsFallbackEngine}” isn’t available right now — replies will go silent until it is installed or the cloud server answers.
            </p>
          )}
        </Field>
      )}

      {(isCloud || voice.sttSource === 'cloud') && (
        <CloudServerPanel cloud={voice.cloud} commit={commit} onConnected={loadCatalog} ttsCloud={isCloud} />
      )}

      {allVoices.length > 6 && (
        <div className="cdx-vsearch">
          <Search size={14} />
          <input
            className="cdx-input"
            placeholder={`Search ${allVoices.length} voices…`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}

      <div className="cdx-vgroups">
        {orderedGroups.length === 0 ? (
          <span className="cdx-voice-empty">
            {isCloud
              ? 'Connect to your server above to load its voice profiles.'
              : 'No voices — select an installed engine or run setup.'}
          </span>
        ) : (
          orderedGroups.map(([lang, vs]) => (
            <div key={lang} className="cdx-vgroup">
              <div className="cdx-vgroup-head">{lang}<span className="cdx-vgroup-count">{vs.length}</span></div>
              <motion.div
                className="cdx-voice-grid"
                initial={reduce ? false : 'hidden'}
                animate="show"
                variants={{ show: { transition: { staggerChildren: 0.015 } } }}
              >
                {vs.map((v) => (
                  <motion.button
                    key={v.id}
                    type="button"
                    className={`cdx-voice-chip ${selected === v.id ? 'active' : ''} ${v.available === false ? 'locked' : ''}`}
                    onClick={() => chooseVoice(v)}
                    aria-pressed={selected === v.id}
                    title={v.available === false ? v.install : undefined}
                    variants={{ hidden: { opacity: 0, y: 6 }, show: { opacity: 1, y: 0 } }}
                    whileHover={reduce || v.available === false ? undefined : { y: -1 }}
                    whileTap={reduce || v.available === false ? undefined : { scale: 0.97 }}
                  >
                    {v.available === false ? (
                      <Lock size={13} className="cdx-voice-lock" />
                    ) : playing === v.id ? (
                      <Volume2 size={14} className="cdx-spin-soft" />
                    ) : (
                      <Play size={14} />
                    )}
                    <span className="cdx-voice-name">{v.label}</span>
                    {v.grade && <span className={`cdx-voice-grade grade-${v.grade.charAt(0)}`}>{v.grade}</span>}
                    {v.gender && <span className="cdx-voice-gender">{v.gender === 'male' ? '♂' : '♀'}</span>}
                    {v.available === false && <span className="cdx-voice-needs">pack</span>}
                    {v.downloaded === false && v.available !== false && <Download size={11} className="cdx-voice-dl" />}
                    {selected === v.id && <Check size={13} className="cdx-voice-check" />}
                  </motion.button>
                ))}
              </motion.div>
            </div>
          ))
        )}
      </div>

      <RangeField
        label={(v) => `Speaking rate — ${v.toFixed(2)}×`}
        hint={isCloud ? 'Applies to local engines. Chatterbox pace is set by cfg weight below.' : 'Higher = faster speech.'}
        value={voice.rate}
        min={0.5}
        max={2}
        step={0.05}
        onCommit={(v) => void commit({ voice: { rate: v } })}
      />
      {voice.engine === 'piper' && (
        <RangeField
          label={(v) => `Expressiveness — ${v.toFixed(2)}`}
          hint="Piper only. 0 = flat/robotic, 1 = varied/expressive."
          value={voice.piperNoise}
          min={0}
          max={1}
          step={0.05}
          onCommit={(v) => void commit({ voice: { piperNoise: v } })}
        />
      )}

      {/* Latency + CPU measurement, on THIS machine. The pickers above are a
          preference; this is the evidence for it — every local candidate run
          against a ceiling and scored on sustained load, not just "is it
          realtime" (a model can be realtime and still saturate the CPU). */}
      <Field
        label="Measure latency & CPU"
        hint="Benchmark the installed voice engines and Whisper models on this machine against a CPU ceiling, then apply the winner with one click. Each candidate runs in its own process, sequentially, so the numbers aren't inflated by each other."
      >
        <VoiceBenchmarkPanel
          engines={engines}
          activeEngine={voice.engine}
          activeVoice={selected}
          activeSttModel={voice.sttModel}
          onApply={(patch) => {
            const vp: DeepPartial<SettingsType> = {}
            if (patch.sttModel) Object.assign(vp, { voice: { sttModel: patch.sttModel } })
            if (patch.engine) Object.assign(vp, { voice: { engine: patch.engine } })
            if (patch.voices) {
              Object.assign(vp, {
                voice: { voices: { ...voice.voices, ...patch.voices } }
              })
            }
            void commit(vp)
          }}
        />
      </Field>
    </div>
  )
}

/**
 * CloudServerPanel — every control for the remote Chatterbox-cloud engine.
 *
 * Connection details (endpoint + token) plus a Connect action that PROBES the
 * live server and renders the model/voice pickers and defaults ENTIRELY from
 * what the server reports — nothing hardcoded. Switching the model tells the
 * server to load it (a bare synth against an unloaded model fails), and the
 * expressiveness / cfg-weight sliders map to Chatterbox's own `exaggeration` /
 * `cfg_weight`. The agent's inline (…) numeric directives still override
 * expressiveness per sentence on the server, so these are the defaults.
 */
function CloudServerPanel({
  cloud,
  commit,
  onConnected,
  ttsCloud
}: {
  cloud: SettingsType['voice']['cloud']
  commit: (patch: DeepPartial<SettingsType>) => Promise<boolean>
  onConnected: () => void
  /** True when the CLOUD engine is the selected TTS voice. When false the panel
   *  is shown only because STT is set to cloud, so the TTS-only parameter
   *  controls (model/language/expressiveness) are hidden as irrelevant. */
  ttsCloud: boolean
}) {
  const [probe, setProbe] = useState<CloudTtsProbe | null>(null)
  const [busy, setBusy] = useState(false)

  const connect = useCallback(async () => {
    if (!hasBridge) return
    setBusy(true)
    try {
      const res = await codexa.probeCloudVoice()
      setProbe(res)
      if (res.ok) {
        pushToast(res.ready ? 'Connected — server ready.' : 'Server reachable; a model is still loading.', res.ready ? 'success' : 'warning')
        onConnected() // refresh the engine catalog so the cloud engine flips to available
      } else {
        pushToast(res.error || 'Could not connect to the cloud server.', 'error')
      }
    } catch (err) {
      swallow(err, 'ui.cloud_voice_probe_failed')
      pushToast(`Could not reach the cloud server: ${errorText(err, 'connection failed')}`, 'error')
    } finally {
      setBusy(false)
    }
  }, [onConnected])

  // Auto-connect when the panel opens with an endpoint already saved, so the
  // model list and voice profiles are fetched and shown without a manual click.
  useEffect(() => {
    if (hasBridge && cloud.endpoint.trim()) {
      void connect().catch((err) => swallow(err, 'ui.cloud_voice_autoconnect_failed'))
    }
    // once on open — connect() reads the latest config each time it runs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const switchModel = async (model: string): Promise<void> => {
    void commit({ voice: { cloud: { model } } })
    if (!hasBridge) return
    setBusy(true)
    try {
      const res = await codexa.applyCloudVoice({ model })
      setProbe(res)
      if (res.ok) onConnected() // refresh the voice grid for the newly loaded model
      else pushToast(res.error || 'Could not switch the server model.', 'error')
    } catch (err) {
      swallow(err, 'ui.cloud_voice_switch_model_failed', { model })
      pushToast(`Could not switch the server model: ${errorText(err, 'request failed')}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const models = probe?.models ?? []
  const languages = probe?.languages ?? {}
  const langCodes = Object.keys(languages)

  return (
    <div className="cdx-cloud-panel">
      <p className="cdx-field__hint">
        Connect a self-hosted Chatterbox server on your Kaggle/cloud GPU. ONE connection powers both cloud
        speech-to-text and cloud voice (TTS) — whichever you selected above. On connect it discovers the server's
        TTS models and voice profiles dynamically (nothing is hardcoded); the STT model is configured on the server.
      </p>
      <TextField
        label="API endpoint (base URL)"
        hint="The cloudflared tunnel URL from your Kaggle notebook (trailing slash trimmed)."
        value={cloud.endpoint}
        placeholder="https://xxxx.trycloudflare.com"
        onCommit={(v) => commit({ voice: { cloud: { endpoint: v.trim().replace(/\/+$/, '') } } })}
      />
      <SecretField
        label="Bearer token (API key)"
        hint="The token printed by the notebook, sent as Authorization: Bearer. It rotates each session — paste the new one here."
        saved={isSecretSet(cloud.token)}
        placeholder="paste the server token"
        onCommit={(v) => commit({ voice: { cloud: { token: v } } })}
      />

      <div className="cdx-cloud-actions">
        <button
          className="cdx-model-refresh"
          style={{ width: 'auto', padding: '0 12px', fontSize: 12 }}
          type="button"
          onClick={connect}
          disabled={busy || !cloud.endpoint.trim()}
        >
          {busy ? <Loader2 size={13} className="cdx-spin" /> : <RefreshCw size={13} />} Connect &amp; fetch
        </button>
        {probe && (
          <span className={`cdx-cloud-status ${probe.ok ? (probe.ready ? 'ok' : 'warn') : 'err'}`}>
            {probe.ok && probe.ready ? <Check size={13} /> : <AlertTriangle size={13} />}
            {probe.ok ? probe.detail || (probe.ready ? 'Ready' : 'Loading…') : probe.error}
          </span>
        )}
      </div>

      {!ttsCloud && (
        <p className="cdx-field__hint">
          This server also powers cloud <strong>speech-to-text</strong>. Voice (TTS) parameters — model, language,
          expressiveness — appear here when you also pick the Chatterbox cloud engine as your voice above.
        </p>
      )}

      {ttsCloud && models.length > 0 && (
        <Field label="Model" hint="Fetched live from the server. Switching loads it on the GPU.">
          <select className="cdx-input" value={cloud.model} onChange={(e) => switchModel(e.target.value)} disabled={busy}>
            {models.some((m) => m.id === cloud.model) ? null : <option value={cloud.model}>{cloud.model}</option>}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
                {m.loaded ? '' : ' (not loaded)'}
                {m.languages.length ? ` — ${m.languages.join(', ')}` : ''}
              </option>
            ))}
          </select>
        </Field>
      )}

      {ttsCloud && langCodes.length > 0 && (
        <Field label="Default language" hint="Devanagari text is auto-routed to Hindi regardless of this.">
          <select className="cdx-input" value={cloud.language} onChange={(e) => commit({ voice: { cloud: { language: e.target.value } } })}>
            {langCodes.some((c) => c === cloud.language) ? null : <option value={cloud.language}>{cloud.language}</option>}
            {langCodes.map((code) => (
              <option key={code} value={code}>{languages[code]} ({code})</option>
            ))}
          </select>
        </Field>
      )}

      {ttsCloud && (
        <RangeField
          label={(v) => `Expressiveness — ${v.toFixed(2)}`}
          hint="Chatterbox exaggeration; higher = more emotive. The agent's inline (…) directives still override this per sentence."
          value={cloud.exaggeration}
          min={0}
          max={1}
          step={0.05}
          onCommit={(v) => void commit({ voice: { cloud: { exaggeration: v } } })}
        />
      )}

      {ttsCloud && (
        <RangeField
          label={(v) => `CFG weight — ${v.toFixed(2)}`}
          hint="Lower = looser, faster pacing; higher = tighter adherence."
          value={cloud.cfgWeight}
          min={0}
          max={1}
          step={0.05}
          onCommit={(v) => void commit({ voice: { cloud: { cfgWeight: v } } })}
        />
      )}
    </div>
  )
}

/**
 * The desktop Calls panel: pairing, gateway state, paired phones, live call
 * state, and recent history. Lives in the Voice tab under the policy section.
 *
 * Everything here reads authoritative backend state (no local mirrors that can
 * drift): the list/devices reads happen on mount and refresh, and `onCallState`
 * pushes live transitions into the same rows.
 */
function CallsPanel() {
  const [gateway, setGateway] = useState<{ running: boolean; urls?: string[]; port?: number } | null>(null)
  const [pairCode, setPairCode] = useState<{ code: string; expiresAt: number } | null>(null)
  const [pairLabel, setPairLabel] = useState('Codexa phone')
  const [devices, setDevices] = useState<CallDeviceEntry[]>([])
  const [calls, setCalls] = useState<CallListEntry[]>([])
  const [live, setLive] = useState<CallStateChange | null>(null)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(() => {
    if (!hasBridge) {
      setLoading(false)
      return
    }
    setLoading(true)
    Promise.all([codexa.callGatewayInfo(), codexa.callList(25), codexa.callDevices()])
      .then(([g, list, devs]) => {
        setGateway(g.running ? { running: true, urls: (g as { urls?: string[] }).urls, port: (g as { port?: number }).port } : { running: false })
        setCalls(list ?? [])
        setDevices(devs ?? [])
      })
      .catch((err) => pushToast(`Couldn't load call state: ${errorText(err, 'unknown error')}`, 'error'))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => {
    refresh()
    if (!hasBridge) return
    // Live push: patch the matching history row in place, and hold the latest
    // change for the active-call banner. A transition for a call not yet in
    // the list refreshes — it raced the initial read.
    const unsub = codexa.onCallState((change) => {
      setLive(change)
      setCalls((prev) => {
        const idx = prev.findIndex((c) => c.callId === change.callId)
        if (idx < 0) {
          refresh()
          return prev
        }
        const next = [...prev]
        next[idx] = { ...next[idx]!, status: change.status }
        return next
      })
    })
    return () => unsub()
  }, [refresh])

  const mintCode = (): void => {
    if (!hasBridge) return
    codexa
      .createCallPairingCode(pairLabel.trim() || 'Codexa phone')
      .then((r) => {
        if ('error' in r) {
          pushToast(`Couldn't mint a pairing code: ${r.error}`, 'error')
          return
        }
        setPairCode({ code: r.code, expiresAt: r.expiresAt })
      })
      .catch((err) => pushToast(`Couldn't mint a pairing code: ${errorText(err, 'unknown error')}`, 'error'))
  }

  const hangUp = (callId: string): void => {
    if (!hasBridge) return
    codexa
      .callEnd(callId)
      .then(() => refresh())
      .catch((err) => pushToast(`Couldn't end the call: ${errorText(err, 'unknown error')}`, 'error'))
  }

  const liveCall = calls.find((c) => !['ended', 'rejected', 'missed', 'cancelled', 'failed'].includes(c.status))

  return (
    <Section title="Calls" subtitle="Pair your Android phone, see live call state, and browse recent history. State here is authoritative — it is the same backend the phone talks to.">
      {!hasBridge && <p className="cdx-field__hint">The app bridge is not connected.</p>}
      {loading && <p className="cdx-field__hint">Loading call state…</p>}
      {!loading && (
        <>
          <Field label="Gateway" hint={gateway?.running ? `Listening${gateway.port ? ` on port ${gateway.port}` : ''}. Your phone must reach one of these addresses.` : 'The voice gateway is not running — pairing and calls are unavailable.'}>
            <div>
              {(gateway?.urls ?? []).map((u) => (
                <div key={u}><code>{u}</code></div>
              ))}
              {!gateway?.running && <span>Not running</span>}
            </div>
          </Field>
          <Field label="Pair a phone" hint="Mint a single-use code (expires in 60s), then enter it in the Android app.">
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                className="cdx-input"
                value={pairLabel}
                onChange={(e) => setPairLabel(e.target.value)}
                placeholder="Phone label"
                style={{ maxWidth: 200 }}
              />
              <button className="cdx-btn" type="button" onClick={mintCode}>Mint pairing code</button>
              {pairCode && <code>{pairCode.code}</code>}
            </div>
          </Field>
          <Field label="Paired phones" hint="Phones the orchestrator can ring. Revocation happens on the phone (logout) — a revoked phone stops receiving rings.">
            <div>
              {devices.length === 0 && <span className="cdx-field__hint">No phones paired yet.</span>}
              {devices.map((d) => (
                <div key={d.deviceId}>
                  {d.label} <span className="cdx-field__hint">({d.platform}{d.lastSeenAt ? ` · seen ${new Date(d.lastSeenAt).toLocaleString()}` : ''})</span>
                </div>
              ))}
            </div>
          </Field>
          {liveCall && (
            <Field label="Live call" hint="Currently in flight. Hanging up here ends it everywhere, including the phone.">
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span>📞 {liveCall.purpose.summary} — <strong>{liveCall.status}</strong> ({liveCall.workspaceId})</span>
                <button className="cdx-btn" type="button" onClick={() => hangUp(liveCall.callId)}>Hang up</button>
              </div>
            </Field>
          )}
          {live && !liveCall && (
            <p className="cdx-field__hint">Last transition: {live.callId} → {live.status} ({live.event}).</p>
          )}
          <Field label="Recent calls" hint="Newest first, with how each call ended.">
            <div>
              {calls.length === 0 && <span className="cdx-field__hint">No calls yet.</span>}
              {calls.slice(0, 15).map((c) => (
                <div key={c.callId}>
                  {c.direction === 'agent_to_user' ? '📞 Agent → you' : '📱 You → agent'} · {c.workspaceId}
                  {' · '}{c.purpose.summary} · <strong>{c.status}</strong>
                  {c.endReason ? ` (${c.endReason.replace(/_/g, ' ')})` : ''}
                  {c.createdAt ? ` · ${new Date(c.createdAt).toLocaleString()}` : ''}
                </div>
              ))}
            </div>
          </Field>
          <button className="cdx-btn" type="button" onClick={refresh}>Refresh</button>
        </>
      )}
    </Section>
  )
}
