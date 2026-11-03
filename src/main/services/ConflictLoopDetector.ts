/**
 * CONFLICT / EDIT-LOOP DETECTION
 *
 * Agents get stuck. The common shapes:
 *
 *   • the same patch is applied over and over because the agent keeps reading
 *     a stale version of the file;
 *   • task A reverts task B's change, and B re-applies it, forever;
 *   • a stale patch keeps failing because the target moved on;
 *   • two agents keep rewriting the same shared interface in incompatible ways;
 *   • a merge keeps failing for the same reason.
 *
 * Left alone these burn tokens, produce conflicting work, and end with a
 * confusing "failed" instead of a clear "blocked — a human must look at this".
 *
 * WHAT THIS IS NOT
 * ────────────────
 * A retry counter. Counting every failure would block legitimate work: a
 * formatter that rewrites the same file three times, a generated file that is
 * rebuilt, a test that fails twice for different reasons. The signal here is
 * the FINGERPRINT — a hash of WHAT was attempted — so only genuinely
 * repetitive, identical attempts count. Two different patches to the same file
 * are two different attempts, not a loop.
 *
 * THE POLICY
 * ──────────
 *   • A TRANSIENT failure (a locked file, a busy port) is retried — that is
 *     the tool layer's job, not this module's.
 *   • A STALE patch is NEVER retried without re-reading: the caller must
 *     re-read the file, which produces a NEW fingerprint.
 *   • After `MAX_IDENTICAL_ATTEMPTS` identical failures the task is BLOCKED
 *     and the owner is told exactly what to look at.
 *   • A task that reverts another task's change is flagged separately: that
 *     is a semantic conflict, not a mechanical loop.
 */

/** How many identical attempts are allowed before the task is blocked. */
export const MAX_IDENTICAL_ATTEMPTS = 3

/** The kinds of attempt the detector tracks. */
export type AttemptKind =
  | 'patch_rejected'
  | 'stale_revision'
  | 'scope_violation'
  | 'merge_conflict'
  | 'reverted_peer'

/** One recorded attempt. */
export interface Attempt {
  kind: AttemptKind
  /** The file or resource the attempt touched. */
  target: string
  /** A hash of the attempt's content — the loop signal. */
  fingerprint: string
  /** The task that made the attempt. */
  taskId: string
  /** Epoch ms. */
  at: number
}

/** The detector's verdict for a task. */
export interface LoopVerdict {
  /** True when the task should stop and be escalated. */
  blocked: boolean
  /** How many identical attempts were seen for the current fingerprint. */
  attempts: number
  /** The fingerprint that tripped the guard. */
  fingerprint?: string
  /** The target that tripped the guard. */
  target?: string
  /** A message the owner can act on. */
  message?: string
}

/**
 * The detector.
 *
 * One instance per app; the state is small (a bounded map of fingerprints).
 */
export class ConflictLoopDetector {
  /** fingerprint key → the attempt count. */
  private readonly counts = new Map<string, number>()
  /** fingerprint key → the last attempt (for the message). */
  private readonly last = new Map<string, Attempt>()
  /** The last content each task produced for a target — used to spot a revert. */
  private readonly lastByTaskTarget = new Map<string, string>()
  /**
   * The maximum number of tracked fingerprints. A long session would otherwise
   * grow this map without bound; the oldest entries are dropped first.
   */
  private static readonly MAX_TRACKED = 500

  /**
   * Record an attempt and return the verdict.
   *
   * A stale revision is treated as "must re-read": it is counted, but the
   * message tells the caller to re-read rather than to retry blindly.
   */
  record(attempt: Attempt): LoopVerdict {
    const key = `${attempt.taskId}:${attempt.kind}:${attempt.target}:${attempt.fingerprint}`
    const count = (this.counts.get(key) ?? 0) + 1
    // REFRESH the insertion order. `Map.set()` on an existing key does NOT
    // move it to the end — so a key the agent is actively retrying stayed the
    // OLDEST entry, and the FIFO eviction below removed exactly the key whose
    // counter was climbing toward the threshold. The guard then never fired:
    // the third identical attempt started again from 1.
    this.counts.delete(key)
    this.counts.set(key, count)
    this.last.delete(key)
    this.last.set(key, attempt)
    this.evictIfNeeded()

    if (count < MAX_IDENTICAL_ATTEMPTS) {
      return { blocked: false, attempts: count }
    }

    const message =
      attempt.kind === 'stale_revision'
        ? `Blocked: the same stale patch to "${attempt.target}" was rejected ${count} times. The file keeps changing under the task — re-read it and rebuild the change from the current content, or ask the owner to resolve the concurrent edit.`
        : `Blocked: the identical attempt on "${attempt.target}" failed ${count} times in a row. Retrying the same thing will not help — change the approach or escalate to the owner.`

    return { blocked: true, attempts: count, fingerprint: attempt.fingerprint, target: attempt.target, message }
  }

  /**
   * Record a successful attempt — clears the counter for that target.
   *
   * A success means the agent moved on, so the previous failures no longer
   * describe its current behaviour.
   *
   * EVERY KIND IS CLEARED for the target, not just the one passed in. The
   * callers did not reliably know which kind had been recorded (a success may
   * follow a stale-revision failure), so they passed a placeholder — and the
   * placeholder never matched, so the counter survived a success. A task that
   * failed twice, succeeded, then hit the same failure once more was blocked
   * even though it had demonstrably made progress.
   */
  recordSuccess(taskId: string, _kind: AttemptKind, target: string): void {
    const prefix = `${taskId}:`
    const suffix = `:${target}:`
    for (const key of [...this.counts.keys()]) {
      if (key.startsWith(prefix) && key.includes(suffix)) {
        this.counts.delete(key)
        this.last.delete(key)
      }
    }
  }

  /**
   * Notice that a task produced a version of a target.
   *
   * THE REVERT CASE: a task writes a version of a file that ANOTHER task had
   * produced earlier. That is a revert of the peer's work — a semantic
   * conflict the tool layer cannot see, because each write is individually
   * valid (the file existed, the snippet matched, nothing was stale).
   *
   * The comparison is against EVERY OTHER task's last version of the same
   * target, not against the writing task's own history: a task that never
   * touched the file before is exactly the one most likely to clobber a peer's
   * change by accident.
   */
  recordChange(taskId: string, target: string, fingerprint: string): LoopVerdict {
    this.lastByTaskTarget.set(`${taskId}:${target}`, fingerprint)
    // Did a PEER produce this exact version earlier?
    const peer = this.findPeerWithFingerprint(target, fingerprint, taskId)
    if (!peer) return { blocked: false, attempts: 1 }
    return {
      blocked: false,
      attempts: 1,
      message: `"${target}" was changed by "${taskId}" back to a version "${peer}" had produced. That may revert the other task's work — reconcile the two changes before integrating.`
    }
  }

  /**
   * The number of identical attempts recorded for a task+target.
   *
   * Exposed so a UI can show "3 failed attempts" without parsing messages.
   */
  attemptCount(taskId: string, kind: AttemptKind, target: string, fingerprint: string): number {
    return this.counts.get(`${taskId}:${kind}:${target}:${fingerprint}`) ?? 0
  }

  /** Forget a task's state (called when the task is settled). */
  forget(taskId: string): void {
    for (const key of [...this.counts.keys()]) {
      if (key.startsWith(`${taskId}:`)) {
        this.counts.delete(key)
        this.last.delete(key)
      }
    }
    for (const key of [...this.lastByTaskTarget.keys()]) {
      if (key.startsWith(`${taskId}:`)) this.lastByTaskTarget.delete(key)
    }
    // (The prefix check is exact: a task id is a UUID or a slug, and the
    // separator after it is unambiguous.)
  }

  /**
   * Find a task other than `except` that produced `fingerprint` for `target`.
   */
  private findPeerWithFingerprint(target: string, fingerprint: string, except: string): string | null {
    for (const [key, value] of this.lastByTaskTarget) {
      if (value !== fingerprint) continue
      // The key is `${taskId}:${target}` — split on the FIRST colon only, so a
      // target that itself contains a colon is still matched exactly.
      const sep = key.indexOf(':')
      if (sep < 0) continue
      const taskId = key.slice(0, sep)
      const keyTarget = key.slice(sep + 1)
      if (taskId === except) continue
      if (keyTarget !== target) continue
      return taskId
    }
    return null
  }

  /**
   * Drop the least important entries when the tracked map grows past its bound.
   *
   * TWO rules, both learned the hard way:
   *   1. The LOWEST counters are evicted first. A key with a high counter is
   *      an agent actively looping — evicting it resets the count and lets the
   *      loop continue forever. Those keys are NEVER evicted.
   *   2. `lastByTaskTarget` is pruned too. It was unbounded, because only
   *      `forget()` pruned it and `forget()` had no call sites — so a long
   *      session grew one entry per (task, file) for the life of the process.
   */
  private evictIfNeeded(): void {
    // Bound the peer-revert map by the same limit.
    while (this.lastByTaskTarget.size > ConflictLoopDetector.MAX_TRACKED) {
      const oldest = this.lastByTaskTarget.keys().next()
      if (oldest.done) break
      this.lastByTaskTarget.delete(oldest.value)
    }
    if (this.counts.size <= ConflictLoopDetector.MAX_TRACKED) return
    const excess = this.counts.size - ConflictLoopDetector.MAX_TRACKED
    // Evict the LOWEST counters first, and never a key at/over the threshold.
    const candidates = [...this.counts.entries()]
      .filter(([, c]) => c < MAX_IDENTICAL_ATTEMPTS)
      .sort((a, b) => a[1] - b[1])
    let removed = 0
    for (const [key] of candidates) {
      this.counts.delete(key)
      this.last.delete(key)
      if (++removed >= excess) break
    }
    // If every key is hot, the map is allowed to exceed the bound rather than
    // lose the keys that are about to trip the guard.
  }
}
