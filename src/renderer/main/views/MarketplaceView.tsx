import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Blocks, Package, Sparkles, Search, Plus, Loader2, Check, Power, Trash2,
  Star, Download, Server, Globe, AlertTriangle, X
} from 'lucide-react'
import type { MarketplaceItem, ClawSkill, AddMcpInput } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { pushToast } from '../components/Toast'
import { Button } from '../components/Button'
import './MarketplaceView.css'

type Tab = 'mcp' | 'skills'

export function MarketplaceView() {
  const [tab, setTab] = useState<Tab>('mcp')
  return (
    <div className="cdx-mkt">
      <header className="cdx-mkt__head">
        <div className="cdx-mkt__title">
          <Blocks size={20} />
          <div>
            <h1>Marketplace</h1>
            <p>Connect MCP servers and install skills from ClawHub.</p>
          </div>
        </div>
        <div className="cdx-mkt__tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'mcp'} className={`cdx-mkt__tab ${tab === 'mcp' ? 'active' : ''}`} onClick={() => setTab('mcp')}>
            <Server size={14} /> MCP Servers
          </button>
          <button role="tab" aria-selected={tab === 'skills'} className={`cdx-mkt__tab ${tab === 'skills' ? 'active' : ''}`} onClick={() => setTab('skills')}>
            <Sparkles size={14} /> Skills · ClawHub
          </button>
        </div>
      </header>
      {tab === 'mcp' ? <McpTab /> : <SkillsTab />}
    </div>
  )
}

// ── MCP tab ────────────────────────────────────────────────────────────────
function McpTab() {
  const [items, setItems] = useState<MarketplaceItem[]>([])
  const [adding, setAdding] = useState(false)

  const refresh = useCallback(() => {
    if (!hasBridge) return
    void codexa.getMarketplaceCatalog().then((c) => setItems(c.filter((i) => i.type === 'mcp'))).catch(() => undefined)
  }, [])

  useEffect(() => { refresh() }, [refresh])
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onMarketplaceChanged(refresh)
  }, [refresh])

  const act = async (fn: () => Promise<MarketplaceItem[]>): Promise<void> => {
    try {
      const c = await fn()
      setItems(c.filter((i) => i.type === 'mcp'))
    } catch {
      pushToast('Action failed', 'error')
    }
  }

  return (
    <div className="cdx-mkt__body">
      <div className="cdx-mkt__bar">
        <span className="cdx-mkt__count">{items.filter((i) => i.installed).length} installed · {items.length} available</span>
        <Button size="sm" variant="outline" leading={<Plus size={14} />} onClick={() => setAdding(true)}>Add server</Button>
      </div>
      {items.length === 0 ? (
        <div className="cdx-mkt__loading"><Server size={22} /><p>No MCP servers available. Click “Add server” to connect one.</p></div>
      ) : (
        <div className="cdx-mkt__grid">
          {items.map((it) => <McpCard key={it.id} item={it} onAct={act} />)}
        </div>
      )}
      {adding && <AddMcpModal onClose={() => setAdding(false)} onAdded={(c) => { setItems(c.filter((i) => i.type === 'mcp')); setAdding(false) }} />}
    </div>
  )
}

function McpCard({ item, onAct }: { item: MarketplaceItem; onAct: (fn: () => Promise<MarketplaceItem[]>) => void }) {
  const remote = Boolean(item.mcp?.url)
  return (
    <div className={`cdx-card ${item.installed ? 'installed' : ''}`}>
      <div className="cdx-card__head">
        <span className="cdx-card__icon">{remote ? <Globe size={16} /> : <Server size={16} />}</span>
        <span className="cdx-card__name">{item.name}</span>
        {item.installed && <StatusDot item={item} />}
      </div>
      <p className="cdx-card__desc">{item.description}</p>
      {item.capabilities && item.capabilities.length > 0 && (
        <div className="cdx-card__tags">{item.capabilities.slice(0, 4).map((c) => <span key={c} className="cdx-card__tag">{c}</span>)}</div>
      )}
      {item.installed && item.status === 'error' && item.statusError && (
        <div className="cdx-card__err"><AlertTriangle size={12} /> {item.statusError}</div>
      )}
      <div className="cdx-card__foot">
        {item.author && <span className="cdx-card__author">{item.author}</span>}
        {item.installed && typeof item.toolCount === 'number' && item.status === 'connected' && (
          <span className="cdx-card__meta">{item.toolCount} tools</span>
        )}
        <span className="cdx-card__actions">
          {!item.installed ? (
            <Button size="xs" variant="solid" leading={<Download size={13} />} onClick={() => onAct(() => codexa.installMarketplaceItem(item.id))}>Install</Button>
          ) : (
            <>
              <Button size="xs" variant="ghost" iconOnly aria-label={item.enabled ? 'Disable' : 'Enable'} title={item.enabled ? 'Disable' : 'Enable'}
                onClick={() => onAct(() => codexa.setMarketplaceItemEnabled(item.id, !item.enabled))}>
                <Power size={13} className={item.enabled ? 'cdx-on' : ''} />
              </Button>
              <Button size="xs" variant="ghost" iconOnly aria-label="Uninstall" title="Uninstall"
                onClick={() => onAct(() => codexa.uninstallMarketplaceItem(item.id))}>
                <Trash2 size={13} />
              </Button>
            </>
          )}
        </span>
      </div>
    </div>
  )
}

function StatusDot({ item }: { item: MarketplaceItem }) {
  if (!item.enabled) return <span className="cdx-dot cdx-dot--off" title="Disabled" />
  const s = item.status ?? 'disconnected'
  const map: Record<string, string> = { connected: 'ok', connecting: 'busy', error: 'err', disconnected: 'off' }
  return <span className={`cdx-dot cdx-dot--${map[s] ?? 'off'}`} title={s} />
}

const MCP_WORKSPACES: readonly { id: WorkspaceId; label: string }[] = [
  { id: 'assistant', label: 'Assistant' },
  { id: 'code', label: 'Code' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'whatsapp', label: 'WhatsApp' }
]

function AddMcpModal({ onClose, onAdded }: { onClose: () => void; onAdded: (c: MarketplaceItem[]) => void }) {
  const [mode, setMode] = useState<'stdio' | 'remote'>('stdio')
  const [name, setName] = useState('')
  const [command, setCommand] = useState('npx')
  const [args, setArgs] = useState('')
  const [url, setUrl] = useState('')
  // Empty = offered to all workspaces (backward-compatible). Selecting any
  // narrows the server's tools to just those, keeping other workspaces' tool
  // catalog lean.
  const [workspaces, setWorkspaces] = useState<WorkspaceId[]>([])
  const [busy, setBusy] = useState(false)

  const toggleWorkspace = (id: WorkspaceId): void => {
    setWorkspaces((prev) => (prev.includes(id) ? prev.filter((w) => w !== id) : [...prev, id]))
  }

  const submit = async (): Promise<void> => {
    if (!name.trim()) return
    const base = mode === 'remote'
      ? { name: name.trim(), url: url.trim() }
      : { name: name.trim(), command: command.trim(), args: args.trim() ? args.trim().split(/\s+/) : [] }
    const input: AddMcpInput = workspaces.length > 0 ? { ...base, workspaces } : base
    setBusy(true)
    try {
      const c = await codexa.addMcpServer(input)
      onAdded(c)
      pushToast('MCP server added', 'success')
    } catch {
      pushToast('Failed to add server', 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cdx-mkt__overlay" onClick={onClose}>
      <div className="cdx-mkt__modal" onClick={(e) => e.stopPropagation()}>
        <div className="cdx-mkt__modal-head">
          <h2>Add MCP server</h2>
          <button className="cdx-mkt__modal-x" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <div className="cdx-mkt__seg">
          <button className={mode === 'stdio' ? 'active' : ''} onClick={() => setMode('stdio')}>Local (stdio)</button>
          <button className={mode === 'remote' ? 'active' : ''} onClick={() => setMode('remote')}>Remote (URL)</button>
        </div>
        <label className="cdx-mkt__field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="My server" />
        </label>
        {mode === 'stdio' ? (
          <>
            <label className="cdx-mkt__field">
              <span>Command</span>
              <input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" />
            </label>
            <label className="cdx-mkt__field">
              <span>Arguments</span>
              <input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-y @scope/server-name" />
            </label>
            <p className="cdx-mkt__hint">Only npx / uvx / node / python launchers are allowed.</p>
          </>
        ) : (
          <label className="cdx-mkt__field">
            <span>Server URL</span>
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" />
          </label>
        )}
        <div className="cdx-mkt__field">
          <span>Workspaces</span>
          <div className="cdx-mkt__seg">
            {MCP_WORKSPACES.map((w) => (
              <button type="button" key={w.id} className={workspaces.includes(w.id) ? 'active' : ''} onClick={() => toggleWorkspace(w.id)}>
                {w.label}
              </button>
            ))}
          </div>
        </div>
        <p className="cdx-mkt__hint">Leave all off to offer this server everywhere. Select some to limit it — keeps other workspaces’ tool list lean.</p>
        <div className="cdx-mkt__modal-foot">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="solid" disabled={busy || !name.trim()} leading={busy ? <Loader2 size={14} className="cdx-spin" /> : <Plus size={14} />} onClick={submit}>
            Add & connect
          </Button>
        </div>
      </div>
    </div>
  )
}

// ── Skills tab (live ClawHub) ────────────────────────────────────────────────
function SkillsTab() {
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<ClawSkill[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | undefined>()
  const [installing, setInstalling] = useState<string | null>(null)
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Guards against setState after unmount when a ClawHub fetch resolves late.
  const alive = useRef(true)

  const load = useCallback((q: string) => {
    if (!hasBridge) return
    setLoading(true)
    void codexa.browseClawHubSkills(q).then((page) => {
      if (!alive.current) return
      setItems(page.items)
      setError(page.error)
      setLoading(false)
    }).catch(() => { if (alive.current) { setError('Failed to reach ClawHub'); setLoading(false) } })
  }, [])

  useEffect(() => { load('') }, [load])
  // Clear the pending search debounce and stop late setState on unmount.
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (debounce.current) clearTimeout(debounce.current)
    }
  }, [])

  const onSearch = (q: string): void => {
    setQuery(q)
    if (debounce.current) clearTimeout(debounce.current)
    debounce.current = setTimeout(() => load(q), 350)
  }

  const install = async (slug: string): Promise<void> => {
    setInstalling(slug)
    try {
      await codexa.installClawHubSkill(slug)
      setItems((prev) => prev.map((s) => (s.slug === slug ? { ...s, installed: true, enabled: true } : s)))
      pushToast('Skill installed', 'success')
    } catch {
      pushToast('Failed to install skill', 'error')
    } finally {
      setInstalling(null)
    }
  }

  return (
    <div className="cdx-mkt__body">
      <div className="cdx-mkt__searchbar">
        <Search size={15} />
        <input value={query} onChange={(e) => onSearch(e.target.value)} placeholder="Search ClawHub skills… (e.g. calendar, postgres, react)" />
      </div>
      {error && <div className="cdx-mkt__banner"><AlertTriangle size={14} /> {error}</div>}
      {loading ? (
        <div className="cdx-mkt__loading"><Loader2 size={22} className="cdx-spin" /><p>Loading skills from ClawHub…</p></div>
      ) : items.length === 0 ? (
        <div className="cdx-mkt__loading"><Package size={22} /><p>No skills found.</p></div>
      ) : (
        <div className="cdx-mkt__grid">
          {items.map((s) => (
            <div key={s.slug} className={`cdx-card ${s.installed ? 'installed' : ''}`}>
              <div className="cdx-card__head">
                <span className="cdx-card__icon"><Sparkles size={16} /></span>
                <span className="cdx-card__name">{s.displayName}</span>
              </div>
              <p className="cdx-card__desc">{s.summary || 'A ClawHub skill.'}</p>
              {s.topics && s.topics.length > 0 && (
                <div className="cdx-card__tags">{s.topics.slice(0, 4).map((t) => <span key={t} className="cdx-card__tag">{t}</span>)}</div>
              )}
              <div className="cdx-card__foot">
                {s.author && <span className="cdx-card__author">@{s.author}</span>}
                <span className="cdx-card__meta">
                  {typeof s.stars === 'number' && <span className="cdx-card__stat"><Star size={11} /> {s.stars}</span>}
                  {typeof s.downloads === 'number' && <span className="cdx-card__stat"><Download size={11} /> {s.downloads}</span>}
                </span>
                <span className="cdx-card__actions">
                  {s.installed ? (
                    <span className="cdx-card__done"><Check size={13} /> Installed</span>
                  ) : (
                    <Button size="xs" variant="solid" disabled={installing === s.slug}
                      leading={installing === s.slug ? <Loader2 size={13} className="cdx-spin" /> : <Download size={13} />}
                      onClick={() => install(s.slug)}>Install</Button>
                  )}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
      <p className="cdx-mkt__attrib">Skills from <a href="https://clawhub.ai" target="_blank" rel="noreferrer">ClawHub</a>. Installed skills become playbooks the assistant & code agents follow.</p>
    </div>
  )
}
