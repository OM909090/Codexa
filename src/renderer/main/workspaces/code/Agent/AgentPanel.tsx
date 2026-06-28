import { useState, useCallback, useMemo, memo } from 'react'
import { Sparkle, Check, Plus, Mic2 } from '../../../icons'
import { useLiveTasks, useSessionHistory, type LiveTask } from '../../../useLiveTasks'
import { useEditorStore } from '../stores/editorStore'
import { useProjectStore } from '../stores/projectStore'
import { AgentMarkdown } from '../../../AgentMarkdownView'
import { basename, relative } from '../../../../../shared/path-utils'

const QUICK_ACTIONS = [
  { label: 'Fix Bug', prompt: (file: string) => `Find and fix the bug in ${file}. Reproduce the bug first (read the test or write one), then apply a minimal patch, then verify with get_diagnostics + run_tests.` },
  { label: 'Write Tests', prompt: (file: string) => `Write comprehensive unit tests for ${file}. Cover edge cases, not just the happy path. Run the suite and report pass/fail counts.` },
  { label: 'Explain', prompt: (file: string) => `Explain what ${file} does in plain English, with citations to specific lines. Don't paraphrase from memory — read the file.` },
  { label: 'Refactor', prompt: (file: string) => `Refactor ${file} for clarity and performance. Propose a plan first via propose_plan. Match the existing style. Run get_diagnostics + tests after.` },
  { label: 'Add Docs', prompt: (file: string) => `Add JSDoc/TSDoc comments to all exported functions in ${file}. Keep them terse but accurate.` },
  { label: 'Find TODOs', prompt: () => `List all TODO, FIXME, and HACK comments in the project with file:line citations. Group by file.` }
]

function UserAvatar() {
  return (
    <div style={{
      width: 20,
      height: 20,
      borderRadius: '50%',
      background: 'rgba(137, 180, 250, 0.15)',
      color: '#89b4fa',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      fontSize: 10,
      fontWeight: 700,
      flexShrink: 0,
    }}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>
    </div>
  )
}

function AgentAvatar() {
  return (
    <div style={{
      width: 20,
      height: 20,
      borderRadius: '50%',
      background: 'rgba(95, 191, 199, 0.15)',
      color: '#5fbfc7',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      fontSize: 10,
      fontWeight: 700,
      flexShrink: 0,
    }}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" />
      </svg>
    </div>
  )
}

/**
 * Agent panel — the right-side chat surface in the Code workspace. Renders
 * a live timeline (text + tool calls + diffs + images), quick-action chips,
 * and a composer with file-context awareness.
 */
export function AgentPanel() {
  const [draft, setDraft] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const [voiceOn, setVoiceOn] = useState(false)
  const { tasks, send, cancel } = useLiveTasks('code')
  const history = useSessionHistory('code')
  const activeFile = useEditorStore((s) => s.openFiles.find((f) => f.path === s.activeFilePath))
  const projectRoot = useProjectStore((s) => s.root)
  const fileName = activeFile
    ? (projectRoot ? relative(projectRoot, activeFile.path) : basename(activeFile.path))
    : 'file'

  const submit = useCallback((text?: string) => {
    const msg = text ?? draft
    if (!msg.trim()) return
    send(msg)
    setDraft('')
  }, [draft, send])

  const onKey = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  }, [submit])

  const injectContext = useCallback(() => {
    if (!activeFile) return
    setDraft((d) => `${d ? d + '\n\n' : ''}Regarding ${fileName}:\n`)
  }, [activeFile, fileName])

  const toggleVoice = useCallback(async () => {
    if (voiceOn) {
      await window.codexa.voiceControl('stop')
      setVoiceOn(false)
    } else {
      await window.codexa.voiceControl('start')
      setVoiceOn(true)
    }
  }, [voiceOn])

  const copyText = useCallback((text: string) => {
    navigator.clipboard.writeText(text).catch(() => undefined)
  }, [])

  const showEmpty = tasks.length === 0 && history.length === 0

  return (
    <div className="agent-panel agent-panel-v2">
      <div className="agent-timeline">
        {showEmpty ? (
          <EmptyState fileName={fileName} hasFile={!!activeFile} onSubmit={submit} />
        ) : (
          <>
            {history.length > 0 && (
              <div className="agent-history">
                <button className="agent-history-toggle" onClick={() => setShowHistory((v) => !v)}>
                  {showHistory ? '▼' : '▶'} Previous conversation ({history.length})
                </button>
                {showHistory && (
                  <div className="agent-history-list" role="list" aria-label="Previous conversation">
                    {history.map((m, i) => (
                      <div key={i} className={`agent-history-msg ${m.role}`} role="listitem">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                          {m.role === 'user' ? <UserAvatar /> : <AgentAvatar />}
                          <span className="agent-history-role">{m.role === 'user' ? 'You' : 'Codexa'}</span>
                        </div>
                        <span className="agent-history-text">{m.content}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {tasks.map((task) => (
              <TaskCard key={task.id} task={task} onCancel={cancel} onRerun={submit} onCopy={copyText} />
            ))}
          </>
        )}
      </div>

      {/* Quick-strip when there are tasks */}
      {!showEmpty && (
        <div className="agent-quick-strip" role="toolbar" aria-label="Quick actions">
          {QUICK_ACTIONS.slice(0, 4).map((qa) => (
            <button key={qa.label} className="qa-chip" onClick={() => submit(qa.prompt(fileName))} aria-label={qa.label}>
              {qa.label}
            </button>
          ))}
        </div>
      )}

      <div className="agent-input-area">
        {activeFile && (
          <div className="agent-context">
            <span className="agent-ctx-file" title={activeFile.path}>{basename(activeFile.path)}</span>
            {activeFile.isDirty && <span className="agent-ctx-dirty">unsaved</span>}
            <button className="agent-ctx-btn" onClick={injectContext} title="Add file to context">
              <Plus width={11} height={11} /> file
            </button>
          </div>
        )}
        <div className="agent-input-wrap">
          <textarea
            className="agent-input"
            placeholder="Ask about code, request changes, run tests…"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            rows={3}
          />
          <div className="agent-input-actions">
            <button
              className={`agent-voice ${voiceOn ? 'on' : ''}`}
              onClick={toggleVoice}
              title="Dictate via voice"
              type="button"
              aria-pressed={voiceOn}
              aria-label={voiceOn ? 'Stop voice input' : 'Start voice input'}
            >
              <Mic2 width={14} height={14} />
            </button>
            <button className="agent-send" onClick={() => submit()} disabled={!draft.trim()} title="Send (Enter)" type="button" aria-label="Send message">
              <Sparkle width={16} height={16} />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

const EmptyState = memo(function EmptyState({ fileName, hasFile, onSubmit }: { fileName: string; hasFile: boolean; onSubmit: (t: string) => void }) {
  const examples = useMemo(() => [
    {
      title: 'Build a SaaS',
      body: 'Use the Pipelines panel → web-saas-v1 with a one-line brief. The agent walks scaffold → db → auth → api → ui → tests → deploy.'
    },
    {
      title: 'Test before commit',
      body: 'Read tests/ , run the suite, summarize pass/fail with file:line for any failures.'
    },
    {
      title: 'Debug a failing build',
      body: 'Run npm run build, capture the errors, propose a minimal patch via propose_plan, then apply it.'
    },
    {
      title: 'Research a library',
      body: 'Use web_search + fetch_page. Cite URLs and access dates. Don\'t paraphrase from memory.'
    }
  ], [])
  return (
    <div className="agent-empty">
      <div style={{
        width: 36,
        height: 36,
        borderRadius: '50%',
        background: 'rgba(95, 191, 199, 0.1)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}>
        <Sparkle width={20} height={20} />
      </div>
      <p>Ask me about your code</p>
      <span className="agent-empty-hint">I read, write, search, run tests, and verify — before answering.</span>

      <div className="agent-empty-grid">
        {examples.map((ex) => (
          <button key={ex.title} className="agent-example" onClick={() => onSubmit(ex.body)}>
            <div className="agent-example-title">{ex.title}</div>
            <div className="agent-example-body">{ex.body}</div>
          </button>
        ))}
      </div>

      {hasFile && (
        <div className="agent-quick-actions" role="toolbar" aria-label="Quick actions for current file">
          {QUICK_ACTIONS.map((qa) => (
            <button key={qa.label} className="qa-chip" onClick={() => onSubmit(qa.prompt(fileName))} aria-label={qa.label}>
              {qa.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
})

const TaskCard = memo(function TaskCard({ task, onCancel, onRerun, onCopy }: {
  task: LiveTask
  onCancel: (id: string) => void
  onRerun: (title: string) => void
  onCopy: (text: string) => void
}) {
  return (
    <div className={`agent-task ${task.status}`} role="article" aria-label={`Task: ${task.title}`}>
      <div className="agent-task-header">
        <AgentAvatar />
        <div className="agent-task-title">{task.title}</div>
        <div className="agent-task-status">
          {task.status === 'error' && (
            <button className="agent-rerun" title="Re-run" onClick={() => onRerun(task.title)} aria-label={`Re-run task: ${task.title}`}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M1 4v6h6" />
                <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {task.status === 'streaming' && (
        <div className="agent-progress" role="progressbar" aria-label="Task progress">
          <div className="agent-progress-bar" />
        </div>
      )}

      <div className="agent-task-items">
        {task.items.map((it, i) =>
          it.kind === 'text' ? (
            <div className="agent-text-wrap" key={`text-${i}`}>
              <AgentMarkdown source={it.text} />
              {it.text && (
                <button className="agent-copy" title="Copy" onClick={() => onCopy(it.text ?? '')} aria-label="Copy text">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="9" y="9" width="13" height="13" rx="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
              )}
            </div>
          ) : it.kind === 'thinking' ? (
            <div className="agent-thinking" key={`think-${i}`}>
              <span className="agent-thinking-label">Thinking…</span>
            </div>
          ) : (
            <div className={`agent-tool ${it.isError ? 'err' : it.result ? 'ok' : 'pending'}`} key={`tool-${it.toolId}-${i}`}>
              <div className="agent-tool-head">
                <span className="agent-bolt" aria-hidden="true">
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
                  </svg>
                </span>
                <code>{it.name}</code>
                <span className="agent-args">{summarize(it.input)}</span>
                <span className="agent-mark" aria-label={it.result ? (it.isError ? 'Error' : 'Complete') : 'Running'}>
                  {it.result
                    ? it.isError ? (
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    ) : <Check width={12} height={12} />
                    : <span className="agent-spin" />}
                </span>
              </div>
              {it.result && (
                <div className="agent-tool-out-wrap">
                  <pre className="agent-tool-out">{it.result}</pre>
                  <button className="agent-copy" title="Copy" onClick={() => onCopy(it.result ?? '')} aria-label="Copy tool output">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="9" y="9" width="13" height="13" rx="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  </button>
                </div>
              )}
              {it.images && it.images.length > 0 && (
                <div className="agent-tool-images">
                  {it.images.slice(0, 3).map((img: string, j: number) => (
                    <img key={j} src={`data:image/png;base64,${img}`} alt="Tool output" className="agent-tool-img" />
                  ))}
                </div>
              )}
            </div>
          )
        )}
      </div>

      <div className="agent-task-foot">
        {task.status === 'streaming' && (
          <>
            <span className="agent-spin" /> Working…
            <button className="agent-cancel" onClick={() => onCancel(task.id)} aria-label={`Stop task: ${task.title}`}>Stop</button>
          </>
        )}
        {task.status === 'done' && (
          <>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 6 9 17l-5-5" />
            </svg>
            Complete
          </>
        )}
        {task.status === 'error' && <span className="agent-err">Error — hit retry to try again</span>}
      </div>
    </div>
  )
})

function summarize(input: Record<string, unknown>): string {
  const entries = Object.entries(input).slice(0, 3)
  if (entries.length === 0) return ''
  return entries
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v.slice(0, 50) : JSON.stringify(v).slice(0, 50)}`)
    .join(', ')
}
