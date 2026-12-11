import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import {
  Network,
  Share2,
  ListTree,
  RefreshCw,
  Search as SearchIcon,
  X,
  Lock,
  ExternalLink,
  Dot,
  ChevronRight,
  AlertTriangle
} from 'lucide-react'
import type { KgNode, KgEdge, KgFilter, KgNodeDetail } from '@shared/ipc'
import { KG_NODE_TYPES, WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { errorText } from '../lib/format'
import { KG_NODE_COLOR, WORKSPACE_ACCENT } from '../lib/routes'
import { useKnowledge } from '../hooks/useKnowledge'
import { fadeUp, TRANSITION_NORMAL } from '../lib/motion'
import { pushToast } from '../components/Toast'
import { KnowledgeHealthStrip } from '../components/KnowledgeHealthStrip'
import './KnowledgeView.css'

type ViewMode = 'graph' | 'tree'
type ColorMode = 'community' | 'type'

/** Max nodes drawn in the canvas at once (perf guard; the rest stay searchable).
 *  Matches the backend graph cap so the full connectivity-ranked set renders. */
const MAX_RENDER_NODES = 500

/**
 * Detect communities via label propagation over the visible sub-graph. Cheap
 * (O(iterations × edges)), dependency-free, and deterministic (nodes processed
 * in id order, ties broken by the lexicographically smallest label) so colors
 * stay stable across re-renders instead of flickering. Returns a node→community
 * index map; densely-connected clusters converge to a shared index and get a
 * shared color, which is what makes the graph's structure legible.
 */
function detectCommunities(nodes: KgNode[], edges: KgEdge[]): Map<string, number> {
  const adj = new Map<string, string[]>()
  for (const n of nodes) adj.set(n.id, [])
  for (const e of edges) {
    const a = adj.get(e.sourceId)
    const b = adj.get(e.targetId)
    if (a && b) { a.push(e.targetId); b.push(e.sourceId) }
  }
  const ids = [...adj.keys()].sort()
  const label = new Map<string, string>()
  for (const id of ids) label.set(id, id)
  for (let iter = 0; iter < 10; iter++) {
    let changed = false
    for (const id of ids) {
      const nbrs = adj.get(id)
      if (!nbrs || nbrs.length === 0) continue
      const counts = new Map<string, number>()
      for (const nb of nbrs) {
        const l = label.get(nb)
        if (l === undefined) continue
        counts.set(l, (counts.get(l) ?? 0) + 1)
      }
      const curLabel = label.get(id) ?? id
      let best = curLabel
      let bestCount = -1
      for (const [l, c] of counts) {
        if (c > bestCount || (c === bestCount && l < best)) { best = l; bestCount = c }
      }
      if (best !== curLabel) { label.set(id, best); changed = true }
    }
    if (!changed) break
  }
  const community = new Map<string, number>()
  const labelToIdx = new Map<string, number>()
  let next = 0
  for (const id of ids) {
    const l = label.get(id) ?? id
    let idx = labelToIdx.get(l)
    if (idx === undefined) {
      idx = next++
      labelToIdx.set(l, idx)
    }
    community.set(id, idx)
  }
  return community
}

/** Distinct, well-separated community color via a golden-angle hue walk. */
function communityColor(idx: number): string {
  const hue = (idx * 137.508) % 360
  return `hsl(${hue.toFixed(1)}, 62%, 62%)`
}

function prefersReducedMotion(): boolean {
  // The in-app "Reduced motion" setting (App puts this class on <html>) counts
  // as much as the OS preference — it used to be ignored here.
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('cdx-reduced-motion')) return true
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

interface KnowledgeViewProps {
  /** Open a session in ITS workspace view (App routes there, then restores). */
  onRestoreSession?: (sessionId: string) => void
}

export function KnowledgeView({ onRestoreSession }: KnowledgeViewProps = {}) {
  const [mode, setMode] = useState<ViewMode>('graph')
  const [colorBy, setColorBy] = useState<ColorMode>('community')
  const [workspaces, setWorkspaces] = useState<Set<WorkspaceId>>(new Set())
  const [types, setTypes] = useState<Set<string>>(new Set())
  const [includePrivate, setIncludePrivate] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<KgNode[]>([])
  // A failed search is shown as such — an empty dropdown read as "no matches".
  const [searchError, setSearchError] = useState<string | null>(null)

  const filter = useMemo<KgFilter>(
    () => ({
      workspaces: workspaces.size ? [...workspaces] : undefined,
      types: types.size ? [...types] : undefined,
      includePrivate,
      limit: 500
    }),
    [workspaces, types, includePrivate]
  )

  const { graph, stats, loading, reindex, reindexing } = useKnowledge(filter)

  // Debounced FTS search → dropdown of matches (selecting centers/inspects).
  useEffect(() => {
    if (!hasBridge) return
    const q = query.trim()
    if (!q) {
      setResults([])
      setSearchError(null)
      return
    }
    // `alive` drops a response that lands after the query changed — otherwise a
    // slow search for an old query (or one still running when the box was
    // cleared) repopulated the dropdown with stale matches.
    let alive = true
    const t = setTimeout(() => {
      void codexa
        .searchKnowledge(q, { includePrivate, limit: 12 })
        .then((r) => {
          if (!alive) return
          setResults(r)
          setSearchError(null)
        })
        .catch((err) => {
          if (!alive) return
          setResults([])
          setSearchError(errorText(err, 'search failed'))
        })
    }, 220)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [query, includePrivate])

  const toggleWorkspace = useCallback((w: WorkspaceId) => {
    setWorkspaces((prev) => {
      const next = new Set(prev)
      next.has(w) ? next.delete(w) : next.add(w)
      return next
    })
  }, [])
  const toggleType = useCallback((t: string) => {
    setTypes((prev) => {
      const next = new Set(prev)
      next.has(t) ? next.delete(t) : next.add(t)
      return next
    })
  }, [])

  // Degree (connection count) over the full returned edge set — used to keep
  // the most-connected nodes when capping, and shown in the inspector.
  const degreeMap = useMemo(() => {
    const d = new Map<string, number>()
    for (const e of graph.edges) {
      d.set(e.sourceId, (d.get(e.sourceId) ?? 0) + 1)
      d.set(e.targetId, (d.get(e.targetId) ?? 0) + 1)
    }
    return d
  }, [graph.edges])

  const renderNodes = useMemo(() => {
    if (graph.nodes.length <= MAX_RENDER_NODES) return graph.nodes
    // Cap by connectivity (degree), not raw mentions, so the visible graph is
    // the connected core rather than a scatter of isolated high-mention nodes.
    return [...graph.nodes]
      .sort((a, b) => (degreeMap.get(b.id) ?? 0) - (degreeMap.get(a.id) ?? 0) || b.mentionCount - a.mentionCount)
      .slice(0, MAX_RENDER_NODES)
  }, [graph.nodes, degreeMap])
  const renderNodeIds = useMemo(() => new Set(renderNodes.map((n) => n.id)), [renderNodes])
  const renderEdges = useMemo(
    () => graph.edges.filter((e) => renderNodeIds.has(e.sourceId) && renderNodeIds.has(e.targetId)),
    [graph.edges, renderNodeIds]
  )

  // Community structure over the visible sub-graph (label propagation).
  const communities = useMemo(() => detectCommunities(renderNodes, renderEdges), [renderNodes, renderEdges])
  const communityCount = useMemo(() => new Set(communities.values()).size, [communities])
  const colorOf = useCallback(
    (node: KgNode): string => {
      if (colorBy === 'community') {
        const c = communities.get(node.id)
        if (c !== undefined) return communityColor(c)
      }
      return KG_NODE_COLOR(node.type)
    },
    [colorBy, communities]
  )

  const onReindex = useCallback(() => {
    // `reindex()` resolves a BOOLEAN and never rejects. The previous
    // `.then(success).catch(failure)` form could only ever take the success
    // branch, so a failed reindex still showed the green toast.
    void reindex()
      .then((ok) =>
        ok ? pushToast('Knowledge graph reindexed', 'success') : pushToast('Reindex failed — see the log for details', 'error')
      )
      .catch(() => pushToast('Reindex failed — see the log for details', 'error'))
  }, [reindex])

  const isEmpty = !loading && graph.nodes.length === 0

  // Escape closes the inspector drawer at narrow widths (<=1000px), where it
  // overlays the canvas. Above that it stays docked and Escape does nothing.
  useEffect(() => {
    if (!selectedId) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && window.innerWidth <= 1000) setSelectedId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedId])

  return (
    <div className={`cdx-kg${selectedId ? ' cdx-kg--inspector-open' : ''}`}>
      <header className="cdx-kg__toolbar">
        <div className="cdx-kg__search">
          <SearchIcon size={14} className="cdx-kg__search-icon" />
          <input
            className="cdx-kg__search-input"
            placeholder="Search people, projects, decisions…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search the knowledge graph"
          />
          {query && (
            <button className="cdx-kg__search-clear" onClick={() => setQuery('')} aria-label="Clear search">
              <X size={13} />
            </button>
          )}
          {query.trim() && searchError && (
            <ul className="cdx-kg__results" role="status">
              <li className="cdx-kg__result cdx-kg__result--error">
                <AlertTriangle size={12} /> Search failed: {searchError}
              </li>
            </ul>
          )}
          {results.length > 0 && (
            <ul className="cdx-kg__results" role="listbox">
              {results.map((r) => (
                <li key={r.id}>
                  <button
                    className="cdx-kg__result"
                    onClick={() => {
                      setSelectedId(r.id)
                      setQuery('')
                    }}
                  >
                    <span className="cdx-kg__result-dot" style={{ background: KG_NODE_COLOR(r.type) }} />
                    <span className="cdx-kg__result-name">{r.name}</span>
                    <span className="cdx-kg__result-type">{r.type}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="cdx-kg__toolbar-spacer" />

        <div className="cdx-kg__seg" role="tablist" aria-label="View mode">
          <button
            role="tab"
            aria-selected={mode === 'graph'}
            className={`cdx-kg__seg-btn ${mode === 'graph' ? 'active' : ''}`}
            onClick={() => setMode('graph')}
          >
            <Share2 size={13} /> Graph
          </button>
          <button
            role="tab"
            aria-selected={mode === 'tree'}
            className={`cdx-kg__seg-btn ${mode === 'tree' ? 'active' : ''}`}
            onClick={() => setMode('tree')}
          >
            <ListTree size={13} /> Tree
          </button>
        </div>

        {mode === 'graph' && (
          <div className="cdx-kg__seg" role="tablist" aria-label="Color by">
            <button
              role="tab"
              aria-selected={colorBy === 'community'}
              className={`cdx-kg__seg-btn ${colorBy === 'community' ? 'active' : ''}`}
              onClick={() => setColorBy('community')}
              title="Color nodes by detected community"
            >
              <Network size={13} /> Communities
            </button>
            <button
              role="tab"
              aria-selected={colorBy === 'type'}
              className={`cdx-kg__seg-btn ${colorBy === 'type' ? 'active' : ''}`}
              onClick={() => setColorBy('type')}
              title="Color nodes by entity type"
            >
              <Dot size={13} /> Types
            </button>
          </div>
        )}

        <button
          className="cdx-kg__reindex"
          onClick={onReindex}
          disabled={reindexing}
          title="Re-run knowledge extraction over every session"
        >
          <RefreshCw size={13} className={reindexing ? 'spin' : ''} />
          {reindexing ? 'Reindexing…' : 'Reindex'}
        </button>
      </header>

      <KnowledgeHealthStrip />

      <div className="cdx-kg__filters">
        <div className="cdx-kg__chipset" role="group" aria-label="Filter by workspace">
          {WORKSPACE_IDS.map((w) => (
            <button
              key={w}
              className={`cdx-kg__chip ${workspaces.has(w) ? 'on' : ''}`}
              style={{ ['--chip' as string]: WORKSPACE_ACCENT[w] }}
              onClick={() => toggleWorkspace(w)}
            >
              <span className="cdx-kg__chip-dot" />
              {w}
            </button>
          ))}
        </div>
        <div className="cdx-kg__chipset cdx-kg__chipset--types" role="group" aria-label="Filter by type">
          {KG_NODE_TYPES.map((t) => (
            <button
              key={t}
              className={`cdx-kg__chip ${types.has(t) ? 'on' : ''}`}
              style={{ ['--chip' as string]: KG_NODE_COLOR(t) }}
              onClick={() => toggleType(t)}
            >
              <span className="cdx-kg__chip-dot" />
              {t}
              {stats.byType[t] ? <span className="cdx-kg__chip-count">{stats.byType[t]}</span> : null}
            </button>
          ))}
        </div>
        <label className="cdx-kg__private">
          <input type="checkbox" checked={includePrivate} onChange={(e) => setIncludePrivate(e.target.checked)} />
          <Lock size={11} /> Show owner-private
        </label>
      </div>

      <div className="cdx-kg__body">
        <section className="cdx-kg__canvas cdx-panel">
          {isEmpty ? (
            <EmptyState />
          ) : mode === 'graph' ? (
            <GraphCanvas
              nodes={renderNodes}
              edges={renderEdges}
              selectedId={selectedId}
              onSelect={setSelectedId}
              totalNodes={graph.nodes.length}
              colorOf={colorOf}
              communityCount={communityCount}
              edgeCount={renderEdges.length}
            />
          ) : (
            <KnowledgeTree nodes={graph.nodes} selectedId={selectedId} onSelect={setSelectedId} />
          )}
        </section>

        <NodeInspector
          nodeId={selectedId}
          onSelect={setSelectedId}
          onClose={() => setSelectedId(null)}
          communities={communities}
          onRestoreSession={onRestoreSession}
        />
      </div>

      {selectedId && (
        <button type="button" className="cdx-kg__inspector-backdrop" aria-label="Close inspector" onClick={() => setSelectedId(null)} />
      )}
    </div>
  )
}

function EmptyState() {
  return (
    <motion.div className="cdx-kg__empty" variants={fadeUp} initial="hidden" animate="visible">
      <div className="cdx-kg__empty-icon">
        <Network size={30} />
      </div>
      <h2 className="cdx-kg__empty-title">Your knowledge graph is empty</h2>
      <p className="cdx-kg__empty-sub">
        Knowledge grows as you chat across workspaces. People, projects, decisions and the
        connections between them appear here automatically — nothing to configure.
      </p>
    </motion.div>
  )
}

// ── Graph canvas (self-computed SVG force layout, no external deps) ──────────

interface Vec {
  x: number
  y: number
  vx: number
  vy: number
}

interface GraphCanvasProps {
  nodes: KgNode[]
  edges: KgEdge[]
  selectedId: string | null
  onSelect: (id: string) => void
  totalNodes: number
  colorOf: (node: KgNode) => string
  communityCount: number
  edgeCount: number
}

function GraphCanvas({ nodes, edges, selectedId, onSelect, totalNodes, colorOf, communityCount, edgeCount }: GraphCanvasProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const posRef = useRef<Map<string, Vec>>(new Map())
  const nodesRef = useRef(nodes)
  const edgesRef = useRef(edges)
  const rafRef = useRef<number | null>(null)
  const alphaRef = useRef(1)
  const dragRef = useRef<{ id: string | null; panning: boolean; lastX: number; lastY: number }>({
    id: null,
    panning: false,
    lastX: 0,
    lastY: 0
  })
  const [size, setSize] = useState({ w: 800, h: 600 })
  const [transform, setTransform] = useState({ x: 0, y: 0, k: 1 })
  const [hovered, setHovered] = useState<string | null>(null)
  const [, bump] = useState(0)
  const forceRender = useCallback(() => bump((n) => (n + 1) % 1_000_000), [])

  nodesRef.current = nodes
  edgesRef.current = edges

  const reduced = useMemo(prefersReducedMotion, [])

  // Track container size.
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect
      if (r) setSize({ w: Math.max(320, r.width), h: Math.max(240, r.height) })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // (Re)seed positions for new nodes on a deterministic ring, then run the sim.
  const nodeKey = useMemo(() => nodes.map((n) => n.id).join('|'), [nodes])
  useEffect(() => {
    const { w, h } = size
    const cx = w / 2
    const cy = h / 2
    const radius = Math.min(w, h) / 2.4
    const pos = posRef.current
    // Drop stale nodes.
    const live = new Set(nodes.map((n) => n.id))
    for (const id of [...pos.keys()]) if (!live.has(id)) pos.delete(id)
    // Seed new ones on a golden-angle spiral so the initial frame is legible.
    nodes.forEach((n, i) => {
      if (pos.has(n.id)) return
      const angle = i * 2.399963
      const rr = radius * Math.sqrt((i + 1) / (nodes.length + 1))
      pos.set(n.id, { x: cx + Math.cos(angle) * rr, y: cy + Math.sin(angle) * rr, vx: 0, vy: 0 })
    })

    if (reduced || nodes.length === 0) {
      // Reduced motion / empty: settle synchronously, no animation.
      for (let i = 0; i < 140 && nodes.length > 0; i++) simTick(pos, nodesRef.current, edgesRef.current, w, h, 0.9)
      forceRender()
      return
    }

    alphaRef.current = 1
    const loop = () => {
      const a = alphaRef.current
      simTick(pos, nodesRef.current, edgesRef.current, size.w, size.h, a)
      alphaRef.current = a * 0.985
      forceRender()
      if (alphaRef.current > 0.02) {
        rafRef.current = requestAnimationFrame(loop)
      } else {
        rafRef.current = null
      }
    }
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(loop)
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeKey, size.w, size.h, reduced])

  // Adjacency for hover highlighting.
  const adjacency = useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const e of edges) {
      let srcSet = map.get(e.sourceId)
      if (!srcSet) {
        srcSet = new Set()
        map.set(e.sourceId, srcSet)
      }
      let tgtSet = map.get(e.targetId)
      if (!tgtSet) {
        tgtSet = new Set()
        map.set(e.targetId, tgtSet)
      }
      srcSet.add(e.targetId)
      tgtSet.add(e.sourceId)
    }
    return map
  }, [edges])

  const active = hovered ?? selectedId
  const highlighted = useMemo(() => {
    if (!active) return null
    const set = new Set<string>([active])
    for (const id of adjacency.get(active) ?? []) set.add(id)
    return set
  }, [active, adjacency])

  // Convert a client point to svg-space (accounting for pan/zoom).
  const toSvg = useCallback(
    (clientX: number, clientY: number) => {
      const rect = wrapRef.current?.getBoundingClientRect()
      const px = clientX - (rect?.left ?? 0)
      const py = clientY - (rect?.top ?? 0)
      return { x: (px - transform.x) / transform.k, y: (py - transform.y) / transform.k }
    },
    [transform]
  )

  const onNodePointerDown = useCallback(
    (e: React.PointerEvent, id: string) => {
      e.stopPropagation()
      ;(e.target as Element).setPointerCapture?.(e.pointerId)
      dragRef.current.id = id
      onSelect(id)
    },
    [onSelect]
  )

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const d = dragRef.current
      if (d.id) {
        const p = toSvg(e.clientX, e.clientY)
        const v = posRef.current.get(d.id)
        if (v) {
          v.x = p.x
          v.y = p.y
          v.vx = 0
          v.vy = 0
          forceRender()
        }
      } else if (d.panning) {
        setTransform((t) => ({ ...t, x: t.x + (e.clientX - d.lastX), y: t.y + (e.clientY - d.lastY) }))
        d.lastX = e.clientX
        d.lastY = e.clientY
      }
    },
    [toSvg, forceRender]
  )

  const endDrag = useCallback(() => {
    dragRef.current.id = null
    dragRef.current.panning = false
  }, [])

  const onBgPointerDown = useCallback((e: React.PointerEvent) => {
    dragRef.current.panning = true
    dragRef.current.lastX = e.clientX
    dragRef.current.lastY = e.clientY
  }, [])

  const onWheel = useCallback((e: React.WheelEvent) => {
    const rect = wrapRef.current?.getBoundingClientRect()
    const px = e.clientX - (rect?.left ?? 0)
    const py = e.clientY - (rect?.top ?? 0)
    setTransform((t) => {
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
      const k = Math.min(3, Math.max(0.3, t.k * factor))
      // Zoom toward the cursor.
      const x = px - ((px - t.x) * k) / t.k
      const y = py - ((py - t.y) * k) / t.k
      return { x, y, k }
    })
  }, [])

  const pos = posRef.current

  return (
    <div className="cdx-kg__graph" ref={wrapRef}>
      {totalNodes > nodes.length && (
        <div className="cdx-kg__graph-hint">
          Showing top {nodes.length} of {totalNodes} — refine filters to see more
        </div>
      )}
      <div className="cdx-kg__graph-stats">
        {nodes.length} nodes · {edgeCount} edges · {communityCount} communit{communityCount === 1 ? 'y' : 'ies'}
      </div>
      <svg
        className="cdx-kg__svg"
        width="100%"
        height="100%"
        onPointerDown={onBgPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerLeave={endDrag}
        onWheel={onWheel}
        role="presentation"
      >
        <g transform={`translate(${transform.x},${transform.y}) scale(${transform.k})`}>
          {edges.map((e) => {
            const a = pos.get(e.sourceId)
            const b = pos.get(e.targetId)
            if (!a || !b) return null
            const dim = highlighted ? !(highlighted.has(e.sourceId) && highlighted.has(e.targetId)) : false
            return (
              <line
                key={e.id}
                className={`cdx-kg__edge ${dim ? 'dim' : ''}`}
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
                strokeWidth={Math.min(2.5, 0.6 + e.weight * 0.15)}
              />
            )
          })}
          {nodes.map((n) => {
            const v = pos.get(n.id)
            if (!v) return null
            const r = Math.max(7, Math.min(24, 7 + Math.sqrt(n.mentionCount) * 2.2))
            const color = colorOf(n)
            const dim = highlighted ? !highlighted.has(n.id) : false
            const isSel = n.id === selectedId
            return (
              <g
                key={n.id}
                className={`cdx-kg__node ${dim ? 'dim' : ''} ${isSel ? 'sel' : ''}`}
                transform={`translate(${v.x},${v.y})`}
                onPointerDown={(e) => onNodePointerDown(e, n.id)}
                onPointerEnter={() => setHovered(n.id)}
                onPointerLeave={() => setHovered(null)}
                tabIndex={0}
                role="button"
                aria-label={`${n.name} (${n.type})`}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(n.id) } }}
              >
                <circle
                  r={r}
                  fill={color}
                  stroke={isSel ? 'var(--cdx-text-primary)' : 'var(--cdx-bg-void)'}
                  strokeWidth={isSel ? 2.5 : 1.5}
                />
                {n.ownerPrivate && <circle r={r + 3} className="cdx-kg__node-private" />}
                {(r >= 11 || isSel || n.id === hovered) && (
                  <text className="cdx-kg__node-label" x={0} y={r + 12} textAnchor="middle">
                    {truncateLabel(n.name)}
                  </text>
                )}
              </g>
            )
          })}
        </g>
      </svg>
    </div>
  )
}

/** One physics tick: repulsion + edge springs + centering, integrated w/ damping. */
function simTick(pos: Map<string, Vec>, nodes: KgNode[], edges: KgEdge[], w: number, h: number, alpha: number): void {
  const cx = w / 2
  const cy = h / 2
  const REPULSION = 2400
  const SPRING = 0.04
  const IDEAL = 96
  const CENTER = 0.015
  const DAMP = 0.86

  // Repulsion (O(n^2) — fine for the capped node count).
  for (let i = 0; i < nodes.length; i++) {
    const nodeA = nodes[i]
    if (!nodeA) continue
    const a = pos.get(nodeA.id)
    if (!a) continue
    for (let j = i + 1; j < nodes.length; j++) {
      const nodeB = nodes[j]
      if (!nodeB) continue
      const b = pos.get(nodeB.id)
      if (!b) continue
      let dx = a.x - b.x
      let dy = a.y - b.y
      let d2 = dx * dx + dy * dy
      if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1 }
      const dist = Math.sqrt(d2)
      const f = (REPULSION / d2) * alpha
      const fx = (dx / dist) * f
      const fy = (dy / dist) * f
      a.vx += fx
      a.vy += fy
      b.vx -= fx
      b.vy -= fy
    }
  }
  // Edge springs.
  for (const e of edges) {
    const a = pos.get(e.sourceId)
    const b = pos.get(e.targetId)
    if (!a || !b) continue
    const dx = b.x - a.x
    const dy = b.y - a.y
    const dist = Math.sqrt(dx * dx + dy * dy) || 1
    const f = (dist - IDEAL) * SPRING * alpha
    const fx = (dx / dist) * f
    const fy = (dy / dist) * f
    a.vx += fx
    a.vy += fy
    b.vx -= fx
    b.vy -= fy
  }
  // Centering + integrate.
  for (const n of nodes) {
    const v = pos.get(n.id)
    if (!v) continue
    v.vx += (cx - v.x) * CENTER * alpha
    v.vy += (cy - v.y) * CENTER * alpha
    v.vx *= DAMP
    v.vy *= DAMP
    v.x += v.vx
    v.y += v.vy
  }
}

function truncateLabel(s: string): string {
  return s.length > 22 ? `${s.slice(0, 21)}…` : s
}

// ── Tree view (Type → Node) ──────────────────────────────────────────────────

interface TreeProps {
  nodes: KgNode[]
  selectedId: string | null
  onSelect: (id: string) => void
}

function KnowledgeTree({ nodes, selectedId, onSelect }: TreeProps) {
  const [open, setOpen] = useState<Set<string>>(() => new Set(KG_NODE_TYPES.slice(0, 5)))
  const grouped = useMemo(() => {
    const map = new Map<string, KgNode[]>()
    for (const n of nodes) {
      const arr = map.get(n.type) ?? []
      arr.push(n)
      map.set(n.type, arr)
    }
    for (const arr of map.values()) arr.sort((a, b) => b.mentionCount - a.mentionCount)
    return map
  }, [nodes])

  const orderedTypes = useMemo(
    () => [...grouped.keys()].sort((a, b) => (grouped.get(b)?.length ?? 0) - (grouped.get(a)?.length ?? 0)),
    [grouped]
  )

  return (
    <div className="cdx-kg__tree" role="tree" aria-label="Knowledge by type">
      {orderedTypes.map((type) => {
        const items = grouped.get(type) ?? []
        const isOpen = open.has(type)
        return (
          <div key={type} className="cdx-kg__tree-group" role="treeitem" aria-expanded={isOpen}>
            <button
              className="cdx-kg__tree-head"
              onClick={() =>
                setOpen((prev) => {
                  const next = new Set(prev)
                  next.has(type) ? next.delete(type) : next.add(type)
                  return next
                })
              }
            >
              <ChevronRight size={13} className={`cdx-kg__tree-caret ${isOpen ? 'open' : ''}`} />
              <span className="cdx-kg__tree-dot" style={{ background: KG_NODE_COLOR(type) }} />
              <span className="cdx-kg__tree-type">{type}</span>
              <span className="cdx-kg__tree-count">{items.length}</span>
            </button>
            {isOpen && (
              <ul className="cdx-kg__tree-list">
                {items.map((n) => (
                  <li key={n.id}>
                    <button
                      className={`cdx-kg__tree-node ${n.id === selectedId ? 'sel' : ''}`}
                      onClick={() => onSelect(n.id)}
                    >
                      <span className="cdx-kg__tree-name">{n.name}</span>
                      {n.ownerPrivate && <Lock size={10} className="cdx-kg__tree-lock" />}
                      <span className="cdx-kg__tree-mentions">{n.mentionCount}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}

// ── Node inspector ───────────────────────────────────────────────────────────

interface InspectorProps {
  nodeId: string | null
  onSelect: (id: string) => void
  onClose: () => void
  communities: Map<string, number>
  onRestoreSession?: (sessionId: string) => void
}

function NodeInspector({ nodeId, onSelect, onClose, communities, onRestoreSession }: InspectorProps) {
  const [detail, setDetail] = useState<KgNodeDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    // Drop the previous node's detail right away: it used to stay on screen,
    // under the new selection, until (or, on a failed read, instead of) the new
    // node's detail arrived.
    setDetail(null)
    setLoadError(null)
    if (!nodeId || !hasBridge) return
    let alive = true
    setLoading(true)
    void codexa
      .getKnowledgeNode(nodeId)
      .then((d) => {
        if (alive) setDetail(d)
      })
      .catch((err) => {
        if (alive) setLoadError(errorText(err, 'read failed'))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [nodeId])

  // Open the session a fact came from IN ITS OWN WORKSPACE. Restoring without
  // navigating loaded it into a view the user was not looking at, so the
  // button appeared to do nothing.
  const restore = (sessionId: string): void => {
    if (onRestoreSession) {
      onRestoreSession(sessionId)
      return
    }
    if (!hasBridge) return
    codexa.restoreSession(sessionId).catch((err) => pushToast(`Couldn't open that session: ${errorText(err, 'restore failed')}`, 'error'))
  }

  if (!nodeId) {
    return (
      <aside className="cdx-kg__inspector cdx-panel cdx-kg__inspector--empty">
        <Dot size={16} />
        <p>Select a node to inspect its connections, sources and scope.</p>
      </aside>
    )
  }

  const node = detail?.node
  const nameById = new Map<string, string>()
  if (detail) {
    for (const nb of detail.neighbors) nameById.set(nb.id, nb.name)
    if (node) nameById.set(node.id, node.name)
  }

  const edgesByRel = new Map<string, Array<{ id: string; label: string; dir: '→' | '←' }>>()
  if (detail && node) {
    for (const e of detail.edges) {
      const outgoing = e.sourceId === node.id
      const otherId = outgoing ? e.targetId : e.sourceId
      const arr = edgesByRel.get(e.rel) ?? []
      arr.push({ id: otherId, label: nameById.get(otherId) ?? otherId.slice(0, 8), dir: outgoing ? '→' : '←' })
      edgesByRel.set(e.rel, arr)
    }
  }

  return (
    <aside className="cdx-kg__inspector cdx-panel">
      <motion.div key={nodeId} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={TRANSITION_NORMAL}>
        <div className="cdx-kg__insp-head">
          <span className="cdx-kg__insp-typedot" style={{ background: node ? KG_NODE_COLOR(node.type) : 'var(--cdx-text-muted)' }} />
          <div className="cdx-kg__insp-titles">
            <h3 className="cdx-kg__insp-name">
              {node?.name ?? (loading ? 'Loading…' : loadError ? 'Could not load this node' : 'Unknown')}
            </h3>
            <span className="cdx-kg__insp-type">{node?.type}</span>
          </div>
          <button className="cdx-kg__insp-close" onClick={onClose} aria-label="Close inspector">
            <X size={14} />
          </button>
        </div>

        {node && (
          <>
            {node.summary && <p className="cdx-kg__insp-summary">{node.summary}</p>}

            <dl className="cdx-kg__insp-meta">
              <div>
                <dt>Scope</dt>
                <dd>{node.scope}</dd>
              </div>
              <div>
                <dt>Degree</dt>
                <dd>{detail?.edges.length ?? 0}</dd>
              </div>
              {(() => {
                const comm = communities.get(node.id)
                if (comm === undefined) return null
                return (
                  <div>
                    <dt>Community</dt>
                    <dd className="cdx-kg__insp-community">
                      <span
                        className="cdx-kg__insp-commdot"
                        style={{ background: communityColor(comm) }}
                      />
                      {comm + 1}
                    </dd>
                  </div>
                )
              })()}
              <div>
                <dt>Mentions</dt>
                <dd>{node.mentionCount}</dd>
              </div>
              <div>
                <dt>Confidence</dt>
                <dd>{Math.round(node.confidence * 100)}%</dd>
              </div>
              {node.ownerPrivate && (
                <div>
                  <dt>Privacy</dt>
                  <dd className="cdx-kg__insp-private"><Lock size={11} /> Owner-private</dd>
                </div>
              )}
            </dl>

            {edgesByRel.size > 0 && (
              <div className="cdx-kg__insp-section">
                <h4 className="cdx-kg__insp-h4">Connections</h4>
                {[...edgesByRel.entries()].map(([rel, items]) => (
                  <div key={rel} className="cdx-kg__insp-rel">
                    <span className="cdx-kg__insp-relname">{rel}</span>
                    <div className="cdx-kg__insp-relitems">
                      {items.map((it, i) => (
                        <button key={`${it.id}-${i}`} className="cdx-kg__insp-neighbor" onClick={() => onSelect(it.id)}>
                          <span className="cdx-kg__insp-dir">{it.dir}</span> {it.label}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {detail && detail.sources.length > 0 && (
              <div className="cdx-kg__insp-section">
                <h4 className="cdx-kg__insp-h4">Sources ({detail.sources.length})</h4>
                <ul className="cdx-kg__insp-sources">
                  {detail.sources.slice(0, 12).map((s, i) => {
                    const sid = s.sessionId
                    return (
                      <li key={`${s.sourceKind}-${sid ?? 'none'}-${i}`} className="cdx-kg__insp-source">
                        <div className="cdx-kg__insp-source-top">
                          <span className="cdx-kg__insp-kind">{s.sourceKind}</span>
                          {s.workspace && <span className="cdx-kg__insp-ws">{s.workspace}</span>}
                          {sid && (
                            <button
                              className="cdx-kg__insp-restore"
                              onClick={() => restore(sid)}
                              title="Open the session this came from"
                            >
                              <ExternalLink size={11} /> Restore
                            </button>
                          )}
                        </div>
                        {s.quote && <p className="cdx-kg__insp-quote">“{s.quote}”</p>}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </>
        )}
      </motion.div>
    </aside>
  )
}
