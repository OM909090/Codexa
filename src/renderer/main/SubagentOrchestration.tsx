import { useEffect, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Globe2,
  MonitorSmartphone,
  Code2,
  Search,
  FlaskConical,
  Eye,
  Bot,
  MousePointer2,
  CheckCircle2,
  XCircle,
  Loader2
} from 'lucide-react'
import type { AgentEvent, SubAgentEvent } from '@shared/types'
import { popIn, SPRING } from './motion'
import './orchestration.css'

type SubStatus = 'running' | 'done' | 'failed'

interface SubAgent {
  subAgentId: string
  role: string
  title: string
  steps: number
  status: SubStatus
  lastTool?: string
  result?: string
  error?: string
}

interface RoleStyle {
  color: string
  label: string
  Icon: typeof Globe2
}

const ROLE_STYLES: Record<string, RoleStyle> = {
  'browser-operator': { color: '#60a5fa', label: 'Browser', Icon: Globe2 },
  'desktop-operator': { color: '#a78bfa', label: 'Desktop', Icon: MonitorSmartphone },
  coder: { color: '#3ddc97', label: 'Coder', Icon: Code2 },
  researcher: { color: '#f59e0b', label: 'Researcher', Icon: Search },
  tester: { color: '#22c55e', label: 'Tester', Icon: FlaskConical },
  reviewer: { color: '#94a3b8', label: 'Reviewer', Icon: Eye }
}

function roleStyle(role: string): RoleStyle {
  return ROLE_STYLES[role] ?? { color: '#8b918c', label: role || 'agent', Icon: Bot }
}

/** Animated browser frame with a scanning cursor — shown for browser-operator. */
function BrowserScan({ color }: { color: string }) {
  return (
    <div className="orch-stage orch-stage-browser" aria-hidden>
      <div className="orch-browser-chrome">
        <span className="orch-dot r" />
        <span className="orch-dot y" />
        <span className="orch-dot g" />
        <div className="orch-browser-url" style={{ background: 'rgba(96,165,250,0.12)' }} />
      </div>
      <div className="orch-browser-body">
        <motion.div
          className="orch-scanline"
          style={{ background: `linear-gradient(90deg, transparent, ${color}, transparent)` }}
          animate={{ y: ['0%', '460%', '0%'] }}
          transition={{ duration: 2.6, repeat: Infinity, ease: 'easeInOut' }}
        />
        <motion.span
          className="orch-cursor"
          style={{ color }}
          animate={{
            x: ['8%', '70%', '40%', '8%'],
            y: ['20%', '60%', '30%', '20%']
          }}
          transition={{ duration: 3.4, repeat: Infinity, ease: 'easeInOut' }}
        >
          <MousePointer2 size={13} />
        </motion.span>
      </div>
    </div>
  )
}

/** Animated desktop with a roaming cursor — shown for desktop-operator. */
function DesktopScan({ color }: { color: string }) {
  return (
    <div className="orch-stage orch-stage-desktop" aria-hidden>
      <div className="orch-desktop-body">
        <div className="orch-desktop-icons">
          {[0, 1, 2, 3].map((i) => (
            <motion.span
              key={i}
              className="orch-desk-icon"
              style={{ borderColor: 'rgba(167,139,250,0.4)' }}
              animate={{ opacity: [0.35, 0.85, 0.35] }}
              transition={{ duration: 2, repeat: Infinity, delay: i * 0.3, ease: 'easeInOut' }}
            />
          ))}
        </div>
        <motion.span
          className="orch-cursor"
          style={{ color }}
          animate={{
            x: ['10%', '78%', '30%', '60%', '10%'],
            y: ['18%', '24%', '70%', '50%', '18%']
          }}
          transition={{ duration: 4.2, repeat: Infinity, ease: 'easeInOut' }}
        >
          <MousePointer2 size={13} />
        </motion.span>
        <motion.div
          className="orch-click-ring"
          style={{ borderColor: color }}
          animate={{ scale: [0, 1.6], opacity: [0.6, 0] }}
          transition={{ duration: 1.4, repeat: Infinity, ease: 'easeOut' }}
        />
      </div>
    </div>
  )
}

/** A small bar of chips representing the sub-agent's accumulating steps. */
function ContextStrip({ steps, color }: { steps: number; color: string }) {
  const shown = Math.min(steps, 14)
  return (
    <div className="orch-context" title={`${steps} context entries`}>
      {Array.from({ length: Math.max(shown, 1) }).map((_, i) => (
        <motion.span
          key={i}
          className="orch-context-chip"
          style={{ background: color }}
          initial={{ scaleY: 0.3, opacity: 0.3 }}
          animate={{ scaleY: 1, opacity: 0.85 }}
          transition={{ ...SPRING, delay: i * 0.015 }}
        />
      ))}
      {steps === 0 && <span className="orch-context-empty">no context yet</span>}
    </div>
  )
}

/**
 * Live orchestration view. Subscribes to SubAgentEvent and renders one card
 * per running specialist, with distinctive looping animations while a
 * browser-operator or desktop-operator is actively controlling tools.
 */
export default function SubagentOrchestration() {
  const [agents, setAgents] = useState<SubAgent[]>([])
  // Timers that fade-remove a card a short while after it finishes.
  const removalTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

  useEffect(() => {
    const timers = removalTimers.current

    const scheduleRemoval = (id: string) => {
      if (timers.has(id)) return
      const t = setTimeout(() => {
        setAgents((prev) => prev.filter((a) => a.subAgentId !== id))
        timers.delete(id)
      }, 4200)
      timers.set(id, t)
    }

    const unsub = window.codexa.onAgentEvent((e: AgentEvent) => {
      if (e.type !== 'subagent') return
      const ev = e as SubAgentEvent

      setAgents((prev) => {
        const idx = prev.findIndex((a) => a.subAgentId === ev.subAgentId)

        if (ev.action === 'spawned') {
          const entry: SubAgent = {
            subAgentId: ev.subAgentId,
            role: ev.role,
            title: ev.title,
            steps: ev.steps ?? 0,
            status: 'running'
          }
          if (idx === -1) return [...prev, entry]
          const next = [...prev]
          next[idx] = { ...next[idx], ...entry }
          return next
        }

        if (idx === -1) {
          // progress/done/failed before we ever saw spawned — create lazily.
          const entry: SubAgent = {
            subAgentId: ev.subAgentId,
            role: ev.role,
            title: ev.title,
            steps: ev.steps ?? 0,
            status: ev.action === 'done' ? 'done' : ev.action === 'failed' ? 'failed' : 'running',
            result: ev.result,
            error: ev.error
          }
          if (ev.action === 'done' || ev.action === 'failed') scheduleRemoval(ev.subAgentId)
          return [...prev, entry]
        }

        const next = [...prev]
        const cur = next[idx]
        if (!cur) return prev
        if (ev.action === 'progress') {
          next[idx] = {
            ...cur,
            steps: ev.steps ?? cur.steps,
            title: ev.title || cur.title,
            lastTool: ev.title || cur.lastTool,
            status: 'running' as const
          }
        } else if (ev.action === 'done') {
          next[idx] = { ...cur, status: 'done' as const, result: ev.result, steps: ev.steps ?? cur.steps }
          scheduleRemoval(ev.subAgentId)
        } else if (ev.action === 'failed') {
          next[idx] = { ...cur, status: 'failed' as const, error: ev.error, steps: ev.steps ?? cur.steps }
          scheduleRemoval(ev.subAgentId)
        }
        return next
      })
    })

    return () => {
      unsub()
      // C: clear pending removal timers so they don't fire setAgents on an
      // unmounted component.
      timers.forEach((t) => clearTimeout(t))
      timers.clear()
    }
  }, [])

  return (
    <div className="orch-root">
      <header className="orch-header">
        <div className="orch-title">
          <Bot size={16} className="orch-title-icon" />
          <span>Orchestration</span>
        </div>
        <span className="orch-live">
          <span className="orch-live-dot" />
          {agents.filter((a) => a.status === 'running').length} active
        </span>
      </header>

      {agents.length === 0 ? (
        <div className="orch-empty">
          <div className="orch-empty__visual" aria-hidden>
            <svg width="80" height="56" viewBox="0 0 80 56" fill="none">
              {/* Three dormant agent nodes, softly connected */}
              <line x1="40" y1="28" x2="16" y2="14" stroke="var(--cdx-border-subtle)" strokeWidth="1" strokeDasharray="3 3" />
              <line x1="40" y1="28" x2="64" y2="14" stroke="var(--cdx-border-subtle)" strokeWidth="1" strokeDasharray="3 3" />
              <line x1="40" y1="28" x2="40" y2="50" stroke="var(--cdx-border-subtle)" strokeWidth="1" strokeDasharray="3 3" />
              <rect x="32" y="20" width="16" height="16" rx="4" fill="var(--cdx-glass-l2-bg)" stroke="var(--cdx-border-default)" />
              <circle cx="40" cy="28" r="2.5" fill="var(--cdx-accent-400)" />
              <rect x="8"  y="6"  width="16" height="16" rx="4" fill="var(--cdx-glass-l1-bg)" stroke="var(--cdx-border-subtle)" />
              <rect x="56" y="6"  width="16" height="16" rx="4" fill="var(--cdx-glass-l1-bg)" stroke="var(--cdx-border-subtle)" />
              <rect x="32" y="42" width="16" height="16" rx="4" fill="var(--cdx-glass-l1-bg)" stroke="var(--cdx-border-subtle)" />
            </svg>
          </div>
          <p className="orch-empty__title">No agents running</p>
          <span className="orch-empty__body">
            When Codexa delegates work, you’ll see each specialist here with its
            own context window.
          </span>
        </div>
      ) : (
        <div className="orch-grid">
          <AnimatePresence mode="popLayout">
            {agents.map((a) => {
              const rs = roleStyle(a.role)
              const { Icon } = rs
              const controlling = a.status === 'running'
              return (
                <motion.div
                  key={a.subAgentId}
                  className={`orch-card ${a.status}`}
                  layout
                  variants={popIn}
                  initial="hidden"
                  animate="show"
                  exit={{ opacity: 0, scale: 0.92, transition: { duration: 0.25 } }}
                  style={{ ['--role' as string]: rs.color }}
                >
                  <div className="orch-card-head">
                    <span className="orch-role-badge" style={{ background: `${rs.color}22`, color: rs.color }}>
                      <Icon size={12} />
                      {rs.label}
                    </span>
                    <span className="orch-spacer" />
                    {a.status === 'running' && <Loader2 size={13} className="orch-spin" style={{ color: rs.color }} />}
                    {a.status === 'done' && <CheckCircle2 size={14} className="orch-st-done" />}
                    {a.status === 'failed' && <XCircle size={14} className="orch-st-fail" />}
                  </div>

                  <p className="orch-card-title">{a.title}</p>

                  {/* Distinctive control animations */}
                  {controlling && a.role === 'browser-operator' && <BrowserScan color={rs.color} />}
                  {controlling && a.role === 'desktop-operator' && <DesktopScan color={rs.color} />}

                  {a.status === 'failed' && a.error && <div className="orch-error">{a.error}</div>}
                  {a.status === 'done' && a.result && <div className="orch-result">{a.result}</div>}

                  <div className="orch-meta">
                    <span className="orch-steps">
                      <span className="orch-steps-num" style={{ color: rs.color }}>{a.steps}</span> steps
                    </span>
                    {a.lastTool && a.status === 'running' && (
                      <span className="orch-lasttool" title={a.lastTool}>{a.lastTool}</span>
                    )}
                  </div>

                  <ContextStrip steps={a.steps} color={rs.color} />
                </motion.div>
              )
            })}
          </AnimatePresence>
        </div>
      )}
    </div>
  )
}
