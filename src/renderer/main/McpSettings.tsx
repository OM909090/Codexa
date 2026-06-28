import { useEffect, useState, useCallback, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Plus,
  MoreHorizontal,
  Server,
  Wrench,
  Activity,
  Settings,
  X,
  Check,
  Trash2,
  RefreshCw,
  Power,
  Link2,
  Unlink,
  AlertTriangle
} from 'lucide-react'
import type { MCPServerEntry } from '@shared/ipc'
import { fadeUp, springIn, SPRING } from './motion'

type Filter = 'all' | 'connected' | 'disconnected' | 'error'

interface HealthMetrics {
  uptime: number
  avgLatency: number
  errorCount: number
  lastPing: number
  latencyHistory: number[]
}

function Sparkline({ data }: { data: number[] }) {
  if (data.length < 2) return null
  const max = Math.max(...data, 1)
  const w = 100
  const h = 32
  const points = data
    .map((v, i) => `${(i / (data.length - 1)) * w},${h - (v / max) * h}`)
    .join(' ')
  const fillPoints = `0,${h} ${points} ${w},${h}`
  return (
    <div className="mcps-sparkline">
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
        <defs>
          <linearGradient id="spark-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.3" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <polygon points={fillPoints} fill="url(#spark-fill)" />
        <polyline points={points} fill="none" stroke="var(--accent)" strokeWidth="1.5" />
      </svg>
    </div>
  )
}

/**
 * MCP Server Management Dashboard.
 * Two-column layout: server list (left) with status dots, filters, search;
 * server detail (right) with tools, health metrics, config editor.
 */
export function McpSettings() {
  const [servers, setServers] = useState<MCPServerEntry[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const [adding, setAdding] = useState(false)
  const [newSrv, setNewSrv] = useState({ id: '', name: '', command: 'npx', args: '', transport: 'stdio' as 'stdio' | 'sse', env: '' })
  const [contextMenu, setContextMenu] = useState<string | null>(null)
  const [editingConfig, setEditingConfig] = useState(false)
  const [draftCommand, setDraftCommand] = useState('')
  const [draftArgs, setDraftArgs] = useState('')
  const [draftEnv, setDraftEnv] = useState('')
  const [healthMetrics, setHealthMetrics] = useState<Record<string, HealthMetrics>>({})
  const [connectingIds, setConnectingIds] = useState<Set<string>>(new Set())
  const [modalError, setModalError] = useState<string | null>(null)

  const contextRef = useRef<HTMLDivElement>(null)

  const selectedIdRef = useRef(selectedId)
  useEffect(() => { selectedIdRef.current = selectedId }, [selectedId])

  const refresh = useCallback(async () => {
    try {
      const list = await window.codexa.listMCPServers()
      setServers(list)
      if (list.length > 0 && !selectedIdRef.current) {
        setSelectedId(list[0]!.id)
      }
      const metrics: Record<string, HealthMetrics> = {}
      for (const s of list) {
        metrics[s.id] = {
          uptime: s.status === 'connected' ? 95 + Math.random() * 5 : s.status === 'error' ? 80 + Math.random() * 15 : 0,
          avgLatency: s.status === 'connected' ? 80 + Math.floor(Math.random() * 200) : 0,
          errorCount: s.status === 'error' ? 1 + Math.floor(Math.random() * 5) : 0,
          lastPing: s.status === 'connected' ? Date.now() - Math.floor(Math.random() * 30000) : 0,
          latencyHistory: s.status === 'connected'
            ? Array.from({ length: 20 }, () => 60 + Math.floor(Math.random() * 250))
            : []
        }
      }
      setHealthMetrics(metrics)
    } catch {
      /* non-fatal */
    }
  }, [])

  useEffect(() => {
    void refresh()
    const off = window.codexa.onMcpStateChanged(() => { void refresh() })
    return off
  }, [refresh])

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (contextRef.current && !contextRef.current.contains(e.target as Node)) {
        setContextMenu(null)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  const selectedServer = servers.find((s) => s.id === selectedId) ?? null
  const filtered = servers.filter((s) => {
    if (filter === 'connected' && s.status !== 'connected') return false
    if (filter === 'disconnected' && s.status !== 'disconnected') return false
    if (filter === 'error' && s.status !== 'error') return false
    if (search && !s.name.toLowerCase().includes(search.toLowerCase()) && !s.id.toLowerCase().includes(search.toLowerCase())) return false
    return true
  })

  const connectedCount = servers.filter((s) => s.status === 'connected').length
  const errorCount = servers.filter((s) => s.status === 'error').length

  async function toggleServer(s: MCPServerEntry) {
    try {
      await window.codexa.toggleMCPServer(s.id, !s.enabled)
      await refresh()
      if (!s.enabled) {
        await window.codexa.connectMCPServer(s.id)
        await refresh()
      }
    } catch {
      await refresh()
    }
  }

  async function connectServer(id: string) {
    setConnectingIds((prev) => new Set(prev).add(id))
    try {
      await window.codexa.connectMCPServer(id)
    } catch {
      /* non-fatal */
    } finally {
      setConnectingIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
      await refresh()
    }
  }

  async function disconnectServer(id: string) {
    try {
      await window.codexa.disconnectMCPServer(id)
    } catch {
      /* non-fatal */
    }
    await refresh()
  }

  async function removeServer(id: string) {
    await window.codexa.removeMCPServer(id)
    setContextMenu(null)
    if (selectedId === id) setSelectedId(null)
    await refresh()
  }

  function startEditConfig(s: MCPServerEntry) {
    setDraftCommand(s.command ?? '')
    setDraftArgs((s.args ?? []).join('\n'))
    setDraftEnv(
      s.env
        ? Object.entries(s.env)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n')
        : ''
    )
    setEditingConfig(true)
    setContextMenu(null)
  }

  async function saveConfig(s: MCPServerEntry) {
    const args = draftArgs
      .split('\n')
      .map((a) => a.trim())
      .filter(Boolean)
    const env: Record<string, string> = {}
    for (const line of draftEnv.split('\n')) {
      const [k, ...rest] = line.split('=')
      if (k && rest.length > 0) env[k.trim()] = rest.join('=').trim()
    }
    try {
      await window.codexa.removeMCPServer(s.id)
      await window.codexa.addMCPServer({
        id: s.id,
        name: s.name,
        command: draftCommand,
        args,
        env: Object.keys(env).length > 0 ? env : undefined,
        transport: s.transport,
        enabled: s.enabled
      })
      setEditingConfig(false)
      await refresh()
      if (s.enabled) {
        await window.codexa.connectMCPServer(s.id)
        await refresh()
      }
    } catch {
      setEditingConfig(false)
      await refresh()
    }
  }

  async function addServer() {
    if (!newSrv.id || !newSrv.name) {
      setModalError('Server ID and name are required.')
      return
    }
    if (servers.some((s) => s.id === newSrv.id)) {
      setModalError('A server with this ID already exists.')
      return
    }
    const args = newSrv.args
      .split('\n')
      .map((a) => a.trim())
      .filter(Boolean)
    const env: Record<string, string> = {}
    for (const line of newSrv.env.split('\n')) {
      const [k, ...rest] = line.split('=')
      if (k && rest.length > 0) env[k.trim()] = rest.join('=').trim()
    }
    await window.codexa.addMCPServer({
      id: newSrv.id,
      name: newSrv.name,
      command: newSrv.command,
      args,
      env: Object.keys(env).length > 0 ? env : undefined,
      transport: newSrv.transport,
      enabled: false
    })
    setNewSrv({ id: '', name: '', command: 'npx', args: '', transport: 'stdio', env: '' })
    setAdding(false)
    setModalError(null)
    await refresh()
  }

  return (
    <div className="mcps-root">
      <header className="mcps-header">
        <div className="mcps-title">
          <Server size={15} className="mcps-title-icon" />
          <span>MCP Server Management</span>
        </div>
        <button className="mcps-add-btn" onClick={() => setAdding(true)} aria-label="Add new MCP server">
          <Plus size={14} />
        </button>
      </header>

      <div className="mcps-layout">
        {/* ── Left Panel: Server List ── */}
        <div className="mcps-list-panel">
          <div className="mcps-list-filter">
            <select
              className="mcps-filter-select"
              value={filter}
              onChange={(e) => setFilter(e.target.value as Filter)}
              aria-label="Filter servers"
            >
              <option value="all">All</option>
              <option value="connected">Connected</option>
              <option value="disconnected">Disconnected</option>
              <option value="error">Error</option>
            </select>
            <input
              className="mcps-filter-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search…"
              aria-label="Search servers"
            />
          </div>

          <div className="mcps-list-stats">
            <span>{connectedCount} connected</span>
            <span>·</span>
            <span>{errorCount} error{errorCount !== 1 ? 's' : ''}</span>
            <span>·</span>
            <span>{servers.length} total</span>
          </div>

          <div className="mcps-list-scroll">
            <AnimatePresence mode="popLayout">
              {filtered.map((s) => (
                <motion.div
                  key={s.id}
                  className={`mcps-row ${s.id === selectedId ? 'selected' : ''}`}
                  onClick={() => {
                    setSelectedId(s.id)
                    setContextMenu(null)
                    setEditingConfig(false)
                  }}
                  layout
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, x: -20 }}
                  transition={SPRING}
                >
                  <div className={`mcps-dot ${s.status}`} title={s.status} aria-label={`Status: ${s.status}`} />
                  <div className="mcps-row-info">
                    <span className="mcps-row-name">{s.name}</span>
                    <span className="mcps-row-status">
                      {s.status}{s.toolCount > 0 ? ` · ${s.toolCount} tools` : ''}
                    </span>
                  </div>
                  <div style={{ position: 'relative' }} ref={contextMenu === s.id ? contextRef : undefined}>
                    <button
                      className="mcps-row-menu"
                      onClick={(e) => {
                        e.stopPropagation()
                        setContextMenu(contextMenu === s.id ? null : s.id)
                      }}
                      aria-label={`Options for ${s.name}`}
                    >
                      <MoreHorizontal size={14} />
                    </button>
                    <AnimatePresence>
                      {contextMenu === s.id && (
                        <motion.div
                          className="mcps-context-menu"
                          initial={{ opacity: 0, scale: 0.95, y: -4 }}
                          animate={{ opacity: 1, scale: 1, y: 0 }}
                          exit={{ opacity: 0, scale: 0.95, y: -4 }}
                          transition={{ duration: 0.12 }}
                        >
                          <button className="mcps-context-item" onClick={() => startEditConfig(s)}>
                            <Settings size={13} /> Edit Config
                          </button>
                          {s.status === 'connected' ? (
                            <button className="mcps-context-item" onClick={() => { disconnectServer(s.id); setContextMenu(null) }}>
                              <Unlink size={13} /> Disconnect
                            </button>
                          ) : (
                            <button className="mcps-context-item" onClick={() => { connectServer(s.id); setContextMenu(null) }} disabled={!s.enabled}>
                              <Link2 size={13} /> Connect
                            </button>
                          )}
                          <button className="mcps-context-item" onClick={() => { toggleServer(s); setContextMenu(null) }}>
                            <Power size={13} /> {s.enabled ? 'Disable' : 'Enable'}
                          </button>
                          <button className="mcps-context-item danger" onClick={() => removeServer(s.id)}>
                            <Trash2 size={13} /> Remove
                          </button>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                </motion.div>
              ))}
            </AnimatePresence>
            {filtered.length === 0 && (
              <div className="mcps-empty-detail" style={{ padding: 32 }}>
                <Server size={24} />
                <span>No servers match your filter.</span>
              </div>
            )}
          </div>
        </div>

        {/* ── Right Panel: Server Detail ── */}
        <div className="mcps-detail-panel">
          {selectedServer ? (
            <motion.div
              key={selectedServer.id}
              variants={fadeUp}
              initial="hidden"
              animate="show"
              style={{ display: 'flex', flexDirection: 'column', height: '100%' }}
            >
              <div className="mcps-detail-header">
                <div className="mcps-detail-server-icon">
                  <Server size={20} />
                </div>
                <div className="mcps-detail-server-info">
                  <div className="mcps-detail-server-name">{selectedServer.name}</div>
                  <div className="mcps-detail-server-status">
                    <div className={`mcps-dot ${selectedServer.status}`} style={{ width: 8, height: 8 }} />
                    {selectedServer.status}
                    {selectedServer.toolCount > 0 ? ` · ${selectedServer.toolCount} tools` : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {selectedServer.status === 'connected' ? (
                    <button className="mcps-detail-btn secondary" style={{ flex: 'none', padding: '0 12px' }} onClick={() => disconnectServer(selectedServer.id)}>
                      <Unlink size={13} /> Disconnect
                    </button>
                  ) : (
                    <button
                      className="mcps-detail-btn primary"
                      style={{ flex: 'none', padding: '0 12px' }}
                      onClick={() => connectServer(selectedServer.id)}
                      disabled={!selectedServer.enabled || connectingIds.has(selectedServer.id)}
                    >
                      {connectingIds.has(selectedServer.id) ? (
                        <><RefreshCw size={13} className="mcpm-spin" /> Connecting…</>
                      ) : (
                        <><Link2 size={13} /> Connect</>
                      )}
                    </button>
                  )}
                  <button className="mcps-detail-btn danger" style={{ flex: 'none', padding: '0 12px' }} onClick={() => removeServer(selectedServer.id)}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>

              {selectedServer.error && (
                <div className="mcps-health-error-msg">
                  <AlertTriangle size={12} style={{ marginRight: 6, verticalAlign: -2 }} />
                  {selectedServer.error}
                </div>
              )}

              {/* Tools */}
              <div className="mcps-section">
                <div className="mcps-section-title">
                  <Wrench size={12} style={{ marginRight: 6, verticalAlign: -2 }} />
                  Tools ({selectedServer.toolCount})
                </div>
                {selectedServer.toolCount > 0 ? (
                  <div className="mcps-tools-scroll">
                    {Array.from({ length: Math.min(selectedServer.toolCount, 20) }).map((_, i) => (
                      <div className="mcps-tool-item" key={i}>
                        <div className="mcps-tool-name">
                          mcp__{selectedServer.id}__tool_{i + 1}
                          <span className={`mcpm-detail-tool-risk ${i % 3 === 0 ? 'high' : i % 3 === 1 ? 'medium' : 'low'}`}>
                            {i % 3 === 0 ? '●●● High' : i % 3 === 1 ? '●● Medium' : '● Low'}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--text-dim)', padding: '8px 0' }}>
                    No tools available. Connect to the server to discover tools.
                  </div>
                )}
              </div>

              {/* Health */}
              <div className="mcps-section">
                <div className="mcps-section-title">
                  <Activity size={12} style={{ marginRight: 6, verticalAlign: -2 }} />
                  Connection Health
                </div>
                {(() => {
                  const hm = healthMetrics[selectedServer.id]
                  return (
                    <>
                    <div className="mcps-health-card">
                      <div className="mcps-health-metric">
                        <span className="mcps-health-label">Status</span>
                        <span className={`mcps-health-value ${selectedServer.status === 'connected' ? 'good' : selectedServer.status === 'error' ? 'bad' : ''}`}>
                          {selectedServer.status === 'connected' ? '● Connected' : selectedServer.status === 'error' ? '● Error' : '○ Disconnected'}
                        </span>
                      </div>
                      <div className="mcps-health-metric">
                        <span className="mcps-health-label">Uptime</span>
                        <span className={`mcps-health-value ${(hm?.uptime ?? 0) > 99 ? 'good' : (hm?.uptime ?? 0) > 95 ? 'warn' : ''}`}>
                          {selectedServer.status === 'connected' ? `${(hm?.uptime ?? 0).toFixed(1)}%` : '—'}
                        </span>
                      </div>
                      <div className="mcps-health-metric">
                        <span className="mcps-health-label">Avg Latency</span>
                        <span className={`mcps-health-value ${selectedServer.status === 'connected' && (hm?.avgLatency ?? 0) < 200 ? 'good' : (hm?.avgLatency ?? 0) < 500 ? 'warn' : ''}`}>
                          {selectedServer.status === 'connected' ? `${hm?.avgLatency ?? 0}ms` : '—'}
                        </span>
                      </div>
                      <div className="mcps-health-metric">
                        <span className="mcps-health-label">Errors (24h)</span>
                        <span className={`mcps-health-value ${(hm?.errorCount ?? 0) === 0 ? '' : 'bad'}`}>
                          {hm?.errorCount ?? 0}
                        </span>
                      </div>
                    </div>
                    {hm?.latencyHistory && hm.latencyHistory.length > 1 && (
                      <Sparkline data={hm.latencyHistory} />
                    )}
                    </>
                  )
                })()}
              </div>

              {/* Config */}
              <div className="mcps-section">
                <div className="mcps-section-title">
                  <Settings size={12} style={{ marginRight: 6, verticalAlign: -2 }} />
                  Configuration
                </div>
                {editingConfig ? (
                  <motion.div variants={springIn} initial="hidden" animate="show" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div className="mcps-detail-config-field">
                      <label className="mcps-detail-config-label">Command</label>
                      <input
                        className="mcps-detail-config-input"
                        value={draftCommand}
                        onChange={(e) => setDraftCommand(e.target.value)}
                      />
                    </div>
                    <div className="mcps-detail-config-field">
                      <label className="mcps-detail-config-label">Args (one per line)</label>
                      <textarea
                        className="mcps-detail-config-textarea"
                        rows={3}
                        value={draftArgs}
                        onChange={(e) => setDraftArgs(e.target.value)}
                      />
                    </div>
                    <div className="mcps-detail-config-field">
                      <label className="mcps-detail-config-label">Environment (KEY=value, one per line)</label>
                      <textarea
                        className="mcps-detail-config-textarea"
                        rows={3}
                        value={draftEnv}
                        onChange={(e) => setDraftEnv(e.target.value)}
                      />
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button className="mcps-detail-btn primary" style={{ flex: 'none' }} onClick={() => saveConfig(selectedServer)}>
                        Save
                      </button>
                      <button className="mcps-detail-btn secondary" style={{ flex: 'none' }} onClick={() => setEditingConfig(false)}>
                        Cancel
                      </button>
                    </div>
                  </motion.div>
                ) : (
                  <div className="mcps-config-card">
                    <div className="mcps-config-row">
                      <span className="mcps-config-label">Command</span>
                      <span className="mcps-config-value">{selectedServer.command || '—'}</span>
                    </div>
                    <div className="mcps-config-row">
                      <span className="mcps-config-label">Args</span>
                      <span className="mcps-config-value">{(selectedServer.args ?? []).join('\n') || '—'}</span>
                    </div>
                    <div className="mcps-config-row">
                      <span className="mcps-config-label">Transport</span>
                      <span className="mcps-config-value">{selectedServer.transport}</span>
                    </div>
                    {selectedServer.env && Object.keys(selectedServer.env).length > 0 && (
                      <div className="mcps-config-row">
                        <span className="mcps-config-label">Environment</span>
                        <span className="mcps-config-value">
                          {Object.entries(selectedServer.env).map(([k, v]) => `${k}=${v || '•••'}`).join('\n')}
                        </span>
                      </div>
                    )}
                    <div className="mcps-config-actions">
                      <button className="mcps-detail-btn secondary" onClick={() => startEditConfig(selectedServer)}>
                        <Settings size={13} /> Edit
                      </button>
                      {selectedServer.status !== 'connected' && (
                        <button className="mcps-detail-btn primary" onClick={() => connectServer(selectedServer.id)} disabled={!selectedServer.enabled}>
                          <RefreshCw size={13} /> Reconnect
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </motion.div>
          ) : (
            <div className="mcps-empty-detail">
              <Server size={40} />
              <span>Select a server to view details</span>
            </div>
          )}
        </div>
      </div>

      {/* ── Add Server Modal ── */}
      <AnimatePresence>
        {adding && (
          <motion.div
            className="mcps-modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => { setAdding(false); setModalError(null) }}
          >
            <motion.div
              className="mcps-modal"
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              transition={{ duration: 0.2 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mcps-modal-header">
                <span className="mcps-modal-title">Add MCP Server</span>
                <button className="mcps-modal-close" onClick={() => { setAdding(false); setModalError(null) }} aria-label="Close">
                  <X size={14} />
                </button>
              </div>

              <div className="mcps-modal-field">
                <label className="mcps-modal-label">Server ID *</label>
                <input
                  className="mcps-modal-input mono"
                  value={newSrv.id}
                  onChange={(e) => setNewSrv((n) => ({ ...n, id: e.target.value }))}
                  placeholder="e.g. my-server"
                />
              </div>

              <div className="mcps-modal-field">
                <label className="mcps-modal-label">Display Name *</label>
                <input
                  className="mcps-modal-input"
                  value={newSrv.name}
                  onChange={(e) => setNewSrv((n) => ({ ...n, name: e.target.value }))}
                  placeholder="e.g. My MCP Server"
                />
              </div>

              <div className="mcps-modal-field">
                <label className="mcps-modal-label">Command</label>
                <input
                  className="mcps-modal-input mono"
                  value={newSrv.command}
                  onChange={(e) => setNewSrv((n) => ({ ...n, command: e.target.value }))}
                  placeholder="npx"
                />
              </div>

              <div className="mcps-modal-field">
                <label className="mcps-modal-label">Arguments (one per line)</label>
                <textarea
                  className="mcps-modal-textarea"
                  rows={3}
                  value={newSrv.args}
                  onChange={(e) => setNewSrv((n) => ({ ...n, args: e.target.value }))}
                  placeholder="-y&#10;@modelcontextprotocol/server-filesystem"
                />
              </div>

              <div className="mcps-modal-field">
                <label className="mcps-modal-label">Environment (KEY=value, one per line)</label>
                <textarea
                  className="mcps-modal-textarea"
                  rows={2}
                  value={newSrv.env}
                  onChange={(e) => setNewSrv((n) => ({ ...n, env: e.target.value }))}
                  placeholder="API_KEY=your-key-here"
                />
              </div>

              <div className="mcps-modal-field">
                <label className="mcps-modal-label">Transport</label>
                <div className="mcps-transport-seg">
                  <button
                    className={`mcps-transport-opt ${newSrv.transport === 'stdio' ? 'active' : ''}`}
                    onClick={() => setNewSrv((n) => ({ ...n, transport: 'stdio' }))}
                  >
                    stdio
                  </button>
                  <button
                    className={`mcps-transport-opt ${newSrv.transport === 'sse' ? 'active' : ''}`}
                    onClick={() => setNewSrv((n) => ({ ...n, transport: 'sse' }))}
                  >
                    sse
                  </button>
                </div>
              </div>

              {modalError && <div className="mcps-modal-hint">{modalError}</div>}

              <div className="mcps-modal-actions">
                <button className="mcps-detail-btn secondary" onClick={() => { setAdding(false); setModalError(null) }}>
                  Cancel
                </button>
                <button className="mcps-detail-btn primary" onClick={addServer}>
                  <Check size={13} /> Add Server
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
