import { useState, useEffect } from 'react'
import {
  X, Bot, Zap, ShieldCheck, ExternalLink,
  Loader2, Check, AlertCircle
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { PROVIDERS } from '@/lib/providers'
import { getAgentConfig, saveAgentConfig } from '@/lib/agent-engine'
import { fetchModelsForProvider, formatContextWindow, type DynamicModel } from '@/lib/model-fetcher'
import { getProviderIcon } from '@/components/ui/provider-icons'

interface AgentSettingsProps {
  onClose: () => void
}

type VerifyStatus = Record<string, 'idle' | 'loading' | 'success' | 'error'>

export function AgentSettings({ onClose }: AgentSettingsProps) {
  const [provider, setProvider] = useState(() => getAgentConfig().provider)
  const [model, setModel] = useState(() => getAgentConfig().model || '')
  const [maxIterations, setMaxIterations] = useState(() => getAgentConfig().maxIterations ?? 15)
  const [confirmationMode, setConfirmationMode] = useState<'auto' | 'confirm'>(() => getAgentConfig().confirmationMode || 'auto')
  const [authMethod, setAuthMethod] = useState<'api_key' | 'oauth'>(() => getAgentConfig().authMethod)

  // Per-provider keys
  const [apiKeys, setApiKeys] = useState<Record<string, string>>(() => {
    const config = getAgentConfig()
    return config.apiKeys || {}
  })
  const [showKeys, setShowKeys] = useState<Record<string, boolean>>({})

  // Verification
  const [verifyStatus, setVerifyStatus] = useState<VerifyStatus>({})

  // Dynamic models per provider
  const [models, setModels] = useState<DynamicModel[]>([])
  const [modelsLoading, setModelsLoading] = useState(false)

  const [saved, setSaved] = useState(false)

  const currentProvider = PROVIDERS.find(p => p.id === provider)

  // Fetch models when provider changes or after key verification
  useEffect(() => {
    const load = async () => {
      setModelsLoading(true)
      const key = apiKeys[provider] || ''
      const fetched = await fetchModelsForProvider(provider, key)
      setModels(fetched)
      // If current model not in list, pick first
      if (!fetched.find(m => m.id === model) && fetched.length > 0) {
        setModel(fetched[0].id)
      }
      setModelsLoading(false)
    }
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider])

  const handleSave = () => {
    saveAgentConfig({
      provider,
      model,
      apiKeys,
      authMethod,
      maxIterations,
      confirmationMode,
    })
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  const handleProviderChange = (pid: string) => {
    const p = PROVIDERS.find(pr => pr.id === pid)
    setProvider(pid)
    setModel(p?.defaultModel || '')
    if (p?.authMethods !== 'both') {
      setAuthMethod('api_key')
    }
  }

  const handleKeyChange = (pid: string, value: string) => {
    const updated = { ...apiKeys, [pid]: value }
    setApiKeys(updated)
  }

  const verifyApiKey = async (pid: string) => {
    const key = apiKeys[pid] || ''
    if (!key.trim()) {
      setVerifyStatus(s => ({ ...s, [pid]: 'error' }))
      setTimeout(() => setVerifyStatus(s => ({ ...s, [pid]: 'idle' })), 2000)
      return
    }

    setVerifyStatus(s => ({ ...s, [pid]: 'loading' }))

    try {
      const prov = PROVIDERS.find(p => p.id === pid)
      if (!prov) throw new Error('Unknown provider')

      if (pid === 'claude') {
        const resp = await fetch(`${prov.baseUrl}/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          body: JSON.stringify({
            model: prov.defaultModel,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'Hi' }],
          }),
        })
        if (resp.ok || resp.status === 400) {
          // 400 = model not found but key works, 200 = full success
          setVerifyStatus(s => ({ ...s, [pid]: 'success' }))
          // After successful verification, fetch models immediately
          const fetched = await fetchModelsForProvider(pid, key)
          setModels(fetched)
          setModelsLoading(false)
          handleSave()
        } else {
          const text = await resp.text()
          setVerifyStatus(s => ({ ...s, [pid]: 'error' }))
          console.error(`Claude verify: ${resp.status} ${text}`)
        }
      } else if (pid === 'openai' || pid === 'groq' || pid === 'deepseek') {
        const resp = await fetch(`${prov.baseUrl}/models`, {
          headers: { 'Authorization': `Bearer ${key}` },
          signal: AbortSignal.timeout(8000),
        })
        if (resp.ok) {
          setVerifyStatus(s => ({ ...s, [pid]: 'success' }))
          const fetched = await fetchModelsForProvider(pid, key)
          setModels(fetched)
          setModelsLoading(false)
          handleSave()
        } else {
          setVerifyStatus(s => ({ ...s, [pid]: 'error' }))
        }
      } else if (pid === 'gemini') {
        const resp = await fetch(`${prov.baseUrl}/models?key=${key}`, {
          signal: AbortSignal.timeout(8000),
        })
        if (resp.ok) {
          setVerifyStatus(s => ({ ...s, [pid]: 'success' }))
          const fetched = await fetchModelsForProvider(pid, key)
          setModels(fetched)
          setModelsLoading(false)
          handleSave()
        } else {
          setVerifyStatus(s => ({ ...s, [pid]: 'error' }))
        }
      } else if (pid === 'openrouter') {
        const resp = await fetch(`${prov.baseUrl}/models`, {
          headers: { 'Authorization': `Bearer ${key}` },
          signal: AbortSignal.timeout(8000),
        })
        if (resp.ok) {
          setVerifyStatus(s => ({ ...s, [pid]: 'success' }))
          const fetched = await fetchModelsForProvider(pid, key)
          setModels(fetched)
          setModelsLoading(false)
          handleSave()
        } else {
          setVerifyStatus(s => ({ ...s, [pid]: 'error' }))
        }
      }
    } catch (err) {
      console.error(`${pid} verify error:`, err)
      setVerifyStatus(s => ({ ...s, [pid]: 'error' }))
    }

    setTimeout(() => setVerifyStatus(s => ({ ...s, [pid]: 'idle' })), 4000)
  }

  return (
    <div className="mt-2 mb-1 border border-border rounded-lg bg-card p-3 space-y-4 max-h-[65vh] overflow-y-auto">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <Bot className="size-3.5 text-[#38bdf8]" />
          <span className="text-xs font-semibold">Agent Configuration</span>
        </div>
        <Button variant="ghost" size="icon" className="h-5 w-5" onClick={onClose}>
          <X className="size-3" />
        </Button>
      </div>

      {/* ── Provider Selector ── */}
      <div>
        <label className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider">
          AI Provider
        </label>
        <div className="grid grid-cols-3 gap-1 mt-0.5">
          {PROVIDERS.map((p) => (
            <button
              key={p.id}
              className={cn(
                'flex flex-col items-center gap-0.5 px-1.5 py-2 rounded text-[10px] transition-all border cursor-pointer',
                provider === p.id
                  ? 'border-[#38bdf8]/40 bg-[#38bdf8]/10 text-[#38bdf8] shadow-sm'
                  : 'border-transparent bg-muted/50 text-muted-foreground hover:bg-accent hover:border-border'
              )}
              onClick={() => handleProviderChange(p.id)}
            >
              <span className="mb-0.5">{getProviderIcon(p.id, 'w-4 h-4')}</span>
              <span className="font-semibold">{p.name}</span>
              <span className="text-[8px] opacity-60">
                {p.authMethods === 'both' ? 'Key + OAuth' : 'API Key'}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* ── API Key Input with Verify ── */}
      <div>
        <label className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider">
          API Key
        </label>
        <div className="flex gap-1.5 mt-0.5">
          <div className="relative flex-1">
            <input
              type={showKeys[provider] ? 'text' : 'password'}
              value={apiKeys[provider] || ''}
              onChange={(e) => handleKeyChange(provider, e.target.value)}
              placeholder={`${currentProvider?.name || 'Provider'} API key...`}
              className="w-full h-8 bg-muted/50 text-[11px] px-3 pr-8 rounded outline-none border border-border focus:border-[#38bdf8]/50 transition-colors font-mono"
            />
            <button
              type="button"
              onClick={() => setShowKeys(s => ({ ...s, [provider]: !s[provider] }))}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground text-[10px]"
            >
              {showKeys[provider] ? 'hide' : 'show'}
            </button>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-[10px] px-2.5 shrink-0"
            onClick={() => verifyApiKey(provider)}
            disabled={verifyStatus[provider] === 'loading'}
          >
            {verifyStatus[provider] === 'loading' ? (
              <Loader2 className="size-3 animate-spin" />
            ) : verifyStatus[provider] === 'success' ? (
              <Check className="size-3 text-green-400" />
            ) : verifyStatus[provider] === 'error' ? (
              <AlertCircle className="size-3 text-red-400" />
            ) : (
              'Verify'
            )}
          </Button>
        </div>
        {verifyStatus[provider] === 'success' && (
          <p className="text-[10px] text-green-400 mt-0.5">Key verified — models loaded</p>
        )}
        {verifyStatus[provider] === 'error' && (
          <p className="text-[10px] text-red-400 mt-0.5">Invalid key or network error</p>
        )}
        {currentProvider?.website && (
          <a
            href={currentProvider.website}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 text-[10px] text-[#38bdf8] hover:underline mt-0.5"
          >
            <ExternalLink className="size-2.5" /> Get API key
          </a>
        )}
      </div>

      {/* ── Model Selector (Dynamic) ── */}
      <div>
        <label className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider">
          Model
        </label>
        {modelsLoading ? (
          <div className="flex items-center gap-2 py-2 text-[11px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin" /> Loading models...
          </div>
        ) : models.length > 0 ? (
          <div className="space-y-0.5 mt-0.5 max-h-[400px] overflow-y-auto">
            {models.map((m) => (
              <button
                key={m.id}
                className={cn(
                  'w-full flex items-start gap-2.5 px-2.5 py-2 rounded text-left transition-colors cursor-pointer',
                  model === m.id ? 'bg-[#38bdf8]/10 border border-[#38bdf8]/30' : 'bg-muted/30 border border-transparent hover:bg-accent'
                )}
                onClick={() => setModel(m.id)}
              >
                <div className="shrink-0 mt-0.5">{getProviderIcon(m.providerId, 'w-4 h-4')}</div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[12px] font-medium truncate">{m.name}</span>
                    {model === m.id && <Check className="size-3 text-[#38bdf8] shrink-0" />}
                  </div>
                  {m.description && (
                    <p className="text-[11px] text-muted-foreground mt-0.5">{m.description}</p>
                  )}
                  <div className="flex items-center gap-2 mt-0.5">
                    <span className="text-[10px] text-muted-foreground">
                      Context: <span className="text-foreground/80 font-mono">{formatContextWindow(m.contextWindow)}</span>
                    </span>
                    <span className="text-[10px] text-muted-foreground">
                      Output: <span className="text-foreground/80 font-mono">{formatContextWindow(m.maxOutput)}</span>
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <span className={cn(
                      'text-[9px] px-1 py-px rounded',
                      m.pricingTier === 'free' ? 'bg-green-400/10 text-green-400' :
                      m.pricingTier === 'budget' ? 'bg-blue-400/10 text-blue-400' :
                      m.pricingTier === 'standard' ? 'bg-yellow-400/10 text-yellow-400' :
                      'bg-purple-400/10 text-purple-400'
                    )}>
                      {m.pricingTier}
                    </span>
                    <span className={cn(
                      'text-[9px] px-1 py-px rounded',
                      m.speed === 'fastest' ? 'bg-green-400/10 text-green-400' :
                      m.speed === 'fast' ? 'bg-blue-400/10 text-blue-400' :
                      m.speed === 'balanced' ? 'bg-yellow-400/10 text-yellow-400' :
                      'bg-orange-400/10 text-orange-400'
                    )}>
                      {m.speed}
                    </span>
                    <span className="text-[9px] text-muted-foreground">
                      {m.supportsTools ? 'Tools' : 'Chat only'}
                    </span>
                    <span className="text-[9px] text-muted-foreground">
                      {m.supportsStreaming ? 'Streaming' : 'Batch'}
                    </span>
                  </div>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <div className="text-[11px] text-muted-foreground py-2 text-center bg-muted/20 rounded mt-0.5">
            {apiKeys[provider] ? 'No models available for this provider' : 'Add an API key and click Verify to load models'}
          </div>
        )}
      </div>

      {/* ── Max Iterations ── */}
      <div>
        <label className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider flex justify-between">
          <span>Max Iterations</span>
          <span className="text-[#38bdf8] tabular-nums">{maxIterations}</span>
        </label>
        <input
          type="range"
          min={1}
          max={50}
          value={maxIterations}
          onChange={(e) => setMaxIterations(parseInt(e.target.value))}
          className="w-full mt-1 accent-[#38bdf8] cursor-pointer"
        />
      </div>

      {/* ── Confirmation Mode ── */}
      <div>
        <label className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider">
          Confirmation Mode
        </label>
        <div className="flex gap-1 mt-0.5">
          <button
            className={cn(
              'flex items-center gap-1 px-2 py-1 rounded text-[11px] transition-colors flex-1 cursor-pointer',
              confirmationMode === 'auto'
                ? 'bg-[#38bdf8]/20 text-[#38bdf8] border border-[#38bdf8]/30'
                : 'bg-muted/50 text-muted-foreground border border-transparent hover:bg-accent'
            )}
            onClick={() => setConfirmationMode('auto')}
          >
            <Zap className="size-3" /> Auto
          </button>
          <button
            className={cn(
              'flex items-center gap-1 px-2 py-1 rounded text-[11px] transition-colors flex-1 cursor-pointer',
              confirmationMode === 'confirm'
                ? 'bg-[#818cf8]/20 text-[#818cf8] border border-[#818cf8]/30'
                : 'bg-muted/50 text-muted-foreground border border-transparent hover:bg-accent'
            )}
            onClick={() => setConfirmationMode('confirm')}
          >
            <ShieldCheck className="size-3" /> Confirm
          </button>
        </div>
      </div>

      <Button
        size="sm"
        className={cn(
          'w-full text-[11px] h-7 transition-all cursor-pointer',
          saved
            ? 'bg-green-500/20 text-green-400 hover:bg-green-500/30'
            : 'bg-gradient-to-r from-[#38bdf8]/20 to-[#818cf8]/20 hover:from-[#38bdf8]/30 hover:to-[#818cf8]/30 text-[#38bdf8]'
        )}
        onClick={handleSave}
      >
        {saved ? 'Saved!' : 'Save Configuration'}
      </Button>

      {/* ── Provider Help ── */}
      <div className="text-[10px] text-muted-foreground bg-muted/30 p-2 rounded space-y-1">
        <div className="flex items-start gap-1.5">
          <Bot className="size-3 shrink-0 mt-px" />
          <span>API keys stored locally in your browser. Sent only to the configured API endpoint. Never leaves your machine otherwise.</span>
        </div>
        <div className="pl-5 space-y-0.5 text-[9px]">
          <p><strong>Claude:</strong> console.anthropic.com → API Keys</p>
          <p><strong>OpenAI:</strong> platform.openai.com → API Keys</p>
          <p><strong>Groq:</strong> console.groq.com → API Keys</p>
          <p><strong>Gemini:</strong> aistudio.google.com → Get API Key</p>
          <p><strong>OpenRouter:</strong> openrouter.ai → Keys</p>
          <p><strong>DeepSeek:</strong> platform.deepseek.com → API Keys</p>
        </div>
      </div>
    </div>
  )
}
