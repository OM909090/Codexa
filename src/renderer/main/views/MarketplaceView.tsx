import { swallow } from '@shared/swallow'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Blocks, Package, Sparkles, Search, Plus, Loader2, Check, Power, Trash2,
  Star, Download, Server, Globe, AlertTriangle, FolderTree, ChevronRight,
  Pencil, Save, RefreshCw, HardDrive, GitBranch, Cloud
} from 'lucide-react'
import type { MarketplaceItem, ClawSkill, AddMcpInput, InstalledSkill, SkillSourceKind, SkillRepoCandidate } from '@shared/ipc'
import { WORKSPACE_IDS, isWorkspaceId, type WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { errorText } from '../lib/format'
import { pushToast } from '../components/Toast'
import { Button } from '../components/Button'
import { Modal } from '../components/Modal'
import './MarketplaceView.css'

type Tab = 'mcp' | 'skills' | 'library'

export function MarketplaceView() {
  const [tab, setTab] = useState<Tab>('mcp')
  return (
    <div className="cdx-mkt">
      <header className="cdx-mkt__head">
        <div className="cdx-mkt__title">
          <Blocks size={20} />
          <div>
            <h1>Marketplace</h1>
            <p>Connect MCP servers, browse skills, and manage your local skill library.</p>
          </div>
        </div>
        <div className="cdx-mkt__tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'mcp'} className={`cdx-mkt__tab ${tab === 'mcp' ? 'active' : ''}`} onClick={() => setTab('mcp')}>
            <Server size={14} /> MCP Servers
          </button>
          <button role="tab" aria-selected={tab === 'skills'} className={`cdx-mkt__tab ${tab === 'skills' ? 'active' : ''}`} onClick={() => setTab('skills')}>
            <Sparkles size={14} /> Browse Skills
          </button>
          <button role="tab" aria-selected={tab === 'library'} className={`cdx-mkt__tab ${tab === 'library' ? 'active' : ''}`} onClick={() => setTab('library')}>
            <FolderTree size={14} /> My Skills
          </button>
        </div>
      </header>
      {tab === 'mcp' ? <McpTab /> : tab === 'skills' ? <SkillsTab /> : <SkillLibraryTab />}
    </div>
  )
}

// ── MCP tab ────────────────────────────────────────────────────────────────
function McpTab() {
  const [items, setItems] = useState<MarketplaceItem[]>([])
  const [adding, setAdding] = useState(false)
  // A failed read is its own state: showing "No MCP servers available" for it
  // claimed the list was empty when it had never been fetched.
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  // Cards with an install / toggle / uninstall in flight. The ref is the guard
  // (a double-click lands before the re-render); the state drives the buttons.
  const busyRef = useRef<Set<string>>(new Set())
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set())

  const refresh = useCallback(() => {
    if (!hasBridge) return
    void codexa
      .getMarketplaceCatalog()
      .then((c) => {
        setItems(c.filter((i) => i.type === 'mcp'))
        setLoaded(true)
        setLoadError(null)
      })
      .catch((err) => {
        swallow(err, 'ui.marketplace_catalog_failed', {}, 'warn')
        // A background refresh that fails keeps the list already on screen.
        setLoadError(errorText(err, 'The catalog could not be read'))
      })
  }, [])

  useEffect(() => { refresh() }, [refresh])
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onMarketplaceChanged(refresh)
  }, [refresh])

  const act = async (id: string, fn: () => Promise<MarketplaceItem[]>): Promise<void> => {
    if (busyRef.current.has(id)) return
    busyRef.current.add(id)
    setBusyIds(new Set(busyRef.current))
    try {
      const c = await fn()
      setItems(c.filter((i) => i.type === 'mcp'))
      setLoaded(true)
    } catch (err) {
      // Show the REAL reason, like the install path below — one generic message
      // made a permission error, an offline registry and a bad payload identical.
      pushToast(errorText(err, 'Action failed'), 'error')
    } finally {
      busyRef.current.delete(id)
      setBusyIds(new Set(busyRef.current))
    }
  }

  return (
    <div className="cdx-mkt__body">
      <div className="cdx-mkt__bar">
        <span className="cdx-mkt__count">
          {loaded ? `${items.filter((i) => i.installed).length} installed · ${items.length} available` : ''}
        </span>
        <Button size="sm" variant="outline" leading={<Plus size={14} />} onClick={() => setAdding(true)}>Add server</Button>
      </div>
      {!loaded && loadError ? (
        <div className="cdx-mkt__loading">
          <AlertTriangle size={22} />
          <p>Couldn’t load MCP servers: {loadError}</p>
          <Button size="sm" variant="outline" leading={<RefreshCw size={14} />} onClick={refresh}>Retry</Button>
        </div>
      ) : !loaded ? (
        <div className="cdx-mkt__loading"><Loader2 size={22} className="cdx-spin" /><p>Loading MCP servers…</p></div>
      ) : items.length === 0 ? (
        <div className="cdx-mkt__loading"><Server size={22} /><p>No MCP servers available. Click “Add server” to connect one.</p></div>
      ) : (
        <div className="cdx-mkt__grid">
          {items.map((it) => (
            <McpCard
              key={it.id}
              item={it}
              busy={busyIds.has(it.id)}
              onAct={(fn) => {
                void act(it.id, fn).catch((err) => {
                  swallow(err, 'ui.marketplace_mcp_act_failed', { id: it.id })
                })
              }}
            />
          ))}
        </div>
      )}
      {adding && <AddMcpModal onClose={() => setAdding(false)} onAdded={(c) => { setItems(c.filter((i) => i.type === 'mcp')); setLoaded(true); setAdding(false) }} />}
    </div>
  )
}

function McpCard({
  item,
  busy,
  onAct
}: {
  item: MarketplaceItem
  /** An action on this card is in flight — its buttons wait for the result. */
  busy: boolean
  onAct: (fn: () => Promise<MarketplaceItem[]>) => void
}) {
  const remote = Boolean(item.mcp?.url)
  const [confirmUninstall, setConfirmUninstall] = useState(false)
  const uninstall = (): void => {
    // Uninstalling drops the server's config (and any keys typed into it), so
    // a stray click on the trash icon must not do it on its own.
    setConfirmUninstall(false)
    onAct(() => codexa.uninstallMarketplaceItem(item.id))
  }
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
            <Button size="xs" variant="solid" disabled={busy}
              leading={busy ? <Loader2 size={13} className="cdx-spin" /> : <Download size={13} />}
              onClick={() => onAct(() => codexa.installMarketplaceItem(item.id))}>{busy ? 'Installing…' : 'Install'}</Button>
          ) : (
            <>
              {busy && <Loader2 size={13} className="cdx-spin" aria-label="Working" />}
              <Button size="xs" variant="ghost" iconOnly disabled={busy} aria-label={item.enabled ? 'Disable' : 'Enable'} title={item.enabled ? 'Disable' : 'Enable'}
                onClick={() => onAct(() => codexa.setMarketplaceItemEnabled(item.id, !item.enabled))}>
                <Power size={13} className={item.enabled ? 'cdx-on' : ''} />
              </Button>
              <Button size="xs" variant="ghost" iconOnly disabled={busy} aria-label="Uninstall" title="Uninstall" onClick={() => setConfirmUninstall(true)}>
                <Trash2 size={13} />
              </Button>
            </>
          )}
        </span>
      </div>
      {confirmUninstall && (
        <Modal
          open
          onClose={() => setConfirmUninstall(false)}
          title={`Uninstall “${item.name}”?`}
          description="Its tools are removed from every workspace."
          footer={
            <>
              <Button variant="ghost" size="sm" onClick={() => setConfirmUninstall(false)}>Cancel</Button>
              <Button variant="solid" size="sm" onClick={uninstall}>Uninstall</Button>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: 13 }}>Uninstalling drops the server&apos;s config (and any keys typed into it).</p>
        </Modal>
      )}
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
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  // Dirty when anything differs from the blank form, so Escape / backdrop /
  // Cancel can ask before throwing a half-filled form away.
  const isDirty =
    name.trim() !== '' ||
    (command.trim() !== '' && command.trim() !== 'npx') ||
    args.trim() !== '' ||
    url.trim() !== '' ||
    workspaces.length > 0 ||
    mode !== 'stdio'

  const requestClose = (): void => {
    if (isDirty) setConfirmDiscard(true)
    else onClose()
  }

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
    } catch (err) {
      pushToast(errorText(err, 'Failed to add server'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={requestClose}
      title="Add MCP server"
      description="Connect a local or remote MCP server."
      footer={
        <>
          <Button variant="ghost" onClick={requestClose}>Cancel</Button>
          <Button
            variant="solid"
            disabled={busy || !name.trim()}
            leading={busy ? <Loader2 size={14} className="cdx-spin" /> : <Plus size={14} />}
            onClick={() => {
              void submit().catch((err) => {
                swallow(err, 'ui.marketplace_add_mcp_failed')
                setBusy(false)
              })
            }}
          >
            Add & connect
          </Button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {confirmDiscard && (
          <div role="alertdialog" aria-label="Discard this server?" style={{ padding: '10px 12px', borderRadius: 10, background: 'rgba(239, 68, 68, 0.14)', border: '1px solid rgba(239, 68, 68, 0.4)', fontSize: 13 }}>
            <p style={{ margin: '0 0 8px' }}>Discard this half-filled server? Nothing has been added yet.</p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Button variant="ghost" size="sm" onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
              <Button variant="solid" size="sm" onClick={onClose}>Discard</Button>
            </div>
          </div>
        )}
        <div className="cdx-mkt__seg">
          <button type="button" className={mode === 'stdio' ? 'active' : ''} onClick={() => setMode('stdio')}>Local (stdio)</button>
          <button type="button" className={mode === 'remote' ? 'active' : ''} onClick={() => setMode('remote')}>Remote (URL)</button>
        </div>
        <label className="cdx-mkt__field">
          <span>Name</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="My server" />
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
              <button type="button" key={w.id} className={workspaces.includes(w.id) ? 'active' : ''} onClick={() => toggleWorkspace(w.id)} aria-pressed={workspaces.includes(w.id)}>
                {w.label}
              </button>
            ))}
          </div>
        </div>
        <p className="cdx-mkt__hint">Leave all off to offer this server everywhere. Select some to limit it — keeps other workspaces’ tool list lean.</p>
      </div>
    </Modal>
  )
}

// ── Skills tab (live ClawHub) ────────────────────────────────────────────────
function SkillsTab() {
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<ClawSkill[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | undefined>()
  const [installing, setInstalling] = useState<string | null>(null)
  const [repoRef, setRepoRef] = useState('')
  // The ref currently being installed (manual bar OR a discovered card), or null.
  const [installingRepo, setInstallingRepo] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  // GitHub high-star discovery: a topic search that returns the most-starred
  // public skill repos, each installable in one click via the same repo path.
  const [discoverQuery, setDiscoverQuery] = useState('')
  const [discovered, setDiscovered] = useState<SkillRepoCandidate[]>([])
  const [discovering, setDiscovering] = useState(false)
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Guards against setState after unmount when a ClawHub fetch resolves late.
  const alive = useRef(true)
  // Latest search wins: responses can come back out of order, and an older,
  // slower one used to overwrite the results for what is now in the box.
  const loadSeq = useRef(0)

  const load = useCallback((q: string) => {
    if (!hasBridge) return
    const seq = ++loadSeq.current
    setLoading(true)
    void codexa.browseClawHubSkills(q).then((page) => {
      if (!alive.current || seq !== loadSeq.current) return
      setItems(page.items)
      setError(page.error)
      setLoading(false)
    }).catch((err) => {
      if (!alive.current || seq !== loadSeq.current) return
      setError(errorText(err, 'Failed to reach ClawHub'))
      setLoading(false)
    })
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
    } catch (err) {
      // Show the REAL reason. This was a bare `catch {}` behind a single generic
      // message, so a 404, a rate limit, an empty document and being offline were
      // indistinguishable — which is why install failures were undiagnosable.
      pushToast(errorText(err, 'Failed to install skill'), 'error')
    } finally {
      setInstalling(null)
    }
  }

  /** Install a whole skill library from a git repository — the manual input, or
   *  a `ref` picked from the discovery results. */
  const installRepo = async (refArg?: string): Promise<void> => {
    const ref = (refArg ?? repoRef).trim()
    if (!ref) return
    setInstallingRepo(ref)
    try {
      const items = await codexa.installSkillRepo(ref)
      const count = items.filter((i) => i.type === 'skill').length
      pushToast(`Installed skills from ${ref} (${count} total now available)`, 'success')
      // Reflect the install on the matching discovery card (if any).
      setDiscovered((prev) => prev.map((d) => (d.ref === ref ? { ...d, installed: true } : d)))
      if (!refArg) setRepoRef('')
      load(query)
    } catch (err) {
      pushToast(errorText(err, `Could not install ${ref}`), 'error')
    } finally {
      setInstallingRepo(null)
    }
  }

  /** Find the most-starred public skill repos on GitHub for a topic. */
  const discover = async (): Promise<void> => {
    const q = discoverQuery.trim()
    setDiscovering(true)
    try {
      const repos = await codexa.discoverSkillRepos(q || 'agent skills', 15)
      setDiscovered(repos)
      if (repos.length === 0) pushToast('No skill repos found — try broader terms', 'info')
    } catch (err) {
      pushToast(errorText(err, 'Discovery failed'), 'error')
    } finally {
      setDiscovering(false)
    }
  }

  /** Re-scan the local conventional skills directories. */
  const syncLocal = async (): Promise<void> => {
    setSyncing(true)
    try {
      const n = await codexa.syncLocalSkills()
      pushToast(n > 0 ? `Registered ${n} local skill${n === 1 ? '' : 's'}` : 'No local skills found', n > 0 ? 'success' : 'info')
    } catch (err) {
      pushToast(errorText(err, 'Could not scan local skills'), 'error')
    } finally {
      setSyncing(false)
    }
  }

  return (
    <div className="cdx-mkt__body">
      <div className="cdx-mkt__searchbar">
        <Search size={15} />
        <input value={query} onChange={(e) => onSearch(e.target.value)} placeholder="Search ClawHub skills… (e.g. calendar, postgres, react)" />
      </div>
      {/* Repo + local sources. A skill library distributed as a git repository had
          no install route at all before — only ClawHub's HTTP API was reachable. */}
      <div className="cdx-mkt__searchbar">
        <Package size={15} />
        <input
          value={repoRef}
          onChange={(e) => setRepoRef(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && installingRepo === null) {
              void installRepo().catch((err) => {
                swallow(err, 'ui.marketplace_install_repo_failed')
                setInstallingRepo(null)
              })
            }
          }}
          placeholder="Install a skill repo… (owner/repo or https URL)"
        />
        <Button size="xs" variant="solid" disabled={installingRepo !== null || !repoRef.trim()}
          leading={installingRepo === repoRef.trim() ? <Loader2 size={13} className="cdx-spin" /> : <Download size={13} />}
          onClick={() => {
            void installRepo().catch((err) => {
              swallow(err, 'ui.marketplace_install_repo_failed')
              setInstallingRepo(null)
            })
          }}>Install repo</Button>
        <Button size="xs" variant="ghost" disabled={syncing}
          leading={syncing ? <Loader2 size={13} className="cdx-spin" /> : <Sparkles size={13} />}
          onClick={() => {
            void syncLocal().catch((err) => {
              swallow(err, 'ui.marketplace_sync_local_failed')
              setSyncing(false)
            })
          }}>Scan local</Button>
      </div>
      {/* GitHub high-star discovery: find the most-starred skill libraries for a
          topic and install one with a click. Powered by the GitHub search API. */}
      <div className="cdx-mkt__searchbar">
        <GitBranch size={15} />
        <input
          value={discoverQuery}
          onChange={(e) => setDiscoverQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !discovering) {
              void discover().catch((err) => {
                swallow(err, 'ui.marketplace_discover_failed')
                setDiscovering(false)
              })
            }
          }}
          placeholder="Discover high-star skill repos on GitHub… (e.g. devops, research, frontend)"
        />
        <Button size="xs" variant="solid" disabled={discovering}
          leading={discovering ? <Loader2 size={13} className="cdx-spin" /> : <Star size={13} />}
          onClick={() => {
            void discover().catch((err) => {
              swallow(err, 'ui.marketplace_discover_failed')
              setDiscovering(false)
            })
          }}>Discover</Button>
      </div>
      {discovered.length > 0 && (
        <div className="cdx-mkt__grid">
          {discovered.map((r) => (
            <div key={r.ref} className={`cdx-card ${r.installed ? 'installed' : ''}`}>
              <div className="cdx-card__head">
                <span className="cdx-card__icon"><GitBranch size={16} /></span>
                <span className="cdx-card__name">{r.ref}</span>
              </div>
              <p className="cdx-card__desc">{r.description || 'A public skill repository.'}</p>
              {r.topics.length > 0 && (
                <div className="cdx-card__tags">{r.topics.slice(0, 4).map((t) => <span key={t} className="cdx-card__tag">{t}</span>)}</div>
              )}
              <div className="cdx-card__foot">
                <span className="cdx-card__author">@{r.owner}</span>
                <span className="cdx-card__meta"><span className="cdx-card__stat"><Star size={11} /> {r.stars.toLocaleString()}</span></span>
                <span className="cdx-card__actions">
                  {r.installed ? (
                    <span className="cdx-card__done"><Check size={13} /> Installed</span>
                  ) : (
                    <Button size="xs" variant="solid" disabled={installingRepo !== null}
                      leading={installingRepo === r.ref ? <Loader2 size={13} className="cdx-spin" /> : <Download size={13} />}
                      onClick={() => {
                        void installRepo(r.ref).catch((err) => {
                          swallow(err, 'ui.marketplace_install_repo_failed', { ref: r.ref })
                          setInstallingRepo(null)
                        })
                      }}>Install</Button>
                  )}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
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
                      onClick={() => {
                        void install(s.slug).catch((err) => {
                          swallow(err, 'ui.marketplace_install_skill_failed', { slug: s.slug })
                          setInstalling(null)
                        })
                      }}>Install</Button>
                  )}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
      <p className="cdx-mkt__attrib">
        Skills from <a href="https://clawhub.ai" target="_blank" rel="noreferrer noopener">ClawHub</a>, any public git repo,
        or your local skills directories. The agent sees a category index and loads a skill in full only when it needs it.
      </p>
    </div>
  )
}

// ── My Skills tab · the local skill library, grouped by category ─────────────

/** Icon per skill source, so provenance is visible at a glance. */
function SourceIcon({ kind }: { kind: SkillSourceKind }) {
  if (kind === 'filesystem') return <HardDrive size={11} />
  if (kind === 'github') return <GitBranch size={11} />
  return <Cloud size={11} />
}

/**
 * The local skill library: every installed skill grouped by CATEGORY, with
 * enable/disable, edit, and delete.
 *
 * Why grouped rather than a flat list: a real library runs to a hundred-plus
 * skills, which is unnavigable flat — and category is also what the agent's
 * always-on skill index is keyed on, so the UI mirrors what the model sees.
 */
function SkillLibraryTab() {
  const [skills, setSkills] = useState<InstalledSkill[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<InstalledSkill | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  // Set when the FIRST read fails, so an unreadable library is not presented as
  // an empty one ("No skills installed yet").
  const [loadError, setLoadError] = useState<string | null>(null)
  const alive = useRef(true)
  const loadedRef = useRef(false)

  const load = useCallback(() => {
    if (!hasBridge) return
    // Spinner only for the first read. Every install/uninstall anywhere in the
    // app triggers a re-read, and blanking the list for each one threw away the
    // scroll position and flashed the whole tab.
    if (!loadedRef.current) setLoading(true)
    void codexa
      .listInstalledSkills()
      .then((list) => {
        if (!alive.current) return
        loadedRef.current = true
        setSkills(list)
        setLoadError(null)
        setLoading(false)
      })
      .catch((err) => {
        if (!alive.current) return
        const msg = errorText(err, 'Could not read the skill library')
        if (loadedRef.current) pushToast(msg, 'error')
        else setLoadError(msg)
        setLoading(false)
      })
  }, [])

  useEffect(() => {
    alive.current = true
    load()
    return () => { alive.current = false }
  }, [load])

  // Re-read whenever anything installs/uninstalls elsewhere in the app.
  useEffect(() => (hasBridge ? codexa.onMarketplaceChanged(() => load()) : undefined), [load])

  const rescan = async (): Promise<void> => {
    setSyncing(true)
    try {
      const n = await codexa.syncLocalSkills()
      pushToast(n > 0 ? `Registered ${n} local skill${n === 1 ? '' : 's'}` : 'No new local skills found', n > 0 ? 'success' : 'info')
      load()
    } catch (err) {
      pushToast(errorText(err, 'Scan failed'), 'error')
    } finally {
      setSyncing(false)
    }
  }

  const toggle = async (s: InstalledSkill): Promise<void> => {
    setBusy(s.id)
    try {
      await codexa.updateSkill(s.id, { enabled: !s.enabled })
      setSkills((prev) => prev.map((x) => (x.id === s.id ? { ...x, enabled: !s.enabled } : x)))
    } catch (err) {
      pushToast(errorText(err, 'Could not update the skill'), 'error')
    } finally {
      setBusy(null)
    }
  }

  const [confirmDelete, setConfirmDelete] = useState<InstalledSkill | null>(null)

  const remove = async (s: InstalledSkill): Promise<void> => {
    // Deleting a skill is irreversible for a ClawHub/repo install (it must be
    // re-fetched), so confirm rather than deleting on a single click.
    setConfirmDelete(null)
    setBusy(s.id)
    try {
      await codexa.deleteSkill(s.id)
      setSkills((prev) => prev.filter((x) => x.id !== s.id))
      pushToast(`Deleted ${s.name}`, 'success')
    } catch (err) {
      pushToast(errorText(err, 'Could not delete the skill'), 'error')
    } finally {
      setBusy(null)
    }
  }

  const q = query.trim().toLowerCase()
  const visible = q
    ? skills.filter((s) =>
        [s.name, s.summary, s.category, ...s.topics].some((f) => f.toLowerCase().includes(q))
      )
    : skills

  // Group by category, preserving the service's (category, name) ordering.
  const groups = new Map<string, InstalledSkill[]>()
  for (const s of visible) {
    const list = groups.get(s.category) ?? []
    list.push(s)
    groups.set(s.category, list)
  }

  const enabledCount = skills.filter((s) => s.enabled).length

  return (
    <div className="cdx-mkt__body">
      <div className="cdx-mkt__searchbar">
        <Search size={15} />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter your skills by name, summary, category, or topic…" />
        <Button size="xs" variant="ghost" disabled={syncing}
          leading={syncing ? <Loader2 size={13} className="cdx-spin" /> : <RefreshCw size={13} />}
          onClick={() => {
            void rescan().catch((err) => {
              swallow(err, 'ui.marketplace_rescan_failed')
              setSyncing(false)
            })
          }}>Rescan local</Button>
      </div>

      {loading ? (
        <div className="cdx-mkt__loading"><Loader2 size={22} className="cdx-spin" /><p>Reading your skill library…</p></div>
      ) : loadError && skills.length === 0 ? (
        <div className="cdx-mkt__loading">
          <AlertTriangle size={22} />
          <p>Couldn’t read your skill library: {loadError}</p>
          <Button size="sm" variant="outline" leading={<RefreshCw size={14} />} onClick={load}>Retry</Button>
        </div>
      ) : skills.length === 0 ? (
        <div className="cdx-mkt__loading">
          <FolderTree size={22} />
          <p>No skills installed yet. Install some from Browse Skills, add a repo, or click “Rescan local”.</p>
        </div>
      ) : (
        <>
          <p className="cdx-mkt__libmeta">
            {skills.length} skill{skills.length === 1 ? '' : 's'} · {enabledCount} enabled · {groups.size} categor{groups.size === 1 ? 'y' : 'ies'} shown
            {q && visible.length !== skills.length ? ` · ${visible.length} match “${query}”` : ''}
          </p>
          <div className="cdx-mkt__groups">
            {[...groups.entries()].map(([category, list]) => {
              const isCollapsed = collapsed.has(category)
              return (
                <section key={category} className="cdx-skillgroup">
                  <button className="cdx-skillgroup__head" aria-expanded={!isCollapsed}
                    onClick={() => setCollapsed((prev) => {
                      const next = new Set(prev)
                      if (next.has(category)) next.delete(category)
                      else next.add(category)
                      return next
                    })}>
                    <ChevronRight size={14} className={`cdx-skillgroup__chev ${isCollapsed ? '' : 'open'}`} />
                    <span className="cdx-skillgroup__name">{category}</span>
                    <span className="cdx-skillgroup__count">{list.length}</span>
                  </button>
                  {!isCollapsed && (
                    <ul className="cdx-skillgroup__list">
                      {list.map((s) => (
                        <li key={s.id} className={`cdx-skillrow ${s.enabled ? '' : 'disabled'}`}>
                          <div className="cdx-skillrow__main">
                            <span className="cdx-skillrow__name">
                              {s.name}
                              <span className="cdx-skillrow__src" title={s.source ?? s.sourceKind}><SourceIcon kind={s.sourceKind} /></span>
                            </span>
                            <span className="cdx-skillrow__summary">{s.summary || 'No summary.'}</span>
                            {s.topics.length > 0 && (
                              <span className="cdx-skillrow__topics">{s.topics.slice(0, 5).map((t) => <span key={t} className="cdx-card__tag">{t}</span>)}</span>
                            )}
                          </div>
                          <div className="cdx-skillrow__actions">
                            {s.workspaces.length > 0 ? (
                              <span className="cdx-skillrow__ws" title="Workspaces this skill is offered to">{s.workspaces.join(', ')}</span>
                            ) : (
                              <span className="cdx-skillrow__ws cdx-skillrow__ws--none"
                                title="Not offered to any workspace (it was scoped to a workspace that no longer exists). Use Edit to choose one.">
                                no workspace
                              </span>
                            )}
                            <Button size="xs" variant="ghost" disabled={busy === s.id}
                              title={s.enabled ? 'Disable' : 'Enable'}
                              leading={<Power size={13} />} onClick={() => {
                                void toggle(s).catch((err) => {
                                  swallow(err, 'ui.marketplace_toggle_skill_failed', { id: s.id })
                                  setBusy(null)
                                })
                              }}>
                              {s.enabled ? 'On' : 'Off'}
                            </Button>
                            <Button size="xs" variant="ghost" leading={<Pencil size={13} />} onClick={() => setEditing(s)}>Edit</Button>
                            <Button size="xs" variant="ghost" disabled={busy === s.id}
                              leading={<Trash2 size={13} />} onClick={() => setConfirmDelete(s)}>Delete</Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )
            })}
          </div>
        </>
      )}

      {editing && (
        <SkillEditor
          skill={editing}
          onClose={() => setEditing(null)}
          onSaved={(updated) => {
            setSkills((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
            setEditing(null)
            pushToast(`Saved ${updated.name}`, 'success')
          }}
        />
      )}

      {confirmDelete && (
        <Modal
          open
          onClose={() => setConfirmDelete(null)}
          title={`Delete the skill “${confirmDelete.name}”?`}
          description="This removes it from your library."
          footer={
            <>
              <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(null)}>Cancel</Button>
              <Button variant="solid" size="sm" onClick={() => {
                void remove(confirmDelete).catch((err) => {
                  swallow(err, 'ui.marketplace_delete_skill_failed', { id: confirmDelete.id })
                  setBusy(null)
                })
              }}>Delete</Button>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: 13 }}>Deleting a ClawHub/repo skill is irreversible — it must be re-fetched to get it back.</p>
        </Modal>
      )}
    </div>
  )
}

/** Modal editor for one skill: metadata plus the full SKILL.md body. */
function SkillEditor({
  skill,
  onClose,
  onSaved
}: {
  skill: InstalledSkill
  onClose: () => void
  onSaved: (s: InstalledSkill) => void
}) {
  const [name, setName] = useState(skill.name)
  const [summary, setSummary] = useState(skill.summary)
  const [category, setCategory] = useState(skill.category)
  const [topics, setTopics] = useState(skill.topics.join(', '))
  const [body, setBody] = useState(skill.body)
  // Only live workspace ids can be edited; the backend already strips retired
  // ones, this keeps a stale payload from ever round-tripping one.
  const [workspaces, setWorkspaces] = useState<WorkspaceId[]>(() => skill.workspaces.filter(isWorkspaceId))
  const [saving, setSaving] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  // Dirty when anything differs from the loaded skill, so Escape / backdrop /
  // Cancel can ask before throwing unsaved edits away (same pattern as
  // AddMcpModal's "Discard this server?").
  const isDirty =
    name !== skill.name ||
    summary !== skill.summary ||
    category !== skill.category ||
    topics !== skill.topics.join(', ') ||
    body !== skill.body ||
    workspaces.length !== skill.workspaces.filter(isWorkspaceId).length ||
    workspaces.some((w) => !skill.workspaces.includes(w))

  const requestClose = (): void => {
    if (isDirty) setConfirmDiscard(true)
    else onClose()
  }

  const ALL_WS: readonly WorkspaceId[] = WORKSPACE_IDS

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      const updated = await codexa.updateSkill(skill.id, {
        name,
        summary,
        category,
        topics: topics.split(',').map((t) => t.trim()).filter(Boolean),
        workspaces,
        body
      })
      onSaved(updated)
    } catch (err) {
      pushToast(errorText(err, 'Could not save the skill'), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={requestClose}
      title="Edit skill"
      description={`Editing ${skill.name}.`}
      size="lg"
      footer={
        <>
          {skill.dir && <span className="cdx-skilledit__path" title={skill.dir} style={{ marginRight: 'auto' }}>{skill.dir}</span>}
          <Button size="sm" variant="ghost" onClick={requestClose}>Cancel</Button>
          <Button size="sm" variant="solid" disabled={saving || !name.trim() || !body.trim()}
            leading={saving ? <Loader2 size={13} className="cdx-spin" /> : <Save size={13} />}
            onClick={() => {
              void save().catch((err) => {
                swallow(err, 'ui.marketplace_save_skill_failed', { id: skill.id })
                setSaving(false)
              })
            }}>Save</Button>
        </>
      }
    >
      <div className="cdx-skilledit__body" style={{ padding: 0 }}>
        {confirmDiscard && (
          <div role="alertdialog" aria-label="Discard changes?" style={{ padding: '10px 12px', borderRadius: 10, background: 'rgba(239, 68, 68, 0.14)', border: '1px solid rgba(239, 68, 68, 0.4)', fontSize: 13, marginBottom: 12 }}>
            <p style={{ margin: '0 0 8px' }}>Discard your unsaved changes to this skill? Nothing has been saved yet.</p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Button variant="ghost" size="sm" onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
              <Button variant="solid" size="sm" onClick={onClose}>Discard</Button>
            </div>
          </div>
        )}
        <label>Name<input autoFocus value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>
          Category
          <input value={category} onChange={(e) => setCategory(e.target.value)} />
          <small>Groups this skill in your library and in the agent&rsquo;s skill index.</small>
        </label>
        <label>
          Summary
          <textarea rows={2} value={summary} onChange={(e) => setSummary(e.target.value)} />
          <small>The one line the agent always sees. Keep it about what the skill is FOR.</small>
        </label>
        <label>
          Topics
          <input value={topics} onChange={(e) => setTopics(e.target.value)} placeholder="comma, separated, keywords" />
          <small>Extra keywords used to match this skill to a request.</small>
        </label>
        <fieldset className="cdx-skilledit__ws">
          <legend>Workspaces</legend>
          {ALL_WS.map((w) => (
            <label key={w} className="cdx-skilledit__wsopt">
              <input
                type="checkbox"
                checked={workspaces.includes(w)}
                onChange={(e) =>
                  setWorkspaces((prev) => (e.target.checked ? [...prev, w] : prev.filter((x) => x !== w)))
                }
              />
              {w}
            </label>
          ))}
          <small>
            Third-party skill text reaches the system prompt. Enabling <code>code</code> exposes it to a
            workspace with shell and file tools — only do that for skills you trust.
          </small>
        </fieldset>
        <label className="cdx-skilledit__bodyfield">
          SKILL.md body
          <textarea rows={16} value={body} onChange={(e) => setBody(e.target.value)} spellCheck={false} />
          <small>{body.length.toLocaleString()} characters · loaded on demand by <code>load_skill</code>, never inlined into every turn.</small>
        </label>
      </div>
    </Modal>
  )
}
