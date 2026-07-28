import { useEffect } from 'react'
import type { AgentEvent } from '@shared/types'
import { ORCH_PHASE_LABEL, type OrchEvent } from '@shared/orchestration'
import { codexa, hasBridge } from '../lib/api'
import { pushToast } from '../components/Toast'

type DoneReason = Extract<AgentEvent, { type: 'done' }>['reason']

/**
 * Global toast text for the EXTENDED abnormal-stop taxonomy (S6). The Phase-1
 * reasons are handled separately: `max_steps` keeps its exact original toast
 * inline, and `end_turn`/`cancelled`/`error` are intentionally NOT toasted here
 * (normal end, user cancel, and — for `error` — already surfaced by the `error`
 * event). Wording is kept consistent with `MessageList`'s STOP_LABEL footer so a
 * stop reads the same whether it shows as a footer or a toast.
 */
const STOP_TOAST: Partial<Record<DoneReason, string>> = {
  context_exhausted: "Agent stopped: the conversation exceeded the model's context window.",
  rate_limited: 'Agent stopped: the provider is rate limiting requests. Try again shortly.',
  tool_failure: 'Agent stopped: a tool failed and the run could not continue.',
  model_error: 'Agent stopped: the model provider returned an error.',
  crashed: 'Agent stopped: the run crashed unexpectedly.'
}

/**
 * Surfaces BACKGROUND main-process work in the frontend so nothing runs
 * silently. Several subsystems do real, impactful work (Swarm edits + commits
 * code, sub-agents get blocked waiting on approval, MCP servers connect/crash,
 * the knowledge graph reindexes) but only render inside their own dedicated
 * view — invisible everywhere else. This hook subscribes to the already-
 * forwarded bus events and raises a global toast for the significant ones.
 *
 * High-frequency signals (knowledge reindex, MCP tool refresh) are COALESCED
 * so background chatter never spams the notification region.
 */
export function useBackgroundActivity(): void {
  // Multi-agent orchestration (Swarm): runs edit + commit code with zero
  // feedback unless the Swarm view happens to be open. Toast the milestones.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onOrchestrationEvent((e: OrchEvent) => {
      switch (e.type) {
        case 'run':
          pushToast(`Swarm run started: ${e.run.goal}`, 'info', 5000)
          break
        case 'phase':
          // Entering a code-mutating wave is worth flagging explicitly.
          if (e.phase === 'fixing') pushToast('Swarm is editing code…', 'warning', 6000)
          else if (e.phase === 'verifying') pushToast('Swarm is verifying changes…', 'info', 5000)
          break
        case 'done': {
          const done = e.phase === 'done'
          pushToast(
            done ? 'Swarm run complete' : `Swarm run ${ORCH_PHASE_LABEL[e.phase].toLowerCase()}`,
            done ? 'success' : e.phase === 'error' ? 'error' : 'warning',
            6000
          )
          break
        }
        case 'log':
          // Only surface commits (durable, code-changing) and hard errors.
          if (e.entry.level === 'error') pushToast(e.entry.message, 'error', 7000)
          else if (e.entry.level === 'success' && /commit/i.test(e.entry.message)) {
            pushToast(e.entry.message, 'info', 5000)
          }
          break
        default:
          break
      }
    })
  }, [])

  // Sub-agents: a spawned/working agent is visible in the chat timeline, but a
  // `blocked` agent (parked up to 10 min waiting on approval) has no attention
  // signal anywhere. Surface exactly that.
  //
  // Agent errors + abnormal stops (S5/S6): an `error` event and a non-normal
  // `done` reason are only rendered inside the AFFECTED workspace's timeline —
  // invisible when the user is on another view. Raise a global toast so a
  // failure or an abnormal stop in any workspace is always surfaced. `max_steps`
  // keeps its exact original toast; the extended taxonomy (context exhausted /
  // rate limited / tool failure / model error / crashed) each gets a specific
  // line from STOP_TOAST so the cause is never collapsed to a generic halt. A
  // normal `end_turn`, a user `cancelled`, and the `error` reason (whose message
  // was already toasted from the `error` event) are intentionally skipped to
  // avoid double/noisy notifications.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAgentEvent((ev) => {
      if (ev.type === 'subagent' && ev.status === 'blocked') {
        const what = ev.detail || ev.title
        pushToast(`Sub-agent blocked${what ? `: ${what}` : ' — waiting for approval'}`, 'warning', 8000)
      } else if (ev.type === 'error') {
        pushToast(ev.message || 'The agent hit an error.', 'error', 8000)
      } else if (ev.type === 'done') {
        if (ev.reason === 'max_steps') {
          pushToast('Agent stopped: reached the step limit before finishing.', 'warning', 8000)
        } else {
          const msg = STOP_TOAST[ev.reason]
          if (msg) pushToast(msg, 'warning', 8000)
        }
      }
    })
  }, [])

  // Tool failures (S5): a `tool_result` with `isError` renders only as an inline
  // error row inside the originating workspace's timeline — invisible on any
  // other view and easy to mistake for a normal result. The main process now
  // also emits a typed `tool:failed`; surface it as a distinct global toast so a
  // failing tool is always visible. Dedupe by tool (id + name) within a short
  // window so a tool that fails repeatedly in a tight loop can't flood the
  // notification region (mirrors the coalescing used for the noisy signals
  // below, keyed instead of timer-collapsed).
  useEffect(() => {
    if (!hasBridge) return
    const lastAt = new Map<string, number>()
    const DEDUPE_WINDOW = 4000
    return codexa.onToolFailed((f) => {
      const key = `${f.toolId}:${f.name}`
      const now = Date.now()
      const prev = lastAt.get(key)
      if (prev !== undefined && now - prev < DEDUPE_WINDOW) return
      lastAt.set(key, now)
      pushToast(`Tool "${f.name}" failed`, 'error', 7000)
    })
  }, [])

  // Channel health (S5/2.3): a channel going `disconnected` or `degraded` is
  // otherwise only visible as a sidebar dot on its own tab. Surface the adverse
  // transitions as a global toast so the user knows a channel stopped working
  // regardless of the active view. `connected`/`retrying` are intentionally not
  // toasted (recovery/transient noise). Deduped by channel+status within a short
  // window so a flapping channel can't flood the notification region.
  useEffect(() => {
    if (!hasBridge) return
    const lastAt = new Map<string, number>()
    const DEDUPE_WINDOW = 5000
    return codexa.onChannelHealth((h) => {
      if (h.status !== 'disconnected' && h.status !== 'degraded') return
      const key = `${h.channel}:${h.status}`
      const now = Date.now()
      const prev = lastAt.get(key)
      if (prev !== undefined && now - prev < DEDUPE_WINDOW) return
      lastAt.set(key, now)
      const label = h.channel.charAt(0).toUpperCase() + h.channel.slice(1)
      const tone = h.status === 'disconnected' ? 'error' : 'warning'
      pushToast(`${label} ${h.status}${h.detail ? `: ${h.detail}` : ''}`, tone, 6000)
    })
  }, [])

  // MCP servers connecting/disconnecting/crashing change the available tool set
  // silently. Coalesce bursts (a server exposes many tools at once) into one
  // notice.
  useEffect(() => {
    if (!hasBridge) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsub = codexa.onMcpToolsChanged(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => pushToast('MCP tools updated', 'info', 3500), 800)
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [])

  // Knowledge graph reindex runs on nearly every tool call (debounced in the
  // backend). Coalesce aggressively so the background graph writes are visible
  // without flooding the user.
  useEffect(() => {
    if (!hasBridge) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsub = codexa.onKnowledgeChanged(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => pushToast('Knowledge graph updated', 'info', 2500), 2000)
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [])

  // The unified error contract (fail-loud spine). Every backend subsystem that
  // reports a failure via `reportError` emits `app:error`; surface it as a toast
  // so no failure is silent regardless of which view the user is on. Severity
  // maps to the toast tone; a suggested action (e.g. "run npm run setup:voice")
  // is appended so the user knows the next step.
  //
  // `notify:false` reports are the exception, and the reason the whole reporting
  // effort is usable: a per-tool-call knowledge capture or a background
  // extraction pass failing repeatedly must be COUNTED and inspectable, not 40
  // toasts a minute. Those still reach the log, the metrics registry and the
  // diagnostics drawer — they just don't interrupt.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAppError((err) => {
      if (err.notify === false) return
      const tone = err.severity === 'warning' ? 'warning' : err.severity === 'info' ? 'info' : 'error'
      const body = err.suggestedAction ? `${err.userMessage}\n${err.suggestedAction}` : err.userMessage
      pushToast(body, tone, err.severity === 'fatal' ? 12_000 : 8_000)
    })
  }, [])
}
