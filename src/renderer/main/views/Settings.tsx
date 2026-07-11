import { useCallback, useEffect, useRef, useState } from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import {
  Key,
  Mic,
  Palette,
  Send,
  ShieldCheck,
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
  Lock
} from 'lucide-react'
import type { ModelInfo, DeepPartial } from '@shared/ipc'
import type { VoiceOption, VoiceEngineInfo } from '@shared/types'
import type { ApprovalPolicy, Settings as SettingsType } from '@shared/settings'
import { codexa, hasBridge } from '../lib/api'
import { useSettings } from '../hooks/useSettings'
import { pushToast } from '../components/Toast'
import { Toggle } from '../components/Toggle'
import './Settings.css'

type TabId = 'provider' | 'voice' | 'appearance' | 'telegram' | 'permissions' | 'about'

const TABS: { id: TabId; label: string; icon: typeof Key }[] = [
  { id: 'provider', label: 'Provider', icon: Key },
  { id: 'voice', label: 'Voice', icon: Mic },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'telegram', label: 'Telegram', icon: Send },
  { id: 'permissions', label: 'Permissions', icon: ShieldCheck },
  { id: 'about', label: 'About', icon: Info }
]

export function Settings() {
  const { settings, loading, save } = useSettings()
  const [tab, setTab] = useState<TabId>('provider')
  const [models, setModels] = useState<ModelInfo[]>([])
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [showKey, setShowKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState(0)
  // Secret fields use local drafts so the redacted persisted value (blanked to
  // '') can't snap the controlled input back to empty mid-typing/paste.
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [tokenDraft, setTokenDraft] = useState('')
  // baseURL commits on blur (not per keystroke) so we don't refetch models on
  // every character; seeded from settings once loaded.
  const [baseUrlDraft, setBaseUrlDraft] = useState('')
  const providerBaseURL = settings?.provider.baseURL

  const loadModels = useCallback(async () => {
    if (!hasBridge) return
    setModelsLoading(true)
    setModelsError(null)
    try {
      const list = await codexa.listModels()
      setModels(list)
      if (list.length === 0) setModelsError('No models returned — check the Base URL and API key.')
    } catch {
      setModelsError('Could not reach the provider — check the Base URL and API key.')
    } finally {
      setModelsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadModels()
  }, [loadModels])

  // Re-fetch the model list whenever the provider config changes (key/baseURL
  // committed), so the dropdown reflects the current provider automatically.
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onSettingsChanged(() => void loadModels())
    return () => unsub()
  }, [loadModels])

  // Seed the baseURL draft from settings (and after each committed change).
  useEffect(() => {
    if (providerBaseURL != null) setBaseUrlDraft(providerBaseURL)
  }, [providerBaseURL])

  const commit = async (patch: Parameters<typeof save>[0]) => {
    setSaving(true)
    try {
      await save(patch)
      setSavedAt(Date.now())
    } catch {
      pushToast('Failed to save settings', 'error')
    } finally {
      setSaving(false)
    }
  }

  if (loading || !settings) {
    return (
      <div className="cdx-settings__loading">
        <Loader2 className="cdx-spin" size={20} /> Loading settings…
      </div>
    )
  }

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
            <Field label="API Key" hint="Stored locally. Leave blank to keep the saved key; redacted after save.">
              <div className="cdx-input-wrap">
                <input
                  className="cdx-input"
                  type={showKey ? 'text' : 'password'}
                  value={apiKeyDraft}
                  placeholder={settings.provider.apiKey ? '•••••••• (saved)' : 'sk-or-…'}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  onBlur={() => {
                    const v = apiKeyDraft.trim()
                    if (v) void commit({ provider: { apiKey: v } })
                  }}
                />
                <button
                  className="cdx-input-icon"
                  onClick={() => setShowKey((v) => !v)}
                  aria-label={showKey ? 'Hide key' : 'Show key'}
                >
                  {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </Field>
            <Field label="Base URL" hint="Any OpenAI-compatible endpoint (must expose /models and /messages).">
              <input
                className="cdx-input"
                value={baseUrlDraft}
                placeholder="https://your-provider.example/v1"
                onChange={(e) => setBaseUrlDraft(e.target.value)}
                onBlur={() => {
                  const v = baseUrlDraft.trim()
                  if (v && v !== settings.provider.baseURL) void commit({ provider: { baseURL: v } })
                }}
              />
            </Field>
            <Field
              label="Model"
              hint={
                modelsError
                  ? modelsError
                  : 'Auto-fetched from your provider. Pick one from the list.'
              }
            >
              <div className="cdx-model-row">
                {models.length > 0 ? (
                  <select
                    className="cdx-input"
                    value={settings.provider.model}
                    onChange={(e) => commit({ provider: { model: e.target.value } })}
                  >
                    {models.some((m) => m.id === settings.provider.model) ? null : (
                      <option value={settings.provider.model}>{settings.provider.model || 'Select a model…'}</option>
                    )}
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                        {m.contextLength ? ` · ${Math.round(m.contextLength / 1000)}k` : ''}
                        {m.vision ? ' · vision' : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="cdx-input"
                    value={settings.provider.model}
                    placeholder="Set API key + Base URL, then Refresh"
                    onChange={(e) => commit({ provider: { model: e.target.value } })}
                  />
                )}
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
              label={`Max output tokens — ${settings.provider.maxTokens === 0 ? 'Auto (model decides)' : settings.provider.maxTokens}`}
              hint="Auto lets the agent/model use its full output budget. Set a number to cap it."
            >
              <div className="cdx-model-row">
                <input
                  className="cdx-range"
                  type="range"
                  min={0}
                  max={65536}
                  step={1024}
                  value={settings.provider.maxTokens}
                  onChange={(e) => commit({ provider: { maxTokens: Number(e.target.value) } })}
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
            <Field label={`Temperature — ${settings.provider.temperature.toFixed(2)}`}>
              <input
                className="cdx-range"
                type="range"
                min={0}
                max={2}
                step={0.05}
                value={settings.provider.temperature}
                onChange={(e) => commit({ provider: { temperature: Number(e.target.value) } })}
              />
            </Field>
          </Section>
        )}

        {tab === 'voice' && (
          <Section title="Voice" subtitle="100% offline & local — speech-to-text, text-to-speech, and wake word. No cloud, no API keys, no limits.">
            <ToggleField
              label="Enable voice"
              hint="Master switch. When off, the island mic, wake word, and spoken replies are all disabled."
              checked={settings.voice.enabled}
              onChange={(v) => commit({ voice: { enabled: v } })}
            />
            <VoiceStudio voice={settings.voice} commit={commit} />
            <Field label="Name it answers to" hint="In continuous-listen mode it hears everything but only replies when addressed by this name.">
              <input
                className="cdx-input"
                value={settings.voice.addressName}
                onChange={(e) => commit({ voice: { addressName: e.target.value } })}
                placeholder="jarvis"
              />
            </Field>
            <ToggleField
              label="Continuous listening"
              hint="Keep listening while active and remember what it hears — but only reply when addressed by name. Off = push-to-talk / wake-word only."
              checked={settings.voice.continuousListen}
              onChange={(v) => commit({ voice: { continuousListen: v } })}
            />
            <ToggleField
              label="Auto-greet on island"
              hint="When you switch to the island, the agent greets you and starts listening automatically — no mic click."
              checked={settings.voice.islandWelcome}
              onChange={(v) => commit({ voice: { islandWelcome: v } })}
            />
            <Field
              label={
                `Endpoint pause — ${(settings.voice.endpointMs / 1000).toFixed(1)}s`
              }
              hint="Silence after real speech before an utterance is sent to STT. Longer values wait for you to continue."
            >
              <input
                className="cdx-range"
                type="range"
                min={500}
                max={5000}
                step={250}
                value={settings.voice.endpointMs}
                onChange={(e) => commit({ voice: { endpointMs: Number(e.target.value) } })}
              />
            </Field>
            <Field
              label={`Max utterance — ${Math.round(settings.voice.maxSegmentMs / 1000)}s`}
              hint="Hard cap for one captured utterance. Prevents noisy rooms from creating oversized clips."
            >
              <input
                className="cdx-range"
                type="range"
                min={5000}
                max={60000}
                step={1000}
                value={settings.voice.maxSegmentMs}
                onChange={(e) => commit({ voice: { maxSegmentMs: Number(e.target.value) } })}
              />
            </Field>
            <Field label="Keep listening for" hint="How long to keep the island mic open with no wake word before going idle.">
              <select
                className="cdx-input"
                value={String(settings.voice.keepListeningMs)}
                onChange={(e) => commit({ voice: { keepListeningMs: Number(e.target.value) } })}
              >
                <option value="0">Until I leave the island (no timeout)</option>
                <option value="30000">30 seconds</option>
                <option value="60000">1 minute</option>
                <option value="120000">2 minutes</option>
                <option value="300000">5 minutes</option>
                <option value="600000">10 minutes</option>
              </select>
            </Field>
            <Field
              label={`Wake queue cap — ${settings.voice.wakeQueueMax} utterances`}
              hint="Maximum overheard utterances buffered before the wake word. Oldest entries are dropped first."
            >
              <input
                className="cdx-range"
                type="range"
                min={1}
                max={200}
                step={1}
                value={settings.voice.wakeQueueMax}
                onChange={(e) => commit({ voice: { wakeQueueMax: Number(e.target.value) } })}
              />
            </Field>
            <ToggleField
              label={'Wake word ("Hey Jarvis")'}
              hint="Always-listening, fully offline (openWakeWord). Say “Hey Jarvis”, then your request — hands-free."
              checked={settings.voice.wakeWord}
              onChange={(v) => commit({ voice: { wakeWord: v } })}
            />
            <ToggleField
              label="Narrate agent activity"
              hint="Speak a live play-by-play (spawning agents, progress, completions) during a voice turn."
              checked={settings.voice.narrateAgents}
              onChange={(v) => commit({ voice: { narrateAgents: v } })}
            />
            <ToggleField
              label="Follow-up conversation"
              hint="After Codexa finishes speaking, keep listening briefly so you can reply hands-free — no wake word needed."
              checked={settings.voice.followUp}
              onChange={(v) => commit({ voice: { followUp: v } })}
            />
            <Field
              label={`Follow-up window — ${Math.round(settings.voice.followUpMs / 1000)}s`}
              hint="How long Codexa listens after a spoken reply for a hands-free follow-up."
            >
              <input
                className="cdx-range"
                type="range"
                min={2000}
                max={20000}
                step={1000}
                value={settings.voice.followUpMs}
                onChange={(e) => commit({ voice: { followUpMs: Number(e.target.value) } })}
              />
            </Field>
            <ToggleField
              label="Barge-in"
              hint="Allow speech over Codexa's reply to interrupt playback. Best with OS echo cancellation enabled."
              checked={settings.voice.bargeIn}
              onChange={(v) => commit({ voice: { bargeIn: v } })}
            />
            <ToggleField
              label="Speak all replies"
              hint="Speak assistant replies aloud even for typed messages — not just voice/wake-word turns. Turn off for a quiet workflow."
              checked={settings.voice.speakAllReplies}
              onChange={(v) => commit({ voice: { speakAllReplies: v } })}
            />
            <ToggleField
              label="Earcons (sound cues)"
              hint="Short offline chimes for listening, done, and errors — instant audible acknowledgement."
              checked={settings.voice.earcons}
              onChange={(v) => commit({ voice: { earcons: v } })}
            />
            <Field label="Personality" hint="Tone of spoken acknowledgements and narration.">
              <select
                className="cdx-input"
                value={settings.voice.personality}
                onChange={(e) => commit({ voice: { personality: e.target.value as typeof settings.voice.personality } })}
              >
                <option value="jarvis">Jarvis — concise, technical</option>
                <option value="friday">Friday — warm, casual</option>
                <option value="plain">Plain — no lead-ins</option>
              </select>
            </Field>
            <Field label="STT model" hint="faster-whisper model for speech-to-text (falls back to whisper.cpp).">
              <select
                className="cdx-input"
                value={settings.voice.sttModel}
                onChange={(e) => commit({ voice: { sttModel: e.target.value } })}
              >
                <option value="tiny.en">tiny.en — fastest</option>
                <option value="base.en">base.en — fast (recommended)</option>
                <option value="small.en">small.en — more accurate</option>
                <option value="medium.en">medium.en — slower, accurate</option>
                <option value="large-v3">large-v3 — best, slowest</option>
              </select>
            </Field>
            <Field
              label={`STT timeout — ${Math.round(settings.voice.sttTimeoutMs / 1000)}s`}
              hint="Per-utterance faster-whisper timeout. Raise it for larger models or slower CPUs."
            >
              <input
                className="cdx-range"
                type="range"
                min={15000}
                max={180000}
                step={5000}
                value={settings.voice.sttTimeoutMs}
                onChange={(e) => commit({ voice: { sttTimeoutMs: Number(e.target.value) } })}
              />
            </Field>
            <ToggleField
              label="Speak in Assistant workspace"
              hint="Whether the Assistant workspace's replies are spoken aloud."
              checked={settings.voice.profiles.assistant.speak}
              onChange={(v) => commit({ voice: { profiles: { ...settings.voice.profiles, assistant: { speak: v } } } })}
            />
            <ToggleField
              label="Speak in Code workspace"
              hint="Whether the Code workspace's replies are spoken aloud (isolated from the Assistant)."
              checked={settings.voice.profiles.code.speak}
              onChange={(v) => commit({ voice: { profiles: { ...settings.voice.profiles, code: { speak: v } } } })}
            />
          </Section>
        )}

        {tab === 'appearance' && (
          <Section title="Appearance" subtitle="Accent color and motion preferences.">
            <Field label="Accent color">
              <div className="cdx-accent-row">
                <input
                  className="cdx-color"
                  type="color"
                  value={settings.appearance.accent}
                  onChange={(e) => commit({ appearance: { accent: e.target.value } })}
                  aria-label="Accent color"
                />
                <input
                  className="cdx-input"
                  value={settings.appearance.accent}
                  onChange={(e) => commit({ appearance: { accent: e.target.value } })}
                />
              </div>
            </Field>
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
                  void codexa.setIslandMode(mode)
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
            <Field label="Bot token" hint="Stored locally. Leave blank to keep the saved token; redacted after save.">
              <input
                className="cdx-input"
                type="password"
                value={tokenDraft}
                placeholder={settings.telegram.botToken ? '•••••••• (saved)' : '123456:ABC-…'}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setTokenDraft(e.target.value)}
                onBlur={() => {
                  const v = tokenDraft.trim()
                  if (v) void commit({ telegram: { botToken: v } })
                }}
              />
            </Field>
          </Section>
        )}

        {tab === 'permissions' && (
          <Section title="Permissions" subtitle="Control how the agent asks before running tools.">
            <Field label="Approval policy">
              <div className="cdx-radio-group">
                {(
                  [
                    { v: 'auto', label: 'Auto', desc: 'Never ask — run every tool automatically.' },
                    { v: 'confirm-destructive', label: 'Confirm destructive', desc: 'Ask only before destructive actions.' },
                    { v: 'confirm-all', label: 'Confirm all', desc: 'Ask before every tool call.' }
                  ] as { v: ApprovalPolicy; label: string; desc: string }[]
                ).map((opt) => (
                  <label key={opt.v} className={`cdx-radio ${settings.approvalPolicy === opt.v ? 'active' : ''}`}>
                    <input
                      type="radio"
                      name="approval"
                      checked={settings.approvalPolicy === opt.v}
                      onChange={() => commit({ approvalPolicy: opt.v })}
                    />
                    <span className="cdx-radio__body">
                      <span className="cdx-radio__label">{opt.label}</span>
                      <span className="cdx-radio__desc">{opt.desc}</span>
                    </span>
                  </label>
                ))}
              </div>
            </Field>
          </Section>
        )}

        {tab === 'about' && (
          <Section title="About Codexa" subtitle="Personal AI desktop assistant.">
            <p className="cdx-about__text">
              Codexa is a local-first AI assistant that can see, think, and build for you. The renderer talks to the
              backend exclusively through a typed bridge.
            </p>
            <div className="cdx-about__grid">
              <AboutCard title="Provider" value={settings.provider.model} />
              <AboutCard title="Location" value={settings.location} />
              <AboutCard title="Island" value={settings.island.mode} />
              <AboutCard title="Approval" value={settings.approvalPolicy} />
            </div>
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
  return (
    <div className="cdx-field">
      <label className="cdx-field__label">{label}</label>
      {children}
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

function AboutCard({ title, value }: { title: string; value: string }) {
  return (
    <div className="cdx-about__card">
      <span className="cdx-about__card-title">{title}</span>
      <span className="cdx-about__card-value">{value}</span>
    </div>
  )
}

/**
 * VoiceStudio — the engine + voice control, built ENTIRELY from runtime
 * discovery (`getVoiceCatalog`). It lists the engines actually installed on this
 * machine, and each engine's real voices grouped by language with quality-grade
 * and downloaded badges, a search filter, live preview, and a rate control.
 * Nothing is hardcoded — a new local model shows up here automatically.
 */
function VoiceStudio({ voice, commit }: { voice: SettingsType['voice']; commit: (patch: DeepPartial<SettingsType>) => void }) {
  const [catalog, setCatalog] = useState<VoiceEngineInfo[] | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const reduce = useReducedMotion()

  const loadCatalog = useCallback(() => {
    if (!hasBridge) return
    void codexa.getVoiceCatalog().then(setCatalog).catch(() => setCatalog([]))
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
  const selected = voice.voices[voice.engine] || allVoices[0]?.id || ''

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

  const setEngine = (id: string): void => commit({ voice: { engine: id } })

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
    commit({ voice: { voices: { ...voice.voices, [voice.engine]: v.id } } })
    void preview(v.id)
  }

  return (
    <div className="cdx-vstudio">
      <Field label="TTS engine" hint="Discovered from your machine. Unavailable engines need install (npm run setup:voice).">
        <div className="cdx-vengines">
          {catalog === null ? (
            <span className="cdx-voice-empty"><Loader2 size={14} className="cdx-spin" /> Discovering engines…</span>
          ) : (
            engines.map((e) => {
              const isActive = e.id === voice.engine
              return (
                <button
                  key={e.id}
                  type="button"
                  className={`cdx-vengine ${isActive ? 'active' : ''} ${e.available ? '' : 'disabled'}`}
                  onClick={() => e.available && setEngine(e.id)}
                  disabled={!e.available}
                  title={e.available ? `${e.voices.length} voices` : e.error}
                  aria-pressed={isActive}
                >
                  {isActive && !reduce && (
                    <motion.span layoutId="vengine-active" className="cdx-vengine-bg" transition={{ type: 'spring', stiffness: 400, damping: 32 }} />
                  )}
                  <span className="cdx-vengine-label">{e.label}</span>
                  <span className="cdx-vengine-meta">
                    {e.available ? `${e.voices.length} voices` : <><AlertTriangle size={11} /> not installed</>}
                  </span>
                </button>
              )
            })
          )}
        </div>
      </Field>

      {active && !active.available && (
        <p className="cdx-field__hint cdx-vwarn">{active.error}</p>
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
          <span className="cdx-voice-empty">No voices — select an installed engine or run setup.</span>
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

      <Field label={`Speaking rate — ${voice.rate.toFixed(2)}×`} hint="Higher = faster speech.">
        <input
          className="cdx-range"
          type="range"
          min={0.5}
          max={2}
          step={0.05}
          value={voice.rate}
          onChange={(e) => commit({ voice: { rate: Number(e.target.value) } })}
        />
      </Field>
      {voice.engine === 'piper' && (
        <Field label={`Expressiveness — ${voice.piperNoise.toFixed(2)}`} hint="Piper only. 0 = flat/robotic, 1 = varied/expressive.">
          <input
            className="cdx-range"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={voice.piperNoise}
            onChange={(e) => commit({ voice: { piperNoise: Number(e.target.value) } })}
          />
        </Field>
      )}
    </div>
  )
}
