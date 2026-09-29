import { useEffect, useMemo, useRef, useState } from 'react'
import { Globe, FileText, MessageSquare, Wrench, SendHorizonal } from 'lucide-react'
import { SafeMarkdown } from '../../components/SafeMarkdown'
import { CAPABILITY_LABELS, type SwarmAgent, type SwarmAgentDoc, type SwarmKgLink, type SwarmTraceEntry } from './labels'
import { BrowserView } from '../BrowserView'

/**
 * One agent's private workspace — the "personal render area" the swarm gives
 * every agent it launches.
 *
 * Four tabs, each answering a different question about this agent alone:
 *
 *   Chat   — its transcript: reasoning, tool calls, results, and the awareness
 *            injections it received from the shared document. This is where you
 *            see WHY it did something.
 *   Render — its own surfaces. Its embedded browser is a genuinely separate
 *            WebContentsView keyed `code#<agentId>`, so watching this agent
 *            browse never disturbs another agent's page, and any document or
 *            diagram it renders appears here rather than in a shared dock.
 *   Tools  — exactly what it may call, and what it may not. This is the isolation
 *            boundary made visible.
 *   Files  — what it actually read and wrote (recorded from successful tool
 *            calls, not from its prose) plus the knowledge-graph nodes it touched.
 */

type Tab = 'chat' | 'render' | 'tools' | 'files'

export function AgentInspector({
  agent,
  trace,
  links,
  onSteer
}: {
  agent: SwarmAgent
  trace: SwarmTraceEntry[]
  links: SwarmKgLink[]
  onSteer: (text: string) => void
}) {
  const [tab, setTab] = useState<Tab>('chat')
  const canSteer = agent.status === 'running' || agent.status === 'queued' || agent.status === 'blocked'

  const tabs: Array<{ id: Tab; label: string; icon: typeof Globe; badge?: number }> = [
    { id: 'chat', label: 'Chat', icon: MessageSquare, badge: trace.length },
    { id: 'render', label: 'Render', icon: Globe, badge: agent.docs.length },
    { id: 'tools', label: 'Tools', icon: Wrench, badge: agent.tools.length },
    { id: 'files', label: 'Files', icon: FileText, badge: agent.filesRead.length + agent.filesWritten.length }
  ]

  return (
    <section className="cdx-swarm__inspector">
      <header className="cdx-swarm__ihead">
        <span className={`cdx-swarm__dot status-${agent.status}`} />
        <div className="cdx-swarm__ititle">
          <strong>{agent.role}</strong>
          <span>{agent.scope === '.' ? 'whole project' : agent.scope}</span>
        </div>
        <span className="cdx-swarm__istat">{agent.status}</span>
      </header>

      <p className="cdx-swarm__itask">{agent.task}</p>
      <div className="cdx-swarm__iactivity">
        {agent.activity || '—'}
        <span className="cdx-swarm__imeta">
          {agent.steps} step{agent.steps === 1 ? '' : 's'} · {fmtTokens(agent.tokensIn + agent.tokensOut)} tokens
          {agent.docWrites > 0 ? ` · ${agent.docWrites} doc` : ''}
        </span>
      </div>
      {agent.error && <p className="cdx-swarm__ierror">{agent.error}</p>}

      <nav className="cdx-swarm__itabs" role="tablist">
        {tabs.map((t) => {
          const Icon = t.icon
          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? 'on' : ''}
              onClick={() => setTab(t.id)}
            >
              <Icon size={12} />
              {t.label}
              {t.badge ? <em>{t.badge > 99 ? '99+' : t.badge}</em> : null}
            </button>
          )
        })}
      </nav>

      <div className="cdx-swarm__ibody">
        {tab === 'chat' && <TraceView trace={trace} summary={agent.summary} />}
        {tab === 'render' && <RenderArea agent={agent} />}
        {tab === 'tools' && <ToolsView agent={agent} />}
        {tab === 'files' && <FilesView agent={agent} links={links} />}
      </div>

      {canSteer && <SteerBox onSend={onSteer} />}
    </section>
  )
}

// ── chat ─────────────────────────────────────────────────────────────────────
function TraceView({ trace, summary }: { trace: SwarmTraceEntry[]; summary?: string }) {
  const endRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' })
  }, [trace.length])

  if (trace.length === 0 && !summary) {
    return <p className="cdx-swarm__muted">Nothing yet — this agent has not started reasoning.</p>
  }
  return (
    <div className="cdx-swarm__trace">
      {trace.map((row) => (
        <div key={row.id} className={`cdx-swarm__row kind-${row.kind} ${row.isError ? 'err' : ''}`}>
          <span className="cdx-swarm__rowkind">{rowLabel(row)}</span>
          <span className="cdx-swarm__rowtext">{row.text}</span>
        </div>
      ))}
      {summary && (
        <div className="cdx-swarm__summary">
          <span>Report</span>
          {/* A subagent report is model-authored text. Hardened renderer. */}
          <SafeMarkdown>{summary}</SafeMarkdown>
        </div>
      )}
      <div ref={endRef} />
    </div>
  )
}

function rowLabel(row: SwarmTraceEntry): string {
  if (row.kind === 'tool') return row.tool ?? 'tool'
  if (row.kind === 'result') return `↳ ${row.tool ?? 'result'}`
  if (row.kind === 'awareness') return 'shared doc'
  return row.kind
}

// ── render area ──────────────────────────────────────────────────────────────
/**
 * The agent's own surfaces. The browser is mounted with the scope
 * `code#<agentId>`, which the main process resolves to a dedicated
 * WebContentsView — so this really is that agent's page, not a shared one.
 */
function RenderArea({ agent }: { agent: SwarmAgent }) {
  const surfaces = useMemo(() => {
    const list: Array<{ id: string; label: string }> = []
    if (agent.capabilities.includes('browser')) list.push({ id: 'browser', label: 'Browser' })
    for (const doc of agent.docs) list.push({ id: `doc:${doc.id}`, label: doc.title || 'Document' })
    return list
  }, [agent.capabilities, agent.docs])

  const [active, setActive] = useState<string | null>(null)
  const newestDoc = agent.docs.length > 0 ? agent.docs[agent.docs.length - 1] : undefined
  const newestDocId = newestDoc?.id ?? null
  // A document that starts streaming pulls focus, since watching it build is the
  // point. Keyed on the id alone, so deltas into an already-focused document
  // never re-grab focus from wherever the user moved.
  useEffect(() => {
    if (newestDocId) setActive(`doc:${newestDocId}`)
  }, [newestDocId])

  if (surfaces.length === 0) {
    return (
      <p className="cdx-swarm__muted">
        This agent has no render surfaces. Grant it <code>browser</code> or <code>docs</code> when you dispatch it and
        its page and documents appear here, isolated from every other agent.
      </p>
    )
  }
  const current = active && surfaces.some((s) => s.id === active) ? active : (surfaces[0]?.id ?? null)
  const doc = current?.startsWith('doc:') ? agent.docs.find((d) => `doc:${d.id}` === current) : undefined

  return (
    <div className="cdx-swarm__render">
      <div className="cdx-swarm__rtabs" role="tablist">
        {surfaces.map((s) => (
          <button key={s.id} role="tab" aria-selected={current === s.id} className={current === s.id ? 'on' : ''} onClick={() => setActive(s.id)}>
            {s.label}
          </button>
        ))}
      </div>
      <div className="cdx-swarm__rbody">
        {current === 'browser' && <BrowserView key={`code#${agent.id}`} workspace={`code#${agent.id}` as never} />}
        {doc && <DocView doc={doc} />}
      </div>
    </div>
  )
}

function DocView({ doc }: { doc: SwarmAgentDoc }) {
  if (doc.kind === 'html' || doc.kind === 'svg') {
    // Sandboxed with no allowances: the content is model-generated, so scripts
    // and same-origin access stay off.
    return <iframe className="cdx-swarm__frame" sandbox="" srcDoc={doc.content} title={doc.title} />
  }
  if (doc.kind === 'markdown') {
    return (
      // A shared swarm document is written by agents and read by the owner —
      // the exact "stored injection" path, so it gets the hardened renderer too.
      <SafeMarkdown className="cdx-swarm__doc">{doc.content}</SafeMarkdown>
    )
  }
  return (
    <pre className="cdx-swarm__code">
      <code>{doc.content}</code>
    </pre>
  )
}

// ── tools ────────────────────────────────────────────────────────────────────
function ToolsView({ agent }: { agent: SwarmAgent }) {
  return (
    <div className="cdx-swarm__tools">
      <div className="cdx-swarm__caps">
        {agent.capabilities.map((c) => (
          <span key={c} className={`cdx-swarm__cap ${c === 'write' || c === 'shell' ? 'mutating' : ''}`}>
            {CAPABILITY_LABELS[c] ?? c}
          </span>
        ))}
      </div>
      <p className="cdx-swarm__muted">
        The runtime refuses any call outside this list, and refuses a write outside <code>{agent.scope}</code> — the
        model is not asked to respect the boundary, it simply cannot cross it.
      </p>
      <ul className="cdx-swarm__toollist">
        {agent.tools.map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ul>
    </div>
  )
}

// ── files + knowledge ────────────────────────────────────────────────────────
function FilesView({ agent, links }: { agent: SwarmAgent; links: SwarmKgLink[] }) {
  const mine = links.filter((l) => l.agentId === agent.id)
  return (
    <div className="cdx-swarm__files">
      <FileList label="Wrote" files={agent.filesWritten} tone="write" />
      <FileList label="Read" files={agent.filesRead} tone="read" />
      <div className="cdx-swarm__section">
        <h4>Knowledge graph</h4>
        {mine.length === 0 ? (
          <p className="cdx-swarm__muted">No graph nodes linked yet. Links appear for files the graph already knows.</p>
        ) : (
          <ul className="cdx-swarm__kglist">
            {mine.map((l) => (
              <li key={l.nodeId}>
                <span className={`cdx-swarm__kgrel rel-${l.rel}`}>{l.rel}</span>
                <span>{l.nodeName}</span>
                <em>{l.nodeType}</em>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function FileList({ label, files, tone }: { label: string; files: string[]; tone: 'read' | 'write' }) {
  return (
    <div className="cdx-swarm__section">
      <h4>
        {label} <span>{files.length}</span>
      </h4>
      {files.length === 0 ? (
        <p className="cdx-swarm__muted">None.</p>
      ) : (
        <ul className={`cdx-swarm__filelist tone-${tone}`}>
          {files.map((f) => (
            <li key={f} title={f}>
              {f}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ── steer ────────────────────────────────────────────────────────────────────
function SteerBox({ onSend }: { onSend: (text: string) => void }) {
  const [text, setText] = useState('')
  const send = (): void => {
    const t = text.trim()
    if (!t) return
    onSend(t)
    setText('')
  }
  return (
    <div className="cdx-swarm__steer">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Correct or unblock this agent — it reads this at its next step…"
        aria-label="Steer this agent"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) send()
        }}
      />
      <button onClick={send} disabled={!text.trim()} aria-label="Send guidance">
        <SendHorizonal size={13} />
      </button>
    </div>
  )
}

function fmtTokens(n: number): string {
  if (!n) return '0'
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}
