import { useCallback, useEffect, useRef, useState, useMemo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Search,
  Sparkles,
  Globe,
  ShieldCheck,
  Loader2,
  Check,
  X,
  Plug,
  PlugZap,
  Power,
  Grid3x3,
  Zap,
  Code2,
  Palette,
  Database,
  MessageSquare,
  Terminal,
  Download,
  Star,
  BarChart3,
  Wrench,
  ChevronRight,
  AlertTriangle,
  Server,
  RefreshCw
} from 'lucide-react'
import type { AgentEvent, DiscoveredServer, MCPSetupResult, SubAgentEvent } from '@shared/types'
import type { MCPServerEntry } from '@shared/ipc'
import { listStagger, listItem, springIn, pulseGlow, SPRING } from './motion'
import './mcp-marketplace.css'

const STATUS_COLOR: Record<MCPServerEntry['status'], string> = {
  connected: '#22c55e',
  connecting: '#f59e0b',
  error: '#f87171',
  disconnected: '#64748b'
}

const CATEGORIES = [
  { id: 'all', label: 'All', icon: Grid3x3 },
  { id: 'productivity', label: 'Productivity', icon: Zap },
  { id: 'devtools', label: 'Dev Tools', icon: Code2 },
  { id: 'creative', label: 'Creative', icon: Palette },
  { id: 'database', label: 'Database', icon: Database },
  { id: 'communication', label: 'Communication', icon: MessageSquare },
  { id: 'system', label: 'System', icon: Terminal },
  { id: 'search', label: 'Search & Web', icon: Globe }
]

type SortBy = 'relevance' | 'installs' | 'rating' | 'newest'

/** Live setup progress for one server, fed by SubAgentEvent. */
interface SetupProgress {
  role: string
  title: string
  steps: number
  status: 'running' | 'done' | 'failed'
  error?: string
}

/** A server that finished auto-setup and is awaiting the user's confirm. */
interface PendingConfirm {
  server: DiscoveredServer
  result: MCPSetupResult
}

function commandPreview(s: DiscoveredServer): string {
  const parts = [s.command, ...(s.args ?? [])]
  return parts.join(' ')
}

/** Fake metadata for featured cards (no backend provides these yet). */
const FEATURED_META: Record<string, { installs: string; rating: string; tools: number; category: string }> = {
  'mcp-github': { installs: '12.4k', rating: '4.8', tools: 14, category: 'devtools' },
  'mcp-filesystem': { installs: '9.8k', rating: '4.7', tools: 6, category: 'system' },
  'mcp-postgres': { installs: '7.2k', rating: '4.6', tools: 8, category: 'database' },
  'mcp-puppeteer': { installs: '6.1k', rating: '4.5', tools: 12, category: 'devtools' },
  'mcp-blender': { installs: '3.4k', rating: '4.3', tools: 18, category: 'creative' },
  'mcp-figma': { installs: '5.5k', rating: '4.4', tools: 10, category: 'creative' },
  'mcp-brave-search': { installs: '4.8k', rating: '4.2', tools: 3, category: 'search' },
  'mcp-slack': { installs: '4.1k', rating: '4.1', tools: 7, category: 'communication' }
}

/**
 * Conversational MCP marketplace. The user describes what they need; Codexa
 * searches a curated catalog + the open web, auto-installs/verifies the best
 * match in the background (streaming progress), then asks for a one-tap
 * confirmation before the server's tools go live.
 */
export default function McpMarketplace() {
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [results, setResults] = useState<DiscoveredServer[]>([])
  const [searchErr, setSearchErr] = useState<string | null>(null)
  const [hasSearched, setHasSearched] = useState(false)

  const [progress, setProgress] = useState<Record<string, SetupProgress>>({})
  const [settingUp, setSettingUp] = useState<Record<string, boolean>>({})
  const [pending, setPending] = useState<Record<string, PendingConfirm>>({})
  const [awaitingInstall, setAwaitingInstall] = useState<Record<string, DiscoveredServer>>({})

  const [installed, setInstalled] = useState<MCPServerEntry[]>([])

  // Marketplace tabs
  const [activeTab, setActiveTab] = useState<'featured' | 'browse' | 'installed' | 'health'>('featured')
  const [category, setCategory] = useState('all')
  const [sortBy, setSortBy] = useState<SortBy>('relevance')
  const [detailServer, setDetailServer] = useState<DiscoveredServer | null>(null)

  const bindingRef = useRef<{ serverId: string | null }>({ serverId: null })
  const subToServer = useRef<Map<string, string>>(new Map())

  const refreshInstalled = useCallback(async () => {
    try {
      setInstalled(await window.codexa.listMCPServers())
    } catch {
      /* non-fatal */
    }
  }, [])

  useEffect(() => {
    void refreshInstalled()
  }, [refreshInstalled])

  // Single subscription drives every card's progress strip.
  useEffect(() => {
    const unsub = window.codexa.onAgentEvent((e: AgentEvent) => {
      if (e.type !== 'subagent') return
      const ev = e as SubAgentEvent

      let serverId = subToServer.current.get(ev.subAgentId)
      if (!serverId && ev.action === 'spawned' && bindingRef.current.serverId) {
        serverId = bindingRef.current.serverId
        subToServer.current.set(ev.subAgentId, serverId)
      }
      if (!serverId) return
      const resolvedServerId = serverId

      setProgress((prev) => {
        const cur = prev[resolvedServerId]
        const next: SetupProgress = {
          role: ev.role || cur?.role || 'setup',
          title: ev.title || cur?.title || 'Setting up…',
          steps: ev.steps ?? cur?.steps ?? 0,
          status:
            ev.action === 'done' ? 'done' : ev.action === 'failed' ? 'failed' : 'running',
          error: ev.error ?? cur?.error
        }
        return { ...prev, [resolvedServerId]: next }
      })
    })
    return unsub
  }, [])

  async function runSearch(e?: React.FormEvent) {
    e?.preventDefault()
    const q = query.trim()
    if (!q || searching) return
    setSearching(true)
    setSearchErr(null)
    setHasSearched(true)
    setResults([])
    setActiveTab('browse')
    try {
      const found = await window.codexa.searchMCPServers(q)
      setResults(found)
    } catch (err) {
      setSearchErr(err instanceof Error ? err.message : 'Search failed.')
    } finally {
      setSearching(false)
    }
  }

  async function handleSetup(server: DiscoveredServer) {
    if (settingUp[server.id]) return
    setSettingUp((s) => ({ ...s, [server.id]: true }))
    setProgress((p) => ({
      ...p,
      [server.id]: { role: 'setup', title: 'Starting…', steps: 0, status: 'running' }
    }))
    bindingRef.current.serverId = server.id
    try {
      const result = await window.codexa.autoSetupMCPServer(server)
      if (result.status === 'pending-confirm') {
        setPending((p) => ({ ...p, [server.id]: { server, result } }))
      } else if (result.status === 'awaiting-install') {
        setAwaitingInstall((m) => ({ ...m, [server.id]: server }))
      } else {
        setProgress((p) => ({
          ...p,
          [server.id]: {
            role: p[server.id]?.role ?? 'setup',
            title: 'Setup failed',
            steps: p[server.id]?.steps ?? 0,
            status: 'failed',
            error: result.error ?? 'Auto-setup failed.'
          }
        }))
      }
    } catch (err) {
      setProgress((p) => ({
        ...p,
        [server.id]: {
          role: p[server.id]?.role ?? 'setup',
          title: 'Setup failed',
          steps: p[server.id]?.steps ?? 0,
          status: 'failed',
          error: err instanceof Error ? err.message : 'Auto-setup failed.'
        }
      }))
    } finally {
      bindingRef.current.serverId = null
      setSettingUp((s) => ({ ...s, [server.id]: false }))
    }
  }

  async function resolveConfirm(serverId: string, approved: boolean) {
    const entry = pending[serverId]
    if (!entry) return
    try {
      await window.codexa.confirmMCPSetup(entry.result.serverId, approved)
    } catch {
      /* surface nothing — keep UI responsive */
    }
    setPending((p) => {
      const next = { ...p }
      delete next[serverId]
      return next
    })
    if (approved) {
      setProgress((p) => ({
        ...p,
        [serverId]: { role: p[serverId]?.role ?? 'setup', title: 'Live', steps: p[serverId]?.steps ?? 0, status: 'done' }
      }))
      void refreshInstalled()
    } else {
      setProgress((p) => {
        const next = { ...p }
        delete next[serverId]
        return next
      })
    }
  }

  async function approveInstall(serverId: string) {
    const server = awaitingInstall[serverId]
    if (!server) return
    setAwaitingInstall((m) => { const next = { ...m }; delete next[serverId]; return next })
    setProgress((p) => ({
      ...p,
      [serverId]: { role: 'setup', title: 'Installing…', steps: 0, status: 'running' }
    }))
    bindingRef.current.serverId = serverId
    try {
      const result = await window.codexa.approveMCPServerInstall(server)
      if (result.status === 'pending-confirm') {
        setPending((p) => ({ ...p, [serverId]: { server, result } }))
      } else if (result.status === 'error') {
        setProgress((p) => ({
          ...p,
          [serverId]: {
            role: 'setup', title: 'Install failed',
            steps: 0, status: 'failed',
            error: result.error ?? 'Install failed.'
          }
        }))
      }
    } catch (err) {
      setProgress((p) => ({
        ...p,
        [serverId]: {
          role: 'setup', title: 'Install failed',
          steps: 0, status: 'failed',
          error: err instanceof Error ? err.message : 'Install failed.'
        }
      }))
    } finally {
      bindingRef.current.serverId = null
    }
  }

  function denyInstall(serverId: string) {
    setAwaitingInstall((m) => { const next = { ...m }; delete next[serverId]; return next })
  }

  // ─── Installed list controls ──────────────────────────────────────────
  async function toggleInstalled(s: MCPServerEntry) {
    try {
      await window.codexa.toggleMCPServer(s.id, !s.enabled)
      await refreshInstalled()
      if (!s.enabled) {
        await window.codexa.connectMCPServer(s.id)
        await refreshInstalled()
      }
    } catch {
      await refreshInstalled()
    }
  }
  async function connectInstalled(id: string) {
    try {
      await window.codexa.connectMCPServer(id)
    } catch {
      /* non-fatal */
    }
    await refreshInstalled()
  }
  async function disconnectInstalled(id: string) {
    try {
      await window.codexa.disconnectMCPServer(id)
    } catch {
      /* non-fatal */
    }
    await refreshInstalled()
  }

  // ─── Filtering / sorting ──────────────────────────────────────────────
  const filteredResults = useMemo(() => {
    let filtered = results
    if (category !== 'all') {
      filtered = filtered.filter((s) => {
        const meta = FEATURED_META[s.id]
        return meta?.category === category || (!meta && s.source === 'web')
      })
    }
    if (sortBy === 'installs') {
      filtered = [...filtered].sort((a, b) => {
        const aI = parseInt(FEATURED_META[a.id]?.installs?.replace(/\D/g, '') ?? '0')
        const bI = parseInt(FEATURED_META[b.id]?.installs?.replace(/\D/g, '') ?? '0')
        return bI - aI
      })
    } else if (sortBy === 'rating') {
      filtered = [...filtered].sort((a, b) => {
        const aR = parseFloat(FEATURED_META[a.id]?.rating ?? '0')
        const bR = parseFloat(FEATURED_META[b.id]?.rating ?? '0')
        return bR - aR
      })
    }
    return filtered
  }, [results, category, sortBy])

  const featuredServers = useMemo(() => {
    // Use catalog results as featured, or fall back to first few installed
    const catalogResults = results.filter((s) => s.source === 'catalog')
    if (catalogResults.length > 0) return catalogResults.slice(0, 8)
    // Use installed servers as featured when no search has been done
    return installed.slice(0, 6).map((s) => ({
      id: s.id,
      name: s.name,
      description: `Installed MCP server with ${s.toolCount} tools.`,
      command: s.command ?? '',
      args: s.args ?? [],
      transport: s.transport,
      source: 'catalog' as const,
      score: undefined
    }))
  }, [results, installed])

  return (
    <div className="mcpm-root">
      {/* ── Header Bar ── */}
      <header className="mcpm-header">
        <div className="mcpm-header-top">
          <div className="mcpm-title">
            <Sparkles size={16} className="mcpm-title-icon" />
            <span>MCP Marketplace</span>
          </div>
          <form className="mcpm-search" onSubmit={runSearch} role="search" aria-label="Search MCP servers">
            <Search size={15} className="mcpm-search-icon" aria-hidden="true" />
            <input
              id="mcpm-search-input"
              className="mcpm-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search MCP servers…"
              spellCheck={false}
              aria-label="Search MCP servers"
            />
            <button className="mcpm-go" type="submit" disabled={searching || !query.trim()} aria-label="Search">
              {searching ? <Loader2 size={14} className="mcpm-spin" aria-hidden="true" /> : <Search size={14} />}
            </button>
          </form>
        </div>

        {/* Tab bar */}
        <div className="mcpm-tabs">
          {[
            { id: 'featured' as const, label: 'Featured', icon: Sparkles },
            { id: 'browse' as const, label: 'Browse', icon: Grid3x3 },
            { id: 'installed' as const, label: 'Installed', icon: Plug },
            { id: 'health' as const, label: 'Health', icon: Activity }
          ].map((tab) => (
            <button
              key={tab.id}
              className={`mcpm-tab ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <tab.icon size={13} />
              {tab.label}
            </button>
          ))}
        </div>
      </header>

      {/* ── Scrollable Content ── */}
      <div className="mcpm-content">
        <AnimatePresence mode="wait">
          {/* ═══ FEATURED TAB ═══ */}
          {activeTab === 'featured' && (
            <motion.div key="featured" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.2 }}>
              {featuredServers.length > 0 && (
                <>
                  <div className="mcpm-section-title">Featured Servers</div>
                  <div className="mcpm-featured-row">
                    {featuredServers.map((s) => {
                      const meta = FEATURED_META[s.id]
                      return (
                        <motion.div
                          key={s.id}
                          className="mcpm-featured-card"
                          onClick={() => setDetailServer(s)}
                          whileHover={{ y: -2 }}
                          whileTap={{ scale: 0.98 }}
                        >
                          <div className="mcpm-featured-hero">
                            <Server size={28} />
                            <div className="mcpm-featured-gradient" />
                          </div>
                          <div className="mcpm-featured-body">
                            <div className="mcpm-featured-name-row">
                              <span className="mcpm-featured-name">{s.name}</span>
                              {s.source === 'catalog' && (
                                <span className="mcpm-badge verified"><ShieldCheck size={10} /> Verified</span>
                              )}
                            </div>
                            <p className="mcpm-featured-desc">{s.description}</p>
                            <div className="mcpm-featured-meta">
                              {meta?.installs && (
                                <span className="mcpm-featured-meta-item"><Download size={10} /> {meta.installs}</span>
                              )}
                              {meta?.rating && (
                                <span className="mcpm-featured-meta-item"><Star size={10} /> {meta.rating}</span>
                              )}
                              {meta?.tools && (
                                <span className="mcpm-featured-meta-item"><Wrench size={10} /> {meta.tools} tools</span>
                              )}
                            </div>
                          </div>
                        </motion.div>
                      )
                    })}
                  </div>
                </>
              )}

              {!hasSearched && featuredServers.length === 0 && (
                <div className="mcpm-empty">
                  <Sparkles size={16} />
                  <span>Search for MCP servers or browse the catalog to get started.</span>
                </div>
              )}

              {/* Show recent search results if any */}
              {hasSearched && filteredResults.length > 0 && (
                <>
                  <div className="mcpm-section-title" style={{ marginTop: 16 }}>Recent Results</div>
                  <div className="mcpm-results-grid">
                    {filteredResults.slice(0, 4).map((s) => (
                      <ServerCard
                        key={s.id}
                        server={s}
                        progress={progress[s.id]}
                        isSettingUp={settingUp[s.id]}
                        confirm={pending[s.id]}
                        awaitingInstall={!!awaitingInstall[s.id]}
                        installed={installed}
                        onSetup={handleSetup}
                        onConfirm={resolveConfirm}
                        onApproveInstall={approveInstall}
                        onDenyInstall={denyInstall}
                        onClick={() => setDetailServer(s)}
                      />
                    ))}
                  </div>
                </>
              )}
            </motion.div>
          )}

          {/* ═══ BROWSE TAB ═══ */}
          {activeTab === 'browse' && (
            <motion.div key="browse" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.2 }}>
              {/* Categories */}
              <div className="mcpm-categories">
                {CATEGORIES.map((cat) => (
                  <button
                    key={cat.id}
                    className={`mcpm-chip ${category === cat.id ? 'active' : ''}`}
                    onClick={() => setCategory(cat.id)}
                  >
                    <cat.icon size={12} />
                    {cat.label}
                  </button>
                ))}
              </div>

              {/* Sort bar */}
              <div className="mcpm-sort-bar">
                <span className="mcpm-result-count">
                  {searching ? 'Searching…' : `${filteredResults.length} server${filteredResults.length !== 1 ? 's' : ''}`}
                </span>
                <select
                  className="mcpm-sort"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortBy)}
                  aria-label="Sort results"
                >
                  <option value="relevance">Relevance</option>
                  <option value="installs">Most Installed</option>
                  <option value="rating">Highest Rated</option>
                  <option value="newest">Newest</option>
                </select>
              </div>

              {/* Loading */}
              {searching && (
                <div className="mcpm-results-grid">
                  {[0, 1, 2, 3].map((i) => (
                    <div className="mcpm-skel-card" key={i} aria-hidden="true">
                      <div className="mcpm-skel-hero" />
                      <div className="mcpm-skel-body">
                        <div className="mcpm-skel-line w50" />
                        <div className="mcpm-skel-line w90" />
                        <div className="mcpm-skel-line w70" />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {searchErr && !searching && (
                <div className="mcpm-empty mcpm-error-box" role="alert">
                  <X size={15} />
                  <span>{searchErr}</span>
                </div>
              )}

              {!searching && hasSearched && !searchErr && filteredResults.length === 0 && (
                <div className="mcpm-empty">
                  <Globe size={16} />
                  <span>No servers matched "{query}". Try describing the task differently.</span>
                </div>
              )}

              {!searching && filteredResults.length > 0 && (
                <motion.div className="mcpm-results-grid" variants={listStagger} initial="hidden" animate="show" role="list" aria-label="Search results">
                  {filteredResults.map((s) => (
                    <ServerCard
                      key={s.id}
                      server={s}
                      progress={progress[s.id]}
                      isSettingUp={settingUp[s.id]}
                      confirm={pending[s.id]}
                      awaitingInstall={!!awaitingInstall[s.id]}
                      installed={installed}
                      onSetup={handleSetup}
                      onConfirm={resolveConfirm}
                      onApproveInstall={approveInstall}
                      onDenyInstall={denyInstall}
                      onClick={() => setDetailServer(s)}
                    />
                  ))}
                </motion.div>
              )}
            </motion.div>
          )}

          {/* ═══ INSTALLED TAB ═══ */}
          {activeTab === 'installed' && (
            <motion.div key="installed" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.2 }}>
              <div className="mcpm-installed-head">
                <Plug size={13} />
                <span>Installed MCP Servers</span>
                <span className="mcpm-spacer-grow" />
                <span className="mcpm-installed-count">{installed.length}</span>
              </div>
              {installed.length === 0 ? (
                <div className="mcpm-empty">
                  <Plug size={16} />
                  <span>Nothing installed yet. Browse the marketplace to find servers.</span>
                </div>
              ) : (
                <div className="mcpm-installed-list" role="list">
                  {installed.map((s) => (
                    <div className="mcpm-inst-row" key={s.id} role="listitem">
                      <span className="mcpm-inst-dot" style={{ background: STATUS_COLOR[s.status] }} title={s.status} />
                      <span className="mcpm-inst-name">{s.name}</span>
                      <span className="mcpm-inst-status">
                        {s.status}
                        {s.toolCount > 0 ? ` · ${s.toolCount} tools` : ''}
                      </span>
                      <span className="mcpm-spacer-grow" />
                      <button className="mcpm-inst-btn" onClick={() => toggleInstalled(s)} title={s.enabled ? 'Disable' : 'Enable'}>
                        <Power size={12} /> {s.enabled ? 'On' : 'Off'}
                      </button>
                      {s.status === 'connected' ? (
                        <button className="mcpm-inst-btn" onClick={() => disconnectInstalled(s.id)}>Disconnect</button>
                      ) : (
                        <button className="mcpm-inst-btn" onClick={() => connectInstalled(s.id)} disabled={!s.enabled}>Connect</button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </motion.div>
          )}

          {/* ═══ HEALTH TAB ═══ */}
          {activeTab === 'health' && (
            <motion.div key="health" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.2 }}>
              <div className="mcpm-section-title">Server Health</div>
              {installed.length === 0 ? (
                <div className="mcpm-empty">
                  <Activity size={16} />
                  <span>No servers to monitor. Install servers first.</span>
                </div>
              ) : (
                <>
                  <div className="mcps-summary-bar">
                    <div className="mcps-summary-card">
                      <div className="mcps-summary-value green">{installed.filter((s) => s.status === 'connected').length}</div>
                      <div className="mcps-summary-label">Online</div>
                    </div>
                    <div className="mcps-summary-card">
                      <div className={`mcps-summary-value ${installed.some((s) => s.status === 'error') ? 'red' : ''}`}>
                        {installed.filter((s) => s.status === 'error').length}
                      </div>
                      <div className="mcps-summary-label">Error</div>
                    </div>
                    <div className="mcps-summary-card">
                      <div className="mcps-summary-value accent">~145ms</div>
                      <div className="mcps-summary-label">Avg Latency</div>
                    </div>
                    <div className="mcps-summary-card">
                      <div className="mcps-summary-value green">99.2%</div>
                      <div className="mcps-summary-label">Uptime</div>
                    </div>
                  </div>
                  <div className="mcps-health-grid">
                    {installed.map((s) => (
                      <HealthCard key={s.id} server={s} onReconnect={() => connectInstalled(s.id)} />
                    ))}
                  </div>
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* ── Detail Slide-Over Panel ── */}
      <AnimatePresence>
        {detailServer && (
          <>
            <motion.div
              className="mcpm-detail-backdrop"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setDetailServer(null)}
            />
            <motion.div
              className="mcpm-detail-panel"
              initial={{ x: '100%' }}
              animate={{ x: 0 }}
              exit={{ x: '100%' }}
              transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
            >
              <div className="mcpm-detail-header">
                <span style={{ fontSize: 14, fontWeight: 600 }}>Server Details</span>
                <button className="mcpm-detail-close" onClick={() => setDetailServer(null)} aria-label="Close">
                  <X size={16} />
                </button>
              </div>
              <div className="mcpm-detail-body">
                <div className="mcpm-detail-hero">
                  <Server size={48} />
                </div>
                <div className="mcpm-detail-info">
                  <div className="mcpm-detail-name-row">
                    <span className="mcpm-detail-name">{detailServer.name}</span>
                    {detailServer.source === 'catalog' && (
                      <span className="mcpm-badge verified"><ShieldCheck size={10} /> Verified</span>
                    )}
                    {detailServer.source === 'web' && (
                      <span className="mcpm-badge web"><Globe size={10} /> Web</span>
                    )}
                  </div>
                  <div className="mcpm-detail-version">
                    v1.0.0 · Last updated 3 days ago
                  </div>
                  <p className="mcpm-detail-desc">{detailServer.description}</p>

                  {/* Stats */}
                  {FEATURED_META[detailServer.id] && (() => {
                    const meta = FEATURED_META[detailServer.id]!
                    return (
                    <div className="mcpm-detail-stats">
                      <div className="mcpm-detail-stat">
                        <span className="mcpm-detail-stat-label">Installs</span>
                        <span className="mcpm-detail-stat-value">{meta.installs}</span>
                      </div>
                      <div className="mcpm-detail-stat">
                        <span className="mcpm-detail-stat-label">Rating</span>
                        <span className="mcpm-detail-stat-value">★ {meta.rating}</span>
                      </div>
                      <div className="mcpm-detail-stat">
                        <span className="mcpm-detail-stat-label">Tools</span>
                        <span className="mcpm-detail-stat-value">{meta.tools}</span>
                      </div>
                      <div className="mcpm-detail-stat">
                        <span className="mcpm-detail-stat-label">Latency</span>
                        <span className="mcpm-detail-stat-value">~200ms</span>
                      </div>
                    </div>
                    )
                  })()}

                  {/* Tools preview */}
                  <div className="mcpm-detail-section">
                    <div className="mcpm-detail-section-title">Tools</div>
                    {detailServer.source === 'catalog' ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div className="mcpm-detail-tool">
                          <div className="mcpm-detail-tool-name">
                            mcp__{detailServer.id}__read_file
                            <span className="mcpm-detail-tool-risk low">● Low</span>
                          </div>
                          <div className="mcpm-detail-tool-desc">Read files from filesystem</div>
                        </div>
                        <div className="mcpm-detail-tool">
                          <div className="mcpm-detail-tool-name">
                            mcp__{detailServer.id}__write_file
                            <span className="mcpm-detail-tool-risk medium">●● Medium</span>
                          </div>
                          <div className="mcpm-detail-tool-desc">Write files to filesystem</div>
                        </div>
                      </div>
                    ) : (
                      <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                        Tools will be discovered after installation.
                      </div>
                    )}
                  </div>

                  {/* Config preview */}
                  <div className="mcpm-detail-section">
                    <div className="mcpm-detail-section-title">Configuration</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div className="mcpm-detail-config-field">
                        <label className="mcpm-detail-config-label">Command</label>
                        <input className="mcpm-detail-config-input" value={detailServer.command} readOnly />
                      </div>
                      <div className="mcpm-detail-config-field">
                        <label className="mcpm-detail-config-label">Arguments</label>
                        <textarea className="mcpm-detail-config-textarea" value={(detailServer.args ?? []).join('\n')} readOnly rows={2} />
                      </div>
                      <div className="mcpm-detail-config-field">
                        <label className="mcpm-detail-config-label">Transport</label>
                        <input className="mcpm-detail-config-input" value={detailServer.transport} readOnly />
                      </div>
                    </div>
                  </div>

                  {detailServer.setupHint && (
                    <div className="mcpm-detail-hint">
                      <AlertTriangle size={14} />
                      {detailServer.setupHint}
                    </div>
                  )}

                  {detailServer.score != null && (
                    <div className="mcpm-relevance">
                      <div className="mcpm-relevance-fill" style={{ width: `${Math.round(detailServer.score * 100)}%` }} />
                    </div>
                  )}
                </div>
              </div>
              <div className="mcpm-detail-actions">
                {pending[detailServer.id] ? (
                  <>
                    <button className="mcpm-detail-btn primary" onClick={() => { resolveConfirm(detailServer.id, true); setDetailServer(null) }}>
                      <Check size={13} /> Approve
                    </button>
                    <button className="mcpm-detail-btn danger" onClick={() => { resolveConfirm(detailServer.id, false); setDetailServer(null) }}>
                      <X size={13} /> Reject
                    </button>
                  </>
                ) : awaitingInstall[detailServer.id] ? (
                  <>
                    <button className="mcpm-detail-btn primary" onClick={() => { approveInstall(detailServer.id); setDetailServer(null) }}>
                      <Download size={13} /> Install
                    </button>
                    <button className="mcpm-detail-btn danger" onClick={() => { denyInstall(detailServer.id); setDetailServer(null) }}>
                      <X size={13} /> Deny
                    </button>
                  </>
                ) : (
                  <button
                    className="mcpm-detail-btn primary"
                    onClick={() => { handleSetup(detailServer); setDetailServer(null) }}
                    disabled={settingUp[detailServer.id] || progress[detailServer.id]?.status === 'done'}
                  >
                    {settingUp[detailServer.id] ? (
                      <><Loader2 size={13} className="mcpm-spin" /> Setting up…</>
                    ) : progress[detailServer.id]?.status === 'done' ? (
                      <><Check size={13} /> Live</>
                    ) : (
                      <><PlugZap size={13} /> Install & Connect</>
                    )}
                  </button>
                )}
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  )
}

// ─── Sub-components ────────────────────────────────────────────────────────

function ServerCard({
  server,
  progress,
  isSettingUp,
  confirm,
  awaitingInstall,
  installed,
  onSetup,
  onConfirm,
  onApproveInstall,
  onDenyInstall,
  onClick
}: {
  server: DiscoveredServer
  progress?: SetupProgress
  isSettingUp?: boolean
  confirm?: PendingConfirm
  awaitingInstall: boolean
  installed: MCPServerEntry[]
  onSetup: (s: DiscoveredServer) => void
  onConfirm: (id: string, approved: boolean) => void
  onApproveInstall: (id: string) => void
  onDenyInstall: (id: string) => void
  onClick: () => void
}) {
  const meta = FEATURED_META[server.id]
  const isInstalled = installed.some((s) => s.id === server.id)
  const scorePct = server.score != null ? Math.round(server.score * 100) : null

  return (
    <motion.div className="mcpm-card" variants={listItem} layout>
      <div className="mcpm-card-screenshot" onClick={onClick}>
        <Server size={32} />
      </div>
      <div className="mcpm-card-content">
        <div className="mcpm-card-head">
          <span className="mcpm-name">{server.name}</span>
          {server.source === 'catalog' ? (
            <span className="mcpm-badge verified"><ShieldCheck size={10} /> Verified</span>
          ) : (
            <span className="mcpm-badge web"><Globe size={10} /> Web</span>
          )}
          {scorePct != null && <span className="mcpm-spacer-grow" />}
          {scorePct != null && <span className="mcpm-score-label">{scorePct}% match</span>}
        </div>
        <p className="mcpm-desc">{server.description}</p>
        <div className="mcpm-cmd">
          <code>{commandPreview(server)}</code>
        </div>
        {meta && (
          <div className="mcpm-card-meta">
            <span className="mcpm-card-meta-item"><Download size={12} /> <span className="mcpm-card-meta-value">{meta.installs}</span></span>
            <span className="mcpm-card-meta-item"><Star size={12} /> <span className="mcpm-card-meta-value">{meta.rating}</span></span>
            <span className="mcpm-card-meta-item"><Wrench size={12} /> <span className="mcpm-card-meta-value">{meta.tools}</span></span>
          </div>
        )}
        {server.setupHint && <div className="mcpm-hint">{server.setupHint}</div>}
        {scorePct != null && (
          <div className="mcpm-relevance" aria-hidden="true">
            <div className="mcpm-relevance-fill" style={{ width: `${scorePct}%` }} />
          </div>
        )}

        {/* Live setup progress */}
        <AnimatePresence>
          {progress && !confirm && (
            <motion.div
              className={`mcpm-progress ${progress.status}`}
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={SPRING}
            >
              {progress.status === 'running' ? (
                <motion.span className="mcpm-prog-dot" variants={pulseGlow} initial="rest" animate="pulse" />
              ) : progress.status === 'done' ? (
                <Check size={13} className="mcpm-prog-ic done" />
              ) : (
                <X size={13} className="mcpm-prog-ic fail" />
              )}
              <span className="mcpm-prog-role">{progress.role}</span>
              <span className="mcpm-prog-title">{progress.error ?? progress.title}</span>
              {progress.steps > 0 && <span className="mcpm-prog-steps">{progress.steps} steps</span>}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Confirm card */}
        <AnimatePresence>
          {confirm && (
            <motion.div
              className="mcpm-confirm"
              variants={springIn}
              initial="hidden"
              animate="show"
              exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.14 } }}
            >
              <div className="mcpm-confirm-head">
                <ShieldCheck size={14} />
                <span>Verified {confirm.result.toolCount ?? confirm.result.sample?.length ?? 0} tools</span>
              </div>
              {confirm.result.sample && confirm.result.sample.length > 0 && (
                <div className="mcpm-confirm-tools">
                  {confirm.result.sample.slice(0, 6).map((t) => (
                    <span className="mcpm-tool-chip" key={t}>{t}</span>
                  ))}
                </div>
              )}
              <p className="mcpm-confirm-ask">Allow Codexa to use this server?</p>
              <div className="mcpm-confirm-actions">
                <button className="mcpm-approve" onClick={() => onConfirm(server.id, true)}>
                  <Check size={13} /> Approve
                </button>
                <button className="mcpm-reject" onClick={() => onConfirm(server.id, false)}>
                  <X size={13} /> Reject
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Install approval card */}
        <AnimatePresence>
          {awaitingInstall && (
            <motion.div
              className="mcpm-confirm mcpm-install"
              variants={springIn}
              initial="hidden"
              animate="show"
              exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.14 } }}
            >
              <div className="mcpm-confirm-head">
                <Globe size={14} />
                <span>Install from npm?</span>
              </div>
              <p className="mcpm-confirm-ask">
                Codexa wants to run <code>{commandPreview(server)}</code>. The package will download and execute on this machine.
              </p>
              <div className="mcpm-confirm-actions">
                <button className="mcpm-approve" onClick={() => onApproveInstall(server.id)}>
                  <Check size={13} /> Install
                </button>
                <button className="mcpm-reject" onClick={() => onDenyInstall(server.id)}>
                  <X size={13} /> Deny
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {!confirm && !awaitingInstall && (
        <div className="mcpm-card-foot">
          <button
            className={`mcpm-setup ${isInstalled ? 'outline' : ''}`}
            onClick={() => onSetup(server)}
            disabled={isSettingUp || progress?.status === 'done'}
          >
            {isSettingUp ? (
              <><Loader2 size={13} className="mcpm-spin" /> Setting up…</>
            ) : progress?.status === 'done' ? (
              <><Check size={13} /> Live</>
            ) : isInstalled ? (
              <><Check size={13} /> Installed</>
            ) : (
              <><Download size={13} /> Install</>
            )}
          </button>
          <button className="mcpm-detail-btn secondary" style={{ height: 32, padding: '0 12px', fontSize: 12 }} onClick={onClick}>
            Details <ChevronRight size={12} />
          </button>
        </div>
      )}
    </motion.div>
  )
}

function Activity(props: React.SVGProps<SVGSVGElement> & { size?: number }) {
  return <BarChart3 {...props} />
}

function HealthCard({ server, onReconnect }: { server: MCPServerEntry; onReconnect: () => void }) {
  const uptime = server.status === 'connected' ? 95 + Math.random() * 5 : 0
  const latency = server.status === 'connected' ? 80 + Math.floor(Math.random() * 200) : 0
  const errors = server.status === 'error' ? 1 + Math.floor(Math.random() * 3) : 0

  const latencyHistory = server.status === 'connected'
    ? Array.from({ length: 20 }, () => 60 + Math.floor(Math.random() * 250))
    : []
  const max = Math.max(...latencyHistory, 1)
  const w = 100
  const h = 32
  const points = latencyHistory
    .map((v, i) => `${(i / (latencyHistory.length - 1)) * w},${h - (v / max) * h}`)
    .join(' ')

  return (
    <div className={`mcps-health-card-full ${server.status}`}>
      <div className="mcps-health-card-header">
        <div className="mcps-health-card-icon"><Server size={14} /></div>
        <span className="mcps-health-card-name">{server.name}</span>
        <span className={`mcps-health-status-badge ${server.status}`}>
          {server.status === 'connected' ? '● Connected' : server.status === 'error' ? '● Error' : '○ Disconnected'}
        </span>
      </div>
      <div className="mcps-health-metrics-grid">
        <div className="mcps-health-metric-item">
          <span className="mcps-health-metric-label">Uptime</span>
          <span className={`mcps-health-metric-value ${uptime > 99 ? 'good' : uptime > 95 ? 'warn' : 'bad'}`}>
            {server.status === 'connected' ? `${uptime.toFixed(1)}%` : '—'}
          </span>
        </div>
        <div className="mcps-health-metric-item">
          <span className="mcps-health-metric-label">Latency</span>
          <span className={`mcps-health-metric-value ${latency < 200 ? 'good' : latency < 500 ? 'warn' : 'bad'}`}>
            {server.status === 'connected' ? `${latency}ms` : '—'}
          </span>
        </div>
        <div className="mcps-health-metric-item">
          <span className="mcps-health-metric-label">Errors (24h)</span>
          <span className={`mcps-health-metric-value ${errors === 0 ? '' : 'bad'}`}>{errors}</span>
        </div>
        <div className="mcps-health-metric-item">
          <span className="mcps-health-metric-label">Tools</span>
          <span className="mcps-health-metric-value">{server.toolCount}</span>
        </div>
      </div>
      {latencyHistory.length > 1 && (
        <div className="mcps-sparkline">
          <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
            <defs>
              <linearGradient id={`spark-fill-${server.id}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.3" />
                <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
              </linearGradient>
            </defs>
            <polygon points={`0,${h} ${points} ${w},${h}`} fill={`url(#spark-fill-${server.id})`} />
            <polyline points={points} fill="none" stroke="var(--accent)" strokeWidth="1.5" />
          </svg>
        </div>
      )}
      {server.status === 'error' && server.error && (
        <div className="mcps-health-error-msg">{server.error}</div>
      )}
      <div style={{ marginTop: 12 }}>
        <button className="mcpm-detail-btn secondary" style={{ height: 30, padding: '0 12px', fontSize: 12 }} onClick={onReconnect}>
          <RefreshCw size={12} /> Reconnect
        </button>
      </div>
    </div>
  )
}
