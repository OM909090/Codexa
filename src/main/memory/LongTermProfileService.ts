import { randomUUID } from 'node:crypto'
import { report } from '../core/ErrorReporter'
import { createLogger } from '@shared/logger'
import { isOwnerWorkspace, type AgentEvent, type WorkspaceId } from '@shared/types'
import type { IEventBus, IProfileService, ProfileEntry, ProfileEntryKind, ProfilePersistence } from '../contracts'
import { redactSecretsInText } from '../security/EnvScrubber'
import { tokenService } from '../provider/TokenService'

const log = createLogger('memory:profile')

const KIND_COMMAND = 'command'
const KIND_CODING_STYLE = 'coding_style'
/** All long-term profile facts are the owner's, shared across their surfaces. */
const SCOPE = 'global'

const MAX_COMMANDS_SHOWN = 8
const MAX_STYLE_SHOWN = 12
const MAX_STYLE_CHARS = 200
/** Max tokens a command stem may occupy before it's dropped from the block. */
const PROFILE_CONTEXT_TOKEN_BUDGET = 400

/** Heading the long-term profile block is pinned under (kept stable for tests). */
export const PROFILE_HEADING = '## Your long-term profile (how you work)'

/** Owner surfaces only — a whatsapp contact never sees the owner's profile.
 *  Uses the SHARED owner predicate so this gate cannot drift from the knowledge
 *  ones (it previously omitted `studio`). */
const ownerFacing = isOwnerWorkspace

/**
 * Tier-2 LONG-TERM memory (the "how the owner works" profile). It unifies the
 * two long-term dimensions the app previously lacked, into ONE injected block:
 *
 *   • FREQUENTLY-USED COMMANDS — auto-captured from `run_command` tool calls off
 *     the bus, reduced to a secret-safe STEM (program + subcommand + flags; value
 *     args / quoted strings / paths dropped), frequency-counted, and ranked. So
 *     the agent learns the owner's muscle-memory commands (build, test, deploy).
 *   • CODING STYLE — short notes the owner records via `remember_coding_style`
 *     (e.g. "TypeScript strict", "2-space indent", "prefer vitest").
 *
 * General preferences / interests / projects still live in the knowledge graph
 * (KnowledgeExtractor's userPattern facts) — this service deliberately does NOT
 * duplicate that; it adds the missing command + coding-style dimensions and
 * renders them alongside so the long-term view is coherent. Degrades to a safe
 * no-op without a database (store === null).
 */
export class LongTermProfileService implements IProfileService {
  private unsub: (() => void) | null = null

  constructor(
    private readonly store: ProfilePersistence | null,
    bus: IEventBus
  ) {
    if (!store) {
      log.warn('no database; long-term profile disabled')
      return
    }
    // Auto-capture the owner's frequently-run commands off the ReAct loop.
    this.unsub = bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent))
  }

  dispose(): void {
    this.unsub?.()
    this.unsub = null
  }

  private onAgentEvent(ev: AgentEvent): void {
    if (ev.type !== 'tool_call' || ev.name !== 'run_command') return
    const command = typeof ev.input?.command === 'string' ? ev.input.command : ''
    if (command) this.recordCommand(command)
  }

  recordCommand(command: string): void {
    if (!this.store) return
    const stem = commandStem(command)
    if (!stem) return
    try {
      this.store.record({ id: randomUUID(), scope: SCOPE, kind: KIND_COMMAND, text: stem, norm: stem.toLowerCase(), now: Date.now() })
    } catch (err) {
      report({
        code: 'profile.command_capture_failed',
        source: 'memory',
        severity: 'warning',
        userMessage: 'A command could not be added to your long-term profile.',
        error: err,
        recoverable: true,
        notify: false
      })
    }
  }

  addCodingStyle(note: string): void {
    if (!this.store) return
    const text = (note || '').trim().slice(0, MAX_STYLE_CHARS)
    if (!text) return
    // Never persist a coding-style note that carries a secret.
    if (redactSecretsInText(text) !== text) return
    try {
      this.store.record({ id: randomUUID(), scope: SCOPE, kind: KIND_CODING_STYLE, text, norm: text.toLowerCase(), now: Date.now() })
    } catch (err) {
      report({
        code: 'profile.coding_style_save_failed',
        source: 'memory',
        severity: 'warning',
        userMessage: 'A coding-style preference could not be saved.',
        error: err,
        recoverable: true,
        notify: false
      })
    }
  }

  /**
   * Structured, frequency-ranked read for the recall gateway.
   *
   * NOTE: no workspace argument and therefore NO owner gate here — the caller
   * owns that decision, exactly as it does for the raw repositories. The gateway
   * gates the whole profile store behind `isOwnerWorkspace` before it ever calls
   * this, mirroring `contextFor`. Kept private-by-construction instead: the
   * entries themselves are already secret-scrubbed on write (`commandStem`
   * refuses a line carrying a secret, `addCodingStyle` refuses a note that
   * redacts), so there is no secret to leak even if a future caller forgets.
   */
  entries(kind: ProfileEntryKind, limit: number): ProfileEntry[] {
    if (!this.store) return []
    const dbKind = kind === 'command' ? KIND_COMMAND : KIND_CODING_STYLE
    const n = Math.max(1, Math.min(100, Math.floor(limit) || 1))
    try {
      return this.store.topByKind(SCOPE, dbKind, n).map((e) => ({ kind, text: e.text, count: e.count }))
    } catch (err) {
      log.warn(`profile entries read failed (${kind})`, err)
      return []
    }
  }

  contextFor(workspace: WorkspaceId): string {
    if (!this.store || !ownerFacing(workspace)) return ''
    let commands: string[] = []
    let styles: string[] = []
    try {
      commands = this.store.topByKind(SCOPE, KIND_COMMAND, MAX_COMMANDS_SHOWN).map((e) => e.text)
      styles = this.store.topByKind(SCOPE, KIND_CODING_STYLE, MAX_STYLE_SHOWN).map((e) => e.text)
    } catch {
      return ''
    }
    if (commands.length === 0 && styles.length === 0) return ''
    const lines = [PROFILE_HEADING]
    let used = tokenService.countText(PROFILE_HEADING)
    const push = (line: string): void => {
      const cost = tokenService.countText(line)
      if (used + cost > PROFILE_CONTEXT_TOKEN_BUDGET) return
      lines.push(line)
      used += cost
    }
    if (commands.length > 0) push(`Frequently used commands: ${commands.map((c) => `\`${c}\``).join(', ')}.`)
    if (styles.length > 0) push(`Coding style: ${styles.join('; ')}.`)
    return lines.length > 1 ? lines.join('\n') : ''
  }
}

/**
 * Reduce a raw shell command to a secret-safe, frequency-rankable STEM: the
 * program + its subcommand(s)/flags, dropping value arguments (quoted strings,
 * paths, assignments, URLs, long tokens) that are noisy and secret-prone. Skips
 * the command entirely when it carries a known secret shape. Returns null when
 * nothing safe/useful remains.
 */
function commandStem(raw: string): string | null {
  const cmd = (raw || '').trim()
  if (!cmd) return null
  const firstLine = (cmd.split('\n')[0] ?? '').trim()
  if (!firstLine) return null
  // If the line carries a secret, don't store it at all.
  if (redactSecretsInText(firstLine) !== firstLine) return null
  const tokens = firstLine.split(/\s+/)
  const stem: string[] = []
  for (const t of tokens) {
    if (stem.length >= 4) break
    // Stop at the first value-like token (quoted, path, assignment, url, long).
    if (/^['"]/.test(t) || t.includes('/') || t.includes('=') || /:\/\//.test(t) || t.length > 24) break
    stem.push(t)
  }
  if (stem.length === 0) return null
  return stem.join(' ').slice(0, 60) || null
}
