import { useState, useCallback, useRef, useLayoutEffect, useMemo, useEffect, memo, type KeyboardEvent, type ReactNode } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import * as Tooltip from '@radix-ui/react-tooltip'
import {
  Paperclip, Globe, BrainCog, ArrowUp, Mic as MicIcon, Square,
  ChevronDown, ChevronRight, FileCode, Terminal, Search, Eye,
  Edit3, CheckCircle, XCircle, Loader2, Copy, RefreshCw,
  ChevronDownCircle, Sparkles, Wand2
} from 'lucide-react'
import { Sparkle, Check, Desktop } from './icons'
import { useApps, useSessionsGrouped, useUsage, useFleet, type LiveTask, type FleetEntry, type TaskItem } from './useLiveTasks'
import { fadeUp, listItem, SPRING } from './motion'
// Capabilities removed in redesign — see EmptyState
// SubagentOrchestration removed in redesign
import { EmptyState, type ModelOption, type LocationOption } from './EmptyState'
import { AgentMarkdown } from './AgentMarkdownView'
import type { WorkspaceId } from '@shared/types'

/** Default no-op for optional callbacks. */
const noop = (): void => { void 0 }


const FLEET_ACCENTS: Record<string, string> = {
  code: '#a855f7'
}

const COMMAND_SUGGESTIONS = [
  { cmd: '/think', label: 'Think step-by-step', icon: BrainCog },
  { cmd: '/search', label: 'Web search', icon: Globe },
  { cmd: '/search-web', label: 'Search the web', icon: Search },
  { cmd: '/compact', label: 'Compact context', icon: Wand2 },
]

interface Props {
  liveTasks: LiveTask[]
  onSend: (text: string) => void
  onCancel: (taskId: string) => void
  /** Optional model data — when provided, the empty state surfaces a model selector. */
  models?: ModelOption[]
  activeModelId?: string
  onSelectModel?: (id: string) => void
  /** Optional location data (Local, Remote, etc). */
  locations?: LocationOption[]
  activeLocationId?: string
  onSelectLocation?: (id: string) => void
  /** Agent / workspace name shown in the welcome surface. */
  agentName?: string
  /** Voice toggle handler — passed through to the empty-state mic button. */
  onToggleVoice?: () => void
  voiceActive?: boolean
}

export function Dashboard({
  liveTasks, onSend, onCancel,
  models, activeModelId, onSelectModel,
  locations, activeLocationId, onSelectLocation,
  agentName, onToggleVoice, voiceActive,
}: Props) {
  const [draft, setDraft] = useState('')
  const [micActive, setMicActive] = useState(false)
  const [webSearch, setWebSearch] = useState(false)
  const [think, setThink] = useState(false)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const [showScrollBtn, setShowScrollBtn] = useState(false)
  const { apps } = useApps()
  const sessionGroups = useSessionsGrouped()
  const { usage } = useUsage()
  const { fleet, cancelWorkspace } = useFleet()

  const canSend = draft.trim().length > 0
  const isEmptyState = liveTasks.length === 0 && fleet.length === 0

  useLayoutEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    const max = 6 * 22 + 16
    ta.style.height = `${Math.min(ta.scrollHeight, max)}px`
  }, [draft])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [liveTasks.length])

  const lastTask = liveTasks[0]
  useEffect(() => {
    if (lastTask?.status === 'streaming') {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [lastTask?.items.length, lastTask?.status])

  const onScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setShowScrollBtn(distFromBottom > 200)
  }, [])

  const scrollToBottom = useCallback(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [])

  const submit = useCallback(() => {
    if (!draft.trim()) return
    const instructions: string[] = []
    if (webSearch) instructions.push('Use web_search and fetch_page for current or source-backed information before answering.')
    if (think) instructions.push('Think carefully, make a short plan, and verify assumptions before acting.')
    const prompt = instructions.length > 0 ? `${instructions.join('\n')}\n\n${draft}` : draft
    onSend(prompt)
    setDraft('')
  }, [draft, onSend, think, webSearch])

  const onKey = useCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  }, [submit])

  const toggleMic = useCallback(async () => {
    if (micActive) {
      await window.codexa.voiceControl('stop')
      setMicActive(false)
    } else {
      await window.codexa.voiceControl('start')
      setMicActive(true)
    }
  }, [micActive])

  const launchApp = useCallback((name: string) => {
    window.codexa.sendTask(`Launch ${name}`)
  }, [])

  const restoreSession = useCallback((id: string) => {
    window.codexa.restoreSession(id)
  }, [])

  const showCommands = draft.startsWith('/')
  const filteredCommands = COMMAND_SUGGESTIONS.filter(c => c.cmd.startsWith(draft))

  return (
    <Tooltip.Provider delayDuration={300}>
      <motion.div className="chat-shell" variants={fadeUp} initial="hidden" animate="show">
        <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
          {isEmptyState && models && onSelectModel ? (
            <EmptyState
              agentName={agentName ?? 'Codexa'}
              models={models}
              activeModelId={activeModelId ?? ''}
              locations={locations ?? []}
              activeLocationId={activeLocationId ?? ''}
              onSubmit={onSend}
              onSelectModel={onSelectModel}
              onSelectLocation={onSelectLocation ?? noop}
              onToggleVoice={onToggleVoice ?? noop}
              voiceActive={voiceActive}
            />
          ) : null}

          {fleet.length > 0 && (
            <>
              <div className="sec">
                <h2>Workspace Fleet</h2>
                <a>{fleet.filter((f) => f.status === 'running').length} running</a>
              </div>
              <div className="fleet-grid">
                {fleet.map((f) => (
                  <FleetCard key={f.workspace} entry={f} onStop={cancelWorkspace} />
                ))}
              </div>
            </>
          )}

          {!isEmptyState && (
            <div className="chat-timeline">
              {liveTasks.length === 0 && (
                <div className="empty-hint">No tasks yet. Type below to start.</div>
              )}
              {liveTasks.map((t) => (
                <LiveCard key={t.id} task={t} onCancel={onCancel} onSend={onSend} />
              ))}
            </div>
          )}

          {!isEmptyState && (
            <div className="sec-block">
              {/* SubagentOrchestration removed in redesign */}
            </div>
          )}

          {sessionGroups.some((g) => g.sessions.length > 0) && (
            <>
              <div className="sec">
                <h2>Recent Sessions</h2>
              </div>
              {sessionGroups.filter((g) => g.sessions.length > 0).map((group) => (
                <div key={group.id} className="session-group-section">
                  <div className="session-group-header">
                    <span className="session-group-icon">{group.icon}</span>
                    <span className="session-group-label">{group.label}</span>
                  </div>
                  <div className="sessions-list" role="list" aria-label={`${group.label} sessions`}>
                    {group.sessions.slice(0, 4).map((s) => (
                      <div
                        className="sess-item"
                        key={s.id}
                        onClick={() => restoreSession(s.id)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); restoreSession(s.id) } }}
                        role="listitem"
                        tabIndex={0}
                        aria-label={`Restore session: ${s.title}`}
                      >
                        <span className="sess-dot" />
                        <span className="sess-title">{s.title}</span>
                        <span className="sess-meta">
                          {(s.inputTokens ?? 0) > 0 || (s.outputTokens ?? 0) > 0
                            ? formatTokens((s.inputTokens ?? 0) + (s.outputTokens ?? 0))
                            : '0'}
                        </span>
                        <span className="sess-time">{timeAgo(s.createdAt)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </>
          )}

          {apps.length > 0 && (
            <>
              <div className="sec">
                <h2>Applications</h2>
                <a>{apps.length} installed</a>
              </div>
              <div className="app-grid" role="list" aria-label="Applications">
                {apps.slice(0, 24).map((a) => (
                  <div
                    className="app-tile"
                    key={a.id}
                    title={`Launch ${a.name}`}
                    onClick={() => launchApp(a.name)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); launchApp(a.name) } }}
                    role="listitem"
                    tabIndex={0}
                    aria-label={`Launch ${a.name}`}
                  >
                    <span className="app-icon" aria-hidden="true">
                      <Desktop width={16} height={16} />
                    </span>
                    <span className="app-name">{a.name}</span>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="sec">
            <h2>Session Usage</h2>
          </div>
          <div className="usage-bar">
            <span>In: {formatTokens(usage.inputTokens)}</span>
            <span>Out: {formatTokens(usage.outputTokens)}</span>
            <span>Total: {formatTokens(usage.inputTokens + usage.outputTokens)}</span>
            {(usage.costUsd ?? 0) > 0 && (
              <span className="usage-cost">${(usage.costUsd ?? 0).toFixed(4)}</span>
            )}
          </div>

          <div ref={bottomRef} />
        </div>

        <AnimatePresence>
          {showScrollBtn && (
            <motion.button
              className="scroll-to-bottom"
              onClick={scrollToBottom}
              initial={{ opacity: 0, y: 10, scale: 0.9 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 10, scale: 0.9 }}
              transition={SPRING}
              aria-label="Scroll to bottom"
            >
              <ChevronDownCircle size={16} />
            </motion.button>
          )}
        </AnimatePresence>

        {!isEmptyState && (
        <div className="chat-input-area">
          <motion.div
            className="composer-v3"
            variants={listItem}
            initial="hidden"
            animate="show"
          >
            <AnimatePresence>
              {showCommands && filteredCommands.length > 0 && (
                <motion.div
                  className="command-popup"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 6 }}
                  transition={SPRING}
                >
                  {filteredCommands.map((c) => {
                    const Icon = c.icon
                    return (
                      <button
                        key={c.cmd}
                        className="command-item"
                        onClick={() => {
                          setDraft(c.cmd + ' ')
                          taRef.current?.focus()
                        }}
                      >
                        <Icon size={14} />
                        <span className="command-cmd">{c.cmd}</span>
                        <span className="command-label">{c.label}</span>
                      </button>
                    )
                  })}
                </motion.div>
              )}
            </AnimatePresence>

            <div className="composer-row-main">
              <textarea
                ref={taRef}
                className="composer-ta-v3"
                rows={1}
                placeholder="Ask Codexa anything..."
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={onKey}
                autoFocus
              />
            </div>

            <div className="composer-toolbar">
              <div className="toolbar-left">
                <IconButton label="Attach file" disabled>
                  <Paperclip size={15} strokeWidth={1.8} />
                </IconButton>
                <IconButton
                  label={webSearch ? 'Web search: on' : 'Web search'}
                  active={webSearch}
                  onClick={() => setWebSearch((v) => !v)}
                >
                  <Globe size={15} strokeWidth={1.8} />
                </IconButton>
                <IconButton
                  label={think ? 'Think mode: on' : 'Think mode'}
                  active={think}
                  onClick={() => setThink((v) => !v)}
                >
                  <BrainCog size={15} strokeWidth={1.8} />
                </IconButton>
                <IconButton
                  label={micActive ? 'Stop listening' : 'Voice input'}
                  className={`mic-btn ${micActive ? 'mic-active' : ''}`}
                  active={micActive}
                  onClick={toggleMic}
                >
                  {micActive ? <Square size={14} strokeWidth={1.8} /> : <MicIcon size={15} strokeWidth={1.8} />}
                  {micActive && (
                    <motion.span
                      className="mic-pulse-fm"
                      initial={{ opacity: 0.6, scale: 1 }}
                      animate={{ opacity: [0.6, 0, 0.6], scale: [1, 1.7, 1] }}
                      transition={{ duration: 1.4, repeat: Infinity, ease: 'easeOut' }}
                    />
                  )}
                </IconButton>
              </div>

              <div className="toolbar-right">
                {canSend && (
                  <span className="char-count">{draft.length}</span>
                )}
                <AnimatePresence mode="popLayout">
                  {canSend ? (
                    <motion.button
                      key="send"
                      className="send-btn"
                      onClick={submit}
                      initial={{ scale: 0.8, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      exit={{ scale: 0.8, opacity: 0 }}
                      transition={SPRING}
                      aria-label="Send (Enter)"
                    >
                      <ArrowUp size={16} strokeWidth={2.2} />
                    </motion.button>
                  ) : (
                    <motion.button
                      key="placeholder"
                      className="send-btn send-btn-idle"
                      disabled
                      initial={{ scale: 0.8, opacity: 0 }}
                      animate={{ scale: 1, opacity: 0.3 }}
                      exit={{ scale: 0.8, opacity: 0 }}
                      transition={SPRING}
                    >
                      <ArrowUp size={16} strokeWidth={2.2} />
                    </motion.button>
                  )}
                </AnimatePresence>
              </div>
            </div>
          </motion.div>
        </div>
        )}
      </motion.div>
    </Tooltip.Provider>
  )
}

function IconButton({
  label,
  children,
  onClick,
  active,
  className,
  disabled
}: {
  label: string
  children: ReactNode
  onClick?: () => void
  active?: boolean
  className?: string
  disabled?: boolean
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <motion.button
          type="button"
          className={`iconbtn ${active ? 'iconbtn-active' : ''} ${disabled ? 'iconbtn-disabled' : ''} ${className ?? ''}`}
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
          aria-pressed={active}
          aria-disabled={disabled}
          whileHover={{ scale: 1.05 }}
          whileTap={{ scale: 0.95 }}
        >
          {children}
        </motion.button>
      </Tooltip.Trigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip.Root>
  )
}

function TooltipContent({ children }: { children: ReactNode }) {
  return (
    <Tooltip.Portal>
      <Tooltip.Content className="cdx-tooltip" sideOffset={6}>
        {children}
        <Tooltip.Arrow className="cdx-tooltip-arrow" />
      </Tooltip.Content>
    </Tooltip.Portal>
  )
}

const FleetCard = memo(function FleetCard({ entry, onStop }: { entry: FleetEntry; onStop: (ws: WorkspaceId) => void }) {
  const accent = FLEET_ACCENTS[entry.workspace] ?? '#3b82f6'
  const style = useMemo(() => ({ ['--ws-accent' as string]: accent }), [accent])
  return (
    <div className={`fleet-card ${entry.status}`} style={style}>
      <div className="fleet-head">
        <span className={`fleet-dot ${entry.status}`} />
        <span className="fleet-ws">{entry.workspace}</span>
        <span className="fleet-status">{entry.status}</span>
      </div>
      {entry.title && <div className="fleet-title">{entry.title}</div>}
      <div className="fleet-foot">
        <span className="fleet-tools">{entry.toolCount} tools</span>
        {entry.status === 'running' && (
          <button className="fleet-stop" onClick={() => onStop(entry.workspace)} aria-label={`Stop ${entry.workspace} workspace`}>Stop</button>
        )}
      </div>
    </div>
  )
})

const LiveCard = memo(function LiveCard({ task, onCancel, onSend }: { task: LiveTask; onCancel: (id: string) => void; onSend: (text: string) => void }) {
  const [thinkingOpen, setThinkingOpen] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [copied, setCopied] = useState(false)
  const [toolExpanded, setToolExpanded] = useState<Record<string, boolean>>({})

  const lastText = useMemo(() => {
    const texts = task.items.filter(i => i.kind === 'text')
    return texts.length > 0 ? texts[texts.length - 1]!.text : ''
  }, [task.items])

  const toggleTool = useCallback((toolId: string) => {
    setToolExpanded(prev => ({ ...prev, [toolId]: !prev[toolId] }))
  }, [])

  const copyMessage = useCallback(() => {
    navigator.clipboard.writeText(lastText)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [lastText])

  const retryMessage = useCallback(() => {
    onSend(task.title)
  }, [task.title, onSend])

  return (
    <div
      className={`chat-task ${task.status}`}
      role="article"
      aria-label={`Task: ${task.title}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div className="chat-msg user">
        <div className="chat-msg-bubble">
          <div className="chat-msg-text">{task.title}</div>
        </div>
        <div className="chat-msg-avatar user-avatar">
          <span>You</span>
        </div>
      </div>

      <div className="chat-msg assistant">
        <div className="chat-msg-avatar assistant-avatar">
          <Sparkles size={14} />
        </div>
        <div className="chat-msg-content">
          {task.items.length > 0 && (
            <div className="chat-meta-bar">
              <span className="chat-meta-model">Claude</span>
              <span className="chat-meta-sep">-</span>
              <span className="chat-meta-time">{new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
          )}

          {task.items.map((it, i) => (
            <ChatItem
              key={`${it.kind}-${i}`}
              item={it}
              thinkingOpen={thinkingOpen}
              setThinkingOpen={setThinkingOpen}
              toolExpanded={toolExpanded}
              toggleTool={toggleTool}
              isStreaming={task.status === 'streaming' && i === task.items.length - 1}
            />
          ))}

          {task.status === 'streaming' && task.items.length > 0 && task.items[task.items.length - 1]!.kind === 'text' && (
            <span className="streaming-cursor">|</span>
          )}

          {task.status === 'streaming' && task.items.length === 0 && (
            <div className="chat-typing">
              <span className="dot" /><span className="dot" /><span className="dot" />
            </div>
          )}

          {task.status === 'streaming' && (
            <div className="chat-task-foot">
              <button className="chat-cancel" onClick={() => onCancel(task.id)} aria-label={`Stop task: ${task.title}`}>
                Stop
              </button>
            </div>
          )}

          {task.status === 'error' && (
            <div className="chat-error-inline">
              <XCircle size={14} />
              <span>Something went wrong</span>
              <button className="retry-btn" onClick={retryMessage}>
                <RefreshCw size={12} /> Retry
              </button>
            </div>
          )}

          {task.status === 'done' && (
            <div className="chat-done-badge">
              <CheckCircle size={13} />
              <span>Complete</span>
            </div>
          )}

          <AnimatePresence>
            {hovered && lastText && task.status === 'done' && (
              <motion.div
                className="chat-actions"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 4 }}
                transition={{ duration: 0.15 }}
              >
                <ActionButton label={copied ? 'Copied' : 'Copy'} onClick={copyMessage}>
                  {copied ? <Check width={13} height={13} /> : <Copy size={13} />}
                </ActionButton>
                <ActionButton label="Retry" onClick={retryMessage}>
                  <RefreshCw size={13} />
                </ActionButton>
              </motion.div>
            )}
          </AnimatePresence>

          {task.diffStats && (task.diffStats.added > 0 || task.diffStats.removed > 0) && (
            <div className="chat-task-foot">
              <span className="diff-badge">
                <Edit3 size={11} />
                {task.diffStats.added > 0 && <span className="diff-add">+{task.diffStats.added}</span>}
                {task.diffStats.removed > 0 && <span className="diff-del">-{task.diffStats.removed}</span>}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
})

function ActionButton({ label, children, onClick }: { label: string; children: ReactNode; onClick: () => void }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button className="chat-action-btn" onClick={onClick}>
          {children}
        </button>
      </Tooltip.Trigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip.Root>
  )
}

function ChatItem({
  item,
  thinkingOpen,
  setThinkingOpen,
  toolExpanded,
  toggleTool,
  isStreaming
}: {
  item: TaskItem
  thinkingOpen: boolean
  setThinkingOpen: (v: boolean) => void
  toolExpanded: Record<string, boolean>
  toggleTool: (toolId: string) => void
  isStreaming: boolean
}) {
  if (item.kind === 'text') {
    return (
      <div className={`chat-text ${isStreaming ? 'streaming' : ''}`}>
        <AgentMarkdown source={item.text} />
      </div>
    )
  }

  if (item.kind === 'thinking') {
    return (
      <div className={`chat-thinking ${thinkingOpen ? 'open' : ''}`}>
        <button className="thinking-toggle" onClick={() => setThinkingOpen(!thinkingOpen)} aria-expanded={thinkingOpen}>
          <ChevronDown size={14} className={`thinking-chevron ${thinkingOpen ? 'open' : ''}`} />
          {item.text.length === 0 || isStreaming ? (
            <Loader2 size={13} className="thinking-spinner" />
          ) : (
            <Sparkles size={13} className="thinking-icon-done" />
          )}
          <span className="thinking-label">Thinking</span>
          {!thinkingOpen && item.text.length > 0 && (
            <span className="thinking-preview">{item.text.slice(0, 80)}{item.text.length > 80 ? '...' : ''}</span>
          )}
        </button>
        <AnimatePresence>
          {thinkingOpen && item.text.length > 0 && (
            <motion.div
              className="thinking-body"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={SPRING}
            >
              <AgentMarkdown source={item.text} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    )
  }

  return <ToolCard item={item} expanded={toolExpanded[item.toolId]} onToggle={() => toggleTool(item.toolId)} />
}

function ToolCard({ item, expanded, onToggle }: { item: Extract<TaskItem, { kind: 'tool' }>; expanded?: boolean; onToggle: () => void }) {
  const label = formatToolLabel(item.name, item.input)
  const icon = getToolIcon(item.name)
  const status = item.result
    ? item.isError
      ? 'error'
      : 'done'
    : 'running'

  return (
    <div className={`tool-card ${status}`}>
      <button className="tool-card-header" onClick={onToggle} aria-expanded={expanded}>
        <span className="tool-card-icon">{icon}</span>
        <span className="tool-card-label">{label}</span>
        {item.diff && (
          <span className="tool-card-diff">
            {item.diff.added > 0 && <span className="diff-add">+{item.diff.added}</span>}
            {item.diff.removed > 0 && <span className="diff-del">-{item.diff.removed}</span>}
          </span>
        )}
        <span className={`tool-card-badge ${status}`}>
          {status === 'done' && <><CheckCircle size={11} /> Done</>}
          {status === 'error' && <><XCircle size={11} /> Error</>}
          {status === 'running' && <><Loader2 size={11} className="spin-sm" /> Running</>}
        </span>
        <ChevronRight size={14} className={`tool-card-chevron ${expanded ? 'expanded' : ''}`} />
      </button>

      <AnimatePresence>
        {expanded && (
          <motion.div
            className="tool-card-body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={SPRING}
          >
            <div className="tool-card-section">
              <div className="tool-card-section-label">Input</div>
              <pre className="tool-card-code">{JSON.stringify(item.input, null, 2)}</pre>
            </div>
            {item.result && (
              <div className="tool-card-section">
                <div className="tool-card-section-label">Output</div>
                <pre className="tool-card-code">{item.result.length > 800 ? item.result.slice(0, 800) + '\n...' : item.result}</pre>
              </div>
            )}
            {item.diff && (
              <div className="tool-card-section">
                <div className="tool-card-section-label">Diff</div>
                <div className="tool-card-diff-detail">
                  <span className="diff-add">+{item.diff.added} added</span>
                  <span className="diff-del">-{item.diff.removed} removed</span>
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function formatToolLabel(name: string, input: Record<string, unknown>): string {
  const p = (key: string) => String(input[key] ?? '')
  const basename = (path: string) => path.split('/').pop() ?? path
  const shortPath = (path: string) => {
    const b = basename(path)
    const parts = path.split('/')
    return parts.length > 2 ? `.../${parts[parts.length - 2]}/${b}` : b
  }

  switch (name) {
    case 'write_file':
    case 'create_file':
      return `Wrote ${shortPath(p('path') || p('filePath'))}`
    case 'edit_file':
    case 'apply_patch':
      return `Edited ${shortPath(p('path') || p('filePath'))}`
    case 'read_file':
      return `Read ${shortPath(p('path') || p('filePath'))}`
    case 'delete_file':
      return `Deleted ${shortPath(p('path') || p('filePath'))}`
    case 'search_files':
      return `Searched "${p('query') || p('pattern')}"`
    case 'run_command':
    case 'execute':
      return `Ran ${p('command')}`
    case 'list_directory':
      return `Listed ${shortPath(p('path') || p('dir'))}`
    case 'browser_navigate':
      return `Opened ${p('url')}`
    case 'browser_screenshot':
      return 'Took screenshot'
    case 'desktop_screenshot':
      return 'Captured screen'
    case 'desktop_click':
      return `Clicked (${p('x')}, ${p('y')})`
    case 'spawn_subagent':
      return `Spawned ${p('role') || 'sub-agent'}`
    default:
      return `Called ${name}`
  }
}

function getToolIcon(name: string): ReactNode {
  if (name.includes('file') || name.includes('write') || name.includes('edit') || name.includes('create') || name.includes('delete') || name.includes('patch') || name.includes('read'))
    return <Edit3 size={13} />
  if (name.includes('search') || name.includes('grep'))
    return <Search size={13} />
  if (name.includes('run') || name.includes('execute') || name.includes('command'))
    return <Terminal size={13} />
  if (name.includes('browser') || name.includes('navigate'))
    return <Globe size={13} />
  if (name.includes('desktop') || name.includes('screenshot') || name.includes('click'))
    return <Eye size={13} />
  if (name.includes('subagent') || name.includes('delegate'))
    return <Sparkle width={13} height={13} />
  return <FileCode size={13} />
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts
  if (diff < 60_000) return 'just now'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return `${Math.floor(diff / 86_400_000)}d ago`
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
