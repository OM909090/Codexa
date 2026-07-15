import { useMemo, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Boxes,
  Play,
  Square,
  Trash2,
  Layers,
  GitBranch,
  FileWarning,
  ScrollText,
  Sparkles,
  Zap,
  Wrench,
  GitCommitHorizontal,
  Lock,
  FileCode2,
  Gauge,
  Activity,
  CheckCircle2
} from 'lucide-react'
import {
  ORCH_PHASE_ORDER,
  ORCH_PHASE_LABEL,
  type OrchPhase,
  type OrchState,
  type OrchSlice,
  type OrchFinding,
  type OrchEdge,
  type FindingSeverity,
  type SliceStatus
} from '@shared/orchestration'
import { useOrchestration } from '../hooks/useOrchestration'
import { fadeUp, listStagger, listItem, scaleIn, SPRING_SNAPPY, TRANSITION_NORMAL } from '../lib/motion'
import './OrchestratorView.css'

const SEVERITY_ORDER: FindingSeverity[] = ['regression', 'high', 'medium', 'low', 'info']

export function OrchestratorView() {
  const { state, busy, start, cancel, clear } = useOrchestration()
  const [goal, setGoal] = useState('')
  const [deep, setDeep] = useState(false)
  const [fix, setFix] = useState(false)
  const [commit, setCommit] = useState(false)
  const [sevFilter, setSevFilter] = useState<FindingSeverity | 'all'>('all')

  const { run, slices, findings, edges, locks, log } = state
  const active = run ? isActivePhase(run.phase) : false

  const submit = (): void => {
    // Guard against a second Run (rapid click) while a run is starting but the
    // phase hasn't flipped to active yet — otherwise start() fires twice.
    if (busy) return
    const g = goal.trim() || run?.goal || 'General health audit'
    // commit ⇒ fix ⇒ deep; send the whole chain so the engine primes context.
    void start(g, { deep: deep || fix || commit, fix: fix || commit, commit })
  }

  const filteredFindings = useMemo(
    () => (sevFilter === 'all' ? findings : findings.filter((f) => f.severity === sevFilter)),
    [findings, sevFilter]
  )
  const sevCounts = useMemo(() => countBy(findings, (f) => f.severity), [findings])

  return (
    <div className="cdx-orch">
      <header className="cdx-orch__bar">
        <div className="cdx-orch__title">
          <span className="cdx-orch__logo">
            <Boxes size={16} />
          </span>
          <div>
            <h1>Swarm Orchestrator</h1>
            <p>Wave-based multi-agent analysis for large codebases</p>
          </div>
        </div>
        <div className="cdx-orch__composer">
          <input
            className="cdx-orch__goal"
            placeholder="Goal — e.g. “upgrade to SQLAlchemy 2.0, fix deprecations”"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy) submit()
            }}
            aria-label="Orchestration goal"
          />
          <button
            className={`cdx-orch__deep ${deep && !fix ? 'on' : ''} ${fix ? 'implied' : ''}`}
            onClick={() => setDeep((v) => !v)}
            aria-pressed={deep || fix || commit}
            title="Run LLM mapping + analysis waves via isolated subagents"
          >
            <Zap size={13} /> Deep
          </button>
          <button
            className={`cdx-orch__deep cdx-orch__fix ${fix || commit ? 'on' : ''} ${commit ? 'implied' : ''}`}
            onClick={() => setFix((v) => !v)}
            aria-pressed={fix || commit}
            title="Run fixing + verifying waves — subagents EDIT code under file locks, then run tests"
          >
            <Wrench size={13} /> Fix
          </button>
          <button
            className={`cdx-orch__deep cdx-orch__commit ${commit ? 'on' : ''}`}
            onClick={() => setCommit((v) => !v)}
            aria-pressed={commit}
            title="Commit each fix atomically with the finding id (git only)"
          >
            <GitCommitHorizontal size={13} /> Commit
          </button>
          {active ? (
            <button className="cdx-orch__btn danger" onClick={cancel}>
              <Square size={13} /> Stop
            </button>
          ) : (
            <motion.button
              className="cdx-orch__btn primary"
              whileHover={{ scale: 1.02 }}
              whileTap={{ scale: 0.97 }}
              transition={SPRING_SNAPPY}
              onClick={submit}
              disabled={busy}
            >
              <Play size={13} /> Run
            </motion.button>
          )}
          {run && !active && (
            <button className="cdx-orch__btn" onClick={clear} title="Clear the run + knowledge base">
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </header>

      <PhaseStepper phase={run?.phase ?? 'idle'} active={active} />

      {!run ? (
        <EmptyState onExample={(g) => setGoal(g)} />
      ) : (
        <>
          <StatsRow
            files={run.totalFiles}
            loc={run.totalLoc}
            slices={slices.length}
            edges={edges.length}
            findings={findings.length}
          />

          <div className="cdx-orch__body">
            <div className="cdx-orch__col">
              <section className="cdx-panel cdx-orch__slices">
                <div className="cdx-orch__panel-head">
                  <Layers size={14} /> Slices
                  <span className="cdx-orch__panel-count">{slices.length}</span>
                </div>
                <motion.div className="cdx-orch__slice-grid" variants={listStagger} initial="hidden" animate="visible">
                  <AnimatePresence>
                    {slices.map((s) => (
                      <SliceCard key={s.id} slice={s} maxLoc={maxLoc(slices)} />
                    ))}
                  </AnimatePresence>
                </motion.div>
              </section>

              <section className="cdx-panel cdx-orch__findings">
                <div className="cdx-orch__panel-head">
                  <FileWarning size={14} /> Findings
                  <span className="cdx-orch__panel-count">{findings.length}</span>
                  <div className="cdx-orch__sev-filters">
                    <button
                      className={`cdx-orch__sev-chip ${sevFilter === 'all' ? 'on' : ''}`}
                      onClick={() => setSevFilter('all')}
                    >
                      all
                    </button>
                    {SEVERITY_ORDER.filter((s) => sevCounts[s]).map((s) => (
                      <button
                        key={s}
                        className={`cdx-orch__sev-chip sev-${s} ${sevFilter === s ? 'on' : ''}`}
                        onClick={() => setSevFilter(s)}
                      >
                        {s} {sevCounts[s]}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="cdx-orch__finding-list">
                  {filteredFindings.length === 0 ? (
                    <p className="cdx-orch__muted">No findings yet.</p>
                  ) : (
                    <motion.ul variants={listStagger} initial="hidden" animate="visible">
                      <AnimatePresence>
                        {filteredFindings.slice(0, 300).map((f) => (
                          <FindingRow key={f.id} finding={f} />
                        ))}
                      </AnimatePresence>
                    </motion.ul>
                  )}
                </div>
              </section>
            </div>

            <div className="cdx-orch__col cdx-orch__col--side">
              <LockStrip locks={locks} />

              <section className="cdx-panel cdx-orch__graph-panel">
                <div className="cdx-orch__panel-head">
                  <GitBranch size={14} /> Dependency graph
                  <span className="cdx-orch__panel-count">{edges.length} edges</span>
                </div>
                <DependencyGraph slices={slices} edges={edges} />
              </section>

              {run.report && run.phase === 'done' ? (
                <ReportPanel report={run.report} />
              ) : (
                <LogPanel log={log} />
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// ── phase stepper ────────────────────────────────────────────────────────────
function PhaseStepper({ phase, active }: { phase: OrchPhase; active: boolean }) {
  const idx = ORCH_PHASE_ORDER.indexOf(phase === 'done' ? 'report' : phase)
  const terminal = phase === 'done' || phase === 'error' || phase === 'cancelled'
  return (
    <div className="cdx-orch__stepper" role="list">
      {ORCH_PHASE_ORDER.map((p, i) => {
        const done = terminal ? phase === 'done' : i < idx
        const current = !terminal && i === idx && active
        return (
          <div key={p} className={`cdx-orch__step ${done ? 'done' : ''} ${current ? 'current' : ''}`} role="listitem">
            <span className="cdx-orch__step-dot">
              {done ? <CheckCircle2 size={13} /> : current ? <motion.span className="cdx-orch__pulse" layoutId="orch-pulse" /> : i + 1}
            </span>
            <span className="cdx-orch__step-label">{ORCH_PHASE_LABEL[p]}</span>
            {i < ORCH_PHASE_ORDER.length - 1 && <span className="cdx-orch__step-line" />}
          </div>
        )
      })}
    </div>
  )
}

// ── stats ────────────────────────────────────────────────────────────────────
function StatsRow(props: { files: number; loc: number; slices: number; edges: number; findings: number }) {
  const items = [
    { icon: FileCode2, label: 'Files', value: props.files.toLocaleString() },
    { icon: ScrollText, label: 'Lines', value: compact(props.loc) },
    { icon: Layers, label: 'Slices', value: String(props.slices) },
    { icon: GitBranch, label: 'Edges', value: String(props.edges) },
    { icon: FileWarning, label: 'Findings', value: String(props.findings) }
  ]
  return (
    <motion.div className="cdx-orch__stats" variants={listStagger} initial="hidden" animate="visible">
      {items.map((it) => {
        const Icon = it.icon
        return (
          <motion.div key={it.label} className="cdx-orch__stat" variants={listItem}>
            <Icon size={14} className="cdx-orch__stat-icon" />
            <span className="cdx-orch__stat-value">{it.value}</span>
            <span className="cdx-orch__stat-label">{it.label}</span>
          </motion.div>
        )
      })}
    </motion.div>
  )
}

// ── slice card ───────────────────────────────────────────────────────────────
function SliceCard({ slice, maxLoc }: { slice: OrchSlice; maxLoc: number }) {
  const pct = maxLoc > 0 ? Math.round((slice.loc / maxLoc) * 100) : 0
  return (
    <motion.div
      className={`cdx-orch__slice status-${slice.status}`}
      variants={listItem}
      layout
      title={slice.summary || slice.path}
    >
      <div className="cdx-orch__slice-top">
        <span className="cdx-orch__slice-name">{slice.name}</span>
        <SliceStatusPill status={slice.status} />
      </div>
      <span className="cdx-orch__slice-path">{slice.path}</span>
      <div className="cdx-orch__slice-bar">
        <motion.span
          className="cdx-orch__slice-fill"
          initial={{ width: 0 }}
          animate={{ width: `${pct}%` }}
          transition={{ ...SPRING_SNAPPY, delay: 0.05 }}
        />
      </div>
      <div className="cdx-orch__slice-meta">
        <span>{slice.fileCount} files</span>
        <span>{compact(slice.loc)} LOC</span>
        {slice.fanIn > 0 && <span className="cdx-orch__fanin">↘ {slice.fanIn} in</span>}
      </div>
      {slice.summary && <p className="cdx-orch__slice-summary">{slice.summary}</p>}
    </motion.div>
  )
}

function SliceStatusPill({ status }: { status: SliceStatus }) {
  const working = status === 'mapping' || status === 'analyzing' || status === 'fixing' || status === 'verifying'
  return (
    <span className={`cdx-orch__pill status-${status}`}>
      {working && <span className="cdx-orch__spinner" />}
      {status}
    </span>
  )
}

// ── finding row ──────────────────────────────────────────────────────────────
function FindingRow({ finding }: { finding: OrchFinding }) {
  const working = finding.status === 'fixing'
  return (
    <motion.li className="cdx-orch__finding" variants={listItem} layout>
      <span className={`cdx-orch__sev-dot sev-${finding.severity}`} />
      <div className="cdx-orch__finding-body">
        <span className="cdx-orch__finding-title">{finding.title}</span>
        <div className="cdx-orch__finding-meta">
          <span className="cdx-orch__finding-cat">{finding.category}</span>
          {finding.file && (
            <span className="cdx-orch__finding-file">
              {finding.file}
              {finding.line ? `:${finding.line}` : ''}
            </span>
          )}
        </div>
      </div>
      {finding.status !== 'open' && (
        <span className={`cdx-orch__fstatus status-${finding.status}`}>
          {working && <span className="cdx-orch__spinner" />}
          {finding.status}
        </span>
      )}
    </motion.li>
  )
}

// ── live lock strip ──────────────────────────────────────────────────────────
function LockStrip({ locks }: { locks: OrchState['locks'] }) {
  return (
    <AnimatePresence>
      {locks.length > 0 && (
        <motion.section
          className="cdx-panel cdx-orch__locks"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          transition={TRANSITION_NORMAL}
        >
          <div className="cdx-orch__locks-head">
            <Lock size={13} /> {locks.length} file{locks.length > 1 ? 's' : ''} write-locked
          </div>
          <div className="cdx-orch__locks-list">
            <AnimatePresence>
              {locks.map((l) => (
                <motion.span
                  key={l.file}
                  className="cdx-orch__lock-chip"
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.9 }}
                  transition={SPRING_SNAPPY}
                >
                  <Lock size={10} /> {baseName(l.file)}
                </motion.span>
              ))}
            </AnimatePresence>
          </div>
        </motion.section>
      )}
    </AnimatePresence>
  )
}

// ── dependency graph (radial, animated) ──────────────────────────────────────
function DependencyGraph({ slices, edges }: { slices: OrchSlice[]; edges: OrchEdge[] }) {
  const size = 320
  const cx = size / 2
  const cy = size / 2
  const radius = size / 2 - 42
  const wrap = useRef<HTMLDivElement | null>(null)

  const nodes = useMemo(() => [...slices].sort((a, b) => b.fanIn - a.fanIn).slice(0, 14), [slices])
  const pos = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>()
    nodes.forEach((n, i) => {
      const a = (i / Math.max(1, nodes.length)) * Math.PI * 2 - Math.PI / 2
      map.set(n.id, { x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius })
    })
    return map
  }, [nodes, cx, cy, radius])
  const visibleEdges = useMemo(
    () => edges.filter((e) => pos.has(e.src) && pos.has(e.dst)).slice(0, 120),
    [edges, pos]
  )
  const maxFan = Math.max(1, ...nodes.map((n) => n.fanIn))

  if (nodes.length === 0) {
    return <div className="cdx-orch__graph-empty">Dependency edges appear after the bootstrap scan.</div>
  }

  return (
    <div className="cdx-orch__graph" ref={wrap}>
      <svg viewBox={`0 0 ${size} ${size}`} width="100%" height="100%" role="presentation">
        <g>
          {visibleEdges.map((e, i) => {
            const a = pos.get(e.src)!
            const b = pos.get(e.dst)!
            const mx = (a.x + b.x) / 2 + (cy - (a.y + b.y) / 2) * 0.12
            const my = (a.y + b.y) / 2 + ((a.x + b.x) / 2 - cx) * 0.12
            return (
              <motion.path
                key={`${e.src}-${e.dst}-${i}`}
                className="cdx-orch__edge"
                d={`M${a.x},${a.y} Q${mx},${my} ${b.x},${b.y}`}
                initial={{ pathLength: 0, opacity: 0 }}
                animate={{ pathLength: 1, opacity: 0.5 }}
                transition={{ duration: 0.6, delay: Math.min(i * 0.012, 0.5) }}
                strokeWidth={Math.min(2.5, 0.6 + e.weight * 0.2)}
              />
            )
          })}
        </g>
        <g>
          {nodes.map((n) => {
            const p = pos.get(n.id)!
            const r = 6 + (n.fanIn / maxFan) * 10
            return (
              <motion.g
                key={n.id}
                initial={{ scale: 0, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={SPRING_SNAPPY}
                transform={`translate(${p.x},${p.y})`}
              >
                <circle className={`cdx-orch__gnode status-${n.status}`} r={r} />
                <text className="cdx-orch__gnode-label" y={-r - 5} textAnchor="middle">
                  {n.name.length > 12 ? `${n.name.slice(0, 11)}…` : n.name}
                </text>
              </motion.g>
            )
          })}
        </g>
      </svg>
    </div>
  )
}

// ── log + report ─────────────────────────────────────────────────────────────
function LogPanel({ log }: { log: { at: number; level: string; message: string; phase: OrchPhase }[] }) {
  return (
    <section className="cdx-panel cdx-orch__log">
      <div className="cdx-orch__panel-head">
        <Activity size={14} /> Activity
      </div>
      <div className="cdx-orch__log-list">
        <AnimatePresence initial={false}>
          {log.slice(-60).map((l, i) => (
            <motion.div
              key={`${l.at}-${i}`}
              className={`cdx-orch__log-line level-${l.level}`}
              initial={{ opacity: 0, x: -6 }}
              animate={{ opacity: 1, x: 0 }}
              transition={TRANSITION_NORMAL}
            >
              <span className="cdx-orch__log-phase">{l.phase}</span>
              <span className="cdx-orch__log-msg">{l.message}</span>
            </motion.div>
          ))}
        </AnimatePresence>
        {log.length === 0 && <p className="cdx-orch__muted">Waiting for the first wave…</p>}
      </div>
    </section>
  )
}

function ReportPanel({ report }: { report: string }) {
  return (
    <motion.section className="cdx-panel cdx-orch__report" variants={fadeUp} initial="hidden" animate="visible">
      <div className="cdx-orch__panel-head">
        <Sparkles size={14} /> Report
      </div>
      <pre className="cdx-orch__report-body">{report}</pre>
    </motion.section>
  )
}

// ── empty state ──────────────────────────────────────────────────────────────
function EmptyState({ onExample }: { onExample: (g: string) => void }) {
  const examples = [
    'Find security issues and unsafe input handling',
    'Upgrade dependencies and fix deprecations',
    'Map the architecture and flag high-complexity modules'
  ]
  return (
    <motion.div className="cdx-orch__empty" variants={scaleIn} initial="hidden" animate="visible">
      <div className="cdx-orch__empty-icon">
        <Gauge size={30} />
      </div>
      <h2>Analyze a large codebase without losing context</h2>
      <p>
        The orchestrator scans your open project, partitions it into slices with a dependency
        graph, and runs analysis in waves — each isolated subagent sees only its slice plus the
        contracts it touches. Open a project in the Code workspace, then set a goal and run.
      </p>
      <div className="cdx-orch__examples">
        {examples.map((ex) => (
          <button key={ex} className="cdx-orch__example" onClick={() => onExample(ex)}>
            {ex}
          </button>
        ))}
      </div>
    </motion.div>
  )
}

// ── helpers ──────────────────────────────────────────────────────────────────
function isActivePhase(phase: OrchPhase): boolean {
  return phase !== 'done' && phase !== 'error' && phase !== 'cancelled' && phase !== 'idle'
}

function maxLoc(slices: OrchSlice[]): number {
  return slices.reduce((m, s) => Math.max(m, s.loc), 0)
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function countBy<T>(list: T[], keyOf: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const item of list) {
    const k = keyOf(item)
    out[k] = (out[k] ?? 0) + 1
  }
  return out
}
