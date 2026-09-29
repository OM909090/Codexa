import { spawn } from 'node:child_process'
import path from 'node:path'
import type { AppEntry } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import { scrubSecretEnv } from '../security/EnvScrubber'
import type { IAppIndexer, ToolResult } from '../contracts'
import type { Tool } from '../agent/types'
import { clamp01, isInterruptLevel, isLivePhase, normalizeGrants, type LiveEventBody } from './events'
import type { TaskSupervisor } from './TaskSupervisor'

/** Workspaces a live voice session can run in (whatsapp voice runs as the owner in `assistant`). */
const LIVE_WORKSPACES: WorkspaceId[] = ['assistant', 'code', 'telegram']

function scopeOf(input: Record<string, unknown>): string {
  return typeof input.__scope === 'string' ? input.__scope : ''
}
function runOf(input: Record<string, unknown>): string {
  return typeof input.__taskId === 'string' ? input.__taskId : ''
}
function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : ''
}
function strList(v: unknown, max = 8): string[] {
  return Array.isArray(v) ? v.map((x) => str(x)).filter(Boolean).slice(0, max) : []
}
function fail(text: string): ToolResult {
  return { text, isError: true }
}

/** The main voice assistant's task controls. */
export function createLiveMainTools(supervisor: TaskSupervisor, apps?: IAppIndexer): Tool[] {
  const delegate: Tool = {
    name: 'delegate_task',
    description:
      'Start a BACKGROUND TASK that does real work while you keep talking with the owner: browsing, research, ' +
      'files, code, documents, anything that takes more than a moment. Returns at once with the task number; the ' +
      "task runs on its own in a sandbox and you hear what it finds. The task sees ONLY your brief — include every " +
      'detail it needs (names, preferences, constraints, what "done" looks like).',
    workspaces: LIVE_WORKSPACES,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'The complete brief: what to do and what to hand back, e.g. "Find three direct flights from Pune to Delhi next Friday under ₹6000 and list times and prices."'
        },
        title: { type: 'string', description: 'A 2-5 word label to refer to it by, e.g. "flight search".' },
        context: {
          type: 'string',
          description: 'Facts from this conversation the task needs (preferences, names, earlier decisions). Optional.'
        },
        grants: {
          type: 'array',
          items: { type: 'string', enum: ['project_write', 'computer', 'messaging'] },
          description:
            'Extra powers, only when the job needs them: project_write (edit the open project), computer (control ' +
            'desktop apps), messaging (send WhatsApp/Telegram messages). Web, browser, its own files and a sandboxed ' +
            'shell are always included.'
        }
      },
      required: ['goal']
    },
    async run(input): Promise<ToolResult> {
      const ws = input.__workspace
      if (ws !== 'assistant' && ws !== 'code' && ws !== 'telegram') return fail('delegate_task is not available here.')
      const r = supervisor.delegate({
        conversationKey: scopeOf(input),
        workspace: ws,
        parentRunId: runOf(input),
        goal: str(input.goal),
        ...(str(input.context) ? { context: str(input.context) } : {}),
        ...(str(input.title) ? { title: str(input.title) } : {}),
        grants: normalizeGrants(input.grants)
      })
      if (!r.ok) return fail(r.error)
      const v = r.view
      const extra = r.notes.length ? ` ${r.notes.join(' ')}` : ''
      return {
        text:
          `Started task ${v.ordinal} ("${v.title}"). It is running in the background now; its findings and questions ` +
          `will reach you in the TASKS block and as updates. Do not wait for it — reply to the owner.${extra}`
      }
    }
  }

  const check: Tool = {
    name: 'check_tasks',
    description:
      'Look at the background tasks of this conversation: with no `task`, a status line for each; with `task` (its ' +
      'number), that task in detail — recent findings, its question, its report.',
    workspaces: LIVE_WORKSPACES,
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: { task: { type: 'string', description: 'Task number (e.g. "2"). Omit for the list.' } }
    },
    async run(input): Promise<ToolResult> {
      return { text: supervisor.describe(scopeOf(input), str(input.task) || undefined) }
    }
  }

  const answer: Tool = {
    name: 'answer_subagent',
    description:
      'Answer the open question of a background task that is waiting for input. Use it yourself when the answer is ' +
      'already known from the conversation or memory; otherwise ask the owner first and pass their answer on.',
    workspaces: LIVE_WORKSPACES,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task number, e.g. "2".' },
        answer: { type: 'string', description: 'The answer, in plain words.' },
        from_owner: { type: 'boolean', description: 'True when the owner gave this answer (not you).' }
      },
      required: ['task', 'answer']
    },
    async run(input): Promise<ToolResult> {
      const r = supervisor.answer(scopeOf(input), str(input.task), str(input.answer), input.from_owner === true ? 'owner' : 'main')
      return r.ok ? { text: r.text } : fail(r.error)
    }
  }

  const steer: Tool = {
    name: 'steer_task',
    description:
      'Change what a background task is doing ("only direct flights", "use the dev branch"). A running task picks it ' +
      'up on its next step; a finished or interrupted task is resumed with it.',
    workspaces: LIVE_WORKSPACES,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task number, e.g. "2".' },
        instruction: { type: 'string', description: 'The new direction, as a complete instruction.' }
      },
      required: ['task', 'instruction']
    },
    async run(input): Promise<ToolResult> {
      const r = supervisor.steer(scopeOf(input), str(input.task), str(input.instruction))
      return r.ok ? { text: r.text } : fail(r.error)
    }
  }

  const cancel: Tool = {
    name: 'cancel_task',
    description: 'Stop a running background task that is no longer wanted.',
    workspaces: LIVE_WORKSPACES,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task number, e.g. "2".' },
        reason: { type: 'string', description: 'Why, in a few words. Optional.' }
      },
      required: ['task']
    },
    async run(input): Promise<ToolResult> {
      const r = supervisor.cancel(scopeOf(input), str(input.task), str(input.reason) || undefined)
      return r.ok ? { text: r.text } : fail(r.error)
    }
  }

  const tools: Tool[] = [delegate, check, answer, steer, cancel]
  if (apps) tools.push(createOpenAppTool(apps))
  return tools
}

/** The worker's reporting tools. */
export function createLiveWorkerTools(supervisor: TaskSupervisor): Tool[] {
  const report: Tool = {
    name: 'report_progress',
    description:
      'Report ONE fact about your task to the voice assistant as it happens: a finding (with evidence and ' +
      'confidence), progress, a phase change, or a blocker. Short and concrete — it may be spoken to the owner.',
    workspaces: LIVE_WORKSPACES,
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['finding', 'progress', 'phase', 'blocked'],
          description: 'finding = something you established; progress = what you are doing/done so far; phase = your stage changed; blocked = you cannot continue without help.'
        },
        summary: { type: 'string', description: 'The fact, in one sentence.' },
        phase: {
          type: 'string',
          enum: ['exploring', 'investigating', 'found_lead', 'verifying', 'confirmed', 'blocked', 'assembling', 'finalizing'],
          description: 'Your current stage (for kind=phase, or alongside progress).'
        },
        confidence: { type: 'number', description: 'For a finding: 0..1, how sure you are.' },
        importance: { type: 'number', description: '0..1, how much this matters to the goal.' },
        evidence: { type: 'string', description: 'Where it comes from: a URL, a file and line, a command output.' },
        next_step: { type: 'string', description: 'What you will do next. Optional.' },
        urgency: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'critical'],
          description: 'Only raise above low when the owner must hear it now (critical = safety or data loss).'
        }
      },
      required: ['kind', 'summary']
    },
    async run(input): Promise<ToolResult> {
      const summary = str(input.summary)
      if (!summary) return fail('Give `summary` — the fact in one sentence.')
      const kind = str(input.kind)
      const urgency = isInterruptLevel(input.urgency) ? input.urgency : undefined
      const phase = isLivePhase(input.phase) ? input.phase : undefined
      const evidence = str(input.evidence) || undefined
      const nextStep = str(input.next_step) || undefined
      let body: LiveEventBody
      if (kind === 'finding') {
        body = {
          type: 'FINDING',
          summary,
          importance: clamp01(input.importance, 0.6),
          confidence: clamp01(input.confidence, 0.5),
          ...(evidence ? { evidence } : {}),
          ...(nextStep ? { nextStep } : {}),
          ...(urgency ? { urgency } : {})
        }
      } else if (kind === 'blocked') {
        body = { type: 'BLOCKED', reason: summary, ...(urgency ? { urgency } : {}) }
      } else if (kind === 'phase') {
        if (!phase) return fail('kind "phase" needs `phase`.')
        body = { type: 'PHASE', phase, note: summary }
      } else {
        body = {
          type: 'PROGRESS',
          summary,
          ...(phase ? { phase } : {}),
          ...(typeof input.importance === 'number' ? { importance: clamp01(input.importance, 0.4) } : {}),
          ...(evidence ? { evidence } : {}),
          ...(nextStep ? { nextStep } : {}),
          ...(urgency ? { urgency } : {})
        }
      }
      const r = supervisor.report(runOf(input), body)
      if ('error' in r) return fail(r.error)
      return { text: 'Reported.' }
    }
  }

  const ask: Tool = {
    name: 'ask_parent',
    description:
      'Ask the voice assistant ONE question only the owner can answer (a preference, a choice between options, a ' +
      'missing detail). It WAITS until answered, so do independent work first when you can.',
    workspaces: LIVE_WORKSPACES,
    destructive: false,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One clear question.' },
        options: { type: 'array', items: { type: 'string' }, description: 'The choices, when there are a few.' },
        why: { type: 'string', description: 'Why you need it, in a few words. Optional.' }
      },
      required: ['question']
    },
    async run(input, signal): Promise<ToolResult> {
      const question = str(input.question)
      if (!question) return fail('Give `question`.')
      const outcome = await supervisor.ask(runOf(input), question, { options: strList(input.options), why: str(input.why) || undefined }, signal)
      if (!outcome.answered) return fail(`No answer: ${outcome.reason}.`)
      return { text: `Answer (${outcome.by === 'owner' ? 'from the owner' : 'from the voice assistant'}): ${outcome.answer}` }
    }
  }

  return [report, ask]
}

// ── open_app ────────────────────────────────────────────────────────────────

/** Rank installed apps against a spoken name. */
export function matchApps(apps: readonly AppEntry[], query: string): AppEntry[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const nq = norm(q)
  const exact = apps.filter((a) => norm(a.name) === nq)
  if (exact.length) return exact
  const prefix = apps.filter((a) => norm(a.name).startsWith(nq))
  if (prefix.length) return prefix
  const words = nq.split(' ').filter(Boolean)
  return apps.filter((a) => {
    const n = norm(a.name)
    return n.includes(nq) || words.every((w) => n.includes(w))
  })
}

function launchDesktopEntry(entry: AppEntry): Promise<boolean> {
  const attempts: Array<[string, string[]]> = [
    ['gio', ['launch', entry.id]],
    ['gtk-launch', [path.basename(entry.id, '.desktop')]]
  ]
  return new Promise((resolve) => {
    const tryNext = (i: number): void => {
      const next = attempts[i]
      if (!next) return resolve(false)
      let settled = false
      try {
        const child = spawn(next[0], next[1], { detached: true, stdio: 'ignore', env: scrubSecretEnv(process.env) })
        child.once('error', () => {
          if (settled) return
          settled = true
          tryNext(i + 1)
        })
        // A launcher that is still running (or exited 0) after a moment has handed
        // the app off; a non-zero exit means it could not launch this entry.
        child.once('exit', (code) => {
          if (settled) return
          settled = true
          if (code === 0) resolve(true)
          else tryNext(i + 1)
        })
        setTimeout(() => {
          if (settled) return
          settled = true
          child.unref()
          resolve(true)
        }, 1500).unref?.()
      } catch {
        if (!settled) {
          settled = true
          tryNext(i + 1)
        }
      }
    }
    tryNext(0)
  })
}

export function createOpenAppTool(apps: IAppIndexer): Tool {
  return {
    name: 'open_app',
    description:
      'Open an installed desktop application by name ("open Firefox", "start the calculator"). Launch only — to ' +
      'operate inside an app, delegate a task with the computer grant.',
    workspaces: LIVE_WORKSPACES,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'The app name as the owner said it, e.g. "firefox".' } },
      required: ['name']
    },
    async run(input): Promise<ToolResult> {
      const name = str(input.name)
      if (!name) return fail('Give `name` — which app to open.')
      let all = apps.list()
      if (all.length === 0) all = apps.refresh()
      const hits = matchApps(all, name)
      if (hits.length === 0) {
        const near = all
          .filter((a) => a.name.toLowerCase().includes(name.toLowerCase().slice(0, 3)))
          .slice(0, 5)
          .map((a) => a.name)
        return fail(`No installed app matches "${name}".${near.length ? ` Similar: ${near.join(', ')}.` : ''}`)
      }
      if (hits.length > 1 && hits.length <= 6 && hits[0]!.name.toLowerCase() !== name.toLowerCase()) {
        return fail(`Several apps match "${name}": ${hits.map((h) => h.name).join(', ')}. Which one?`)
      }
      const app = hits[0]!
      const ok = await launchDesktopEntry(app)
      return ok ? { text: `Opened ${app.name}.` } : fail(`Could not launch ${app.name}.`)
    }
  }
}
