/**
 * Short-term conversational memory + a STRUCTURED rolling digest for the agent.
 *
 * Per conversation we keep two things:
 *   • a sliding window of the most recent turns (verbatim), and
 *   • a bounded, section-structured "digest" of older turns that scrolled out of
 *     the window, so a long-running task never fully loses earlier context — the
 *     digest is pinned into the system prompt by the orchestrator.
 *
 * The digest is an ANCHORED ITERATIVE SUMMARY (context-compression skill): it is
 * built incrementally from the turns that get evicted, and every fact lands in a
 * fixed section — Session intent / Files touched / Tools used / Decisions /
 * Recent activity / Next steps. Explicit sections act as a checklist so the
 * artifact trail (which files/tools were involved) survives instead of being
 * silently dropped into prose. It is deterministic (no extra LLM call), so it is
 * cheap and predictable. Long-term DB persistence remains SessionService's job;
 * this service is the in-process working memory.
 *
 * Hardening: max tracked conversations (LRU), per-message size validation,
 * digest bounded by a token budget (via the shared TokenService), best-effort
 * durable persistence through the injected {@link DigestStore}.
 */
import { MAX_TOOL_CALLS_PER_TURN, type ChatMessage, type CompactionReport, type WorkspaceId } from '@shared/types'
import { report } from '../core/ErrorReporter'
import type { IMemoryService, IDatabaseService, MessageRef, WatermarkStore, WindowSeed } from '../contracts'
import { tokenService, estimateMessageTokens } from '../provider/TokenService'
import { DIGEST_BUDGET_BASELINE, fitTextToTokens } from '../agent/context/volatileBudget'
import { createLogger, logEvent } from '@shared/logger'
import { relationshipsPreserved } from '../state/ownership'

const log = createLogger('memory:service')

/**
 * Max messages retained verbatim per conversation in the live window.
 *
 * STRATEGY-1 (send everything): every typed turn re-sends the ENTIRE session
 * verbatim and is bounded ONLY by the 85%-of-usable token trigger in
 * ContextAssembler — never by a message count. A ReAct step writes TWO messages
 * (assistant tool_use + user tool_result), so a 500-step session is ~1000-1500
 * messages; the old 400-message cap evicted 60%+ of a long session into the
 * lossy digest long before the token trigger fired, which is exactly the
 * "each turn drops tokens → model hallucinates" failure. 2500 keeps even a very
 * long session fully verbatim while still bounding pathological growth; the real
 * token gate remains ProviderService.fitToContext + the compaction seam.
 */
const WINDOW_SIZE = 2500

/**
 * Fallback token budget for the rendered digest (via TokenService), used only
 * when no `getDigestBudget` resolver is injected. The digest is pinned every
 * turn, so it stays bounded; older activity is dropped first. The real budget is
 * resolved by `digestBudgetFor` (window-scaled) — see {@link MemoryService.digestBudget}.
 */
const DIGEST_TOKEN_BUDGET = DIGEST_BUDGET_BASELINE
/**
 * Hard character backstop so a pathological render can never grow unbounded.
 * Derived from the digest TOKEN budget (10 chars/token — generous slack over the
 * ~4 chars/token norm) so it never binds before the token budget does. At the
 * 1.2k baseline this is exactly the historical 12k characters.
 */
function digestCharLimit(budget: number): number {
  return Math.max(12_000, budget * 10)
}

/** Maximum number of tracked conversations before LRU eviction. */
const MAX_CONVERSATIONS = 100
/** Maximum content size per individual message (characters). */
const MAX_MESSAGE_CONTENT = 524_288 // 512 KiB per message
/** Maximum tool results/uses array entries retained per message. */
const MAX_TOOL_RESULTS_PER_MSG = MAX_TOOL_CALLS_PER_TURN

/**
 * Per-section caps for the structured digest at the BASELINE budget. These are
 * scaled up by {@link capsFor} when the digest budget is larger (a big model
 * window affords a richer artifact trail), so they bound growth without capping
 * continuity below what the budget actually allows. The token budget remains the
 * real bound — the render loop still sheds oldest activity to fit it.
 *
 * Sized for LOSSLESS-ENOUGH carryover under Strategy-1: when a 90%→10%
 * compaction finally fires, the digest is the ONLY record of everything older
 * than the verbatim tail. The old caps (40 files / 16 activity lines of 200
 * chars) compressed potentially hundreds of tool steps into ~2k chars, so the
 * model "recalled" decisions it could no longer see and hallucinated specifics.
 * These caps keep the full artifact trail (every file/tool touched) plus several
 * dozen recent turns nearly verbatim, so the summary reads as a manifest the
 * model can re-verify with tools rather than a gist it must guess from.
 */
const MAX_FILES = 120
const MAX_TOOLS = 60
const MAX_DECISIONS = 30
const MAX_ACTIVITY = 60
const MAX_NEXT_STEPS = 20

/** Share of the digest budget reserved for the previous summary (the carryover)
 *  when new folds overflow it — see `foldIntoDigest`. */
const CARRYOVER_SHARE = 0.4

/** How far the section caps may scale above baseline (bounds worst-case memory). */
const MAX_CAP_SCALE = 8

/** Section caps for a digest budget: baseline caps × (budget / baseline). */
function capsFor(budget: number): { files: number; tools: number; decisions: number; activity: number; nextSteps: number } {
  const scale = Math.max(1, Math.min(MAX_CAP_SCALE, Math.floor(budget / DIGEST_BUDGET_BASELINE)))
  return {
    files: MAX_FILES * scale,
    tools: MAX_TOOLS * scale,
    decisions: MAX_DECISIONS * scale,
    activity: MAX_ACTIVITY * scale,
    nextSteps: MAX_NEXT_STEPS * scale
  }
}

/** The section caps used by {@link updateDigestState}. */
type DigestCaps = ReturnType<typeof capsFor>

/** Tool-input keys that name a filesystem path (artifact-trail extraction). */
const PATH_ARG_KEYS = ['path', 'file', 'filePath', 'filename', 'source', 'src', 'destination', 'dest', 'dir', 'directory', 'paths', 'files']

/**
 * Persistence seam for the rolling digest. The composition root backs this with
 * the IdentityService's summary store so a conversation's gist survives an app
 * restart (and is re-pinned into the system prompt). Null = in-memory only.
 */
export interface DigestStore {
  getSummary(scope: string): string
  saveSummary(scope: string, text: string): void
  /**
   * Erase a scope's persisted digest. Optional so an older/simpler store still
   * satisfies the interface; `reset()` degrades to blanking in memory only when
   * it is absent.
   */
  deleteSummary?(scope: string): void
}

/**
 * One turn in a live window, plus the transcript row it was persisted as.
 *
 * `ref` is what makes a compaction DURABLE: when turns are folded into the
 * digest, the newest folded row becomes the scope's watermark, and a later
 * re-adoption of the conversation (restart, workspace switch, restore) replays
 * only the rows after it. `synthetic` marks the continuation anchor compaction
 * inserts at the front of a window that would otherwise start mid tool-chain;
 * it is never folded into the digest (it only restates `request`).
 */
interface WindowEntry {
  m: ChatMessage
  ref?: MessageRef
  synthetic?: boolean
  /** For a synthetic anchor: the owner request it restates (re-anchoring reuses it). */
  request?: string
}

/** Max characters of the continued request quoted in a continuation anchor. */
const ANCHOR_REQUEST_CHARS = 2_000

/**
 * The synthetic user turn placed at the front of a compacted window that does
 * not begin with a clean user turn.
 *
 * WHY: providers require the conversation to open with a user turn, and the wire
 * fitter (`fitToContext`) enforces it by STRIPPING leading assistant/tool-result
 * rows until it finds one. A long ReAct run has no clean user turn after its
 * opening prompt, so a compaction that cut mid-chain used to have two outcomes,
 * both bad: cut back to the next clean user turn (often the brand-new prompt,
 * discarding the whole verbatim tail), or leave the chain and let the wire strip
 * it (same loss, silently). The anchor keeps the tail valid AND states which
 * request the retained steps belong to, so the model neither loses its recent
 * work nor mistakes the note for a new instruction. Exported for tests.
 */
export function continuationAnchor(request: string | undefined): string {
  const quoted = (request ?? '').trim().replace(/\s+/g, ' ')
  const bounded = quoted.length > ANCHOR_REQUEST_CHARS ? `${quoted.slice(0, ANCHOR_REQUEST_CHARS - 1)}…` : quoted
  return bounded
    ? `(Context note: older turns of this conversation were compacted into the session summary. The steps below continue this request from the owner — continue it, do not restart it: "${bounded}")`
    : '(Context note: older turns of this conversation were compacted into the session summary. The steps below continue the work already in progress — continue it, do not restart it.)'
}

/** A clean user turn: role `user` carrying no tool results. */
function isCleanUserTurn(m: ChatMessage | undefined): boolean {
  return !!m && m.role === 'user' && !(m.toolResults && m.toolResults.length > 0)
}

/** A well-formed transcript reference (positive integer id + session). */
function validRef(ref: MessageRef | undefined): ref is MessageRef {
  return !!ref && typeof ref.sessionId === 'string' && ref.sessionId.length > 0 && Number.isInteger(ref.id) && ref.id > 0
}

/** Structured, incrementally-merged digest for one conversation scope. */
interface DigestState {
  /** A prior (pre-restart) digest kept verbatim as a preamble, once. */
  carryover?: string
  /** The task's goal — the first user turn seen (a protected early-turn fact). */
  intent: string
  /** Verbatim file paths touched by tools (artifact trail). */
  files: string[]
  /** Tool names used. */
  tools: string[]
  /** Decision-like assistant statements. */
  decisions: string[]
  /** Rolling compact log of the most recent evicted turns. */
  activity: string[]
  /** Next-step-like assistant statements. */
  nextSteps: string[]
}

export class MemoryService implements IMemoryService {
  /** Per-conversation sliding window of recent messages, keyed by a string
   *  scope (a workspace id, or `workspace#conversationId` for isolated chats). */
  private readonly windows = new Map<string, WindowEntry[]>()
  /** Compaction watermark per scope: the newest transcript row folded into the
   *  digest (see {@link WindowEntry}). Hydrated lazily from {@link watermarkStore}. */
  private readonly marks = new Map<string, MessageRef | null>()
  /** Digest generation per scope — bumped on every change to the digest, so an
   *  asynchronous LLM summary can tell whether the digest moved on under it. */
  private readonly generations = new Map<string, number>()
  /** Canonical rendered digest string per scope (what {@link digest} returns
   *  and what is persisted). Set either by hydration (raw store text) or by an
   *  incremental render from {@link states}. */
  private readonly digests = new Map<string, string>()
  /** Structured digest accumulators, populated as turns are evicted. */
  private readonly states = new Map<string, DigestState>()
  /** Scopes whose digest has been hydrated from the store this session. */
  private readonly hydrated = new Set<string>()
  /** LRU tracking: most recently accessed conversations. */
  private readonly accessOrder: string[] = []
  /** Latest compaction report per workspace, so a late-mounting UI dropdown can
   *  seed itself (live updates ride the `compaction_report` agent event). */
  private readonly reports = new Map<string, CompactionReport>()

  constructor(
    _db: IDatabaseService | null,
    private readonly store: DigestStore | null = null,
    /** Live window size from settings. Optional — defaults to WINDOW_SIZE. */
    private readonly getWindowSize?: () => number,
    /**
     * Resolved token budget for the rendered digest, normally
     * `digestBudgetFor(provider.contextWindowFor(), settings.memoryDigestTokenBudget)`.
     * Read per-fold so a settings change (or a model switch to a bigger window)
     * takes effect immediately. Optional — absent ⇒ the baseline fallback.
     */
    private readonly getDigestBudget?: () => number,
    /**
     * Durable compaction watermark (the `context_state` table). Optional: without
     * it folds still work, they just do not survive a restart — the whole
     * transcript is replayed on re-adoption, as before.
     */
    private readonly watermarkStore: WatermarkStore | null = null
  ) {
    // Long-term transcript persistence is owned by SessionService; this is the
    // in-process working memory plus a durable structured digest via `store`.
  }

  private get windowSize(): number {
    const v = this.getWindowSize?.()
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : WINDOW_SIZE
  }

  /** Live digest token budget (window-scaled by the injected resolver). */
  private get digestBudget(): number {
    const v = this.getDigestBudget?.()
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : DIGEST_TOKEN_BUDGET
  }

  remember(key: string, message: ChatMessage, ref?: MessageRef): void {
    const validated = this.validateMessage(message)
    if (!validated) return

    if (!this.windows.has(key) && this.windows.size >= MAX_CONVERSATIONS) {
      this.evictLru()
    }

    this.touchLru(key)
    const window = this.windows.get(key) ?? []
    window.push(validRef(ref) ? { m: validated, ref: { sessionId: ref.sessionId, id: ref.id } } : { m: validated })
    this.windows.set(key, this.trim(key, window))
  }

  recall(key: string): ChatMessage[] {
    this.touchLru(key)
    return (this.windows.get(key) ?? []).map((e) => e.m)
  }

  /**
   * Replace a scope's live window with rows re-adopted from its transcript.
   *
   * The caller passes only the rows AFTER the compaction watermark (see
   * {@link watermark}); the window cap still applies (overflow folds into the
   * digest exactly like {@link remember}), and a window that does not open with a
   * clean user turn gets the continuation anchor — the same front a compaction
   * leaves — so the re-adopted conversation is byte-for-byte the shape the model
   * last saw, not a raw transcript tail the wire would strip.
   */
  adoptWindow(key: string, seeds: WindowSeed[], opts?: { anchor?: string }): void {
    this.windows.delete(key)
    this.forgetLru(key)
    if (this.windows.size >= MAX_CONVERSATIONS) this.evictLru()
    this.touchLru(key)
    const entries: WindowEntry[] = []
    for (const seed of seeds) {
      const validated = seed?.message ? this.validateMessage(seed.message) : null
      if (!validated) continue
      // RELATIONSHIP gate (probe 4 — relationshipsPreserved). A seed carrying
      // another session's ref adopted into a session-scoped key grafts that
      // session's history onto this conversation. Skip the grafted seed loudly
      // (warn + count) rather than silently mixing histories; the restore still
      // proceeds with the seeds that belong here.
      const refSession = validRef(seed.ref) ? seed.ref.sessionId : undefined
      if (refSession && !relationshipsPreserved(key, refSession)) {
        log.warn('adoptWindow: refusing seed from another session (history graft)', { key, refSession })
        logEvent('memory', 'adoption_seed_refused', { refSession }, 'warn')
        continue
      }
      entries.push(validRef(seed.ref) ? { m: validated, ref: { sessionId: seed.ref.sessionId, id: seed.ref.id } } : { m: validated })
    }
    const window = this.trim(key, entries)
    if (window.length > 0) {
      const evicted: WindowEntry[] = []
      this.anchorFront(key, window, evicted, opts?.anchor)
      if (evicted.length > 0 && this.flushDigest(key)) this.advanceWatermark(key, evicted)
      this.windows.set(key, window)
    }
  }

  /** The newest transcript row already folded into this scope's digest. */
  watermark(key: string): MessageRef | undefined {
    if (!this.marks.has(key)) {
      let stored: MessageRef | null = null
      try {
        stored = this.watermarkStore?.getWatermark(key) ?? null
      } catch (err) {
        log.warn('compaction watermark read failed; replaying the full transcript', key, err)
      }
      this.marks.set(key, validRef(stored ?? undefined) ? stored : null)
    }
    return this.marks.get(key) ?? undefined
  }

  /** The resolved digest token budget (window-scaled unless configured). */
  digestTokenBudget(): number {
    return this.digestBudget
  }

  /** Monotonic digest generation for a scope (see {@link applyLlmDigest}). */
  digestGeneration(key: string): number {
    return this.generations.get(key) ?? 0
  }

  private bumpGeneration(key: string): number {
    const next = (this.generations.get(key) ?? 0) + 1
    this.generations.set(key, next)
    return next
  }

  /**
   * Local token estimate for a scope's live window — a pure READ, no eviction.
   *
   * The context seam needs the window's size to decide whether the ceiling has
   * been reached on the FIRST turn of a conversation (before the provider has
   * reported a real input count), and to report the live history size to the
   * meter on turns where nothing is compacted. Both previously came back only as a
   * side effect of calling `compactToTokenBudget`, which meant asking "how big is
   * it?" could evict. This separates the question from the mutation, and uses the
   * identical estimator so the two can never disagree.
   */
  estimatedTokensFor(key: string): number {
    const window = this.windows.get(key) ?? []
    return window.reduce((total, entry) => total + estimateMessageTokens(entry.m), 0)
  }

  digest(key: string): string {
    this.hydrate(key)
    return this.digests.get(key) ?? ''
  }

  clear(key: string): void {
    this.windows.delete(key)
    // Also drop it from the LRU order. Leaving it behind meant `evictLru` could
    // pick a key with no window and free nothing, which silently defeated the
    // MAX_CONVERSATIONS cap.
    this.forgetLru(key)
    // Note: the durable digest is intentionally NOT erased here — clearing the
    // live window on a workspace switch should not wipe long-term recall.
  }

  /**
   * Full reset for a genuinely fresh conversation: drop the live window AND the
   * rolling digest (in memory and in the durable store) so the previous
   * session's gist cannot bleed into the new one.
   */
  /**
   * Erase a scope's rolling digest and compaction watermark (in memory and on
   * disk) without touching the live window. Used by `ChatService.revertTo` when
   * reverting before the last compaction watermark.
   */
  clearDigest(key: string): void {
    this.digests.delete(key)
    this.states.delete(key)
    this.bumpGeneration(key)
    this.hydrated.add(key) // don't re-hydrate the just-cleared digest from store
    // The watermark goes with the digest: a fresh/reverted conversation has
    // folded nothing, so a re-adoption must replay its surviving transcript.
    this.marks.set(key, null)
    try {
      this.watermarkStore?.clearWatermark(key)
    } catch (err) {
      log.warn('compaction watermark clear failed', key, err)
    }
    // DELETE the persisted digest rather than saving an empty one: `saveSummary`
    // ignores blank text (so a transient empty digest can't wipe a good one), so
    // the old `saveSummary(key, '')` was a no-op and the file survived a reset.
    if (this.store?.deleteSummary) this.store.deleteSummary(key)
    else this.store?.saveSummary(key, '')
  }

  reset(key: string): void {
    this.windows.delete(key)
    this.forgetLru(key)
    this.clearDigest(key)
  }

  /**
   * Seed a scope's digest with a pre-built CARRYOVER block — the session-handoff
   * path (see `agent/context/handoff.ts`).
   *
   * Called immediately AFTER {@link reset} when a conversation is rolled into a
   * fresh session because it hit the model's context limit. Without it the roll
   * was pure loss: `reset` deletes the digest in memory and on disk, so the agent
   * was told "start fresh to keep working" and then had no record of what it had
   * been doing, what it decided, or what was left.
   *
   * Seeds the STRUCTURED state's `carryover` field rather than only the rendered
   * string, so the next evicted turn folds into a digest that still contains this
   * text (`ensureState` would otherwise rebuild from an empty state and drop it on
   * the first fold). Persisted immediately so the handoff also survives a restart
   * that happens before the new session's first eviction.
   *
   * A blank text is a no-op: seeding an empty carryover would leave a "continuing
   * from the previous session" heading with nothing under it, which reads as
   * context loss rather than a clean start.
   */
  seedCarryover(key: string, text: string): void {
    this.seedDigestText(key, text)
  }

  /**
   * Set a scope's digest to `text` and re-seed the structured state so the next
   * evicted turn folds into it (rather than rebuilding from empty and dropping
   * it). Shared by {@link seedCarryover} (session handoff) and
   * {@link applyLlmDigest} (in-session LLM refinement). Blank text is a no-op —
   * seeding an empty summary would blank a good digest / leave an empty heading.
   */
  private seedDigestText(key: string, text: string): void {
    const carryover = (text ?? '').trim()
    if (!key || !carryover) return
    // Bound it exactly like a folded digest so a pathological summary cannot
    // exceed what the volatile budget will admit.
    const budget = this.digestBudget
    const charLimit = digestCharLimit(budget)
    const bounded = carryover.length > charLimit ? carryover.slice(0, charLimit) : carryover
    // `reset()` marks the scope hydrated so the OLD persisted digest can't come
    // back; keep that mark and write the new state directly.
    this.hydrated.add(key)
    this.states.set(key, {
      carryover: bounded,
      intent: '',
      files: [],
      tools: [],
      decisions: [],
      activity: [],
      nextSteps: []
    })
    this.digests.set(key, bounded)
    this.bumpGeneration(key)
    this.flushDigest(key)
  }

  compactToTokenBudget(
    key: string,
    maxTokens: number,
    triggerTokens?: number,
    opts?: { anchor?: string }
  ): {
    compactedMessages: number
    estimatedTokens: number
    evicted?: ChatMessage[]
    priorDigest?: string
    generation?: number
  } {
    const budget = Math.max(1, Math.floor(maxTokens))
    const window = this.windows.get(key) ?? []
    let estimatedTokens = window.reduce((total, entry) => total + estimateMessageTokens(entry.m), 0)

    // Hysteresis (typed turns supply a trigger): keep the WHOLE window verbatim
    // until it reaches the high-water mark (the legacy trigger). Below it we
    // compact nothing — the request prefix stays byte-stable so the prompt cache
    // keeps hitting and the model keeps full recall. Only once nearly full do we
    // fall through and compact HARD down to `budget` (the ~10% carryover: recent
    // turns verbatim + everything older folded into the durable digest), so we
    // reclaim ~80% of the window in ONE cycle instead of trimming every turn
    // (which would rewrite the prefix and bust the cache). No trigger ⇒ always
    // compact (the emergency/voice path).
    if (triggerTokens !== undefined && estimatedTokens < Math.floor(triggerTokens)) {
      return { compactedMessages: 0, estimatedTokens }
    }

    // The raw turns dropped this cycle, and the digest as it stood BEFORE they
    // were folded in — handed back so the caller can build a richer LLM summary
    // from (priorDigest + evicted) while the deterministic fold below still
    // produces the instant, always-available fallback.
    const evicted: WindowEntry[] = []
    const priorDigest = this.digest(key)

    // Preserve a leading system message; the orchestrator normally supplies its
    // system prompt separately, but MemoryService supports one defensively.
    const systemOffset = window[0]?.m.role === 'system' ? 1 : 0
    const minimumLength = systemOffset + 2
    // The request a previous cycle's anchor restated, if that anchor is dropped
    // now — so re-anchoring keeps quoting it instead of degrading to generic text.
    let droppedRequest: string | undefined
    while (estimatedTokens > budget && window.length > minimumLength) {
      const [removed] = window.splice(systemOffset, 1)
      if (!removed) break
      estimatedTokens -= estimateMessageTokens(removed.m)
      // In-memory only; persisted once at the end of this method. A previous
      // cycle's synthetic anchor is simply dropped — it only restated a request.
      if (!removed.synthetic) {
        evicted.push(removed)
        this.foldIntoDigest(key, removed.m)
      } else if (removed.request) {
        droppedRequest = removed.request
      }
    }

    // FRONT HYGIENE — providers require the conversation to open with a CLEAN user
    // turn (role 'user', no tool_result blocks), and the wire fitter enforces it by
    // stripping every leading assistant/tool-result row until it finds one. Only
    // when this cycle actually cut something: a no-op compaction must not rewrite
    // the front (that would bust the prompt cache for nothing).
    //
    // Two ways to make the front valid, in order of preference:
    //   A. land on the first clean user turn, folding the orphan prefix before it —
    //      but ONLY when that keeps at least half of the carryover. On a ReAct
    //      window the first clean user turn after the cut is often the brand-new
    //      prompt at the very end, and landing there would fold the ENTIRE
    //      verbatim tail the budget just decided to keep;
    //   B. otherwise keep the tail: fold only the leading orphan tool_result rows
    //      (their tool_use is gone, so the wire would drop them anyway) and put a
    //      synthetic continuation anchor in front — see `continuationAnchor`.
    //
    // (The old single-strategy pass could only do A or nothing: with no clean user
    // turn it stripped nothing and left a front the wire then stripped instead.)
    if (evicted.length > 0) {
      estimatedTokens += this.landOnCleanTurn(key, window, evicted, budget)
      estimatedTokens += this.anchorFront(key, window, evicted, opts?.anchor, droppedRequest)
    }

    // ONE persist for the whole compaction. Compaction runs when the context is
    // exhausted mid-run, i.e. exactly when latency matters most, and it can evict
    // dozens of turns — previously one blocking file write each. The watermark
    // moves only once the digest that covers those rows is safely on disk: if it
    // advanced without it, a restart would neither replay those rows nor have a
    // summary of them.
    if (evicted.length > 0 && this.flushDigest(key)) this.advanceWatermark(key, evicted)

    if (window.length > 0) this.windows.set(key, window)
    else this.windows.delete(key)
    return {
      compactedMessages: evicted.length,
      estimatedTokens: Math.max(0, estimatedTokens),
      evicted: evicted.map((e) => e.m),
      priorDigest,
      generation: this.digestGeneration(key)
    }
  }

  /**
   * Strategy A of the compaction front hygiene: fold the orphan prefix up to the
   * first clean user turn, when doing so still keeps at least half of `budget`.
   * Returns the token delta applied to the window (≤ 0).
   */
  private landOnCleanTurn(key: string, window: WindowEntry[], evicted: WindowEntry[], budget: number): number {
    const offset = window[0]?.m.role === 'system' ? 1 : 0
    if (window.length <= offset || isCleanUserTurn(window[offset]?.m)) return 0
    let firstClean = -1
    for (let i = offset + 1; i < window.length; i++) {
      if (isCleanUserTurn(window[i]?.m)) {
        firstClean = i
        break
      }
    }
    if (firstClean < 0) return 0
    let tailTokens = 0
    for (let i = firstClean; i < window.length; i++) tailTokens += estimateMessageTokens(window[i]!.m)
    if (tailTokens < Math.floor(budget / 2)) return 0
    let delta = 0
    for (const e of window.splice(offset, firstClean - offset)) {
      delta -= estimateMessageTokens(e.m)
      if (!e.synthetic) {
        evicted.push(e)
        this.foldIntoDigest(key, e.m)
      }
    }
    return delta
  }

  /**
   * Strategy B of the front hygiene (also applied when a window is re-adopted):
   * fold leading orphan tool_result rows, then — if the front is still not a clean
   * user turn — insert the synthetic continuation anchor. The request it quotes is
   * `anchor` when given, else the newest owner request among the rows folded
   * away (a prior anchor's own request counts, so re-anchoring never degrades to
   * the generic wording). Returns the token delta applied to the window.
   */
  private anchorFront(
    key: string,
    window: WindowEntry[],
    evicted: WindowEntry[],
    anchor?: string,
    fallbackRequest?: string
  ): number {
    const offset = window[0]?.m.role === 'system' ? 1 : 0
    let delta = 0
    while (window.length > offset + 1) {
      const head = window[offset]
      if (!head || head.m.role !== 'user' || !(head.m.toolResults && head.m.toolResults.length > 0)) break
      window.splice(offset, 1)
      delta -= estimateMessageTokens(head.m)
      if (!head.synthetic) {
        evicted.push(head)
        this.foldIntoDigest(key, head.m)
      }
    }
    const front = window[offset]
    if (!front || isCleanUserTurn(front.m)) return delta
    let request = (anchor ?? '').trim()
    if (!request) {
      for (let i = evicted.length - 1; i >= 0; i--) {
        const e = evicted[i]!
        if (e.request) {
          request = e.request
          break
        }
        if (isCleanUserTurn(e.m) && (e.m.content ?? '').trim()) {
          request = e.m.content.trim()
          break
        }
      }
    }
    if (!request && fallbackRequest) request = fallbackRequest.trim()
    const entry: WindowEntry = {
      m: { role: 'user', content: continuationAnchor(request) },
      synthetic: true,
      ...(request ? { request } : {})
    }
    window.splice(offset, 0, entry)
    return delta + estimateMessageTokens(entry.m)
  }

  /**
   * Move the scope's watermark to the newest transcript row among `evicted` (all
   * of which are already folded into the persisted digest). Monotonic within a
   * session; a row from a newer binding replaces a stale session's mark.
   */
  private advanceWatermark(key: string, evicted: WindowEntry[]): void {
    let sessionId: string | undefined
    for (const e of evicted) if (e.ref) sessionId = e.ref.sessionId
    if (!sessionId) return
    let maxId = 0
    for (const e of evicted) if (e.ref && e.ref.sessionId === sessionId && e.ref.id > maxId) maxId = e.ref.id
    if (maxId <= 0) return
    const current = this.watermark(key)
    if (current && current.sessionId === sessionId && current.id >= maxId) return
    const next: MessageRef = { sessionId, id: maxId }
    this.marks.set(key, next)
    try {
      this.watermarkStore?.setWatermark(key, next)
    } catch (err) {
      // Not fatal: the next re-adoption replays from the older mark, i.e. it
      // re-sends rows the summary already covers — wasteful, never lossy.
      log.warn('compaction watermark write failed', key, err)
    }
  }

  /**
   * Replace a scope's rolling digest with an LLM-written summary — the async
   * refinement of a just-run compaction (see the Orchestrator's summarizer).
   *
   * Deliberately mirrors {@link seedCarryover}: it re-seeds the STRUCTURED state
   * so the next evicted turn folds INTO this summary instead of rebuilding from
   * an empty state and dropping it. A blank text is a no-op (never blank a good
   * deterministic digest with an empty LLM result). Bounded exactly like a folded
   * digest so a pathological summary can't exceed the volatile budget.
   */
  applyLlmDigest(key: string, text: string, expectedGeneration?: number): boolean {
    // Conditional apply: a summary of (priorDigest + evicted) describes the digest
    // as it stood right after THAT fold. If anything changed it since — a later
    // fold, a handoff seed, a reset — replacing the digest would silently drop the
    // newer content (or resurrect a reset conversation), so the summary is
    // discarded and the deterministic digest stays.
    if (expectedGeneration !== undefined && this.digestGeneration(key) !== expectedGeneration) return false
    if (!(text ?? '').trim()) return false
    this.seedDigestText(key, text)
    return true
  }

  /** Cache the latest compaction report for a workspace (UI dropdown seed). */
  recordCompactionReport(reportEntry: CompactionReport): void {
    if (!reportEntry?.workspace) return
    // Key by SESSION when the report carries one (multi-session workspaces), else
    // by workspace (single-session voice/channels). This is what makes the mount
    // SEED session-specific — the live event was already isolated, but a
    // workspace-keyed cache seeded a new session's dropdown from another session's
    // last compaction.
    this.reports.set(reportEntry.sessionId ?? reportEntry.workspace, reportEntry)
  }

  /**
   * The latest cached compaction report for a session (preferred) or workspace.
   *
   * A `sessionId` is looked up FIRST so a multi-session workspace seeds each
   * session's dropdown from ITS OWN last compaction; the bare-workspace entry is
   * the fallback for the single-session surfaces (and for a session that has not
   * compacted yet, which correctly yields null rather than a sibling's report).
   */
  getCompactionReport(workspace: WorkspaceId, sessionId?: string): CompactionReport | null {
    if (sessionId) return this.reports.get(sessionId) ?? null
    return this.reports.get(workspace) ?? null
  }

  /** Drop the cached compaction report for a session (preferred) or workspace, so
   *  a fresh session does not seed its dropdown from a previous compaction. */
  clearCompactionReport(workspace: WorkspaceId, sessionId?: string): void {
    if (sessionId) {
      this.reports.delete(sessionId)
      return
    }
    if (!workspace) return
    this.reports.delete(workspace)
  }

  /** Number of active conversations (diagnostics). */
  get conversationCount(): number {
    return this.windows.size
  }

  /** Load a persisted digest into memory the first time a scope is touched. */
  private hydrate(key: string): void {
    if (this.hydrated.has(key)) return
    this.hydrated.add(key)
    if (this.digests.has(key) || !this.store) return
    const saved = this.store.getSummary(key)
    if (saved.trim()) this.digests.set(key, saved.slice(-digestCharLimit(this.digestBudget)))
  }

  /** Validate and sanitize a message before storing (or null to reject). */
  private validateMessage(message: ChatMessage): ChatMessage | null {
    if (!message.role) return null

    let content = message.content ?? ''
    if (content.length > MAX_MESSAGE_CONTENT) {
      content = content.slice(0, MAX_MESSAGE_CONTENT)
      log.debug('message content truncated', message.role, content.length)
    }

    let toolResults = message.toolResults
    if (toolResults && toolResults.length > MAX_TOOL_RESULTS_PER_MSG) {
      toolResults = toolResults.slice(0, MAX_TOOL_RESULTS_PER_MSG)
    }
    let toolUses = message.toolUses
    if (toolUses && toolUses.length > MAX_TOOL_RESULTS_PER_MSG) {
      toolUses = toolUses.slice(0, MAX_TOOL_RESULTS_PER_MSG)
    }

    return {
      ...message,
      content,
      ...(toolResults ? { toolResults } : {}),
      ...(toolUses ? { toolUses } : {})
    }
  }

  /** Track a key as most-recently-accessed. */
  private touchLru(key: string): void {
    const idx = this.accessOrder.indexOf(key)
    if (idx >= 0) this.accessOrder.splice(idx, 1)
    this.accessOrder.push(key)
  }

  /**
   * Evict the least-recently-used conversation to make room.
   *
   * Keeps shifting until it actually removes a LIVE window. The old version shifted
   * exactly once, so if the head was a key already dropped by `clear`/`reset` the
   * eviction was a silent no-op — and because the caller only calls this when the
   * map is at MAX_CONVERSATIONS, the cap stopped being enforced and `windows` grew
   * without limit.
   */
  private evictLru(): void {
    while (this.accessOrder.length > 0) {
      const evictKey = this.accessOrder.shift()
      if (evictKey === undefined) return
      if (!this.windows.has(evictKey)) continue // stale entry — keep looking
      this.windows.delete(evictKey)
      // Keep the digest (it's small and valuable for context).
      log.debug('evicted LRU conversation', evictKey)
      return
    }
  }

  /** Drop `key` from the LRU order so it cannot linger as a stale entry. */
  private forgetLru(key: string): void {
    const idx = this.accessOrder.indexOf(key)
    if (idx >= 0) this.accessOrder.splice(idx, 1)
  }

  /**
   * Trim `window` to at most `windowSize` turns. Any non-system turn that
   * scrolls off the front is folded into the conversation's structured digest so
   * its gist is preserved. A leading system turn is pinned.
   */
  private trim(key: string, window: WindowEntry[]): WindowEntry[] {
    const windowSize = this.windowSize
    if (window.length <= windowSize) return window

    const first = window[0]
    const pinSystem = first !== undefined && first.m.role === 'system'
    const keep = pinSystem ? windowSize - 1 : windowSize
    const head = pinSystem ? [first] : []
    const evicted = window.slice(head.length, window.length - keep)
    const tail = window.slice(window.length - keep)

    let droppedRequest: string | undefined
    for (let i = evicted.length - 1; i >= 0; i--) {
      const e = evicted[i]!
      if (e.request) {
        droppedRequest = e.request
        break
      }
      if (isCleanUserTurn(e.m) && (e.m.content ?? '').trim()) {
        droppedRequest = e.m.content.trim()
        break
      }
    }

    // Fold every evicted turn, apply front-turn hygiene so tail[0] is never an
    // orphaned tool_result or assistant turn, then persist ONCE.
    const folded = evicted.filter((e) => !e.synthetic)
    for (const e of folded) this.foldIntoDigest(key, e.m)

    window.length = 0
    window.push(...head, ...tail)

    let tailTokens = 0
    for (const e of tail) tailTokens += estimateMessageTokens(e.m)
    this.landOnCleanTurn(key, window, folded, tailTokens)
    this.anchorFront(key, window, folded, undefined, droppedRequest)

    if (folded.length > 0 && this.flushDigest(key)) this.advanceWatermark(key, folded)
    return window
  }

  /**
   * Fold one evicted turn into the structured digest (anchored iterative
   * summarization): update the section state, re-render, trim to the token
   * budget (dropping oldest activity first), and persist best-effort.
   */
  /**
   * Fold one evicted turn into the digest state and re-render it IN MEMORY.
   *
   * Split from the persist so a caller evicting several turns at once can write
   * the result ONCE. `saveSummary` is a synchronous `writeFileSync` + `chmod`, and
   * doing it per evicted message blocked the main process for N file writes before
   * the turn's first token — on the hot path of every long conversation.
   */
  private foldIntoDigest(key: string, m: ChatMessage): void {
    if (m.role === 'system') return
    this.hydrate(key)
    this.bumpGeneration(key)
    const state = this.ensureState(key)
    const budget = this.digestBudget
    updateDigestState(state, m, capsFor(budget))

    let rendered = renderDigest(state)
    // Token-budget the digest: shed the oldest activity lines first (they are
    // the least valuable — the artifact trail + intent + decisions stay).
    while (state.activity.length > 1 && tokenService.countText(rendered) > budget) {
      state.activity.shift()
      rendered = renderDigest(state)
    }
    if (state.carryover && tokenService.countText(rendered) > budget) {
      // The carryover is the PREVIOUS summary (an LLM compaction summary or a
      // session handoff) — the only record of everything before it. It used to be
      // dropped WHOLE here the first time a later fold pushed the digest over
      // budget; now it is cut down (head + tail kept) to the room that is left.
      // It is also a RICHER record than the regex-extracted lists, so it keeps a
      // reserved share: the oldest decisions / next steps / files are shed first
      // (down to a small floor) before the summary is cut below that share.
      const reserve = Math.floor(budget * CARRYOVER_SHARE)
      const roomFor = (): number => budget - tokenService.countText(renderDigest({ ...state, carryover: undefined })) - 20
      while (roomFor() < reserve && (state.decisions.length > 3 || state.nextSteps.length > 3 || state.files.length > 20)) {
        if (state.decisions.length > 3) state.decisions.shift()
        else if (state.nextSteps.length > 3) state.nextSteps.shift()
        else state.files.shift()
      }
      const room = roomFor()
      state.carryover = room >= 200 ? fitTextToTokens(state.carryover, room, tokenService) || undefined : undefined
      rendered = renderDigest(state)
    }
    const charLimit = digestCharLimit(budget)
    if (rendered.length > charLimit) rendered = rendered.slice(rendered.length - charLimit)

    this.digests.set(key, rendered)
  }

  /**
   * Persist the current in-memory digest for `key`. Best-effort, reported once.
   * Returns true only when the digest is durably written — the precondition for
   * advancing the compaction watermark (no store ⇒ nothing is durable ⇒ false).
   */
  private flushDigest(key: string): boolean {
    const rendered = this.digests.get(key)
    if (rendered === undefined || !this.store) return false
    // A digest that renders to NOTHING (or only whitespace) is not a durable
    // summary of the rows it is about to cover. `saveSummary` deliberately
    // no-ops on empty text so a transient empty render cannot wipe a good file —
    // which means the write "succeeds" without persisting anything. Reporting
    // true here then advanced the compaction watermark anyway, so the evicted
    // rows were dropped from the window, never replayed after a restart, and
    // never summarised either. That is silent, permanent loss of exactly the
    // turns that had just fallen out of the live window — the worst possible
    // moment to lose them. An empty digest must leave the watermark alone.
    if (!rendered.trim()) {
      report({
        code: 'memory.digest_empty',
        source: 'memory',
        severity: 'warning',
        userMessage: 'A conversation summary came out empty; older turns are being kept in the live window instead of being summarised away.',
        error: `the digest for scope "${key}" rendered empty, so its rows stay in the window`,
        recoverable: true
      })
      return false
    }
    try {
      this.store.saveSummary(key, rendered)
      return true
    } catch (err) {
      // The digest is the gist carried into the NEXT session. Failing to persist it
      // silently loses the conversation's memory across a restart, with the live
      // in-memory copy masking the problem for the rest of this session.
      report({
        code: 'memory.digest_persist_failed',
        source: 'memory',
        severity: 'warning',
        userMessage: 'The conversation summary could not be saved.',
        error: err,
        recoverable: false,
        notify: false
      })
      return false
    }
  }

  /** Lazily create the structured state, seeding a prior digest as carryover. */
  private ensureState(key: string): DigestState {
    let state = this.states.get(key)
    if (state) return state
    const prior = this.digests.get(key)?.trim()
    state = {
      ...(prior ? { carryover: prior } : {}),
      intent: '',
      files: [],
      tools: [],
      decisions: [],
      activity: [],
      nextSteps: []
    }
    this.states.set(key, state)
    return state
  }
}

/** Update the structured digest state from one evicted turn (no LLM). */
function updateDigestState(state: DigestState, m: ChatMessage, caps: DigestCaps): void {
  const content = (m.content ?? '').trim()
  if (m.role === 'user') {
    // Keep the session goal + user prompts near-verbatim: on a send-everything
    // runtime the digest is consulted only after an 85% compaction, at which
    // point a truncated 200-char prompt is what the model hallucinates from.
    if (!state.intent && content) state.intent = truncate(content, 500)
    if (content) pushCapped(state.activity, `User: ${truncate(content, 500)}`, caps.activity)
  } else if (m.role === 'assistant') {
    if (content) {
      pushCapped(state.activity, `Assistant: ${truncate(content, 500)}`, caps.activity)
      for (const d of extractClauses(content, DECISION_RE)) addUnique(state.decisions, d, caps.decisions)
      for (const n of extractClauses(content, NEXT_STEP_RE)) addUnique(state.nextSteps, n, caps.nextSteps)
    }
  }
  for (const use of m.toolUses ?? []) {
    if (use.name) addUnique(state.tools, use.name, caps.tools)
    for (const p of extractPaths(use.input)) addUnique(state.files, p, caps.files)
  }
  // Tool RESULT text is also continuity: fold a compact (not 200-char) slice of
  // each result so file contents / command outputs evicted by compaction leave a
  // verifiable trace (path + leading output) instead of vanishing entirely. The
  // live window still carries the full text verbatim until compaction.
  for (const res of m.toolResults ?? []) {
    const text = (res.content ?? '').trim().replace(/\s+/g, ' ')
    if (text) {
      pushCapped(
        state.activity,
        `${res.isError ? 'Tool error' : 'Tool output'}: ${truncate(text, 500)}`,
        caps.activity
      )
    }
  }
}

/** Render the structured digest to markdown, omitting empty sections. */
function renderDigest(state: DigestState): string {
  const parts: string[] = []
  if (state.carryover) parts.push(state.carryover)
  if (state.intent) parts.push(`**Session intent:** ${state.intent}`)
  if (state.files.length) parts.push(`**Files touched:** ${state.files.join(', ')}`)
  if (state.tools.length) parts.push(`**Tools used:** ${state.tools.join(', ')}`)
  if (state.decisions.length) parts.push(`**Decisions:**\n${bullets(state.decisions)}`)
  if (state.activity.length) parts.push(`**Recent activity:**\n${bullets(state.activity)}`)
  if (state.nextSteps.length) parts.push(`**Next steps:**\n${bullets(state.nextSteps)}`)
  return parts.join('\n')
}

/** Decision / next-step sentence cues (kept conservative to avoid noise). */
const DECISION_RE = /\b(decided|chose|choosing|will use|going with|opted for|switch(?:ed|ing)? to|instead of|the approach|use[sd]? .* because)\b/i
const NEXT_STEP_RE = /\b(next[,: ]|then i'?ll|to-?do|remaining|still need|next step|i'?ll now|plan to)\b/i

/** Pull up to three fuller clauses matching `re` from assistant text. */
function extractClauses(text: string, re: RegExp): string[] {
  const out: string[] = []
  const clauses = text.slice(0, 8_000).split(/(?<=[.!?\n])\s+/)
  for (const clause of clauses) {
    const c = clause.trim()
    if (c.length >= 8 && re.test(c)) {
      out.push(truncate(c, 300))
      if (out.length >= 3) break
    }
  }
  return out
}

/** Collect verbatim path-like values from a tool-use input. */
function extractPaths(input: Record<string, unknown> | undefined): string[] {
  if (!input) return []
  const out: string[] = []
  for (const key of PATH_ARG_KEYS) {
    const v = input[key]
    if (typeof v === 'string' && v.trim()) out.push(v.trim())
    else if (Array.isArray(v)) {
      for (const item of v) if (typeof item === 'string' && item.trim()) out.push(item.trim())
    }
  }
  return out
}

// NOTE: message token estimation is intentionally NOT redefined here. Compaction
// now shares the SINGLE authority — `estimateMessageTokens` from TokenService
// (imported above) — so the per-turn history budget this service compacts to and
// the context-window fit ProviderService applies count identically. A private
// copy previously diverged (it summed whole tool arrays via countJson and sized
// images differently), which let the two layers disagree about how much history
// fit; unifying them removes that drift (the exact hazard TokenService warns of).

/** Push to a bounded, most-recent-wins list (drops the oldest past `max`). */
function pushCapped(list: string[], value: string, max: number): void {
  list.push(value)
  if (list.length > max) list.splice(0, list.length - max)
}

/** Append if not already present, keeping at most `max` (oldest dropped). */
function addUnique(list: string[], value: string, max: number): void {
  if (list.includes(value)) return
  list.push(value)
  if (list.length > max) list.splice(0, list.length - max)
}

function bullets(items: string[]): string {
  return items.map((i) => `- ${i}`).join('\n')
}

function truncate(s: string, max: number): string {
  const clean = (s ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}
