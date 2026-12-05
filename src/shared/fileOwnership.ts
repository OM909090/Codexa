/**
 * FILE OWNERSHIP — who may write which file during a concurrent task.
 *
 * WHY THIS EXISTS
 * ───────────────
 * Two agents working on the same repository can want the same file. Separate
 * Git worktrees stop them from clobbering each other ON DISK, but they do not
 * stop them from writing CONFLICTING CONTENT to the same logical file: agent A
 * rewrites `auth.ts` while agent B rewrites `auth.ts` differently, both
 * succeed in isolation, and the integration step then has a semantic conflict
 * that no textual merge can resolve.
 *
 * The registry makes the conflict VISIBLE before it happens: each task declares
 * the paths it may modify and the paths it must not, and the check runs at the
 * TOOL-EXECUTION layer — not in a prompt.
 *
 * WHY NOT A PROMPT
 * ────────────────
 * A prompt instruction is a REQUEST. The model can forget it, be talked out of
 * it by content it reads, or simply miscount a path. A check in the tool
 * executor is an ENFORCEMENT: the write is refused, the refusal is structured,
 * and the agent is told to record the dependency instead.
 *
 * PATH SEMANTICS
 * ──────────────
 * Patterns are matched against the path RELATIVE to the task's root, using
 * `/` separators, so a rule written once works on every platform. A pattern
 * matches a path when it equals the path, or when the path starts with the
 * pattern followed by `/` (so `src` covers `src/a.ts` and `src/deep/b.ts`).
 * A trailing `/*` in a pattern is equivalent to that prefix rule.
 */

/** A path pattern, relative to the task root, using `/` separators. */
export type PathPattern = string

/** A task's declared write scope. */
export interface FileOwnership {
  /** The task the scope belongs to. */
  taskId: string
  /** The agent within the task (empty for a top-level task). */
  agentId?: string
  /**
   * Paths the task MAY modify. Empty ⇒ unrestricted (the default for a task
   * that was not scoped).
   */
  allowedPaths: readonly PathPattern[]
  /**
   * Paths the task MUST NOT modify. Checked FIRST — a restricted path always
   * wins over an allowed one.
   */
  restrictedPaths: readonly PathPattern[]
  /**
   * Whether the task may change a SHARED interface (a public type, a
   * schema, a barrel export). Shared-interface changes are the ones that
   * produce semantic conflicts even when the files are disjoint, so a task
   * that touches them is flagged for integration review.
   */
  allowSharedInterfaceChanges: boolean
  /**
   * Absolute folders the scope never restricts (a team member's private folder
   * and its team's shared folder). Checked by the file tools on the RESOLVED
   * absolute path, before the project-relative patterns.
   */
  exemptRoots?: readonly string[]
  /**
   * What to do instead, stated in the refusal of a RESTRICTED path (e.g. which
   * subagent still owns it). Absent ⇒ the generic integration-owner advice.
   */
  note?: string
}

/**
 * The outcome of an ownership check.
 */
export interface OwnershipCheck {
  /** True when the task may write the path. */
  allowed: boolean
  /**
   * Why it was refused: a restricted path, or a path outside the allowed set.
   */
  reason?: 'restricted' | 'outside_allowed_scope'
  /** The path that was checked (relative, `/`-separated). */
  path?: string
  /**
   * A message the agent can act on: it names the conflict and says what to do
   * instead (record it, or ask for the scope to be widened).
   */
  message?: string
}

/**
 * Normalize a path to the canonical relative form used for matching.
 *
 * - Backslashes become `/` (so a Windows-authored rule matches on Linux).
 * - A leading `./` is removed.
 * - Duplicate separators collapse.
 * - A leading `/` is removed (paths are relative to the task root).
 * - `.` and empty segments are removed.
 * - `..` segments are COLLAPSED.
 *
 * WHY `..` IS COLLAPSED (it was not, and it mattered)
 * ──────────────────────────────────────────────────
 * The scope check ran on the path the MODEL supplied, while the write landed
 * on the RESOLVED path. With `..` kept verbatim, `src/other/../core/secret.ts`
 * matched an allow-list of `src` and resolved to `src/core/secret.ts` — a
 * path the task had been told was off limits. The scope was enforced against
 * a spelling rather than against the file, so any `..` segment defeated it.
 *
 * Collapsing `..` makes the check see the same path the write lands on. A
 * path that ESCAPES the root (`../../etc/passwd`) keeps its leading `..`, so
 * it still fails to match an in-scope pattern — and the tool layer's own jail
 * refuses it independently.
 */
export function normalizeOwnershipPath(p: string): string {
  const unified = p.replace(/\\/g, '/')
  const segments: string[] = []
  for (const raw of unified.split('/')) {
    if (raw === '' || raw === '.') continue
    if (raw === '..') {
      // Collapse into the previous segment — but never past the root. A path
      // that climbs above the root keeps a leading `..` so it can never match
      // an in-scope pattern.
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop()
      } else {
        segments.push('..')
      }
      continue
    }
    segments.push(raw)
  }
  return segments.join('/')
}

/**
 * Whether a normalized path matches a pattern.
 *
 * A pattern matches when:
 *   - it equals the path, OR
 *   - it is a prefix of the path followed by `/` (so `src` covers `src/a.ts`), OR
 *   - it ends with `/*` or `/**` and its prefix is a path-prefix of the path.
 *
 * A pattern of `*` or `**` matches everything.
 */
export function matchesPattern(pattern: PathPattern, normalizedPath: string): boolean {
  const p = normalizeOwnershipPath(pattern)
  if (p === '' || p === '*' || p === '**') return true
  if (p.endsWith('/*') || p.endsWith('/**')) {
    const prefix = p.slice(0, p.lastIndexOf('/'))
    if (prefix === '') return true
    return normalizedPath === prefix || normalizedPath.startsWith(prefix + '/')
  }
  if (normalizedPath === p) return true
  return normalizedPath.startsWith(p + '/')
}

/**
 * Check whether a task may write a path.
 *
 * The order matters: RESTRICTED wins over ALLOWED. A path in both lists is
 * refused — the restricted list is the owner's explicit "hands off" signal, so
 * an accidental overlap in the allowed list must not weaken it.
 *
 * An EMPTY allowed list means "unrestricted": the task was not scoped, so only
 * the restricted list applies. This keeps the default behaviour unchanged for
 * every existing task that does not declare a scope.
 */
export function checkOwnership(
  ownership: FileOwnership | null | undefined,
  relativePath: string
): OwnershipCheck {
  const path = normalizeOwnershipPath(relativePath)

  // No declared scope ⇒ unrestricted.
  if (!ownership) return { allowed: true, path }

  // RESTRICTED first — it always wins.
  for (const pattern of ownership.restrictedPaths) {
    if (matchesPattern(pattern, path)) {
      return {
        allowed: false,
        reason: 'restricted',
        path,
        message: ownership.note
          ? `Refused: "${path}" is outside your write scope right now. ${ownership.note}`
          : `Refused: "${path}" is outside your write scope — it is reserved for another task. ` +
            'Do not modify it. Record what needs to change there and let the ' +
            'integration owner apply it.'
      }
    }
  }

  // An empty allowed list means unrestricted (only the restricted list applies).
  if (ownership.allowedPaths.length === 0) return { allowed: true, path }

  for (const pattern of ownership.allowedPaths) {
    if (matchesPattern(pattern, path)) return { allowed: true, path }
  }

  // The NO_PROJECT_WRITES sentinel (`\0no-project-writes`, see TeamService)
  // is a pattern no real path matches, so it lands here — but never show the
  // raw sentinel (with its NUL byte) to the agent; it means "no project files".
  const displayable = ownership.allowedPaths.filter((p) => !p.includes('\u0000'))
  return {
    allowed: false,
    reason: 'outside_allowed_scope',
    path,
    message:
      displayable.length > 0
        ? `Refused: "${path}" is outside your write scope. You may modify only: ` +
          `${displayable.join(', ')}. ` +
          'Record what needs to change there and let the integration owner apply it.'
        : `Refused: "${path}" is outside your write scope — you own no project files. ` +
          'Do not modify the project; put your output in your private folder or the team folder, ' +
          'or declare the file with team_declare if you need to change it.'
  }
}

/**
 * The set of paths two tasks both claim.
 *
 * Used by the integration pipeline to flag a SEMANTIC conflict before a merge
 * is attempted: two tasks that touch the same file may both have succeeded
 * in isolation, and their changes will conflict at merge time.
 */
export function overlappingScopes(a: FileOwnership, b: FileOwnership): string[] {
  // An EMPTY allowed list means UNRESTRICTED (see checkOwnership), so it overlaps
  // everything the other task claims. Treating it as "claims nothing" reported
  // two unscoped tasks — the riskiest pair — as conflict-free.
  if (a.allowedPaths.length === 0 || b.allowedPaths.length === 0) return ['*']
  /** A pattern reduced to the directory/file prefix `matchesPattern` tests
   *  against: normalized, with a trailing `/*` or `/**` removed. '' = everything. */
  const base = (pattern: string): string => {
    const p = normalizeOwnershipPath(pattern)
    if (p === '*' || p === '**') return ''
    if (p.endsWith('/*') || p.endsWith('/**')) return p.slice(0, p.lastIndexOf('/'))
    return p
  }
  const out = new Set<string>()
  for (const pa of a.allowedPaths) {
    for (const pb of b.allowedPaths) {
      const ba = base(pa)
      const bb = base(pb)
      if (ba === '' || bb === '') return ['*']
      // Two patterns overlap when one is a prefix of the other.
      if (ba.startsWith(bb + '/') || bb.startsWith(ba + '/') || ba === bb) {
        out.add(pa === pb ? pa : `${pa} ∩ ${pb}`)
      }
    }
  }
  return [...out]
}
