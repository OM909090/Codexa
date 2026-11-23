import type { IConfigService, IProviderService } from '../../contracts'
import type { ModelInfo } from '@shared/ipc'
import { usableContextWindow, contextFillPct } from '@shared/contextFill'
import { swallow } from '@shared/swallow'

/**
 * In-chat control commands shared by the Telegram and WhatsApp bridges.
 *
 * ── Why this is a module and not two copies ──────────────────────────────────
 * `/model` and `/context` are the same feature on both channels, but the bridges
 * are otherwise completely independent classes with different transports, id types
 * (numeric chat id vs JID) and command surfaces (grammY `bot.command` vs no
 * parsing at all). Putting the LOGIC here — parsing, model resolution, report
 * rendering — leaves each bridge with nothing but its own authorization check and
 * its own send call, so the two can never drift apart in behaviour.
 *
 * ── What these commands are for ──────────────────────────────────────────────
 * The desktop has a model dropdown and a context meter in the composer. Over a
 * chat there is no UI at all, so an owner working from their phone previously had
 * no way to see which model was answering, switch to a stronger or cheaper one
 * mid-task, or tell how close the conversation was to compaction. These two
 * commands are that UI.
 *
 * ── Scope of `/model`: it is GLOBAL, deliberately ────────────────────────────
 * `ProviderService.resolveModel()` reads `settings.provider.model` for every
 * surface, and `IChatService.start` has no per-conversation model parameter — so
 * switching here switches the desktop too. That is stated plainly in the reply
 * rather than hidden, because the alternative (threading a per-conversation
 * override through ChatService, the Orchestrator and the session store) is a much
 * larger change than the command itself, and a silent half-implementation would be
 * worse than an honest global switch.
 *
 * It takes effect on the NEXT message with no reset needed: the Orchestrator and
 * ContextAssembler both re-read the model's vision flag and context window per
 * turn precisely so a mid-conversation switch applies immediately.
 */

/** A parsed leading slash command. */
export interface ChatCommand {
  /** Lowercased command word without the slash (e.g. `model`). */
  name: string
  /** Everything after the command word, trimmed ('' when none). */
  arg: string
}

/** Commands the bridges handle in-band. Anything else is a normal message. */
export const CHAT_COMMANDS = ['model', 'context'] as const

/**
 * Parse a leading slash command, or null when the text is a normal message.
 *
 * Accepts Telegram's `/model@BotName` addressing form (Telegram appends the bot
 * username in groups, and a command that ignores that suffix silently stops
 * working the moment the bot is added to a group).
 */
export function parseChatCommand(raw: string): ChatCommand | null {
  const text = (raw ?? '').trim()
  if (!text.startsWith('/')) return null
  const match = /^\/([A-Za-z_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(text)
  if (!match) return null
  const name = (match[1] ?? '').toLowerCase()
  if (!name) return null
  return { name, arg: (match[2] ?? '').trim() }
}

/** True when `name` is a command these helpers implement. */
export function isChatCommand(name: string): boolean {
  return (CHAT_COMMANDS as readonly string[]).includes(name)
}

/** How many models a listing reply names before it asks for a narrower filter.
 *  A provider like OpenRouter serves hundreds; a chat bubble holds a handful. */
const MAX_LISTED_MODELS = 12

/**
 * Handle `/model`.
 *
 *  • no argument      → report the active model and how to change it.
 *  • an argument      → switch when it identifies exactly one chat model,
 *                       otherwise list the candidates (or say nothing matched).
 *
 * Never throws: a provider that cannot list models still gets a useful reply,
 * because failing to enumerate must not stop the owner from SETTING a model id
 * they already know.
 */
export async function handleModelCommand(
  deps: { provider: IProviderService; config: IConfigService },
  arg: string
): Promise<string> {
  const active = deps.config.get().provider.model.trim()
  let models: ModelInfo[] = []
  let listError = ''
  try {
    models = chatModels(await deps.provider.listModels())
  } catch (err) {
    listError = err instanceof Error ? err.message : String(err)
  }

  if (!arg) return describeActiveModel(deps, active, models, listError)

  const query = arg.toLowerCase()
  // An EXACT name always wins over substring matching, so a model whose id is a
  // PREFIX of other ids stays selectable — without this, `/model gpt-4o` is
  // ambiguous against `gpt-4o-mini` and can never be chosen at all.
  //
  // "Exact" is checked against the bare model name as well as the full id, because
  // provider ids are namespaced (`openai/gpt-4o`) while the owner types the short
  // name they actually see. Matching only the full id made the short form
  // permanently ambiguous, which is the form a human on a phone will always use.
  const exact = models.find((m) => m.id.toLowerCase() === query || bareId(m.id) === query)
  const matches = exact ? [exact] : models.filter((m) => modelMatches(m, query))

  if (matches.length === 0) {
    // The registry may be unavailable or incomplete while the id is still valid,
    // so an unmatched argument that LOOKS like a model id is accepted rather than
    // refused — refusing would make the command useless exactly when it is most
    // needed (a provider whose /models endpoint is down).
    if (looksLikeModelId(arg)) {
      deps.config.save({ provider: { model: arg } })
      return `Model set to ${arg}. (Not in the model list${listError ? ' — could not load it' : ''}, so I could not verify it.) Applies from your next message.`
    }
    const hint = models.length > 0 ? ` Send /model to see what is available.` : ''
    return `No model matches "${arg}".${hint}`
  }

  if (matches.length > 1) {
    const shown = matches.slice(0, MAX_LISTED_MODELS)
    const more = matches.length - shown.length
    return [
      `${matches.length} models match "${arg}" — send /model with a more specific name:`,
      ...shown.map((m) => `• ${m.id}${m.id === active ? '  (current)' : ''}`),
      more > 0 ? `…and ${more} more.` : ''
    ]
      .filter((line) => line.length > 0)
      .join('\n')
  }

  const picked = matches[0]
  if (!picked) return `No model matches "${arg}".`
  if (picked.id === active) return `Already on ${picked.id}.`
  deps.config.save({ provider: { model: picked.id } })
  return `Switched to ${picked.id}${describeCapabilities(picked)}. Applies from your next message.`
}

/**
 * The last `context_breakdown` seen for a conversation — the input `/context`
 * renders. Mirrors the fields the renderer's context meter uses so both surfaces
 * report the same number.
 */
export interface ContextSnapshot {
  contextWindow: number
  /** USABLE context capacity (window - reserved output - safety margin). */
  usableContext?: number
  compactionThreshold: number
  historyTokens: number
  historyTrigger: number
  systemPrompt: number
  memory: number
  skills: number
  tools: number
  mcp: number
  /** Per-source tool cost (e.g. `mcp:rea`), from `context_breakdown`. Optional so
   *  older snapshots stay valid. */
  toolSources?: Record<string, number>
  /** The lazy groups / MCP selectors currently active for this conversation. */
  activeGroups?: string[]
  /** When this snapshot was captured, for the "as of" note. */
  at: number
}

/**
 * Render `/context`.
 *
 * The FILL percentage is measured against the USABLE ceiling (the compaction
 * threshold), not the raw window — see `@shared/contextFill`. A bar against the
 * raw window can never reach 100% because the reply allowance, system prompt,
 * memory blocks and tool schemas are all reserved first, which is what makes a
 * naive gauge look stuck in the eighties and then compact anyway.
 */
export function renderContextReport(snapshot: ContextSnapshot | undefined, model: string): string {
  if (!snapshot) {
    return (
      'No context reading yet — send me a real message first, then /context. ' +
      `(Model: ${model || 'not set'}.)`
    )
  }
  const usable =
    typeof snapshot.usableContext === 'number' &&
    Number.isFinite(snapshot.usableContext) &&
    snapshot.usableContext > 0
      ? Math.min(
          Math.floor(snapshot.usableContext),
          snapshot.contextWindow > 0 ? Math.floor(snapshot.contextWindow) : Math.floor(snapshot.usableContext)
        )
      : usableContextWindow(snapshot.contextWindow, snapshot.compactionThreshold)
  const overhead = snapshot.systemPrompt + snapshot.memory + snapshot.skills + snapshot.tools
  const used = overhead + snapshot.historyTokens
  const pct = contextFillPct(used, usable)
  const lines = [
    `Context: ${pct}% full — ${fmt(used)} of ${fmt(usable)} usable tokens.`,
    `Window ${fmt(snapshot.contextWindow)}; compacts at ${fmt(snapshot.compactionThreshold)}.`,
    `Conversation ${fmt(snapshot.historyTokens)}` +
      (snapshot.historyTrigger > 0 ? ` (trims past ${fmt(snapshot.historyTrigger)})` : ''),
    `Fixed overhead ${fmt(overhead)} — prompt ${fmt(snapshot.systemPrompt)}, memory ${fmt(snapshot.memory)}, ` +
      `skills ${fmt(snapshot.skills)}, tools ${fmt(snapshot.tools)}` +
      (snapshot.mcp > 0 ? ` (MCP ${fmt(snapshot.mcp)})` : ''),
    ...(snapshot.toolSources && Object.keys(snapshot.toolSources).length > 0
      ? [
          'Tools by source: ' +
            Object.entries(snapshot.toolSources)
              .filter(([, t]) => t > 0)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 6)
              .map(([src, t]) => `${src} ${fmt(t)}`)
              .join(', '),
        ]
      : []),
    ...(snapshot.activeGroups && snapshot.activeGroups.length > 0 ? [`Active: ${snapshot.activeGroups.join(', ')}`] : []),
    `Model ${model || 'not set'}.`,
    pct >= 90
      ? 'Nearly full — the oldest turns will be summarised soon. Send /reset for a clean start.'
      : ''
  ]
  return lines.filter((line) => line.length > 0).join('\n')
}

// ── internals ────────────────────────────────────────────────────────────────

/** Chat-capable models only. `kind` is absent on older/simpler providers, which
 *  by contract means chat — so an ABSENT kind must be kept, not filtered out. */
function chatModels(all: readonly ModelInfo[]): ModelInfo[] {
  return all.filter((m) => (m.kind ?? 'chat') === 'chat')
}

function describeActiveModel(
  deps: { provider: IProviderService },
  active: string,
  models: readonly ModelInfo[],
  listError: string
): string {
  const info = models.find((m) => m.id === active)
  const window = safeWindow(deps.provider, active)
  const head = active
    ? `Model: ${active}${info ? describeCapabilities(info) : ''}${window ? ` — ${fmt(window)} token window` : ''}.`
    : 'No model is pinned — one is picked automatically.'
  if (listError) {
    return `${head}\nCould not load the model list (${listError}). Send /model <id> to set one directly.`
  }
  if (models.length === 0) {
    return `${head}\nNo models available from the provider. Send /model <id> to set one directly.`
  }
  const others = models.filter((m) => m.id !== active).slice(0, MAX_LISTED_MODELS)
  const remaining = models.length - others.length - (info ? 1 : 0)
  return [
    head,
    `Send /model <name> to switch (${models.length} available):`,
    ...others.map((m) => `• ${m.id}`),
    remaining > 0 ? `…and ${remaining} more — /model <partial name> narrows it.` : ''
  ]
    .filter((line) => line.length > 0)
    .join('\n')
}

/** The model name without its provider namespace: `openai/gpt-4o` → `gpt-4o`. */
function bareId(id: string): string {
  const lower = id.toLowerCase()
  const slash = lower.lastIndexOf('/')
  return slash >= 0 ? lower.slice(slash + 1) : lower
}

/** Substring match across the id and the display name, so both "sonnet" and a
 *  provider's friendly label find the model. */
function modelMatches(m: ModelInfo, query: string): boolean {
  return m.id.toLowerCase().includes(query) || (m.name ?? '').toLowerCase().includes(query)
}

/**
 * Whether an unmatched argument is plausibly a model id rather than a typo'd
 * search. Model ids are machine-shaped: no spaces, and they carry at least one
 * separator (`/`, `-`, `_`, `.`, or `:`). A bare word like "fast" is a search;
 * `anthropic/claude-sonnet-4` is an id.
 */
function looksLikeModelId(arg: string): boolean {
  return !/\s/.test(arg) && /[/\-_.:]/.test(arg) && arg.length >= 4
}

/** A short capability suffix, e.g. " (vision, reasoning)". '' when nothing known. */
function describeCapabilities(m: ModelInfo): string {
  const caps: string[] = []
  if (m.vision) caps.push('vision')
  if (m.reasoning) caps.push('reasoning')
  if (typeof m.contextLength === 'number' && m.contextLength > 0) {
    caps.push(`${fmt(m.contextLength)}${m.contextInferred ? '~' : ''} ctx`)
  }
  return caps.length > 0 ? ` (${caps.join(', ')})` : ''
}

/**
 * `contextWindowFor` is synchronous and best-effort. A provider double or a cold
 * registry can throw; a missing window is cosmetic here (the size is dropped from
 * the line) and must never cost the owner their reply — but the cause is still
 * recorded rather than discarded.
 */
function safeWindow(provider: IProviderService, model: string): number {
  try {
    return provider.contextWindowFor(model || undefined)
  } catch (err) {
    swallow(err, 'chatCommands.context_window_unavailable', { model }, 'warn')
    return 0
  }
}

/** Compact token counts: 1234 → "1.2k", 45000 → "45k". */
function fmt(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}
