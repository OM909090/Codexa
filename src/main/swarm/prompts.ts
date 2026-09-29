import { CAPABILITY_LABEL } from './toolPolicy'
import type { SwarmAgent } from '@shared/swarm'

/**
 * Prompts for swarm agents.
 *
 * These are deliberately short. The previous implementation stacked seven
 * pseudo-formal blocks that said "do not fabricate" three different ways, then
 * told the agent both to "decide and proceed" and to run a five-point
 * self-check before returning. Repetition does not increase compliance; it
 * increases token cost and gives a model contradictory instructions to pick
 * between. What actually reduces fabrication is removing the *incentive* to
 * fabricate:
 *
 *   • The agent is told exactly what it can and cannot do (its resolved tool
 *     list), so it never invents a capability to explain a gap.
 *   • It is told its scope and given that scope's real file map, so it never
 *     guesses at file names.
 *   • It is told that its summary is read by name against `filesRead` /
 *     `filesWritten` — which the runtime records from actual tool calls, not from
 *     the agent's prose — so an invented claim is visibly contradicted.
 *   • It has a real place to put partial work (the shared document), so
 *     "unfinished" is a reportable outcome rather than something to paper over.
 */

/** The stable system prompt for one agent. Cheap to cache: no per-step content. */
export function agentSystemPrompt(agent: SwarmAgent, root: string, goal: string): string {
  const caps = agent.capabilities.map((c) => CAPABILITY_LABEL[c]).join(', ')
  const lines: string[] = [
    `You are one agent in a swarm working on a single codebase. Your role: ${agent.role}.`,
    `SWARM GOAL: ${goal}`,
    `PROJECT ROOT: ${root} — every path you use is relative to it.`,
    `YOUR WORKING SCOPE: \`${agent.scope}\`. Read anything you need to understand your task, but only ` +
      `change files inside your scope. Another agent owns the rest.`,
    `YOU CAN: ${caps}. Your tools are exactly: ${agent.tools.join(', ')}. There are no others — if a task ` +
      `needs something you were not given, record that in the shared document and stop.`,
    'COORDINATION: the swarm shares one append-only progress document. Write to it with `swarm_note` when ' +
      'you learn something another agent needs, make a decision, or finish a unit of work — not for every ' +
      'step. Read it with `swarm_read_doc` before duplicating work. Peers\u2019 updates are handed to you ' +
      'automatically as they happen; treat them as established fact.',
    'Your summary is checked against the files you actually read and wrote, which the runtime records from ' +
      'your tool calls. Report what happened, including what you could not finish.'
  ]
  return lines.join('\n\n')
}

/** The per-task brief: the objective, the map, and what upstream produced. */
export function agentTaskPrompt(input: {
  agent: SwarmAgent
  scopeBrief: string
  upstream: string
  docDigest: string
}): string {
  const { agent, scopeBrief, upstream, docDigest } = input
  const parts: string[] = [`TASK\n${agent.task.trim()}`, scopeBrief]

  if (upstream) parts.push(upstream)
  if (docDigest) parts.push(docDigest)

  parts.push(
    'WHEN YOU ARE DONE, stop calling tools and reply with:\n' +
      '1. what you found or changed, with the real file paths;\n' +
      '2. anything a peer or the orchestrator must know;\n' +
      '3. what is still open, if anything.\n' +
      'If you cannot make progress, say so and why — a blocked report is useful; an invented result is not.'
  )
  return parts.join('\n\n')
}

/**
 * Context handed to an agent that is being RESUMED by its owner.
 *
 * A subagent's provider transcript is not replayed verbatim on resume. Tool-use
 * and tool-result blocks must stay exactly paired for every major provider, and a
 * transcript reassembled from a bounded, possibly-truncated history is the fastest
 * route to a hard 400 mid-run. So the agent is instead given the durable facts —
 * what it concluded, what it actually touched, and how it ended — and it still
 * holds the tools to re-read anything it needs. That degrades gracefully where a
 * replay would fail outright.
 */
export function resumeBrief(input: {
  agent: SwarmAgent
  /** The owner's new instruction — the reason this resume is happening. */
  instruction: string
}): string {
  const { agent, instruction } = input
  const parts: string[] = [
    'YOU ARE BEING RESUMED. You already worked this task once and stopped; the ' +
      'owner has now sent you a new instruction. Continue from what you already ' +
      'established rather than starting over.'
  ]

  if (agent.summary) parts.push(`WHAT YOU REPORTED LAST TIME:\n${collapse(agent.summary, 1200)}`)
  if (agent.error) parts.push(`HOW YOUR LAST ATTEMPT ENDED:\n${collapse(agent.error, 400)}`)
  if (agent.filesWritten.length > 0) {
    parts.push(`FILES YOU CHANGED:\n${agent.filesWritten.slice(0, 20).join('\n')}`)
  }
  if (agent.filesRead.length > 0) {
    parts.push(`FILES YOU READ (re-read any you need — do not assume the contents):\n${agent.filesRead.slice(0, 20).join('\n')}`)
  }

  parts.push(`THE OWNER'S NEW INSTRUCTION — this takes priority:\n${collapse(instruction, 4000)}`)
  return parts.join('\n\n')
}

/** What a dependent inherits from the agents it declared a dependency on. */
export function upstreamBrief(
  upstream: ReadonlyArray<{ role: string; status: string; summary?: string; filesWritten: string[] }>
): string {
  if (upstream.length === 0) return ''
  const rows = upstream.map((u) => {
    const files = u.filesWritten.length > 0 ? ` (changed: ${u.filesWritten.slice(0, 8).join(', ')})` : ''
    return `- ${u.role} [${u.status}]: ${collapse(u.summary ?? 'no summary reported', 400)}${files}`
  })
  return `UPSTREAM AGENTS you depend on have finished:\n${rows.join('\n')}`
}

/**
 * The orchestrator-facing aggregate for a settled batch.
 *
 * Status comes from the runtime, and evidence (files touched, document writes)
 * is printed alongside each claim so the parent can see when an agent reported
 * success without touching anything.
 */
export function renderBatchReport(agents: readonly SwarmAgent[], docRev: number): string {
  const done = agents.filter((a) => a.status === 'done')
  const failed = agents.filter((a) => a.status === 'failed')
  const skipped = agents.filter((a) => a.status === 'skipped')

  const head =
    `Swarm batch settled — ${done.length} done, ${failed.length} failed` +
    (skipped.length > 0 ? `, ${skipped.length} skipped (a dependency failed)` : '') +
    `. Shared document is at revision ${docRev}.`

  const rows = agents.map((a) => {
    const mark = a.status === 'done' ? '+' : a.status === 'skipped' ? '·' : '!'
    const evidence: string[] = []
    if (a.filesRead.length > 0) evidence.push(`read ${a.filesRead.length}`)
    if (a.filesWritten.length > 0) evidence.push(`wrote ${a.filesWritten.slice(0, 6).join(', ')}`)
    if (a.docWrites > 0) evidence.push(`${a.docWrites} doc entr${a.docWrites === 1 ? 'y' : 'ies'}`)
    const tail = evidence.length > 0 ? ` — [${evidence.join('; ')}]` : ' — [touched nothing]'
    const body = a.status === 'done' ? collapse(a.summary ?? '', 500) : `${a.status.toUpperCase()}: ${a.error ?? 'no reason recorded'}`
    return `${mark} ${a.id} [${a.role}] ${body}${tail}`
  })

  const noEvidence = done.filter((a) => a.filesRead.length === 0 && a.filesWritten.length === 0 && a.docWrites === 0)
  const warn =
    noEvidence.length > 0
      ? `\nVERIFY: ${noEvidence.map((a) => a.id).join(', ')} reported done without reading, writing, or recording ` +
        `anything. Check their claims before relying on them.`
      : ''

  const conflicts = findConflicts(agents)
  const conflictNote =
    conflicts.length > 0
      ? `\nCONFLICT: ${conflicts
          .map((c) => `${c.file} was written by ${c.agents.join(' and ')}`)
          .join('; ')} — confirm they did not overwrite each other.`
      : ''

  return `${head}\n${rows.join('\n')}${warn}${conflictNote}`
}

/**
 * Files written by more than one agent, compared by FULL repo-relative path.
 *
 * The previous implementation compared basenames, so `api/index.ts` and
 * `ui/index.ts` were reported as a conflict on every run while a genuine clash
 * reached through two different relative paths was missed.
 */
export function findConflicts(agents: readonly SwarmAgent[]): Array<{ file: string; agents: string[] }> {
  const byFile = new Map<string, Set<string>>()
  for (const a of agents) {
    for (const f of a.filesWritten) {
      const set = byFile.get(f) ?? new Set<string>()
      set.add(a.id)
      byFile.set(f, set)
    }
  }
  return [...byFile.entries()]
    .filter(([, set]) => set.size > 1)
    .map(([file, set]) => ({ file, agents: [...set] }))
}

function collapse(s: string, max: number): string {
  const one = (s || '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}
