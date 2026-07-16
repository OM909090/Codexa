import type { SettledStatus } from './dag'

/**
 * One subagent's settled outcome, carried faithfully from the worker back to
 * the parent. The parent reads these structured results directly (via
 * `spawnBatchDetailed`) rather than re-paraphrasing worker prose, which is what
 * keeps the "telephone game" out of the supervisor layer.
 */
export interface SubAgentResult {
  /** DAG node id (echoed so callers map a result back to their spec). */
  id: string
  /** Runtime subagent id (unique per run). */
  subAgentId: string
  role: string
  title: string
  status: SettledStatus
  summary: string
  /** Files the subagent actually WROTE (destructive tools only). */
  filesTouched: string[]
  error?: string
}

/**
 * Deterministic supervisor pass (no LLM): flag failures and file-edit conflicts
 * — the same file written by more than one subagent — so the parent can verify
 * concurrent writers didn't clobber each other. Returns human-readable warnings.
 */
export function supervise(results: SubAgentResult[]): string[] {
  const warnings: string[] = []

  const failed = results.filter((r) => r.status === 'failed')
  if (failed.length > 0) {
    warnings.push(`${failed.length} subagent(s) failed: ${failed.map((f) => f.title).join('; ')}`)
  }

  const fileToRoles = new Map<string, Set<string>>()
  for (const r of results) {
    for (const f of r.filesTouched) {
      const key = basename(f)
      if (!fileToRoles.has(key)) fileToRoles.set(key, new Set())
      fileToRoles.get(key)!.add(r.role)
    }
  }
  for (const [file, roles] of fileToRoles) {
    if (roles.size > 1) {
      warnings.push(`"${file}" was edited by multiple subagents (${[...roles].join(', ')}) — verify they didn't clobber each other.`)
    }
  }
  return warnings
}

/** Compact aggregate the parent receives as its tool_result. */
export function renderAggregate(
  results: SubAgentResult[],
  warnings: string[],
  artifacts: { name: string; version: number }[]
): string {
  const ok = results.filter((r) => r.status === 'completed').length
  const failed = results.length - ok
  const header = `Dispatched ${results.length} subagent${results.length === 1 ? '' : 's'} — ${ok} completed, ${failed} failed.`
  const lines = results.map((r) => {
    const icon = r.status === 'completed' ? '✔' : '✘'
    const files = r.filesTouched.length ? ` (files: ${r.filesTouched.slice(0, 6).map(basename).join(', ')})` : ''
    const body = r.status === 'completed' ? r.summary : `FAILED: ${r.error ?? 'unknown error'}`
    return `- ${icon} [${r.role}] ${r.title} — ${truncate(body, 500)}${files}`
  })
  const out = [header, ...lines]
  if (artifacts.length > 0) {
    out.push(`Shared artifacts (read with read_artifact): ${artifacts.map((a) => `${a.name} (v${a.version})`).join(', ')}.`)
  }
  if (warnings.length > 0) {
    out.push(`SUPERVISOR — review before continuing:\n${warnings.map((w) => `- ⚠ ${w}`).join('\n')}`)
  }
  return out.join('\n')
}

/** Last path segment of a file path (cross-platform). */
export function basename(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

/** Collapse whitespace and cap length with an ellipsis. */
export function truncate(s: string, max: number): string {
  const clean = (s || '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}
