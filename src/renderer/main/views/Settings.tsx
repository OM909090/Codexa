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
import type { ModelInfo, DeepPartial, CuaDriverStatus } from '@shared/ipc'
import type { VoiceOption, VoiceEngineInfo } from '@shared/types'
import type { Settings as SettingsType } from '@shared/settings'
import { codexa, hasBridge } from '../lib/api'
import { useSettings } from '../hooks/useSettings'
import { pushToast } from '../components/Toast'
import { Toggle } from '../components/Toggle'
import './Settings.css'

type TabId =
  | 'provider'
  | 'voice'
  | 'desktop'
  | 'appearance'
  | 'telegram'
  | 'whatsapp'
  | 'search'
  | 'about'

const TABS: { id: TabId; label: string; icon: typeof Key }[] = [
  { id: 'provider', label: 'Provider', icon: Key },
  { id: 'voice', label: 'Voice', icon: Mic },
  { id: 'desktop', label: 'Desktop', icon: Cpu },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'telegram', label: 'Telegram', icon: Send },
  { id: 'whatsapp', label: 'WhatsApp', icon: MessageCircle },
  { id: 'search', label: 'Search', icon: Search },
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
  // The chat/subagent model dropdowns list CHAT models only — a provider like
  // NVIDIA NIM returns embedding/image/rerank models in the same /models list.
  const chatModels = models.filter((m) => (m.kind ?? 'chat') === 'chat')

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

  // Clear the "Saved" confirmation after a beat so it doesn't linger forever.
  useEffect(() => {
    if (!savedAt) return
    const t = window.setTimeout(() => setSavedAt(0), 2000)
    return () => window.clearTimeout(t)
  }, [savedAt])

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
                  const v = baseUrlDraft.trim()
                  // A new endpoint has its own models — reset the stored model +
                  // subagent model to auto so a stale id isn't sent to it.
                  if (v && v !== settings.provider.baseURL) {
                    void commit({ provider: { baseURL: v, model: '', subAgentModel: '' } })
                  }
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
                {chatModels.length > 0 ? (
                  <select
                    className="cdx-input"
                    value={settings.provider.model}
                    onChange={(e) => commit({ provider: { model: e.target.value } })}
                  >
                    {chatModels.some((m) => m.id === settings.provider.model) ? null : (
                      <option value={settings.provider.model}>{settings.provider.model || 'Select a model…'}</option>
                    )}
                    {chatModels.map((m) => (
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
            <ToggleField
              label="Barge-in"
              hint="Allow speech over Codexa's reply to interrupt playback. Best with OS echo cancellation enabled."
              checked={settings.voice.bargeIn}
              onChange={(v) => commit({ voice: { bargeIn: v } })}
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
          </Section>
        )}

        {tab === 'desktop' && (
          <Section
            title="Desktop control"
            subtitle="How the agent drives your machine. Background (cua-driver) acts without moving your cursor or stealing focus; foreground (xdotool) is the visible takeover."
          >
            <ToggleField
              label="Background engine (cua-driver)"
              hint="When on AND installed, the agent clicks/types/scrolls in the BACKGROUND — your cursor and focus stay put. When off or not installed, it uses the visible foreground engine (xdotool). Either way desktop control works."
              checked={settings.desktopControl.cuaEnabled}
              onChange={(v) => commit({ desktopControl: { cuaEnabled: v } })}
            />
            <Field
              label="Default mode"
              hint="Which engine the agent uses unless it explicitly switches. Background falls back to foreground automatically when cua-driver isn't available."
            >
              <select
                className="cdx-input"
                value={settings.desktopControl.defaultMode}
                onChange={(e) => commit({ desktopControl: { defaultMode: e.target.value as 'background' | 'foreground' } })}
              >
                <option value="background">Background — cua-driver (no cursor/focus steal)</option>
                <option value="foreground">Foreground — xdotool (visible takeover)</option>
              </select>
            </Field>
            <CuaDriverField />
            <TextField
              label="cua binary path (optional)"
              hint="Leave blank to auto-detect (~/.local/bin, PATH). Set only if you installed cua-driver somewhere custom."
              value={settings.desktopControl.cuaBinPath}
              placeholder="~/.local/bin/cua-driver"
              onCommit={(v) => commit({ desktopControl: { cuaBinPath: v.trim() } })}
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
            <ToggleField
              label="Answer everyone (disable allowlist)"
              hint="DANGEROUS: serves every Telegram user who finds the bot. Leave off and add owner chat ids below."
              checked={settings.telegram.allowAll}
              onChange={(v) => commit({ telegram: { allowAll: v } })}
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
            <ToggleField
              label="Answer everyone (disable allowlist)"
              hint="DANGEROUS: auto-answers every contact who messages you. Leave off and add JIDs below."
              checked={settings.whatsapp.allowAll}
              onChange={(v) => commit({ whatsapp: { allowAll: v } })}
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
            <TextField
              label="Group context depth"
              hint="How many recent group messages the agent is given as context when summoned (0–100)."
              value={String(settings.whatsapp.groupContextDepth)}
              placeholder="25"
              onCommit={(v) => {
                const n = Number.parseInt(v, 10)
                if (Number.isFinite(n)) commit({ whatsapp: { groupContextDepth: Math.max(0, Math.min(100, n)) } })
              }}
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

        {tab === 'about' && (
          <Section title="About Codexa" subtitle="Personal AI desktop assistant.">
            <p className="cdx-about__text">
              Codexa is a local-first AI assistant that can see, think, and build for you. The renderer talks to the
              backend exclusively through a typed bridge.
            </p>
            <div className="cdx-about__grid">
              <AboutCard title="Provider" value={settings.provider.model} />
              <AboutCard title="Island" value={settings.island.mode} />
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

function AboutCard({ title, value }: { title: string; value: string }) {
  return (
    <div className="cdx-about__card">
      <span className="cdx-about__card-title">{title}</span>
      <span className="cdx-about__card-value">{value}</span>
    </div>
  )
}

/**
 * cua-driver status + install/update control. Reads live status on mount; the
 * Install button runs trycua's official open-source installer (USER-INITIATED)
 * and reflects the fresh result. When it reports available, the agent switches
 * to the background engine automatically — no app restart. When unavailable,
 * the visible foreground (xdotool) engine keeps desktop control working.
 */
function CuaDriverField() {
  const [status, setStatus] = useState<CuaDriverStatus | null>(null)
  const [installing, setInstalling] = useState(false)

  const refresh = useCallback(() => {
    if (!hasBridge) return
    void codexa.getCuaDriverStatus().then(setStatus).catch(() => setStatus(null))
  }, [])
  useEffect(() => {
    refresh()
  }, [refresh])

  const install = async (): Promise<void> => {
    if (!hasBridge || installing) return
    setInstalling(true)
    try {
      const s = await codexa.installCuaDriver()
      setStatus(s)
      pushToast(
        s.available
          ? 'cua-driver installed — background desktop control is ready.'
          : s.installed
            ? 'cua-driver installed. The daemon will start on demand.'
            : 'cua-driver install did not complete — check your connection and the logs.',
        s.available || s.installed ? 'info' : 'error'
      )
    } catch {
      pushToast('cua-driver install failed — check your connection and try again.', 'error')
    } finally {
      setInstalling(false)
    }
  }

  const state: 'ready' | 'installed' | 'missing' | 'unknown' = !status
    ? 'unknown'
    : status.available
      ? 'ready'
      : status.installed
        ? 'installed'
        : 'missing'
  const label =
    state === 'ready'
      ? 'Background engine ready'
      : state === 'installed'
        ? 'Installed — daemon starts on demand'
        : state === 'missing'
          ? 'Not installed — using foreground (xdotool) fallback'
          : 'Checking…'

  return (
    <div className="cdx-field">
      <label className="cdx-field__label">cua-driver</label>
      <div className="cdx-list-editor" style={{ alignItems: 'center', gap: 8 }}>
        {state === 'ready' ? (
          <Check size={15} />
        ) : state === 'missing' ? (
          <AlertTriangle size={15} />
        ) : (
          <Loader2 size={15} className={state === 'unknown' ? 'cdx-spin' : ''} />
        )}
        <span>{label}</span>
        {status?.version ? <span className="cdx-list-chip">{status.version}</span> : null}
      </div>
      <div className="cdx-list-add">
        <button
          className="cdx-model-refresh"
          style={{ width: 'auto', padding: '0 12px', fontSize: 12 }}
          type="button"
          onClick={() => void install()}
          disabled={installing}
        >
          {installing ? (
            <>
              <Loader2 size={13} className="cdx-spin" /> Installing…
            </>
          ) : (
            <>
              <Download size={13} /> {state === 'missing' || state === 'unknown' ? 'Install cua-driver' : 'Update'}
            </>
          )}
        </button>
        <button
          className="cdx-model-refresh"
          style={{ width: 'auto', padding: '0 12px', fontSize: 12 }}
          type="button"
          onClick={refresh}
          disabled={installing}
          title="Re-check status"
          aria-label="Re-check cua-driver status"
        >
          <RefreshCw size={13} />
        </button>
      </div>
      <p className="cdx-field__hint">
        Runs trycua&apos;s official open-source installer into a user path (no admin needed), or run{' '}
        <code>npm run setup:cua</code>.{status ? ` · ${status.binPath}` : ''}
      </p>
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
  onCommit: (n: number) => void
}) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => {
    setDraft(String(value))
  }, [value])
  const flush = (): void => {
    const n = Number(draft)
    if (!Number.isFinite(n)) {
      setDraft(String(value))
      return
    }
    let next = Math.round(n)
    if (min != null) next = Math.max(min, next)
    if (max != null) next = Math.min(max, next)
    setDraft(String(next))
    if (next !== value) onCommit(next)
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
  onCommit: (v: string) => void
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
          if (draft !== value) onCommit(draft)
        }}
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
