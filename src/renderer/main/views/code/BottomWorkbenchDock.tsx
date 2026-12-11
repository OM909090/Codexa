import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Copy,
  Check,
  Info,
  Maximize2,
  Minimize2,
  X
} from 'lucide-react'
import { TerminalTabs } from '../../components/TerminalTabs'
import { pushToast } from '../../components/Toast'
import { basename } from '../../lib/format'
import './BottomWorkbenchDock.css'

export type BottomDockTab = 'problems' | 'output' | 'terminal'

export interface DiagnosticProblem {
  path: string
  line: number
  col: number
  severity: 'error' | 'warning' | 'info'
  message: string
  source?: string
}

export interface BottomWorkbenchDockProps {
  cwd?: string
  activeTab: BottomDockTab
  onTabChange: (tab: BottomDockTab) => void
  problems: DiagnosticProblem[]
  outputLines?: string[]
  maximized: boolean
  onToggleMaximize: () => void
  onClose: () => void
  onOpenProblem?: (path: string, line: number, col: number) => void
}

type ProblemFilter = 'all' | 'error' | 'warning'

function relativePath(absPath: string, cwd?: string): string {
  if (!cwd) return absPath
  const normRoot = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  const normPath = absPath.replace(/\\/g, '/')
  if (normPath.startsWith(`${normRoot}/`)) return normPath.slice(normRoot.length + 1)
  return normPath
}

export function BottomWorkbenchDock({
  cwd,
  activeTab,
  onTabChange,
  problems,
  outputLines = [],
  maximized,
  onToggleMaximize,
  onClose,
  onOpenProblem
}: BottomWorkbenchDockProps) {
  const [problemFilter, setProblemFilter] = useState<ProblemFilter>('all')
  const [copiedOutput, setCopiedOutput] = useState(false)
  const outputEndRef = useRef<HTMLDivElement>(null)

  const counts = useMemo(() => {
    let errors = 0
    let warnings = 0
    let infos = 0
    for (const p of problems) {
      if (p.severity === 'error') errors += 1
      else if (p.severity === 'warning') warnings += 1
      else infos += 1
    }
    return { errors, warnings, infos, total: problems.length }
  }, [problems])

  const filteredProblems = useMemo(() => {
    if (problemFilter === 'all') return problems
    return problems.filter((p) => p.severity === problemFilter)
  }, [problems, problemFilter])

  useEffect(() => {
    if (activeTab === 'output' && outputLines.length > 0) {
      outputEndRef.current?.scrollIntoView({ block: 'end' })
    }
  }, [activeTab, outputLines.length])

  const copyOutput = (): void => {
    if (outputLines.length === 0) return
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      pushToast('Clipboard is unavailable in this context', 'error')
      return
    }
    void navigator.clipboard
      .writeText(outputLines.join('\n'))
      .then(() => {
        setCopiedOutput(true)
        window.setTimeout(() => setCopiedOutput(false), 1500)
      })
      .catch(() => {
        pushToast('Failed to copy output to clipboard', 'error')
      })
  }

  return (
    <section
      className={`cdx-bdock ${maximized ? 'cdx-bdock--maximized' : ''}`}
      aria-label="Workbench bottom dock"
    >
      <header className="cdx-bdock__header">
        <div className="cdx-bdock__tabs" role="tablist" aria-label="Bottom panel views">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'problems'}
            className={`cdx-bdock__tab ${activeTab === 'problems' ? 'active' : ''}`}
            onClick={() => onTabChange('problems')}
          >
            <span>PROBLEMS</span>
            {counts.total > 0 && (
              <span
                className={`cdx-bdock__badge ${
                  counts.errors > 0
                    ? 'cdx-bdock__badge--error'
                    : counts.warnings > 0
                      ? 'cdx-bdock__badge--warning'
                      : 'cdx-bdock__badge--info'
                }`}
                title={`${counts.errors} error${counts.errors === 1 ? '' : 's'}, ${counts.warnings} warning${counts.warnings === 1 ? '' : 's'}`}
              >
                {counts.total}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'output'}
            className={`cdx-bdock__tab ${activeTab === 'output' ? 'active' : ''}`}
            onClick={() => onTabChange('output')}
          >
            <span>OUTPUT</span>
            {outputLines.length > 0 && (
              <span className="cdx-bdock__badge cdx-bdock__badge--muted">{outputLines.length}</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'terminal'}
            className={`cdx-bdock__tab ${activeTab === 'terminal' ? 'active' : ''}`}
            onClick={() => onTabChange('terminal')}
          >
            <span>TERMINAL</span>
          </button>
        </div>

        <div className="cdx-bdock__actions">
          {activeTab === 'problems' && counts.total > 0 && (
            <div className="cdx-bdock__filter-pills" role="group" aria-label="Filter problems">
              <button
                type="button"
                className={`cdx-bdock__pill ${problemFilter === 'all' ? 'active' : ''}`}
                onClick={() => setProblemFilter('all')}
              >
                All ({counts.total})
              </button>
              {counts.errors > 0 && (
                <button
                  type="button"
                  className={`cdx-bdock__pill cdx-bdock__pill--error ${problemFilter === 'error' ? 'active' : ''}`}
                  onClick={() => setProblemFilter('error')}
                >
                  <AlertCircle size={11} /> {counts.errors}
                </button>
              )}
              {counts.warnings > 0 && (
                <button
                  type="button"
                  className={`cdx-bdock__pill cdx-bdock__pill--warning ${problemFilter === 'warning' ? 'active' : ''}`}
                  onClick={() => setProblemFilter('warning')}
                >
                  <AlertTriangle size={11} /> {counts.warnings}
                </button>
              )}
            </div>
          )}

          {activeTab === 'output' && outputLines.length > 0 && (
            <button
              type="button"
              className="cdx-bdock__icon-btn"
              onClick={copyOutput}
              title={copiedOutput ? 'Copied output' : 'Copy output'}
              aria-label="Copy output"
            >
              {copiedOutput ? <Check size={13} /> : <Copy size={13} />}
            </button>
          )}

          <button
            type="button"
            className="cdx-bdock__icon-btn"
            onClick={onToggleMaximize}
            title={maximized ? 'Restore panel size' : 'Maximize panel'}
            aria-label={maximized ? 'Restore panel size' : 'Maximize panel'}
          >
            {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button
            type="button"
            className="cdx-bdock__icon-btn"
            onClick={onClose}
            title="Close panel"
            aria-label="Close panel"
          >
            <X size={14} />
          </button>
        </div>
      </header>

      <div className="cdx-bdock__body">
        {activeTab === 'problems' && (
          <div className="cdx-bdock__pane cdx-bdock__pane--problems" role="tabpanel" aria-label="Problems">
            {filteredProblems.length === 0 ? (
              <div className="cdx-bdock__empty">
                <p>No problems have been detected in the workspace.</p>
              </div>
            ) : (
              <ul className="cdx-bdock__problem-list">
                {filteredProblems.map((p, idx) => {
                  const rel = relativePath(p.path, cwd)
                  const clickable = typeof onOpenProblem === 'function'
                  return (
                    <li key={`${p.path}:${p.line}:${p.col}:${idx}`} className="cdx-bdock__problem-item">
                      <button
                        type="button"
                        className={`cdx-bdock__problem-row ${clickable ? '' : 'cdx-bdock__problem-row--static'}`}
                        onClick={() => onOpenProblem?.(p.path, p.line, p.col)}
                        disabled={!clickable}
                        title={`${rel}:${p.line}:${p.col} — ${p.message}`}
                      >
                        <span className={`cdx-bdock__sev cdx-bdock__sev--${p.severity}`} aria-label={p.severity}>
                          {p.severity === 'error' ? (
                            <AlertCircle size={13} />
                          ) : p.severity === 'warning' ? (
                            <AlertTriangle size={13} />
                          ) : (
                            <Info size={13} />
                          )}
                        </span>
                        <span className="cdx-bdock__problem-msg">{p.message}</span>
                        {p.source && <span className="cdx-bdock__problem-src">{p.source}</span>}
                        <span className="cdx-bdock__problem-loc">
                          <span className="cdx-bdock__problem-file">{basename(p.path)}</span>
                          <span className="cdx-bdock__problem-pos">
                            [{p.line}, {p.col}]
                          </span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}

        {activeTab === 'output' && (
          <div className="cdx-bdock__pane cdx-bdock__pane--output" role="tabpanel" aria-label="Output">
            {outputLines.length === 0 ? (
              <div className="cdx-bdock__empty">
                <p>No output yet.</p>
              </div>
            ) : (
              <div className="cdx-bdock__output-log">
                {outputLines.map((line, i) => (
                  <div key={`out-${i + 1}-${line.slice(0, 32)}`} className="cdx-bdock__output-line">
                    <span className="cdx-bdock__output-num">{i + 1}</span>
                    <span className="cdx-bdock__output-text">{line}</span>
                  </div>
                ))}
                <div ref={outputEndRef} />
              </div>
            )}
          </div>
        )}

        {/* TerminalTabs MUST stay mounted so backend PTYs are never killed when switching tabs. */}
        <div
          className="cdx-bdock__pane cdx-bdock__pane--terminal"
          role="tabpanel"
          aria-label="Terminal"
          aria-hidden={activeTab !== 'terminal'}
          style={{ display: activeTab === 'terminal' ? 'flex' : 'none' }}
        >
          <TerminalTabs cwd={cwd} />
        </div>
      </div>
    </section>
  )
}
