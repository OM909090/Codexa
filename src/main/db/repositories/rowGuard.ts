import { createLogger } from '@shared/logger'

const log = createLogger('db:row')

/**
 * The single, greppable signal for "a persisted row could not be decoded".
 *
 * Every repository parses JSON/BLOB columns defensively so one corrupt row can
 * never crash a read. Previously each of those catches was bodyless, so a
 * silently-unreadable row was indistinguishable from an absent one: a knowledge
 * node whose props no longer parse, an embedding whose vector byte-length went
 * odd, a plan that lost its todo list — all vanished with no trace at all.
 *
 * Behaviour is unchanged (the caller still gets its fallback); the difference is
 * that the failure now lands in the persisted trace at `debug`, so `grep
 * 'db:row'` on `codexa.log` answers "is anything in my database undecodable?".
 * `debug` deliberately keeps it off the console — a corrupt row is a data
 * quality signal, not an operational alarm.
 */
export function corruptRow<T>(where: string, err: unknown, fallback: T): T {
  log.debug(`undecodable row in ${where}:`, err)
  return fallback
}

/**
 * Report a best-effort maintenance write (a ring-buffer prune, an index refresh)
 * that failed. These must never abort the caller — but a prune that has been
 * failing for months is exactly how a table grows without bound unnoticed, so it
 * is surfaced at `warn`.
 */
export function maintenanceFailed(what: string, err: unknown): void {
  log.warn(`database maintenance step "${what}" failed — retained data may grow unbounded:`, err)
}
