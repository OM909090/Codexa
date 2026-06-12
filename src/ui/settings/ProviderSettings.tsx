import React, { useState, useEffect } from 'react'
import { useUIStore } from '../../store/uiStore'
import { useSessionStore } from '../../store/sessionStore'
import type { AuthProviderInfo, ProviderType } from '../../llm/types'

const STATUS_LABEL: Record<string, { text: string; color: string }> = {
  unknown: { text: 'Not configured', color: 'var(--text-muted)' },
  valid: { text: '✓ Connected', color: 'var(--accent-green)' },
  invalid: { text: '✗ Invalid', color: 'var(--accent-red)' },
  validating: { text: 'Validating...', color: 'var(--accent-yellow)' },
}

const ProviderCard: React.FC<{ section: AuthProviderInfo; index: number }> = ({ section, index }) => {
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [status, setStatus] = useState<'unknown' | 'valid' | 'invalid' | 'validating'>('unknown')
  const [oauthLoading, setOauthLoading] = useState(false)
  const [oauthError, setOauthError] = useState<string | null>(null)
  const [hasConfig, setHasConfig] = useState(false)
  const [authMethod, setAuthMethod] = useState<'api_key' | 'oauth'>(
    section.supportsOAuth ? 'oauth' : 'api_key',
  )
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null)

  useEffect(() => {
    const load = async () => {
      try {
        const res = await window.agentAPI.listProviders()
        if (res.success && Array.isArray(res.data)) {
          const cfg = (res.data as any[]).find((c) => c.type === section.type)
          if (cfg) {
            setHasConfig(true)
            setStatus('valid')
            if (cfg.authMethod) setAuthMethod(cfg.authMethod)
            if (cfg.baseUrl) setBaseUrl(cfg.baseUrl)
          }
        }
      } catch (e) {
        console.error('Failed to load provider config:', e)
      }
    }
    load()
  }, [section.type])

  useEffect(() => {
    if (toast) {
      const t = setTimeout(() => setToast(null), 3500)
      return () => clearTimeout(t)
    }
  }, [toast])

  const handleSave = async () => {
    if (authMethod === 'api_key' && !apiKey.trim()) return
    setStatus('validating')
    try {
      const config: any = {
        type: section.type,
        authMethod,
      }
      if (authMethod === 'api_key') {
        config.apiKey = apiKey.trim()
      }
      if (section.hasBaseUrl && baseUrl.trim()) {
        config.baseUrl = baseUrl.trim()
      }
      const addRes = await window.agentAPI.addProvider(config)
      if (!addRes.success) {
        setStatus('invalid')
        setToast({ message: `Failed to add provider: ${addRes.error || 'Unknown error'}`, type: 'error' })
        return
      }
      const valRes = await window.agentAPI.validateProvider(section.type, config.baseUrl)
      if (valRes.success && valRes.data?.valid) {
        setStatus('valid')
        setHasConfig(true)
        setToast({ message: `${section.label} connected successfully!`, type: 'success' })
      } else {
        setStatus('invalid')
        setToast({ message: `Credentials verification failed.`, type: 'error' })
      }
    } catch (e: any) {
      console.error('Failed to save provider config:', e)
      setStatus('invalid')
      setToast({ message: e.message || 'Error occurred during validation.', type: 'error' })
    }
  }

  const handleOAuth = async () => {
    setOauthLoading(true)
    setOauthError(null)
    setStatus('validating')
    try {
      const result: any = await window.agentAPI.startOAuth(section.type)
      if (result.success && result.data?.accessToken) {
        setStatus('valid')
        setHasConfig(true)
        setAuthMethod('oauth')
        setToast({ message: `${section.label} OAuth successful!`, type: 'success' })
      } else {
        const errMsg = result.data?.error ?? result.error ?? 'OAuth flow failed'
        setOauthError(errMsg)
        setStatus('invalid')
        setToast({ message: `OAuth connection failed: ${errMsg}`, type: 'error' })
      }
    } catch (e: any) {
      const errMsg = e.message ?? 'OAuth flow failed'
      setOauthError(errMsg)
      setStatus('invalid')
      setToast({ message: `OAuth connection error: ${errMsg}`, type: 'error' })
    }
    setOauthLoading(false)
  }

  const handleRemove = async () => {
    try {
      await window.agentAPI.removeProvider(section.type)
      setHasConfig(false)
      setStatus('unknown')
      setApiKey('')
      setToast({ message: `Removed configuration for ${section.label}.`, type: 'success' })
    } catch (e: any) {
      console.error('Failed to remove provider:', e)
      setToast({ message: `Failed to remove configuration: ${e.message}`, type: 'error' })
    }
  }

  const statusCfg = STATUS_LABEL[status]
  const showOAuthTab = section.supportsOAuth && section.supportsApiKey

  return (
    <div 
      className="bg-[var(--bg-base)] border border-[var(--border-default)] rounded-xl p-4.5 space-y-3 shadow-md hover:border-[var(--accent-mauve)]/30 transition-all duration-300 animate-slide-up"
      style={{ animationDelay: `${index * 60}ms` }}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-bold text-[var(--text-primary)]">{section.label}</span>
          {section.supportsOAuth && (
            <span className="text-[9px] px-2 py-0.5 rounded-full bg-[var(--accent-blue-soft)] text-[var(--accent-blue)] border border-[var(--accent-blue)]/15 font-semibold">OAuth</span>
          )}
        </div>
        
        <div className="flex items-center gap-2">
          {status === 'validating' && (
            <span className="w-3 h-3 border border-[var(--accent-yellow)] border-t-transparent rounded-full animate-spin" />
          )}
          <span
            className="text-[10px] px-2 py-0.5 rounded-full font-semibold border"
            style={{ 
              color: statusCfg.color, 
              backgroundColor: `${statusCfg.color}15`,
              borderColor: `${statusCfg.color}25`
            }}
          >
            {statusCfg.text}
          </span>
        </div>
      </div>

      <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{section.description}</p>

      {showOAuthTab && (
        <div className="flex items-center gap-1.5 bg-[var(--bg-main)] p-1 rounded-lg w-fit border border-[var(--border-default)]">
          {(['oauth', 'api_key'] as const).map((method) => (
            <button
              key={method}
              onClick={() => setAuthMethod(method)}
              className={`px-3 py-1 rounded-md text-[10px] font-medium transition-all ${
                authMethod === method
                  ? 'bg-[var(--bg-surface0)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {method === 'oauth' ? 'OAuth' : 'API Key'}
            </button>
          ))}
        </div>
      )}

      {authMethod === 'oauth' && section.supportsOAuth ? (
        <div className="space-y-2">
          <button
            onClick={handleOAuth}
            disabled={oauthLoading}
            className="w-full px-3 py-2 text-[11px] font-semibold bg-[var(--accent-blue-soft)] text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-lg hover:bg-[var(--accent-blue-soft)]/20 transition-all transform active:scale-[0.98]"
          >
            {oauthLoading ? '⏳ Connecting…' : hasConfig ? '🔄 Re-authorize' : '🔗 Connect with OAuth'}
          </button>
          {oauthError && <p className="text-[10px] text-[var(--accent-red)] font-medium animate-slide-down">{oauthError}</p>}
        </div>
      ) : (
        <div className="space-y-2">
          <input
            type="password"
            placeholder={hasConfig ? '•••••••• (stored)' : 'API Key'}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            className="w-full px-3 py-1.5 bg-[var(--bg-input)] border border-[var(--border-default)] rounded-lg text-[12px] text-[var(--text-primary)] placeholder-[var(--text-faint)] outline-none focus:border-[var(--accent-blue)] transition-all"
          />
          {section.hasBaseUrl && (
            <input
              type="text"
              placeholder="Base URL (e.g. http://localhost:11434/v1)"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="w-full px-3 py-1.5 bg-[var(--bg-input)] border border-[var(--border-default)] rounded-lg text-[12px] text-[var(--text-primary)] placeholder-[var(--text-faint)] outline-none focus:border-[var(--accent-blue)] transition-all"
            />
          )}
        </div>
      )}

      {/* Connection notification Toast banner */}
      {toast && (
        <div 
          className={`px-3 py-2 text-[11px] rounded-lg border flex items-center justify-between animate-slide-down ${
            toast.type === 'success' 
              ? 'bg-[var(--accent-green-soft)] border-[var(--accent-green)]/20 text-[var(--accent-green)]' 
              : 'bg-[var(--accent-red-soft)] border-[var(--accent-red)]/20 text-[var(--accent-red)]'
          }`}
        >
          <span className="font-medium">{toast.message}</span>
          <button onClick={() => setToast(null)} className="opacity-70 hover:opacity-100 font-bold ml-2">✕</button>
        </div>
      )}

      <div className="flex items-center justify-between pt-1">
        <div className="flex items-center gap-3">
          {authMethod === 'api_key' && (
            <button
              onClick={handleSave}
              disabled={status === 'validating'}
              className="px-3 py-1.5 text-[11px] font-semibold bg-[var(--accent-blue-soft)] text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-lg hover:bg-[var(--accent-blue-soft)]/20 disabled:opacity-50 transition-all transform active:scale-95"
            >
              {status === 'validating' ? 'Testing…' : 'Save & Test'}
            </button>
          )}
          {section.apiKeyUrl && authMethod === 'api_key' && (
            <a
              href={section.apiKeyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[10px] text-[var(--text-subtle)] hover:text-[var(--accent-blue)] transition-colors font-medium"
            >
              Get API key ↗
            </a>
          )}
        </div>
        {hasConfig && (
          <button
            onClick={handleRemove}
            className="text-[10px] text-[var(--accent-red)] hover:text-[var(--accent-red)]/80 transition-colors font-semibold px-2 py-1 rounded hover:bg-[var(--accent-red-soft)]"
          >
            Remove
          </button>
        )}
      </div>
    </div>
  )
}

export const ProviderSettings: React.FC = () => {
  const setSettingsOpen = useUIStore((s) => s.setSettingsOpen)
  const setAvailableModels = useSessionStore((s) => s.setAvailableModels)
  const [providers, setProviders] = useState<AuthProviderInfo[]>([])
  const [tab, setTab] = useState<'providers' | 'mcp'>('providers')
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    const load = async () => {
      try {
        const res = await window.agentAPI.getAuthProviders()
        if (res.success && Array.isArray(res.data)) {
          setProviders(res.data as AuthProviderInfo[])
        }
      } catch (e) {
        console.error('Failed to load auth providers:', e)
      }
    }
    load()
  }, [])

  const refreshModels = async () => {
    setRefreshing(true)
    try {
      const res = await window.agentAPI.allModels()
      if (res.success && Array.isArray(res.data)) {
        setAvailableModels(res.data as any)
      }
    } catch (e) {
      console.error('Failed to refresh models:', e)
    }
    setRefreshing(false)
  }

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-[var(--bg-crust)]/85 backdrop-blur-md animate-fade-in">
      <div className="w-full max-w-2xl bg-[var(--bg-mantle)] border border-[var(--border-strong)] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh] animate-scale-in">
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border-default)]">
          <span className="text-[14px] font-bold text-[var(--text-primary)]">Settings</span>
          <button
            className="text-[var(--text-muted)] hover:text-[var(--accent-red)] text-[14px] w-6 h-6 rounded-full hover:bg-[var(--bg-hover)] flex items-center justify-center transition-all duration-150 transform hover:scale-110 active:scale-90"
            onClick={() => setSettingsOpen(false)}
          >
            ✕
          </button>
        </div>

        <div className="flex border-b border-[var(--border-default)] bg-[var(--bg-main)] px-3">
          {(['providers', 'mcp'] as const).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={`px-4 py-2.5 text-xs font-semibold transition-all relative ${
                tab === t
                  ? 'text-[var(--accent-mauve)] tab-active'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t === 'providers' ? 'Providers' : 'MCP Servers'}
            </button>
          ))}
          <div className="flex-1" />
          <button
            onClick={refreshModels}
            disabled={refreshing}
            className="px-3 py-2 text-[10px] text-[var(--text-subtle)] hover:text-[var(--accent-blue)] flex items-center gap-1 transition-colors disabled:opacity-50"
            title="Re-fetch models from all configured providers"
          >
            {refreshing ? (
              <span className="w-2.5 h-2.5 border border-[var(--accent-blue)] border-t-transparent rounded-full animate-spin inline-block mr-1" />
            ) : (
              '↻'
            )}{' '}
            Refresh models
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto flex-1 scroll-hover">
          {tab === 'providers' ? (
            providers.length === 0 ? (
              <div className="text-center text-[var(--text-muted)] py-12 text-xs flex flex-col items-center gap-2">
                <span className="w-6 h-6 border-2 border-[var(--accent-blue)] border-t-transparent rounded-full animate-spin" />
                <span>Loading providers…</span>
              </div>
            ) : (
              <div className="space-y-4 stagger-children">
                {providers.map((section, idx) => (
                  <ProviderCard key={section.type} section={section} index={idx} />
                ))}
              </div>
            )
          ) : (
            <MCPMarketplacePanel />
          )}
        </div>
      </div>
    </div>
  )
}

const MCPMarketplacePanel: React.FC = () => {
  const [listings, setListings] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [connected, setConnected] = useState<Set<string>>(new Set())
  const [progress, setProgress] = useState<Record<string, string>>({})

  useEffect(() => {
    const load = async () => {
      setLoading(true)
      try {
        const res = await window.agentAPI.mcpDiscover()
        if (res.success && Array.isArray(res.data)) {
          setListings(res.data)
          setConnected(new Set(res.data.filter((l: any) => l.isConnected).map((l: any) => l.id)))
        }
      } catch (e) {
        console.error('Failed to discover MCP servers:', e)
      }
      setLoading(false)
    }
    load()
  }, [])

  useEffect(() => {
    const unsub = window.agentAPI.onMCPInstallProgress((data: any) => {
      setProgress((p) => ({ ...p, [data.serverId]: data.message }))
    })
    return () => {
      if (typeof unsub === 'function') unsub()
    }
  }, [])

  const handleSearch = async () => {
    if (!query.trim()) return
    setLoading(true)
    try {
      const res = await window.agentAPI.mcpDiscover(query)
      if (res.success) setListings(res.data)
    } catch (e) {
      console.error('Failed to search MCP servers:', e)
    }
    setLoading(false)
  }

  const handleInstall = async (serverId: string) => {
    setProgress((p) => ({ ...p, [serverId]: 'Installing…' }))
    try {
      const res = await window.agentAPI.mcpInstall(serverId, {})
      if (res.success) {
        setConnected((s) => new Set([...s, serverId]))
        setProgress((p) => ({ ...p, [serverId]: `Installed — ${res.data.toolCount} tools` }))
      } else {
        setProgress((p) => ({ ...p, [serverId]: `Failed: ${res.error}` }))
      }
    } catch (e: any) {
      setProgress((p) => ({ ...p, [serverId]: `Error: ${e.message}` }))
    }
  }

  const handleUninstall = async (serverId: string) => {
    try {
      await window.agentAPI.mcpUninstall(serverId)
      setConnected((s) => {
        const next = new Set(s)
        next.delete(serverId)
        return next
      })
      setProgress((p) => {
        const next = { ...p }
        delete next[serverId]
        return next
      })
    } catch (e) {
      console.error('Failed to uninstall MCP server:', e)
    }
  }

  const filtered = listings.filter((l) =>
    !query || l.name.toLowerCase().includes(query.toLowerCase()) ||
    l.description?.toLowerCase().includes(query.toLowerCase()),
  )

  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
          placeholder="Search MCP servers (e.g. github, puppeteer, postgres)"
          className="flex-1 px-3.5 py-2 bg-[var(--bg-input)] border border-[var(--border-default)] rounded-xl text-[12px] text-[var(--text-primary)] placeholder-[var(--text-faint)] outline-none focus:border-[var(--accent-blue)] transition-all"
        />
        <button
          onClick={handleSearch}
          className="px-4 py-2 text-[11px] font-semibold bg-[var(--accent-blue-soft)] text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-xl hover:bg-[var(--accent-blue-soft)]/20 transition-all transform active:scale-95"
        >
          Search
        </button>
      </div>

      {loading ? (
        <div className="text-center text-[var(--text-muted)] py-12 text-xs flex flex-col items-center gap-2">
          <span className="w-6 h-6 border-2 border-[var(--accent-blue)] border-t-transparent rounded-full animate-spin" />
          <span>Loading marketplace…</span>
        </div>
      ) : (
        <div className="space-y-3 stagger-children">
          {filtered.map((listing, idx) => (
            <div 
              key={listing.id} 
              className="bg-[var(--bg-base)] border border-[var(--border-default)] rounded-xl p-4.5 space-y-2.5 transition-all duration-300 hover:border-[var(--accent-blue)]/30 animate-slide-up shadow-sm"
              style={{ animationDelay: `${idx * 50}ms` }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[12px] font-bold text-[var(--text-primary)]">{listing.name}</span>
                    {connected.has(listing.id) && (
                      <span className="text-[9px] px-2 py-0.5 rounded-full bg-[var(--accent-green-soft)] text-[var(--accent-green)] border border-[var(--accent-green)]/15 font-semibold">Connected</span>
                    )}
                    <span className="text-[9px] text-[var(--text-muted)] font-mono">v{listing.version}</span>
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)] mt-1.5 leading-relaxed">{listing.description}</p>
                  {listing.tags && (
                    <div className="flex flex-wrap gap-1.5 mt-2.5">
                      {listing.tags.slice(0, 4).map((tag: string) => (
                        <span key={tag} className="text-[9px] px-2 py-0.5 rounded-full bg-[var(--bg-surface0)] text-[var(--text-secondary)] border border-[var(--border-default)]/40 font-medium">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}
                  {progress[listing.id] && (
                    <div className="text-[10px] text-[var(--accent-blue)] font-medium mt-2 flex items-center gap-1.5 bg-[var(--accent-blue-soft)] px-2 py-1 rounded w-fit border border-[var(--accent-blue)]/10">
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-blue)] animate-ping" />
                      <span>{progress[listing.id]}</span>
                    </div>
                  )}
                </div>
                <div>
                  {connected.has(listing.id) ? (
                    <button
                      onClick={() => handleUninstall(listing.id)}
                      className="px-3 py-1.5 text-[10px] font-semibold text-[var(--accent-red)] border border-[var(--accent-red)]/20 rounded-lg bg-[var(--accent-red-soft)] hover:bg-[var(--accent-red-soft)]/20 transition-all transform active:scale-95"
                    >
                      Disconnect
                    </button>
                  ) : (
                    <button
                      onClick={() => handleInstall(listing.id)}
                      className="px-3 py-1.5 text-[10px] font-semibold text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-lg bg-[var(--accent-blue-soft)] hover:bg-[var(--accent-blue-soft)]/20 transition-all transform active:scale-95"
                    >
                      Install
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
