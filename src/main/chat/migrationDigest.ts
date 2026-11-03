import type { ChatMessage } from '@shared/types'

/**
 * THE MIGRATION DIGEST — "what happened in that session", in a form the
 * working session can read.
 *
 * When the owner migrates a past session, its transcript is compressed into a
 * short note: the prompts that drove it, the files it touched, and what it
 * concluded. That note is appended to the working session's context, so the
 * agent continues with the earlier work in view instead of starting blind.
 *
 * It is a DIGEST, not a paraphrase: it is built from the transcript itself, so
 * it cannot invent anything, cannot fail, and costs nothing.
 */

/** How many prompts the digest lists (the rest are summarised as a count). */
const MAX_PROMPTS = 12
/** How many final answers it keeps. */
const MAX_ANSWERS = 4
/** How long each quoted piece may be. */
const MAX_QUOTE = 600

/** Truncate a quote for the digest. */
function clip(text: string, max = MAX_QUOTE): string {
  const flat = text.trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** The verb for a tool, for the "files touched" list. */
const TOOL_VERBS: Record<string, string> = {
  write_file: 'wrote',
  edit_file: 'edited',
  edit_many: 'edited',
  apply_patch: 'patched',
  create_file: 'created',
  delete_file: 'deleted',
  read_file: 'read',
  run_command: 'ran'
}

/**
 * Build the note that carries one session's work into another.
 *
 * @param messages The source session's transcript.
 * @param title    A human name for the source session.
 */
export function buildMigrationDigest(messages: ChatMessage[], title: string): string {
  const prompts: string[] = []
  const files = new Map<string, string>()
  const answers: string[] = []

  for (const m of messages) {
    if (m.role === 'user' && !(m.toolResults && m.toolResults.length > 0)) {
      const text = m.content.trim()
      if (text) prompts.push(clip(text, 300))
      continue
    }
    for (const t of m.toolUses ?? []) {
      const input = t.input ?? {}
      const p = typeof input.path === 'string' ? input.path : ''
      if (p) files.set(p, TOOL_VERBS[t.name] ?? t.name)
    }
    if (m.role === 'assistant' && m.content.trim()) answers.push(m.content.trim())
  }

  const lines: string[] = []
  lines.push(`[Migrated from the earlier session "${title}" — context only, not a new request.]`)
  if (prompts.length > 0) {
    lines.push('')
    lines.push('What was asked:')
    prompts.slice(0, MAX_PROMPTS).forEach((p, i) => lines.push(`${i + 1}. ${p}`))
    if (prompts.length > MAX_PROMPTS) lines.push(`…and ${prompts.length - MAX_PROMPTS} more request(s).`)
  }
  if (files.size > 0) {
    lines.push('')
    lines.push('Files it touched:')
    for (const [p, verb] of files) lines.push(`- ${verb} ${p}`)
  }
  if (answers.length > 0) {
    lines.push('')
    lines.push('What it concluded:')
    for (const a of answers.slice(-MAX_ANSWERS)) lines.push(`- ${clip(a)}`)
  }
  lines.push('')
  lines.push('Treat the above as background: the current request takes priority.')
  return lines.join('\n')
}
