import { useEffect, useMemo, useState } from 'react'
import { Play, Square, Trash2, Map as MapIcon, FileEdit, TerminalSquare } from 'lucide-react'
import { ORCHESTRATOR_ID } from '@shared/swarm'
import { swallow } from '@shared/swallow'
import { useAgentTrace, useSwarm } from '../../hooks/useSwarm'
import { pushToast } from '../../components/Toast'
import { SwarmGraph } from './SwarmGraph'
import { AgentInspector } from './AgentInspector'
import { ProgressDoc } from './ProgressDoc'
import { WorkspacePanel } from './WorkspacePanel'
import { fmtElapsed, fmtTokens, fmtUsd, MESSAGE_LABELS } from './labels'
import './Swarm.css'

/**
 * The Swarm panel — the whole multi-agent surface, and it lives inside the Code
 * workspace because that is the only place the swarm exists: it works on the
 * directory that workspace has open.
 *
 * Three regions, and nothing else:
 *   • a command bar (goal, the two permission switches, run/stop) with the live
 *     numbers inline — no separate dashboard of stats to keep in sync;
 *   • the chain graph beside the selected agent's own workspace;
 *   • the shared progress document underneath, because coordination state is the
 *     thing you actually need while a swarm runs.
 *
 * "Run" does not call a swarm-start endpoint. It sends the CODE AGENT a directive,
 * and that agent maps the project and dispatches. There is exactly one
 * orchestrator and it is a real agent making real decisions.
 */
export function SwarmPanel({ root }: { root: string | null }) {
  const { state, traces, chain, live, busy, actions } = useSwarm()
  const [goal, setGoal] = useState('')
  const [allowWrite, setAllowWrite] = useState(false)
  const [allowShell, setAllowShell] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  /**
   * Which half of the swarm surface is showing: the live graph, or the
   * workspaces each agent produced.
   *
   * They are the same feature seen from two ends — the graph shows what the
   * agents are DOING, the workspaces show what they produced and how their
   * changes come back. A toggle (rather than a separate view) keeps them in
   * one place: the owner switches to the workspaces when the run is done.
   */
  const [surface, setSurface] = useState<'swarm' | 'workspaces'>('swarm')

  const selected = useMemo(() => state.agents.find((a) => a.id === selectedId) ?? null, [state.agents, selectedId])
  const trace = useAgentTrace(selected?.id ?? null, traces)

  // Select the first agent as soon as one exists, so the right half is never a
  // blank panel while work is visibly happening on the left.
  useEffect(() => {
    if (selectedId || state.agents.length === 0) return
    const first = state.agents.find((a) => a.status === 'running') ?? state.agents[0]
    if (first) setSelectedId(first.id)
  }, [state.agents, selectedId])

  const m = state.metrics
  const canRun = Boolean(root) && goal.trim().length > 0

  const run = (): void => {
    if (!canRun) return
    void actions.launch(goal, { allowWrite, allowShell }).then(
      () => pushToast('Sent to the code agent — it will map the project and dispatch', 'info', 4000),
      () => pushToast('Could not reach the code agent', 'error')
    )
  }

  if (!root) {
    return (
      <div className="cdx-swarm">
        <div className="cdx-swarm__empty">
          <h3>No project open</h3>
          <p>The swarm works on the folder this workspace has open. Open one from the explorer and it becomes the swarm&apos;s root.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="cdx-swarm">
      <header className="cdx-swarm__bar">
        <input
          className="cdx-swarm__goal"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          placeholder="What should the swarm do with this project?"
          aria-label="Swarm goal"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) run()
          }}
        />
        <button
          className={`cdx-swarm__switch ${allowWrite ? 'on' : ''}`}
          onClick={() => setAllowWrite((v) => !v)}
          title="Allow agents to edit files inside their own scope"
        >
          <FileEdit size={12} /> Edit
        </button>
        <button
          className={`cdx-swarm__switch ${allowShell ? 'on' : ''}`}
          onClick={() => setAllowShell((v) => !v)}
          title="Allow agents to run the project's own build/test commands"
        >
          <TerminalSquare size={12} /> Commands
        </button>
        <button className="cdx-swarm__btn" onClick={() => void actions.map()} title="Rebuild the project map">
          <MapIcon size={13} /> Map
        </button>
        {busy ? (
          <button className="cdx-swarm__btn danger" onClick={() => void actions.cancel()}>
            <Square size={13} /> Stop
          </button>
        ) : (
          <button className="cdx-swarm__btn primary" onClick={run} disabled={!canRun}>
            <Play size={13} /> Run
          </button>
        )}
        {state.run && !busy && (
          <button className="cdx-swarm__btn" onClick={() => void actions.clear()} title="Forget this run">
            <Trash2 size={13} />
          </button>
        )}
      </header>

      <div className="cdx-swarm__strip">
        <Stat label="agents" value={String(m.agents)} />
        <Stat label="running" value={String(m.running)} tone={m.running ? 'info' : undefined} />
        <Stat label="failed" value={String(m.failed)} tone={m.failed ? 'error' : undefined} />
        <Stat label="scopes" value={String(state.scopes.length)} />
        <Stat label="files" value={`${m.filesRead} read / ${m.filesWritten} written`} />
        <Stat label="doc" value={`rev ${m.docRev}`} />
        <Stat label="tokens" value={fmtTokens(m.tokensIn + m.tokensOut)} />
        <Stat label="cost" value={fmtUsd(m.costUsd, m.tokensIn + m.tokensOut)} />
        {m.elapsedMs > 0 && <Stat label="elapsed" value={fmtElapsed(m.elapsedMs)} />}
        <span className="cdx-swarm__spacer" />
        <div className="cdx-swarm__surfaces" role="tablist" aria-label="Swarm surface">
          <button
            type="button"
            role="tab"
            aria-selected={surface === 'swarm'}
            className={`cdx-swarm__surface ${surface === 'swarm' ? 'on' : ''}`}
            onClick={() => setSurface('swarm')}
          >
            Agents
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={surface === 'workspaces'}
            className={`cdx-swarm__surface ${surface === 'workspaces' ? 'on' : ''}`}
            onClick={() => setSurface('workspaces')}
          >
            Workspaces
          </button>
        </div>
        <span className="cdx-swarm__root" title={root}>
          {shortPath(root)}
          {state.run ? ` · ${state.run.fileCount} files` : ''}
        </span>
      </div>

      <div className="cdx-swarm__body">
        {surface === 'workspaces' ? (
          <WorkspacePanel />
        ) : (
          <>
        <div className="cdx-swarm__stage">
          <SwarmGraph
            agents={state.agents}
            chain={chain}
            live={live}
            links={state.links}
            selectedId={selectedId}
            onSelect={(id) => setSelectedId(id === ORCHESTRATOR_ID ? null : id)}
          />
          {live.length > 0 && (
            <ul className="cdx-swarm__wire" aria-live="polite">
              {live.slice(-3).map((msg) => (
                <li key={msg.id} className={`kind-${msg.kind}`}>
                  <strong>{msg.from}</strong> {MESSAGE_LABELS[msg.kind]}
                  {msg.to !== 'all' && msg.to !== msg.from ? <> → <strong>{msg.to}</strong></> : null}
                  <span>{msg.text}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {selected ? (
          <AgentInspector
            agent={selected}
            trace={trace}
            links={state.links}
            onSteer={(text) => {
              void actions.steer(selected.id, text).then(
                (ok) =>
                  pushToast(
                    ok ? 'Guidance queued for the next step' : 'That agent has already finished',
                    ok ? 'info' : 'warning',
                    3500
                  ),
                (err: unknown) => swallow(err, 'ui.swarm.steer_failed')
              )
            }}
          />
        ) : (
          <ScopeList scopes={state.scopes} />
        )}
          </>
        )}
      </div>

      <ProgressDoc doc={state.doc} revision={m.docRev} onNote={(input) => void actions.note(input)} />
    </div>
  )
}

/**
 * The orchestrator's view when no agent is selected: the deterministic project
 * map. It is the reason a swarm can work a codebase larger than a context window
 * — each agent is handed one of these scopes, never the whole tree.
 */
function ScopeList({ scopes }: { scopes: Array<{ path: string; fileCount: number; loc: number; fanIn: number }> }) {
  if (scopes.length === 0) {
    return (
      <section className="cdx-swarm__inspector">
        <div className="cdx-swarm__empty small">
          <h3>Project not mapped</h3>
          <p>Press Map, or just Run — the code agent maps before it dispatches. Each agent gets one scope from the map.</p>
        </div>
      </section>
    )
  }
  const maxLoc = Math.max(1, ...scopes.map((s) => s.loc))
  return (
    <section className="cdx-swarm__inspector">
      <header className="cdx-swarm__ihead">
        <div className="cdx-swarm__ititle">
          <strong>Project map</strong>
          <span>{scopes.length} scopes, highest fan-in first</span>
        </div>
      </header>
      <div className="cdx-swarm__ibody">
        <ul className="cdx-swarm__scopes">
          {scopes.slice(0, 60).map((s) => (
            <li key={s.path}>
              <span className="cdx-swarm__scopepath" title={s.path}>
                {s.path}
              </span>
              <span className="cdx-swarm__scopebar">
                <span style={{ width: `${Math.round((s.loc / maxLoc) * 100)}%` }} />
              </span>
              <span className="cdx-swarm__scopemeta">
                {s.fileCount}f · {s.loc}L{s.fanIn > 0 ? ` · ←${s.fanIn}` : ''}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'info' | 'error' }) {
  return (
    <span className={`cdx-swarm__stat ${tone ? `tone-${tone}` : ''}`}>
      <b>{value}</b>
      <i>{label}</i>
    </span>
  )
}

function shortPath(p: string): string {
  const parts = (p || '').split(/[\\/]/).filter(Boolean)
  return parts.slice(-2).join('/') || p
}
