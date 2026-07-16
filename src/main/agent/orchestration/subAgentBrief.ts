import type { SubAgentSpec } from '../../contracts'

/**
 * System prompt for one subagent: persona + autonomy + verify-don't-assert.
 * Kept short — the concrete objective, success bar, and return condition live
 * in the per-task brief ({@link buildTaskPrompt}) so this stays stable across
 * every subagent regardless of task.
 */
export function buildSystemPrompt(role: string, cwd: string): string {
  const lines = [
    `You are a focused SUBAGENT working as: ${role}.`,
    'A parent orchestrator dispatched you to complete ONE scoped task in an isolated context and report ' +
      'back. Work autonomously: decide and proceed rather than asking for clarification. Before each tool ' +
      'call, state in one sentence what you are about to do, then do it.',
    'VERIFY, do not assert: only claim an action you actually performed via a tool this turn. If a tool ' +
      'fails, adapt and try another approach.'
  ]
  if (cwd) lines.push(`WORKING DIRECTORY: your file/shell/search tools resolve against \`${cwd}\`. Use relative paths.`)
  return lines.join('\n\n')
}

/**
 * The per-task brief handed to a subagent — a lean, outcome-first pseudo-formal
 * specification (long-horizon-prompting). It states the objective and an
 * explicit success predicate, enumerates outcomes that do NOT count, lists hard
 * constraints, gives a short failure-mode self-check, and gates the return on a
 * concrete artifact + faithful summary. Deliberately concise: it carries the
 * outcome and the bar, and leaves the path to the model.
 */
export function buildTaskPrompt(spec: SubAgentSpec, upstreamContext = ''): string {
  const parts: string[] = []

  const objective = spec.goal?.trim()
    ? `OBJECTIVE\n${spec.task.trim()}\n(Goal: ${spec.goal.trim()})`
    : `OBJECTIVE\n${spec.task.trim()}`
  parts.push(objective)

  parts.push(
    'SUCCESS — done only when all hold:\n' +
      '- the objective is achieved and confirmed by a tool action you ran this turn (not assumed);\n' +
      '- any reusable output (a spec, plan, or result) is saved with write_artifact for dependent agents.'
  )

  parts.push(
    'DOES NOT COUNT (keep working — none of these is success):\n' +
      '- a plan or description of the work instead of the work;\n' +
      '- partial work that leaves the objective unmet;\n' +
      '- narrowing the objective to an easier sub-case;\n' +
      '- claiming a change or result you did not perform via a tool this turn.'
  )

  const constraints = (spec.constraints ?? []).map((c) => c.trim()).filter(Boolean)
  const hard = [
    ...constraints,
    'Stay within this subtask. Do not spawn subagents; do not ask the parent for clarification — decide and proceed.'
  ]
  parts.push(`CONSTRAINTS (hard):\n${hard.map((c) => `- ${c}`).join('\n')}`)

  const context = [spec.context?.trim(), upstreamContext.trim()].filter(Boolean).join('\n\n')
  if (context) parts.push(`CONTEXT\n${context}`)

  parts.push(
    'BEFORE RETURNING, self-check:\n' +
      '- did a tool actually confirm the change (re-read / build / test), or am I assuming?\n' +
      '- did I break a public signature other code imports?\n' +
      '- is my summary faithful — real files and decisions, no invented results?'
  )

  parts.push(
    'RETURN\n' +
      'When SUCCESS holds, stop WITHOUT calling a tool and give a concise summary: what changed (files), key ' +
      'decisions, and the artifact name(s) you wrote. If you cannot finish, say so plainly and report exactly ' +
      'how far you got — never fabricate completion.'
  )

  return parts.join('\n\n')
}

/** A short display title derived from a task string. */
export function deriveTitle(task: string): string {
  const t = (task || '').trim().replace(/\s+/g, ' ')
  return t.length > 64 ? `${t.slice(0, 61)}…` : t || 'Subtask'
}
