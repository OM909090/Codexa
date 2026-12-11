import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { createLogger } from '@shared/logger'
import type { WorkspaceId } from '@shared/types'

const log = createLogger('schedule')

/**
 * Self-wake scheduler — the agent's personal cron. A {@link ScheduledWake} says
 * "at `fireAt`, re-invoke me in `workspace` with `prompt`" — a task the agent
 * wrote for its FUTURE self (a reminder, a follow-up, a periodic check). One-shot
 * unless `everyMs` is set, in which case it re-arms after each fire.
 *
 * Design for testability + robustness:
 *   • the firing decision is a single {@link SchedulerService.tick} that fires
 *     every wake whose `fireAt` has passed — directly callable with an injected
 *     clock, so the whole behaviour is unit-testable WITHOUT real timers;
 *   • production just drives `tick()` on a poll interval that is armed ONLY while
 *     wakes exist (no idle timer), which also sidesteps setTimeout's ~24.8-day
 *     overflow for far-future wakes;
 *   • wakes are DURABLE (a JSON file under the app data dir) and re-armed on
 *     startup, so a scheduled follow-up survives a restart — an overdue one-shot
 *     fires on the first tick after launch.
 *   • the run ledger (every fire: who scheduled it, where it ran, how long it
 *     took, what came out) is ALSO durable, so the Control Room audit trail
 *     survives a restart instead of resetting to empty.
 *
 * This lives under `src/main/schedule` (NOT `src/main/cron`, which a guard test
 * keeps empty) and adds NO Dashboard surface — it is an agent capability, wired
 * to a `schedule_wake` tool, not a UI feature.
 */
export interface ScheduledWake {
  id: string
  workspace: WorkspaceId
  /** Conversation lane to fire into (a chat id / JID); omitted ⇒ the target
   *  workspace's default lane. */
  conversationId?: string
  /** The self-authored task the wake runs (it runs with no other context). */
  prompt: string
  label?: string
  createdAt: number
  /** Next epoch-ms time this wake fires. */
  fireAt: number
  /** Recurring interval in ms; undefined ⇒ one-shot. */
  everyMs?: number
  lastFiredAt?: number
  /** Task that created this wake (the scheduling turn) — the "who" audit. */
  creatorTaskId?: string
}

/** Durable backing store for scheduled wakes (JSON file in prod; a fake in tests). */
export interface SchedulerStore {
  load(): ScheduledWake[]
  save(wakes: ScheduledWake[]): void
}

export interface CreateWakeInput {
  workspace: WorkspaceId
  conversationId?: string
  prompt: string
  label?: string
  /** Fire once after this many ms from now. */
  delayMs?: number
  /** Fire once at this absolute epoch-ms time. */
  at?: number
  /** Recurring: fire every this-many ms (floored at {@link MIN_EVERY_MS}). */
  everyMs?: number
  /** Task that scheduled this wake (the scheduling turn) — the "who" audit. */
  creatorTaskId?: string
}

/** The narrow surface the `schedule_wake` tool depends on (keeps the tool testable). */
export interface IScheduler {
  create(input: CreateWakeInput): ScheduledWake
  list(workspace?: WorkspaceId): ScheduledWake[]
  cancel(id: string): boolean
  /** Run ledger for the Control Room audit trail (newest first). */
  runs(limit?: number): ScheduleRun[]
}

/** Durable backing store for the run ledger (JSON file in prod; a fake in tests). */
export interface RunLedgerStore {
  load(): ScheduleRun[]
  save(runs: ScheduleRun[]): void
}

export interface SchedulerDeps {
  /** Deliver a due wake (prod: chat.start). Best-effort; a throw/reject is caught.
   *  May resolve the chat task id + session so the run ledger can link fire → task → session. */
  fire: (wake: ScheduledWake) => unknown
  /** Durable store for wakes. Omit ⇒ in-memory only (lost on restart). */
  store?: SchedulerStore
  /** Durable store for the run ledger. Omit ⇒ in-memory only (lost on restart). */
  runStore?: RunLedgerStore
  /** Called after create/cancel/fire/settle so the Control Room re-pulls. */
  onChanged?: () => void
  /** Injectable clock (tests). */
  now?: () => number
  /** Poll granularity in ms (default 15s; floored at 1s). Armed only while wakes exist. */
  pollMs?: number
  /** Injectable timer primitives (tests). Default to the globals. */
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>
  clearInterval?: (h: ReturnType<typeof setInterval>) => void
}

/** A recurring wake fires at most once a minute; a one-shot at least a second out. */
export const MIN_EVERY_MS = 60_000
export const MIN_DELAY_MS = 1_000
/** DoS caps: max active wakes per workspace and max prompt length (16 KB). */
export const MAX_WAKES_PER_WORKSPACE = 50
export const MAX_PROMPT_LENGTH = 16_384

/** One fired wake: who scheduled it, where it ran, what came out. Bounded ring. */
export interface ScheduleRun {
  id: string
  /** The wake that fired (stable across recurring fires). */
  wakeId: string
  workspace: WorkspaceId
  conversationId?: string
  /** The user prompt the wake ran (self-contained task text). */
  prompt: string
  label?: string
  /** When the wake fired. */
  firedAt: number
  /** The chat task id, when the fire callback reports one. */
  taskId?: string
  /** Durable session the run's turn bound to (drill-down target). */
  sessionId?: string
  /** Task that created the wake (the scheduling turn) — the "who" audit. */
  creatorTaskId?: string
  /** Outcome once known: set when the run's turn settles. */
  status?: 'running' | 'done' | 'error'
  /** Terminal detail: assistant reply excerpt, completion, or error text. */
  output?: string
  resolvedAt?: number
  /** Wall-clock run time (resolvedAt - firedAt) once settled. */
  durationMs?: number
  /** Terminal stop reason (the agent done reason) when known. */
  reason?: string
}

/** Drift threshold beyond which an overdue wake logs a sleep/hibernation warning. */
export const SLEEP_DRIFT_WARN_MS = 60_000

/** Cap on retained run records (bounded ring, newest kept). */
export const MAX_SCHEDULE_RUNS = 200

export class SchedulerService implements IScheduler {
  private wakes: ScheduledWake[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  /** Run ledger (newest last internally, served newest-first). Bounded ring. */
  private runLog: ScheduleRun[] = []
  private readonly now: () => number
  private readonly pollMs: number
  private readonly setIntervalFn: (fn: () => void, ms: number) => ReturnType<typeof setInterval>
  private readonly clearIntervalFn: (h: ReturnType<typeof setInterval>) => void

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? ((): number => Date.now())
    this.pollMs = Math.max(1_000, deps.pollMs ?? 15_000)
    this.setIntervalFn =
      deps.setInterval ??
      ((fn, ms): ReturnType<typeof setInterval> => {
        const handle = setInterval(fn, ms)
        ;(handle as { unref?: () => void }).unref?.()
        return handle
      })
    this.clearIntervalFn = deps.clearInterval ?? ((h): void => clearInterval(h))
  }

  /** Load persisted wakes + run ledger, arm the poll, and fire anything already
   *  overdue (a one-shot whose time passed while the app was closed). Call once
   *  at startup. */
  start(): void {
    try {
      this.wakes = this.deps.store?.load() ?? []
    } catch (err) {
      log.warn('failed to load scheduled wakes', err)
      this.wakes = []
    }
    try {
      const loaded = this.deps.runStore?.load() ?? []
      this.runLog = Array.isArray(loaded) ? loaded.filter(isValidRun).slice(-MAX_SCHEDULE_RUNS) : []
    } catch (err) {
      log.warn('failed to load schedule run ledger', err)
      this.runLog = []
    }
    this.arm()
    if (this.wakes.some((w) => w.fireAt <= this.now())) this.tick()
  }

  create(input: CreateWakeInput): ScheduledWake {
    const prompt = (input.prompt ?? '').trim()
    if (!prompt) throw new Error('a scheduled wake needs a prompt (what your future self should do)')
    if (prompt.length > MAX_PROMPT_LENGTH) {
      throw new Error(`scheduled wake prompt exceeds maximum length of ${MAX_PROMPT_LENGTH} characters`)
    }
    const workspaceCount = this.wakes.filter((w) => w.workspace === input.workspace).length
    if (workspaceCount >= MAX_WAKES_PER_WORKSPACE) {
      throw new Error(`workspace "${input.workspace}" already has the maximum of ${MAX_WAKES_PER_WORKSPACE} active scheduled wakes`)
    }
    const now = this.now()
    const everyMs = normalizeEveryMs(input.everyMs)
    // fireAt: an explicit `at` wins; else now+delayMs; else (recurring with no
    // start given) one interval out.
    let fireAt: number
    if (typeof input.at === 'number' && Number.isFinite(input.at)) {
      fireAt = Math.max(now + MIN_DELAY_MS, Math.round(input.at))
    } else if (typeof input.delayMs === 'number' && Number.isFinite(input.delayMs)) {
      fireAt = now + Math.max(MIN_DELAY_MS, Math.round(input.delayMs))
    } else if (everyMs !== undefined) {
      fireAt = now + everyMs
    } else {
      throw new Error('specify when to fire: delayMs, at (epoch ms), or everyMs')
    }
    const wake: ScheduledWake = {
      id: randomUUID(),
      workspace: input.workspace,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      prompt,
      ...(input.label ? { label: input.label.slice(0, 120) } : {}),
      createdAt: now,
      fireAt,
      ...(everyMs !== undefined ? { everyMs } : {}),
      ...(input.creatorTaskId ? { creatorTaskId: input.creatorTaskId } : {}),
    }
    this.wakes.push(wake)
    this.persist()
    this.arm()
    this.notifyChanged()
    return wake
  }

  list(workspace?: WorkspaceId): ScheduledWake[] {
    const all = [...this.wakes].sort((a, b) => a.fireAt - b.fireAt)
    return workspace ? all.filter((w) => w.workspace === workspace) : all
  }

  cancel(id: string): boolean {
    const before = this.wakes.length
    this.wakes = this.wakes.filter((w) => w.id !== id)
    const removed = this.wakes.length < before
    if (removed) {
      this.persist()
      this.arm()
      this.notifyChanged()
    }
    return removed
  }

  /** Run ledger for the Control Room audit trail (newest first, bounded). */
  runs(limit = 100): ScheduleRun[] {
    const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100
    return this.runLog.slice(-n).reverse()
  }

  /**
   * Mark a fired run settled once its turn completes. Matches explicit `runId`
   * first; otherwise locates the LATEST running record by `taskId` (or `wakeId`
   * when no taskId is provided) so an older hung run never steals settlement
   * from the current run. Best-effort: unknown ids are ignored, never throw.
   */
  settleRun(
    id: { runId?: string; taskId?: string; wakeId?: string },
    outcome: { status: 'done' | 'error'; output?: string; reason?: string },
  ): void {
    try {
      let rec: ScheduleRun | undefined
      if (id.runId) {
        rec = this.runLog.find((r) => r.id === id.runId && r.status === 'running')
      } else {
        for (let i = this.runLog.length - 1; i >= 0; i--) {
          const r = this.runLog[i]
          if (!r || r.status !== 'running') continue
          if ((id.taskId && r.taskId === id.taskId) || (!id.taskId && id.wakeId && r.wakeId === id.wakeId)) {
            rec = r
            break
          }
        }
      }
      if (!rec) return
      rec.status = outcome.status
      if (outcome.output) rec.output = outcome.output.slice(0, 2000)
      if (outcome.reason) rec.reason = outcome.reason.slice(0, 120)
      rec.resolvedAt = this.now()
      rec.durationMs = Math.max(0, rec.resolvedAt - rec.firedAt)
      this.persistRuns()
      this.notifyChanged()
    } catch (err) {
      log.warn('failed to settle schedule run', err)
    }
  }

  /** Record one fire in the bounded run ledger. */
  private recordRun(wake: ScheduledWake, taskId?: string, sessionId?: string): void {
    try {
      this.runLog.push({
        id: randomUUID(),
        wakeId: wake.id,
        workspace: wake.workspace,
        ...(wake.conversationId ? { conversationId: wake.conversationId } : {}),
        prompt: wake.prompt,
        ...(wake.label ? { label: wake.label } : {}),
        firedAt: this.now(),
        ...(taskId ? { taskId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(wake.creatorTaskId ? { creatorTaskId: wake.creatorTaskId } : {}),
        status: 'running',
      })
      if (this.runLog.length > MAX_SCHEDULE_RUNS) {
        this.runLog.splice(0, this.runLog.length - MAX_SCHEDULE_RUNS)
      }
      this.persistRuns()
      this.notifyChanged()
    } catch (err) {
      log.warn('failed to record schedule run', err)
    }
  }

  /**
   * Fire every wake whose time has passed; re-arm recurring ones (advancing past
   * any missed slots) and drop one-shots. Returns the wakes that fired. Directly
   * callable in tests; the poll interval simply calls this.
   */
  tick(): ScheduledWake[] {
    const now = this.now()
    const due = this.wakes.filter((w) => w.fireAt <= now)
    if (due.length === 0) return []
    for (const w of due) {
      const driftMs = now - w.fireAt
      if (driftMs >= SLEEP_DRIFT_WARN_MS) {
        log.warn('scheduled wake fired overdue (sleep/hibernation drift)', {
          wakeId: w.id,
          label: w.label,
          workspace: w.workspace,
          driftMs
        })
      }
      try {
        const res = this.deps.fire(w) as unknown
        // The fire callback may report the chat task id + session (sync return
        // or promise); record the run either way so the ledger never misses a
        // fire. Task → session binding resolves lazily at IPC read time too, so
        // a missing sessionId here is backfilled, not lost.
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          void (res as Promise<{ taskId?: string; sessionId?: string } | void>)
            .then((r) =>
              this.recordRun(
                w,
                typeof r === 'object' && r ? (r as { taskId?: string }).taskId : undefined,
                typeof r === 'object' && r ? (r as { sessionId?: string }).sessionId : undefined,
              ),
            )
            .catch((err) => {
              log.warn('scheduled wake fire failed', err)
              this.recordRun(w)
            })
        } else {
          const r = res as { taskId?: string; sessionId?: string } | void
          this.recordRun(
            w,
            typeof r === 'object' && r ? r.taskId : undefined,
            typeof r === 'object' && r ? r.sessionId : undefined,
          )
        }
      } catch (err) {
        log.warn('scheduled wake fire threw', err)
        this.recordRun(w)
      }
      w.lastFiredAt = now
    }
    this.wakes = this.wakes.filter((w) => {
      if (!due.includes(w)) return true
      // Re-normalize the interval HERE too, not just on load: a wake can also
      // reach `this.wakes` from an injected store that skipped sanitizing.
      const everyMs = normalizeEveryMs(w.everyMs)
      if (everyMs !== undefined) {
        w.everyMs = everyMs
        // Arithmetic catch-up instead of `while (next <= now) next += everyMs`.
        // That loop only terminates for a POSITIVE interval — a negative one
        // (which a hand-edited/corrupt store file could carry, since the load
        // guard never validated `everyMs`) walked `next` further into the past
        // forever, hanging the main process inside start()'s overdue tick before
        // the first window appeared. `missed` is ≥ 1 because fireAt ≤ now, so
        // fireAt always advances strictly past now — same result, in O(1), with
        // no reachable non-terminating path.
        const missed = Math.floor((now - w.fireAt) / everyMs) + 1
        w.fireAt = w.fireAt + missed * everyMs
        return true
      }
      return false // one-shot: done, drop it
    })
    this.persist()
    this.arm()
    return due
  }

  dispose(): void {
    if (this.timer) {
      this.clearIntervalFn(this.timer)
      this.timer = null
    }
  }

  /** Run the poll ONLY while wakes exist — no idle timer. */
  private arm(): void {
    const hasWakes = this.wakes.length > 0
    if (hasWakes && !this.timer) {
      this.timer = this.setIntervalFn(() => this.tick(), this.pollMs)
    } else if (!hasWakes && this.timer) {
      this.clearIntervalFn(this.timer)
      this.timer = null
    }
  }

  private persist(): void {
    try {
      this.deps.store?.save(this.wakes)
    } catch (err) {
      log.warn('failed to persist scheduled wakes', err)
    }
  }

  private persistRuns(): void {
    try {
      this.deps.runStore?.save(this.runLog.slice(-MAX_SCHEDULE_RUNS))
    } catch (err) {
      log.warn('failed to persist schedule run ledger', err)
    }
  }

  private notifyChanged(): void {
    try {
      this.deps.onChanged?.()
    } catch (err) {
      log.warn('schedule onChanged threw', err)
    }
  }
}

/**
 * JSON-file store under the app data dir.
 *
 * DATA SAFETY. A load failure used to be `catch { return [] }`, and the service
 * then `persist()`s its in-memory list on the next mutation — so ONE unreadable
 * or truncated file turned into the PERMANENT loss of every scheduled wake the
 * user had, with nothing but a swallowed exception to show for it.
 *
 * Two independent protections now apply:
 *   • the write is atomic (temp + rename), so a crash mid-write can no longer
 *     produce the truncated file in the first place; and
 *   • a file that is present but cannot be read as a wake array is QUARANTINED
 *     (renamed to `<file>.corrupt-<timestamp>`) before `[]` is returned, so the
 *     original bytes survive on disk and are recoverable by hand. Only then is
 *     the empty list safe to hand back.
 *
 * The failure is also reported loudly rather than swallowed: losing the user's
 * reminders is exactly the kind of thing that must never be silent.
 */
export function createFileSchedulerStore(filePath: string): SchedulerStore {
  /** Move an unusable file aside so the caller's empty list cannot overwrite it.
   *  Returns the quarantine path, or null if it could not be moved (in which case
   *  the original is still untouched — we just could not rename it). */
  const quarantine = (why: string, err?: unknown): string | null => {
    const dest = `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
    try {
      renameSync(filePath, dest)
      log.error(
        `scheduled wakes could not be read (${why}) — the file has been moved to ${dest} so it is not overwritten. ` +
          'Scheduled reminders will not fire until it is repaired or removed.',
        err,
      )
      return dest
    } catch (renameErr) {
      log.error(
        `scheduled wakes could not be read (${why}) AND could not be moved aside — refusing to treat this as "no wakes".`,
        err,
        renameErr,
      )
      return null
    }
  }

  return {
    load(): ScheduledWake[] {
      if (!existsSync(filePath)) return [] // fresh install — genuinely no wakes
      let raw: string
      try {
        raw = readFileSync(filePath, 'utf8')
      } catch (err) {
        // Unreadable (permissions, I/O). Do NOT quarantine: a rename would very
        // likely fail too, and an unreadable file is not necessarily a corrupt
        // one. Report and hand back empty — persist() may still overwrite it,
        // which is why the message says so explicitly.
        log.error(`scheduled wakes file ${filePath} could not be read — reminders will not fire this session.`, err)
        return []
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        quarantine('not valid JSON', err)
        return []
      }
      if (!Array.isArray(parsed)) {
        quarantine(`expected an array, found ${typeof parsed}`)
        return []
      }
      const valid = parsed.filter(isValidWake)
      if (valid.length !== parsed.length) {
        // Individual malformed entries are dropped on purpose (they cannot be
        // fired), but the count is surfaced — this used to be silent, so a
        // schema change could quietly discard every wake and look like success.
        log.warn(
          `dropped ${parsed.length - valid.length} of ${parsed.length} scheduled wakes that no longer match the expected shape`,
        )
      }
      return valid.map(sanitizeWake)
    },
    save(wakes: ScheduledWake[]): void {
      mkdirSync(dirname(filePath), { recursive: true })
      // ATOMIC (temp file + rename), the same pattern ConfigService.write uses.
      // A bare writeFileSync truncates the real file first, so a crash / power
      // loss mid-write left a half-written — and therefore unparseable — array,
      // and load()'s catch turns that into ZERO wakes: every scheduled follow-up
      // silently gone. rename(2) is atomic on the same filesystem, so a reader
      // only ever sees the complete old file or the complete new one.
      const tmp = `${filePath}.${process.pid}.tmp`
      try {
        writeFileSync(tmp, JSON.stringify(wakes, null, 2), 'utf8')
        renameSync(tmp, filePath)
      } catch (err) {
        // Don't leave the partial temp file behind to accumulate; surface the
        // original failure to persist().
        try {
          unlinkSync(tmp)
        } catch (cleanupErr) {
          if ((cleanupErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            log.warn(`could not remove the partial scheduled-wakes temp file ${tmp}:`, cleanupErr)
          }
        }
        throw err
      }
    },
  }
}

/**
 * JSON-file store for the run ledger under the app data dir. Same atomic-write
 * + quarantine discipline as the wake store: a corrupt ledger is moved aside,
 * never silently zeroed, so run history is never lost without a trace.
 */
export function createFileRunLedgerStore(filePath: string): RunLedgerStore {
  const quarantine = (why: string, err?: unknown): string | null => {
    const dest = `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
    try {
      renameSync(filePath, dest)
      log.error(
        `schedule run ledger could not be read (${why}) — moved to ${dest} so it is not overwritten.`,
        err,
      )
      return dest
    } catch (renameErr) {
      log.error(
        `schedule run ledger could not be read (${why}) AND could not be moved aside.`,
        err,
        renameErr,
      )
      return null
    }
  }

  return {
    load(): ScheduleRun[] {
      if (!existsSync(filePath)) return []
      let raw: string
      try {
        raw = readFileSync(filePath, 'utf8')
      } catch (err) {
        log.error(`schedule run ledger file ${filePath} could not be read.`, err)
        return []
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        quarantine('not valid JSON', err)
        return []
      }
      if (!Array.isArray(parsed)) {
        quarantine(`expected an array, found ${typeof parsed}`)
        return []
      }
      const valid = parsed.filter(isValidRun)
      if (valid.length !== parsed.length) {
        log.warn(
          `dropped ${parsed.length - valid.length} of ${parsed.length} schedule runs that no longer match the expected shape`,
        )
      }
      return valid.slice(-MAX_SCHEDULE_RUNS)
    },
    save(runs: ScheduleRun[]): void {
      mkdirSync(dirname(filePath), { recursive: true })
      const tmp = `${filePath}.${process.pid}.tmp`
      try {
        writeFileSync(tmp, JSON.stringify(runs.slice(-MAX_SCHEDULE_RUNS), null, 2), 'utf8')
        renameSync(tmp, filePath)
      } catch (err) {
        try {
          unlinkSync(tmp)
        } catch (cleanupErr) {
          if ((cleanupErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            log.warn(`could not remove the partial run-ledger temp file ${tmp}:`, cleanupErr)
          }
        }
        throw err
      }
    },
  }
}

/**
 * Clamp a recurring interval to a finite value at or above {@link MIN_EVERY_MS},
 * or `undefined` (⇒ one-shot) when it is missing, not a number, non-finite, or
 * non-positive. This is the single gate for every `everyMs` ingress — tool input,
 * `create()`, and the persisted store — because a non-positive interval used to
 * make the catch-up advance in {@link SchedulerService.tick} unable to terminate.
 */
function normalizeEveryMs(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined
  return Math.max(MIN_EVERY_MS, Math.round(v))
}

/** Normalize a wake that came off disk: the interval is untrusted input. */
function sanitizeWake(w: ScheduledWake): ScheduledWake {
  const everyMs = normalizeEveryMs(w.everyMs)
  if (everyMs === w.everyMs) return w
  const { everyMs: _dropped, ...rest } = w
  return everyMs === undefined ? rest : { ...rest, everyMs }
}

function isValidWake(w: unknown): w is ScheduledWake {
  if (!w || typeof w !== 'object') return false
  const r = w as Record<string, unknown>
  return (
    typeof r.id === 'string' &&
    typeof r.prompt === 'string' &&
    typeof r.fireAt === 'number' &&
    Number.isFinite(r.fireAt) &&
    typeof r.workspace === 'string'
  )
}

function isValidRun(r: unknown): r is ScheduleRun {
  if (!r || typeof r !== 'object') return false
  const v = r as Record<string, unknown>
  return (
    typeof v.id === 'string' &&
    typeof v.wakeId === 'string' &&
    typeof v.prompt === 'string' &&
    typeof v.firedAt === 'number' &&
    Number.isFinite(v.firedAt) &&
    typeof v.workspace === 'string'
  )
}
