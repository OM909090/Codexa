import { useState, useEffect, useCallback, useRef } from 'react'
import { Rocket, Play } from '../../../icons'
import type { PipelineEvent } from '@shared/types'

interface PipelineRun {
  runId: string
  pipelineId: string
  title: string
  stages: Array<{
    stageId: string
    name: string
    status: 'pending' | 'running' | 'done' | 'failed'
    message?: string
  }>
  overall: 'idle' | 'running' | 'done' | 'failed'
  brief?: string
}

/**
 * Pipeline panel — pick a pipeline, enter a brief, watch the stages run.
 * Subscribes to the `pipeline` AgentEvent and updates the live timeline.
 */
export function PipelinePanel() {
  const [pipelines, setPipelines] = useState<Array<{ id: string; name: string; description: string; stages: Array<{ id: string; name: string }> }>>([])
  const [selected, setSelected] = useState<string>('')
  const [brief, setBrief] = useState('')
  const [runs, setRuns] = useState<Map<string, PipelineRun>>(new Map())
  const pipelinesRef = useRef(pipelines)
  pipelinesRef.current = pipelines

  useEffect(() => {
    void window.codexa.listPipelines().then((p) => {
      setPipelines(p)
      if (p.length > 0) {
        const first = p[0]
        if (first) setSelected(first.id)
      }
    })
  }, [])

  useEffect(() => {
    return window.codexa.onAgentEvent((ev) => {
      if (ev.type !== 'pipeline') return
      const p = ev as PipelineEvent
      setRuns((prev) => {
        const next = new Map(prev)
        const prevRun = next.get(p.runId)
        const run: PipelineRun = prevRun ? { ...prevRun, stages: [...prevRun.stages] } : {
          runId: p.runId,
          pipelineId: p.pipelineId,
          title: p.title,
          stages: [],
          overall: 'idle',
          brief: p.message && p.status === 'started' ? p.message : existingOrBrief(prevRun)
        }
        const pipeline = pipelinesRef.current.find((pl) => pl.id === p.pipelineId)
        if (pipeline && run.stages.length === 0) {
          run.stages = pipeline.stages.map((s) => ({ stageId: s.id, name: s.name, status: 'pending' as const }))
        }
        if (p.status === 'started') {
          run.overall = 'running'
          if (p.message) run.brief = p.message
        } else if (p.status === 'stage_started' && p.stageId) {
          run.stages = run.stages.map((s) => s.stageId === p.stageId ? { ...s, status: 'running', message: undefined } : s)
        } else if (p.status === 'stage_done' && p.stageId) {
          run.stages = run.stages.map((s) => s.stageId === p.stageId ? { ...s, status: 'done', message: p.message } : s)
        } else if (p.status === 'stage_failed' && p.stageId) {
          run.stages = run.stages.map((s) => s.stageId === p.stageId ? { ...s, status: 'failed', message: p.message } : s)
        } else if (p.status === 'done') {
          run.overall = 'done'
        } else if (p.status === 'failed') {
          run.overall = 'failed'
        }
        next.set(p.runId, run)
        return next
      })
    })
  }, [])

  const start = useCallback(async () => {
    if (!selected || !brief.trim()) return
    await window.codexa.startPipeline(selected, brief.trim())
  }, [selected, brief])

  const runList = [...runs.values()].sort((a, b) => b.runId.localeCompare(a.runId))

  return (
    <div className="pipeline-panel">
      <div className="pipeline-launcher">
        <div className="pipeline-picker">
          <label htmlFor="pipeline-select">Pipeline</label>
          <select id="pipeline-select" value={selected} onChange={(e) => setSelected(e.target.value)}>
            {pipelines.map((p) => (
              <option key={p.id} value={p.id}>{p.name} ({p.stages.length} stages)</option>
            ))}
          </select>
        </div>
        <p className="pipeline-desc">{pipelines.find((p) => p.id === selected)?.description}</p>
        <label htmlFor="pipeline-brief" className="sr-only">Product brief</label>
        <textarea
          id="pipeline-brief"
          className="pipeline-brief"
          placeholder="One-line product brief: e.g. 'A SaaS for tracking daily water intake, with reminders and weekly trends.'"
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          rows={3}
        />
        <button className="pipeline-start" onClick={start} disabled={!brief.trim() || !selected} aria-label="Start pipeline build">
          <Rocket width={14} height={14} /> Build the whole thing
        </button>
      </div>

      <div className="pipeline-runs">
        {runList.length === 0 ? (
          <div className="pipeline-empty">No pipeline runs yet.</div>
        ) : (
          runList.map((run) => (
            <PipelineRunCard key={run.runId} run={run} />
          ))
        )}
      </div>
    </div>
  )
}

function PipelineRunCard({ run }: { run: PipelineRun }) {
  return (
    <div className={`pipeline-run overall-${run.overall}`} role="article" aria-label={`Pipeline run: ${run.title}`}>
      <div className="pipeline-run-head">
        <span className={`pipeline-dot ${run.overall}`} aria-hidden="true" />
        <span className="pipeline-run-title">{run.title}</span>
        <span className={`pipeline-run-status ${run.overall}`} aria-label={`Status: ${run.overall}`}>
          {run.overall}
        </span>
      </div>
      {run.brief && <div className="pipeline-run-brief">{run.brief.slice(0, 240)}</div>}
      <ol className="pipeline-stages" aria-label="Pipeline stages">
        {run.stages.map((s) => (
          <li key={s.stageId} className={`pipeline-stage stage-${s.status}`} aria-label={`${s.name}: ${s.status}`}>
            <span className="pipeline-stage-mark" aria-hidden="true">
              {s.status === 'done' ? (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              ) :
                s.status === 'running' ? <span className="spin" /> :
                  s.status === 'failed' ? (
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  ) : (
                    <Play width={9} height={9} />
                  )}
            </span>
            <span className="pipeline-stage-name">{s.name}</span>
            {s.message && <span className="pipeline-stage-message">{s.message}</span>}
          </li>
        ))}
      </ol>
    </div>
  )
}

function existingOrBrief(p: PipelineRun | undefined): string | undefined {
  return p?.brief
}
