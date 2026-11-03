/**
 * THE MIGRATION SUMMARIZER — the model writes the handover note.
 *
 * When the owner migrates a past session into the working session, the session's
 * work has to be CARRIED OVER: the next turn's model must know what that
 * session was doing, what it decided and what is left. The deterministic digest
 * (`migrationDigest.ts`) can only list the prompts, the files and the last
 * answers — it cannot say what the work MEANT.
 *
 * So the transcript is handed to the model itself, which writes the handover.
 * The deterministic digest stays as the FALLBACK: if the provider errors, times
 * out or returns nothing usable, the digest is injected instead and the
 * migration still succeeds. A migration must never be able to fail outright.
 *
 * Design constraints (the same ones the compaction summarizer respects):
 *  • the INPUT is bounded — a session's transcript can be megabytes, and the
 *    whole point of a handover is that it is SMALL;
 *  • no tools, reduced reasoning effort — this is a writing task, not a
 *    reasoning one, and a thinking model that spends its budget on tokens
 *    returns no prose;
 *  • the call is bounded by a timeout, and every failure path is typed so the
 *    caller can say WHY it fell back.
 */
import type { ChatMessage } from '@shared/types'
import type { IProviderService } from '../contracts'
import { createLogger } from '@shared/logger'

const log = createLogger('chat:migration-summary')

/** Max characters of the source transcript handed to the summarizer. */
const INPUT_CHAR_BUDGET = 60_000
/** Max characters kept per turn. */
const PER_TURN_CHARS = 2_000
/** Max characters of the produced handover (the note is re-sent every turn). */
const OUTPUT_CHAR_BUDGET = 4_000
/** How many of the owner's requests are quoted verbatim (the most important
 *  part of a handover: what the owner last asked for). */
const RECENT_USER_PROMPTS = 8

/** The reasoning efforts the summarizer tries, in order (see the compaction
 *  summarizer for the same reasoning: a thinking model can burn its whole
 *  output allowance on tokens and return no text at all). */
const SUMMARY_EFFORTS = ['low', 'off'] as const

export interface MigrationSummaryInput {
  /** A human name for the migrated session. */
  title: string
  /** The source session's transcript, oldest first. */
  messages: ChatMessage[]
}

export type MigrationSummaryOutcome =
  | { ok: true; summary: string; model?: string }
  | { ok: false; reason: string }

/** Render one turn compactly: role + truncated content + its tool trail. */
function renderTurn(m: ChatMessage): string {
  const parts: string[] = []
  const content = (m.content ?? '').trim()
  if (content) parts.push(`${m.role}: ${content.slice(0, PER_TURN_CHARS)}`)
  for (const use of m.toolUses ?? []) {
    const args = use.input ? ` ${JSON.stringify(use.input).slice(0, 300)}` : ''
    parts.push(`  → tool ${use.name}${args}`)
  }
  for (const res of m.toolResults ?? []) {
    const text = (res.content ?? '').toString().slice(0, 600)
    if (text) parts.push(`  ← result${res.isError ? ' (error)' : ''}: ${text}`)
  }
  return parts.join('\n')
}

/**
 * Render the transcript NEWEST-first into a bounded slice, then flip it back to
 * chronological. Newest-first admission keeps the most recent (most relevant)
 * turns when the budget binds; the owner's own requests are quoted separately
 * and unconditionally, so they can never be crowded out.
 */
function renderTranscript(messages: ChatMessage[]): string {
  const kept: string[] = []
  let used = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const turn = messages[i]
    if (!turn) continue
    const rendered = renderTurn(turn)
    if (!rendered) continue
    if (used + rendered.length > INPUT_CHAR_BUDGET && kept.length > 0) break
    kept.push(rendered)
    used += rendered.length + 1
  }
  return kept.reverse().join('\n')
}

/**
 * Ask the model to write the handover for a migrated session.
 *
 * Returns a typed outcome: the summary, or the reason it could not be written
 * (the caller then injects the deterministic digest instead).
 */
export async function summarizeMigration(
  provider: IProviderService,
  input: MigrationSummaryInput,
  signal: AbortSignal
): Promise<MigrationSummaryOutcome> {
  const transcript = renderTranscript(input.messages)
  const requests = input.messages
    .filter((m) => m.role === 'user' && (m.content ?? '').trim() && !m.toolResults?.length)
    .slice(-RECENT_USER_PROMPTS)
    .map((m) => `- ${(m.content ?? '').trim().replace(/\s+/g, ' ').slice(0, 400)}`)

  if (!transcript.trim() && requests.length === 0) {
    return { ok: false, reason: 'the session has no readable content to summarize' }
  }

  const system: ChatMessage = {
    role: 'system',
    content:
      'You are writing a HANDOVER between two sessions of an autonomous coding agent. ' +
      `A finished session ("${input.title.replace(/"/g, "'")}") is being migrated into a session that is already working. ` +
      'The working session has NEVER seen it, so your note is the only thing it will know about that work. ' +
      'Write a dense, factual handover so the next session can continue the work instead of starting blind. ' +
      'Rules: (1) state the GOAL of that session in one line; (2) say what was DONE, and what is STILL LEFT — ' +
      'the distinction matters more than anything else; (3) list the exact FILE PATHS that were touched and the key ' +
      'DECISIONS (with the reason for each); (4) carry the owner\'s most recent requests forward verbatim in spirit — ' +
      'the next turn has to continue exactly that work; (5) do NOT invent anything — only what appears below; ' +
      '(6) no preamble, no pleasantries, no meta-commentary, and do not address the reader. ' +
      `Keep it under ${OUTPUT_CHAR_BUDGET} characters — it is re-sent on EVERY future turn of the working session, ` +
      'so every word costs. Use exactly these markdown sections, omitting any that are empty:\n' +
      '**Goal:** <one line>\n' +
      '**What was done:** <bullet list>\n' +
      '**Files touched:** <comma-separated paths>\n' +
      '**Decisions:** <bullet list with the WHY>\n' +
      '**Still to do:** <bullet list>'
  }

  const user: ChatMessage = {
    role: 'user',
    content:
      (requests.length > 0
        ? `THE OWNER'S REQUESTS IN THAT SESSION (verbatim, newest last — these MUST survive into the handover):\n${requests.join('\n')}\n\n`
        : '') +
      `THAT SESSION'S TRANSCRIPT (oldest → newest):\n${transcript.trim() || '(none)'}`
  }

  let lastReason = 'the model returned no handover text'
  for (const effort of SUMMARY_EFFORTS) {
    if (signal.aborted) return { ok: false, reason: 'the migration was cancelled' }
    let text = ''
    let reasoningChars = 0
    let model: string | undefined
    let providerError: string | undefined
    try {
      for await (const ev of provider.stream([system, user], [], signal, { reasoningEffort: effort })) {
        if (signal.aborted) return { ok: false, reason: 'the migration was cancelled' }
        if (ev.type === 'text' && ev.text) text += ev.text
        else if (ev.type === 'reasoning' && ev.text) reasoningChars += ev.text.length
        else if (ev.type === 'usage' && ev.usage?.model) model = ev.usage.model
        else if (ev.type === 'error') {
          providerError = ev.message ?? 'provider stream error'
          break
        }
      }
    } catch (err) {
      providerError = err instanceof Error ? err.message : String(err)
    }

    if (providerError) {
      lastReason = `provider error: ${providerError}`
      log.warn('migration summary provider error', { effort, error: providerError })
      // A provider-level failure repeats identically at another effort.
      break
    }

    const summary = text.trim()
    if (summary.length >= 20) {
      return {
        ok: true,
        summary: summary.length > OUTPUT_CHAR_BUDGET ? summary.slice(0, OUTPUT_CHAR_BUDGET) : summary,
        ...(model ? { model } : {})
      }
    }

    lastReason =
      summary.length === 0
        ? reasoningChars > 0
          ? `the model produced ${reasoningChars} chars of thinking but no handover text (effort=${effort})`
          : `the model returned an empty completion (effort=${effort})`
        : `the model returned a ${summary.length}-char handover (effort=${effort})`
    log.warn('migration summary unusable', { reason: lastReason })
  }

  return { ok: false, reason: lastReason }
}
