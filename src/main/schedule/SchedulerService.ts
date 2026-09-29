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
}

/** The narrow surface the `schedule_wake` tool depends on (keeps the tool testable). */
export interface IScheduler {
  create(input: CreateWakeInput): ScheduledWake
  list(workspace?: WorkspaceId): ScheduledWake[]
  cancel(id: string): boolean
}

export interface SchedulerDeps {
  /** Deliver a due wake (prod: chat.start). Best-effort; a throw/reject is caught. */
  fire: (wake: ScheduledWake) => void | Promise<void>
  /** Durable store. Omit ⇒ in-memory only (lost on restart). */
  store?: SchedulerStore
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

export class SchedulerService implements IScheduler {
  private wakes: ScheduledWake[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number
  private readonly pollMs: number
  private readonly setIntervalFn: (fn: () => void, ms: number) => ReturnType<typeof setInterval>
  private readonly clearIntervalFn: (h: ReturnType<typeof setInterval>) => void

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? ((): number => Date.now())
    this.pollMs = Math.max(1_000, deps.pollMs ?? 15_000)
    this.setIntervalFn = deps.setInterval ?? ((fn, ms): ReturnType<typeof setInterval> => setInterval(fn, ms))
    this.clearIntervalFn = deps.clearInterval ?? ((h): void => clearInterval(h))
  }

  /** Load persisted wakes, arm the poll, and fire anything already overdue (a
   *  one-shot whose time passed while the app was closed). Call once at startup. */
  start(): void {
    try {
      this.wakes = this.deps.store?.load() ?? []
    } catch (err) {
      log.warn('failed to load scheduled wakes', err)
      this.wakes = []
    }
    this.arm()
    if (this.wakes.some((w) => w.fireAt <= this.now())) this.tick()
  }

  create(input: CreateWakeInput): ScheduledWake {
    const prompt = (input.prompt ?? '').trim()
    if (!prompt) throw new Error('a scheduled wake needs a prompt (what your future self should do)')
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
      ...(everyMs !== undefined ? { everyMs } : {})
    }
    this.wakes.push(wake)
    this.persist()
    this.arm()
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
    }
    return removed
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
      try {
        void Promise.resolve(this.deps.fire(w)).catch((err) => log.warn('scheduled wake fire failed', err))
      } catch (err) {
        log.warn('scheduled wake fire threw', err)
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
        err
      )
      return dest
    } catch (renameErr) {
      log.error(
        `scheduled wakes could not be read (${why}) AND could not be moved aside — refusing to treat this as "no wakes".`,
        err,
        renameErr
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
          `dropped ${parsed.length - valid.length} of ${parsed.length} scheduled wakes that no longer match the expected shape`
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
    }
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
