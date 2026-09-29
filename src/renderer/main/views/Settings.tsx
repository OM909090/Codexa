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
  Sparkles
} from 'lucide-react'
import type { ModelInfo, DeepPartial } from '@shared/ipc'
import type { VoiceOption, VoiceEngineInfo, CloudTtsProbe } from '@shared/types'
import { isSecretSet, type Settings as SettingsType } from '@shared/settings'
import { codexa, hasBridge } from '../lib/api'
import { errorText } from '../lib/format'
import { useSettings } from '../hooks/useSettings'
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
  | 'computer'
  | 'about'

const TABS: { id: TabId; label: string; icon: typeof Key }[] = [
  { id: 'provider', label: 'Provider', icon: Key },
  { id: 'voice', label: 'Voice', icon: Mic },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'telegram', label: 'Telegram', icon: Send },
  { id: 'whatsapp', label: 'WhatsApp', icon: MessageCircle },
  { id: 'search', label: 'Search', icon: Search },
  { id: 'computer', label: 'Computer', icon: Cpu },
  { id: 'about', label: 'About', icon: Info }
]

/** NVIDIA NIM's OpenAI-compatible inference endpoint (all hosted NIM models). */
const NIM_BASE_URL = 'https://integrate.api.nvidia.com/v1'
/** Neutral fallback for the "Custom / OpenRouter" preset. */
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
/** Is the active provider NVIDIA NIM? (matches the hosted-inference host). */
function isNimBase(url: string): boolean {
  return url.toLowerCase().includes('integrate.api.nvidia.com')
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
  const [modelDraft, setModelDraft] = useState('')
  const providerModel = settings?.provider.model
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
      } catch {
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
        modelRetry.current.timer = window.setTimeout(() => void loadModels(true), MODEL_RETRY_MS[i] ?? 8000)
      }
    },
    [clearModelRetry]
  )

  useEffect(() => {
    void loadModels()
    return () => clearModelRetry()
  }, [loadModels, clearModelRetry])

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

  const connSig = useRef<string | null>(null)
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onSettingsChanged((s) => {
      // `isSecretSet`, not the value: the renderer only sees a redacted copy, and
      // "a key is now present" is the part that changes what /models returns.
      const sig = `${s.provider.type}\u0000${s.provider.baseURL}\u0000${isSecretSet(s.provider.apiKey)}`
      if (connSig.current === sig) return
      connSig.current = sig
      void loadModels()
    })
    return () => unsub()
  }, [loadModels])

  // Re-fetch when the window regains focus — the natural moment after the user
  // starts or fixes the provider server in a terminal and returns to Codexa.
  useEffect(() => {
    if (!hasBridge) return
    const onFocus = (): void => void loadModels()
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
                className={`cdx-preset ${nimActive ? '' : 'active'}`}
                aria-pressed={!nimActive}
                onClick={() => {
                  // Preserve an existing custom endpoint; only reset to the
                  // neutral default when switching away from NVIDIA's fixed URL.
                  const nextBase = isNimBase(settings.provider.baseURL)
                    ? OPENROUTER_BASE_URL
                    : settings.provider.baseURL
                  // Reset the stored model when the provider identity actually
                  // changes (type nvidia→custom, or the base URL changes) so a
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
                    void commit({ provider: { baseURL: v, model: '', subAgentModel: '' } }).then((ok) => {
                      if (!ok) setBaseUrlDraft(saved)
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
                    if (v !== saved)
                      void commit({ provider: { model: v } }).then((ok) => {
                        if (!ok) setModelDraft(saved)
                      })
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur()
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
                  onClick={() => void loadModels()}
                  disabled={modelsLoading}
                  aria-label="Refresh model list"
                  title="Fetch models from the provider"
                >
                  {modelsLoading ? <Loader2 size={14} className="cdx-spin" /> : <RefreshCw size={14} />}
                </button>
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
              hint="The LOCAL faster-whisper model — used when Speech-to-text source is Local (falls back to whisper.cpp). Multilingual models understand Hindi and English — the .en models understand English ONLY, whatever voice you pick. Cloud STT uses the model configured on the server instead."
            >
              <select
                className="cdx-input"
                value={settings.voice.sttModel}
                onChange={(e) => commit({ voice: { sttModel: e.target.value } })}
              >
                <optgroup label="Multilingual — Hindi + English">
                  <option value="tiny">tiny — fastest, roughest</option>
                  <option value="base">base — fast (recommended)</option>
                  <option value="small">small — more accurate (best for Hindi)</option>
                  <option value="medium">medium — slower, accurate</option>
                  <option value="large-v3">large-v3 — best, slowest</option>
                </optgroup>
                <optgroup label="English only — cannot transcribe Hindi">
                  <option value="tiny.en">tiny.en — fastest</option>
                  <option value="base.en">base.en — fast</option>
                  <option value="small.en">small.en — more accurate</option>
                  <option value="medium.en">medium.en — slower, accurate</option>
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

        {tab === 'appearance' && (
          <Section title="Appearance" subtitle="Accent color and motion preferences.">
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
              hint="How many recent group messages the agent is given as context when summoned (0–100)."
              value={settings.whatsapp.groupContextDepth}
              min={0}
              max={100}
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
          </Section>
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
      void saved.then((ok) => {
        if (!ok) setDraft(String(value))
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
            void saved.then((ok) => {
              if (!ok) setDraft(value)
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
    void onCommit(v).then((ok) => {
      // Only clear if nothing new was typed while the save was in flight.
      if (ok) setDraft((d) => (d.trim() === v ? '' : d))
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
        if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur()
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
      void onCommit(v)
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
      try { audioRef.current?.pause() } catch { /* ignore */ }
      try { window.speechSynthesis?.cancel() } catch { /* ignore */ }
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
    } catch {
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
        await audio.play().catch(() => { if (!speakDemoFallback(id)) setPlaying(null) })
        return
      }
      if (!speakDemoFallback(id)) {
        pushToast('This engine is unavailable — run: npm run setup:voice', 'info')
        setPlaying(null)
      }
    } catch {
      if (!speakDemoFallback(id)) setPlaying(null)
    }
  }

  const chooseVoice = (v: VoiceOption): void => {
    if (v.available === false) {
      pushToast(`${v.label} (${v.lang ?? 'this language'}) needs a language pack — ${v.install ?? 'run npm run setup:voice'}`, 'info')
      return
    }
    if (isCloud) commit({ voice: { cloud: { voice: v.id } } })
    else commit({ voice: { voices: { ...voice.voices, [voice.engine]: v.id } } })
    void preview(v.id)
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
    } catch {
      pushToast('Could not reach the cloud server.', 'error')
    } finally {
      setBusy(false)
    }
  }, [onConnected])

  // Auto-connect when the panel opens with an endpoint already saved, so the
  // model list and voice profiles are fetched and shown without a manual click.
  useEffect(() => {
    if (hasBridge && cloud.endpoint.trim()) void connect()
    // once on open — connect() reads the latest config each time it runs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const switchModel = async (model: string): Promise<void> => {
    commit({ voice: { cloud: { model } } })
    if (!hasBridge) return
    setBusy(true)
    try {
      const res = await codexa.applyCloudVoice({ model })
      setProbe(res)
      if (res.ok) onConnected() // refresh the voice grid for the newly loaded model
      else pushToast(res.error || 'Could not switch the server model.', 'error')
    } catch {
      pushToast('Could not switch the server model.', 'error')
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
