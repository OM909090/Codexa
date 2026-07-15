import type { ChatMessage } from '@shared/types'
import type { ModelInfo, ModelKind } from '@shared/ipc'
import type { ProviderSettings, WireFormat, ReasoningEffort } from '@shared/settings'
import { createLogger } from '@shared/logger'
import { resolveDefaultModel, DEFAULT_MODEL_FALLBACK } from './resolveDefaultModel'
import type { IConfigService, IProviderService, ProviderStreamEvent, ProviderCallOptions } from '../contracts'

/**
 * Fair counting semaphore that bounds how many provider streams are in flight
 * at once (orchestrator + all parallel subagents share ONE ProviderService, so
 * this caps global concurrency). Prevents a fan-out of subagents hammering the
 * endpoint into a 429 thundering herd. `maxFn` is read live so a settings
 * change takes effect on the next acquire; `max <= 0` disables the limit.
 */
class ProviderSemaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []
  constructor(private readonly maxFn: () => number) {}

  async acquire(signal: AbortSignal): Promise<() => void> {
    const max = this.maxFn()
    if (max <= 0) return () => undefined
    if (this.active < max) {
      this.active++
      return this.makeRelease()
    }
    let granted = false
    await new Promise<void>((resolve) => {
      const onWake = (): void => { granted = true; cleanup(); resolve() }
      const onAbort = (): void => {
        const i = this.waiters.indexOf(onWake)
        if (i >= 0) this.waiters.splice(i, 1)
        cleanup()
        resolve()
      }
      const cleanup = (): void => signal.removeEventListener('abort', onAbort)
      this.waiters.push(onWake)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    // Aborted while still queued → we never held a slot.
    if (!granted) return () => undefined
    // Granted the slot but then aborted → hand it straight to the next waiter.
    if (signal.aborted) { this.handoff(); return () => undefined }
    return this.makeRelease()
  }

  private makeRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.handoff()
    }
  }

  /** Pass the held slot to the next waiter, or return it to the pool. */
  private handoff(): void {
    const next = this.waiters.shift()
    if (next) next() // slot transferred — active count unchanged
    else this.active--
  }
}
import { parseSSE } from './stream'
import {
  type OpenAIModel,
  type AnthropicStreamEvent,
  type AnthropicContentBlock,
  type AnthropicTool,
  type ChatCompletionChunk
} from './types'

const log = createLogger('provider')

/** Max time to wait for the provider's FIRST response headers before treating
 *  the request as hung (the streaming body afterward is not bounded by this). */
const HEADER_TIMEOUT_MS = 60_000

/** Bound on each `/models` probe. Without it, a provider that accepts the
 *  connection but never responds would hang the Settings model picker (and the
 *  lazy pricing warmup) forever, since `listModels` has no streaming body to
 *  time out on. Each candidate URL gets its own deadline; a timeout just moves
 *  on to the next candidate (or returns an empty list). */
const MODELS_TIMEOUT_MS = 15_000

/** Conservative context-window assumed when the provider hasn't reported one.
 *  Single source of truth for the fallback (was duplicated inline). */
const DEFAULT_CONTEXT_WINDOW = 128_000

/**
 * Escalating backoff (ms) for transient provider failures (rate limits, 5xx,
 * network blips): 3s, 10s, 15s, then +5s each. The number of attempts and the
 * cumulative wait are now bounded by CONFIG (bugfix.md §2.10) — see
 * `limits.providerMaxRetries` / `limits.providerRetryBudgetMs` — so a
 * persistently-failing provider fails fast with a clear error instead of
 * hanging the task for minutes.
 */
function retryDelayMs(attempt: number): number {
  if (attempt <= 0) return 3_000
  if (attempt === 1) return 10_000
  return Math.min(50_000, 15_000 + (attempt - 2) * 5_000)
}

/**
 * The consolidated capability shape returned by {@link ProviderService.capabilitiesFor}
 * — the single authoritative registry surface (§2.26/§2.27) that feeds
 * context-fitting/compaction, subagent auto-select, and capability display.
 * Every field is derived from the provider's warm caches; `contextLength` is
 * always the same value {@link ProviderService.contextWindowFor} returns.
 */
export interface ModelCapabilities {
  /** The resolved model id these capabilities describe. */
  model: string
  /** Context window in tokens (registry value, else the 128k default). */
  contextLength: number
  /** Accepts image input. Unknown → false (conservative). */
  vision: boolean
  /** Accepts audio input, when the registry reported it. */
  audio?: boolean
  /** Accepts video input, when the registry reported it. */
  video?: boolean
  /** Supports reasoning/effort (registry-first, name-hint fallback). */
  reasoning: boolean
  /** Effort levels to offer for this model ([] when it has no reasoning). */
  efforts?: ReasoningEffort[]
  /** Per-token USD pricing, when the registry reported it. */
  pricing?: { prompt: number; completion: number }
}

/**
 * OpenAI-compatible provider. Talks to any `${baseURL}` exposing `/models`
 * and a streaming `/chat/completions` endpoint (OpenRouter, OpenAI, etc.).
 *
 * Config (baseURL/apiKey/model/maxTokens/temperature) is read fresh from the
 * ConfigService on every call so settings changes take effect immediately
 * without re-instantiating the service.
 */
export class ProviderService implements IProviderService {
  /**
   * Safe default model used ONLY when no model is explicitly chosen AND the
   * registry (`/models`) is empty or unreachable (§2.25 / Property 18). This is
   * the historical hardcoded default, DEMOTED from the `settings.ts` schema
   * default to a last-resort fallback — so offline behavior is unchanged while
   * a reachable registry now supplies the default (via {@link resolveDefaultModel}).
   */
  static readonly FALLBACK_MODEL = DEFAULT_MODEL_FALLBACK
  /** Models that rejected image input — future calls strip images up-front. */
  private readonly noImageModels = new Set<string>()
  /** Cached model → context length (from listModels) for context fitting. */
  private readonly contextLengths = new Map<string, number>()
  /** Cached model → vision support (from listModels architecture data). */
  private readonly visionByModel = new Map<string, boolean>()
  /** Cached model → per-token USD pricing (from listModels) for cost tracking. */
  private readonly pricingByModel = new Map<string, { prompt: number; completion: number }>()
  /** Cached model → audio-input support (from listModels), for {@link capabilitiesFor}. */
  private readonly audioByModel = new Map<string, boolean>()
  /** Cached model → video-input support (from listModels), for {@link capabilitiesFor}. */
  private readonly videoByModel = new Map<string, boolean>()
  /**
   * Cached model → reasoning/effort support, populated ONLY when the provider
   * actually reports it (`supported_parameters`). This is the registry's
   * authoritative reasoning truth, so {@link capabilitiesFor} can prefer it over
   * the name-hint fallback (§2.27) — a silent registry (no entry) is what lets
   * the hint apply.
   */
  private readonly reasoningByModel = new Map<string, boolean>()
  /** Cached model → coarse kind (chat/embedding/image/rerank) from listModels,
   *  so the UI can categorize models (e.g. surface an embedding-model picker
   *  instead of dumping embedding/image/rerank models into the chat dropdown). */
  private readonly kindByModel = new Map<string, ModelKind>()
  /** In-flight lazy pricing fetch so we only probe /models once at a time. */
  private pricingFetch: Promise<void> | null = null
  /** Global cap on concurrent in-flight streams (see ProviderSemaphore). */
  private readonly sem = new ProviderSemaphore(() => this.config.get().limits.providerMaxConcurrent)

  constructor(private readonly config: IConfigService) {}

  private provider(): ProviderSettings {
    return this.config.get().provider
  }

  /**
   * Resolve the model id for a call (§2.25 / Property 18). Precedence:
   *   1. a per-call `explicit` override (subagents) — honored VERBATIM;
   *   2. the configured `provider.model` when set — an explicit user choice,
   *      honored VERBATIM (never overridden by the registry);
   *   3. otherwise (the empty "auto/unset" default) derive the default FROM the
   *      known-model registry, falling back to {@link FALLBACK_MODEL} only when
   *      the registry is empty/unreachable — i.e. identical to today offline.
   * Reads the warm `cachedModels()` snapshot (never a per-call network probe),
   * so it is synchronous and safe on the hot streaming path.
   */
  private resolveModel(explicit?: string): string {
    const override = explicit?.trim()
    if (override) return override
    const chosen = this.provider().model?.trim()
    if (chosen) return chosen
    return resolveDefaultModel(this.cachedModels(), ProviderService.FALLBACK_MODEL)
  }

  private static trimSlash(url: string): string {
    return url.replace(/\/+$/, '')
  }

  /**
   * Vision capability of the currently-selected model. A model that already
   * rejected image input at runtime is treated as 'no'; otherwise we consult
   * the cached /models architecture data, returning 'unknown' if never listed.
   */
  modelVision(): 'yes' | 'no' | 'unknown' {
    // Resolve the empty "auto" default to the same model stream() will use, so
    // vision gating reflects the REAL model rather than always 'unknown'.
    const model = this.resolveModel()
    if (this.noImageModels.has(model)) return 'no'
    const v = this.visionByModel.get(model)
    if (v === undefined) return 'unknown'
    return v ? 'yes' : 'no'
  }

  /**
   * Context window (in tokens) for the active — or a specified — model, from the
   * cached /models data, falling back to {@link DEFAULT_CONTEXT_WINDOW}. Single
   * source of truth for context-size decisions (context fitting, and any future
   * compaction threshold), so the fallback isn't duplicated inline.
   */
  contextWindowFor(model?: string): number {
    // Resolve through the same path stream() uses so the empty "auto" default
    // maps to the real registry-chosen model instead of falling through to the
    // 128k default (which made the context meter + compaction thresholds wrong).
    const m = this.resolveModel(model)
    return this.contextLengths.get(m) ?? DEFAULT_CONTEXT_WINDOW
  }

  /**
   * The single authoritative capability surface for a model (§2.26/§2.27).
   * Consolidates every capability axis the app reads piecemeal today —
   * context window, vision/audio/video input, reasoning support (+ effort
   * levels), and per-token pricing — into ONE accessor built PURELY from the
   * already-warm caches (`contextLengths`/`visionByModel`/`audioByModel`/
   * `videoByModel`/`pricingByModel`/`reasoningByModel`) plus {@link contextWindowFor}.
   * It performs NO network probe, so it is synchronous and safe on the hot path.
   *
   * Guarantees:
   *   • `contextLength` is routed through {@link contextWindowFor}, so it ALWAYS
   *     agrees with it — including the shared {@link DEFAULT_CONTEXT_WINDOW}
   *     (128k) fallback for a model the registry has never listed.
   *   • `reasoning` prefers the REGISTRY's reported value (`reasoningByModel`,
   *     from `/models` `supported_parameters`); the name-hint fallback
   *     ({@link detectReasoningByName}) applies ONLY when the registry is silent
   *     about this model — never overriding a known registry value.
   *   • `vision` treats a model that rejected image input at runtime
   *     (`noImageModels`) as non-vision, consistent with {@link modelVision}.
   *
   * Deliberately a method on the CONCRETE class (not `IProviderService`) so the
   * many `as IProviderService` test doubles keep compiling unchanged — exactly
   * as {@link cachedModels} did.
   */
  capabilitiesFor(model?: string): ModelCapabilities {
    // Resolve the "auto" default to the real model (same as stream()/modelVision)
    // so capability/pricing/context are reported for the model actually used.
    const m = this.resolveModel(model)
    // Route through contextWindowFor so the two can never disagree (incl. the
    // 128k fallback for an unknown model).
    const contextLength = this.contextWindowFor(m)
    const vision = this.noImageModels.has(m) ? false : this.visionByModel.get(m) ?? false
    // Registry-first, hint-fallback: a known registry value wins; the name hint
    // only fills the gap when the registry never reported reasoning for `m`.
    const known = this.reasoningByModel.get(m)
    const reasoning = known !== undefined ? known : detectReasoningByName(m)
    const audio = this.audioByModel.get(m)
    const video = this.videoByModel.get(m)
    const pricing = this.pricingByModel.get(m)
    return {
      model: m,
      contextLength,
      vision,
      ...(audio !== undefined ? { audio } : {}),
      ...(video !== undefined ? { video } : {}),
      reasoning,
      efforts: effortsFor(reasoning),
      ...(pricing ? { pricing: { prompt: pricing.prompt, completion: pricing.completion } } : {})
    }
  }

  /**
   * Synchronous snapshot of the models already KNOWN to the provider — built
   * from the caches populated by earlier `listModels()` calls (the Settings
   * model picker + the cold-start warmup in `stream`). This is the read-only
   * registry the subagent model auto-select heuristic consumes (§2.20/§2.26):
   * it must NOT trigger a network probe on every subagent spawn, so it reads
   * the cache and returns whatever is warm (empty on a cold start → the
   * heuristic safely falls back to the main model, i.e. today's behavior).
   *
   * NOTE (Task 7): consolidate this behind `capabilitiesFor(model)` once it
   * exists; the `ModelInfo` fields returned here already mirror those caches.
   */
  cachedModels(): ModelInfo[] {
    const ids = new Set<string>([...this.contextLengths.keys(), ...this.visionByModel.keys()])
    const out: ModelInfo[] = []
    for (const id of ids) {
      const contextLength = this.contextLengths.get(id)
      const vision = this.visionByModel.get(id)
      const kind = this.kindByModel.get(id)
      out.push({
        id,
        name: id,
        ...(contextLength !== undefined ? { contextLength } : {}),
        ...(vision !== undefined ? { vision } : {}),
        ...(kind !== undefined ? { kind } : {})
      })
    }
    return out
  }

  async listModels(): Promise<ModelInfo[]> {
    const p = this.provider()
    const { baseURL, apiKey } = p
    if (!apiKey) return []

    // Different providers expose /models at different paths relative to the
    // chat base URL (e.g. OpenRouter: <base>/models; Minimax: <base>/v1/models;
    // some host it at the origin). Try sensible candidates and use the first
    // that returns a usable list.
    for (const url of modelsUrlCandidates(baseURL)) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
          // Bound each probe so a hung provider can't leave the model picker
          // (or the lazy pricing warmup) awaiting forever. The catch below
          // treats the AbortError like any other failure and tries the next URL.
          signal: AbortSignal.timeout(MODELS_TIMEOUT_MS)
        })
        if (!res.ok) continue
        const body = (await res.json()) as { data?: unknown }
        const data = Array.isArray(body.data) ? body.data : []
        const models = data
          .map((raw) => this.toModelInfo(raw))
          .filter((m): m is ModelInfo => m !== null)
        if (models.length > 0) return models
      } catch {
        // try the next candidate
      }
    }
    return []
  }

  /** Parse one provider model record (OpenAI or Anthropic shape) → ModelInfo. */
  private toModelInfo(raw: unknown): ModelInfo | null {
    if (typeof raw !== 'object' || raw === null) return null
    const m = raw as OpenAIModel & { display_name?: string }
    if (typeof m.id !== 'string') return null
    const contextLength = typeof m.context_length === 'number' ? m.context_length : undefined
    if (contextLength) this.contextLengths.set(m.id, contextLength)
    // Prefer authoritative provider metadata (architecture.*); fall back to an
    // id/name keyword heuristic for providers that don't advertise modality
    // (e.g. NVIDIA NIM). The heuristic only ever ADDS a positive capability —
    // it never marks a model as non-vision — so unknowns stay unknown.
    const hay = `${m.id} ${m.name ?? ''}`
    const vision = detectVision(m) ?? detectModalityByName(hay, 'image')
    if (vision !== undefined) this.visionByModel.set(m.id, vision)
    const audio = detectInputModality(m, 'audio') ?? detectModalityByName(hay, 'audio')
    const video = detectInputModality(m, 'video') ?? detectModalityByName(hay, 'video')
    const pricing = parsePricing(m)
    if (pricing) this.pricingByModel.set(m.id, pricing)
    const reasoning = detectReasoning(m)
    // Cache the remaining capability axes so `capabilitiesFor` — the single
    // authoritative capability surface (§2.26/§2.27) — can read them straight
    // from the registry without re-probing. Only cache a KNOWN value: an
    // absent entry keeps a capability "unknown" so the accessor stays neutral.
    if (audio !== undefined) this.audioByModel.set(m.id, audio)
    if (video !== undefined) this.videoByModel.set(m.id, video)
    if (reasoning !== undefined) this.reasoningByModel.set(m.id, reasoning)
    // Coarse category so the UI can group models (chat picker vs an embedding
    // picker, etc.) — a provider like NVIDIA NIM lists chat/embedding/rerank/
    // image models together, and mixing them into one dropdown is the bug.
    const kind = detectModelKind(m)
    this.kindByModel.set(m.id, kind)
    return {
      id: m.id,
      name: m.name ?? m.display_name ?? m.id,
      description: m.description,
      contextLength,
      vision,
      ...(audio !== undefined ? { audio } : {}),
      ...(video !== undefined ? { video } : {}),
      reasoning,
      efforts: effortsFor(reasoning),
      kind
    }
  }

  async *stream(
    messages: ChatMessage[],
    tools: unknown[],
    signal: AbortSignal,
    opts?: ProviderCallOptions
  ): AsyncIterable<ProviderStreamEvent> {
    const base = this.provider()
    // Per-call overrides (subagents run a cheaper model / lower effort). Anything
    // omitted falls back to the configured provider settings; an unset (empty)
    // model is resolved from the registry (§2.25) via resolveModel.
    const p: ProviderSettings = {
      ...base,
      model: this.resolveModel(opts?.model),
      reasoningEffort: opts?.reasoningEffort ?? base.reasoningEffort
    }
    const { baseURL, apiKey, model } = p

    // First-run UX (bugfix.md §2.9): with no API key, an empty Bearer just
    // earns a raw 401. Short-circuit with an actionable message and skip the
    // doomed round-trip (mirrors listModels' no-key short-circuit).
    if (apiKey.trim() === '') {
      yield { type: 'error', message: 'No provider API key — add one in Settings (Provider ▸ API key).' }
      return
    }

    // Bound global stream concurrency (orchestrator + parallel subagents) so a
    // large fan-out can't stampede the provider into rate limits. Released in
    // the finally below when the generator completes, returns, or is aborted.
    const releaseSlot = await this.sem.acquire(signal)
    if (signal.aborted) { releaseSlot(); yield { type: 'stop' }; return }
    try {
    const limits = this.config.get().limits
    const maxRetries = limits.providerMaxRetries
    const retryBudgetMs = limits.providerRetryBudgetMs
    let retryWaitMs = 0

    const format = resolveFormat(p.wireFormat, baseURL)
    const base = ProviderService.trimSlash(baseURL)
    const url =
      format === 'anthropic' ? versionedUrl(base, 'messages') : versionedUrl(base, 'chat/completions')
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    }
    // Native Anthropic (api.anthropic.com) authenticates with `x-api-key`, not
    // `Authorization: Bearer`. Gateways like OpenRouter accept the Bearer form.
    // Normalize the key: a trailing newline/space (very common on paste) makes
    // `fetch` throw "Invalid header value", which would be caught as a network
    // error and pointlessly retried maxRetries times with a misleading message.
    const key = apiKey.trim()
    if (format === 'anthropic' && isNativeAnthropic(baseURL)) {
      headers['x-api-key'] = key
      headers['anthropic-version'] = '2023-06-01'
    } else {
      headers['Authorization'] = `Bearer ${key}`
      if (format === 'anthropic') headers['anthropic-version'] = '2023-06-01'
    }

    // Some models/endpoints can't accept image input. Rather than hard-failing
    // (which would stop the agent loop mid-task and force a re-prompt), strip
    // the images and retry once, remember the model so later calls skip images
    // up-front, and add a system note telling the model to read via text tools.
    // Pre-strip when we ALREADY know the model has no vision — from a prior
    // runtime rejection (noImageModels) OR from the /models capability data
    // (visionByModel === false) — so a screenshot-driven turn on a text-only
    // model continues (with a "can't see images" note) instead of eating a
    // guaranteed error round-trip first. Shared by every workspace + subagents.
    let stripImages = this.noImageModels.has(model) || this.visionByModel.get(model) === false

    // Context fitting needs the model's real context length. On a cold start the
    // cache is empty until /models is fetched, so we'd fall back to 128k and
    // could overflow a smaller-context model on a long conversation (a hard 400
    // that fails the turn). Warm the cache once, bounded, before the first call.
    if (!this.contextLengths.has(model)) {
      // Signal-aware so a user cancel during the cold-start warmup bails the
      // wait immediately instead of pinning the turn for up to 4s.
      await Promise.race([this.ensurePricing(), sleep(4_000, signal)])
    }

    const request = (strip: boolean): Promise<Response> => {
      // Bound HEADER acquisition: a provider that accepts the connection but
      // never responds would otherwise hang the whole turn. Compose a timeout
      // controller with the caller's signal, and clear the timer as soon as the
      // response resolves — so this deadline covers only "time to first response
      // headers", never the (legitimately long) body stream that follows.
      const timeoutCtl = new AbortController()
      const timer = setTimeout(
        () => timeoutCtl.abort(new Error(`provider did not respond within ${HEADER_TIMEOUT_MS}ms`)),
        HEADER_TIMEOUT_MS
      )
      const combined = AbortSignal.any([signal, timeoutCtl.signal])
      return fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(
          format === 'anthropic'
            ? this.buildBody(messages, tools, p, strip)
            : this.buildOpenAIBody(messages, tools, p, strip)
        ),
        signal: combined
      }).finally(() => clearTimeout(timer))
    }

    let resBody: ReadableStream<Uint8Array> | NodeJS.ReadableStream
    // Acquire a streaming response with retry. Transient failures (429 rate
    // limits, 5xx, network errors) are retried with escalating backoff up to 10
    // times; image-input errors trigger a one-shot image-strip retry (not
    // counted); permanent client errors (400/401/403/404) fail fast.
    let attempt = 0
    for (;;) {
      if (signal.aborted) { yield { type: 'stop' }; return }

      let res: Response
      try {
        res = await request(stripImages)
      } catch (err) {
        // A user Stop aborts the shared signal and rejects the in-flight fetch.
        // That is a clean cancellation, NOT a network failure — surface it as a
        // stop so the user never sees a spurious "network issue — retrying"
        // notice or a red error for something they intentionally cancelled.
        if (signal.aborted) { yield { type: 'stop' }; return }
        // Network/transport error → retry while within BOTH the attempt cap and
        // the cumulative-wait budget, else fail fast with a clear error.
        const delay = retryDelayMs(attempt)
        if (attempt < maxRetries && retryWaitMs + delay <= retryBudgetMs) {
          retryWaitMs += delay
          log.warn(`network error, retry ${attempt + 1}/${maxRetries} in ${delay / 1000}s:`, errorMessage(err))
          yield { type: 'notice', message: `Network issue — retrying (${attempt + 1}/${maxRetries}) in ${delay / 1000}s…` }
          if (!(await sleep(delay, signal))) { yield { type: 'stop' }; return }
          attempt++
          continue
        }
        yield { type: 'error', message: `${errorMessage(err)} (gave up after ${attempt + 1} attempt(s))` }
        return
      }

      if (res.ok) {
        if (!res.body) { yield { type: 'error', message: 'Provider response had no body' }; return }
        resBody = res.body
        break
      }

      // Not OK — read the detail once to classify the failure.
      const detail = await res.text().catch(() => '')

      // Image-input error → strip images and retry immediately (one-shot).
      // Trigger on an explicit image-rejection message OR — as a safety net so
      // the agent loop never dead-ends on a picture — on ANY generic client
      // rejection (400/422) when images are present and we haven't stripped
      // yet. Stripping + retrying once is cheap and safe: if the real problem
      // was something else, the retry surfaces that error instead of masking it.
      const definiteImageError = isImageInputError(res.status, detail)
      if (
        !stripImages &&
        hasImages(messages) &&
        (definiteImageError || res.status === 400 || res.status === 422)
      ) {
        // Only PERMANENTLY brand the model as no-vision on a DEFINITIVE image
        // rejection. A generic 400/422 can be transient or unrelated (a bad
        // param, a fluke), so branding the model blind there would make a
        // vision-capable model be told "you have NO vision" in its system
        // prompt forever — the exact bug where switching to a vision model
        // still reported no vision. In that case just strip-and-retry ONCE
        // without persisting; a real image problem still gets caught by the
        // explicit `isImageInputError` check.
        if (definiteImageError) {
          this.noImageModels.add(model)
          log.warn(`model ${model} rejected image input (${res.status}); marking no-vision and continuing text-only`)
        } else {
          log.warn(`model ${model} returned ${res.status} with images present; retrying once text-only (not marking no-vision)`)
        }
        stripImages = true
        yield { type: 'notice', message: 'Retrying without images for this request.' }
        continue
      }

      // Transient (rate limit / server) error → back off and retry while
      // within both the attempt cap and the cumulative-wait budget.
      // Honor the provider's Retry-After on 429 (seconds), capped so a hostile
      // header can't stall the turn for minutes; otherwise use the backoff
      // ladder. Retrying too early on 429 just burns the attempt budget.
      const retryAfter = Number(res.headers.get('retry-after'))
      const delay =
        res.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 60_000)
          : retryDelayMs(attempt)
      if (isTransient(res.status) && attempt < maxRetries && retryWaitMs + delay <= retryBudgetMs) {
        retryWaitMs += delay
        log.warn(`provider ${res.status}, retry ${attempt + 1}/${maxRetries} in ${delay / 1000}s`)
        const reason = res.status === 429 ? 'rate limited' : `provider error ${res.status}`
        yield { type: 'notice', message: `${reason} — retrying (${attempt + 1}/${maxRetries}) in ${delay / 1000}s…` }
        if (!(await sleep(delay, signal))) { yield { type: 'stop' }; return }
        attempt++
        continue
      }

      // Permanent error (or retries/budget exhausted) → surface it.
      yield { type: 'error', message: failMessage(res, detail) }
      return
    }

    // Ensure per-token pricing is cached so usage events carry a real cost.
    // Fire-and-forget: if it resolves before the stream's usage event fires
    // (streams take seconds), the cost attaches this turn; otherwise next turn.
    if (!this.pricingByModel.has(model)) void this.ensurePricing()

    // Measure response latency from the moment the response body starts
    // streaming (headers already acquired via the retry loop above) to the
    // usage event — i.e. the model's generation time (Req 2.3). Enrich every
    // usage event with the resolved model id (Req 2.2) so downstream can build
    // per-model metrics, plus this latency and the streamed cached/reasoning
    // token dimensions the parsers surfaced.
    const streamStartedAt = Date.now()
    const source = format === 'anthropic' ? parseAnthropicStream(resBody, signal) : parseOpenAIStream(resBody, signal)
    for await (const ev of source) {
      // A user cancel mid-body must end the turn cleanly, not keep draining
      // queued events after the abort.
      if (signal.aborted) { yield { type: 'stop' }; return }
      if (ev.type === 'usage' && ev.usage) {
        const pr = this.pricingByModel.get(model)
        if (pr) ev.usage.costUsd = ev.usage.inputTokens * pr.prompt + ev.usage.outputTokens * pr.completion
        ev.usage.model = model
        ev.usage.latencyMs = Date.now() - streamStartedAt
      }
      yield ev
    }
    } finally {
      // Release the concurrency slot on ANY exit path — normal completion,
      // early return (abort/error), or the consumer stopping iteration (which
      // runs the generator's finally via .return()).
      releaseSlot()
    }
  }

  /** Populate the pricing/context/vision caches from /models, once at a time. */
  private ensurePricing(): Promise<void> {
    if (this.pricingFetch) return this.pricingFetch
    this.pricingFetch = this.listModels()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => { this.pricingFetch = null })
    return this.pricingFetch
  }

  /**
   * Build the Anthropic `/messages` request body. When `stripImages` is set
   * (model can't see images) all image blocks are removed and a note is added
   * to the system prompt steering the model toward text-extraction tools.
   */
  private buildBody(
    messages: ChatMessage[],
    tools: unknown[],
    p: ProviderSettings,
    stripImages: boolean
  ): Record<string, unknown> {
    const { model, maxTokens, temperature, reasoningEffort } = p

    const systemParts = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
    const stableSystem = systemParts[0] ?? ''
    let volatileSystem = systemParts.slice(1).join('\n\n')
    if (stripImages) {
      const note =
        'Note: the current model cannot view images. Screenshots return no ' +
        'visual data — use text tools like browser_extract_text (or read the ' +
        'tool result text) to understand page or screen content, and continue.'
      volatileSystem = volatileSystem ? `${volatileSystem}\n\n${note}` : note
    }
    const fullSystem = [stableSystem, volatileSystem].filter(Boolean).join('\n\n')

    const nonSystem = messages.filter((m) => m.role !== 'system')
    const normalized = normalizeConvo(nonSystem)
    const reasoningOn = Boolean(reasoningEffort && reasoningEffort !== 'off')
    const nativeAnthropic = isNativeAnthropic(p.baseURL)
    // Native-Anthropic reasoning bumps max_tokens to (thinking budget + reply
    // headroom). Compute that BUMPED output reservation BEFORE fitting input, so
    // fitToContext trims history against the REAL reservation. Otherwise the
    // input was fitted against the smaller base cap while max_tokens was raised
    // afterward, and input + max_tokens could exceed the model window → HTTP 400
    // exactly when reasoning is requested with a small maxTokens.
    const baseMaxOut = effectiveMaxTokens('anthropic', maxTokens, this.contextLengths.get(model))
    const thinkBudget = reasoningOn && nativeAnthropic ? Math.max(1024, thinkingBudget(reasoningEffort)) : 0
    const maxOut = thinkBudget > 0 ? Math.max(baseMaxOut, thinkBudget + 1024) : baseMaxOut
    const systemTokens = Math.ceil(fullSystem.length / 4)
    // Tool JSON schemas count toward the input context too — reserve them so a
    // large tool set (built-ins + MCP) can't push the request over the window.
    const toolTokens = estimateToolTokens(tools)
    const fitted = this.fitToContext(normalized, model, maxOut, systemTokens + toolTokens)
    const convo = fitted.map((m) => toAnthropicMessage(m, stripImages))

    const body: Record<string, unknown> = {
      model,
      max_tokens: maxOut,
      stream: true,
      messages: convo
    }
    // Prompt caching: mark only the stable system prefix and the tool schemas
    // with `cache_control`; per-turn system content remains in a following,
    // uncached block. The system block and the LAST tool carry the cache
    // breakpoints (a breakpoint caches everything up to and including it).
    // Gated by the promptCache setting.
    const useCache = p.promptCache !== false
    if (fullSystem) {
      body.system = useCache
        ? [
            { type: 'text', text: stableSystem, cache_control: { type: 'ephemeral' } },
            ...(volatileSystem ? [{ type: 'text', text: volatileSystem }] : [])
          ]
        : fullSystem
    }
    if (tools.length > 0) {
      const anthTools = tools.map(toAnthropicTool) as unknown as Record<string, unknown>[]
      if (useCache && anthTools.length > 0) {
        const last = anthTools.length - 1
        anthTools[last] = { ...anthTools[last], cache_control: { type: 'ephemeral' } }
      }
      body.tools = anthTools
    }
    // Apply reasoning the way THIS endpoint actually understands it:
    //  • native Anthropic (api.anthropic.com) → `thinking` with a token budget;
    //  • OpenRouter (and other unified gateways) → top-level `reasoning.effort`.
    // Temperature is omitted while reasoning is on (many reasoning models reject
    // a custom temperature). Previously this sent `output_config`, which neither
    // endpoint reads — so the effort had no effect at all.
    if (reasoningOn) {
      if (nativeAnthropic) {
        // maxOut already reserves (thinkBudget + reply headroom) and the input
        // was fitToContext'd against it above, so input + max_tokens stays
        // within the model window. Anthropic requires the thinking budget to be
        // strictly LESS than max_tokens, which maxOut ≥ thinkBudget + 1024 holds.
        body.thinking = { type: 'enabled', budget_tokens: thinkBudget }
      } else {
        body.reasoning = { effort: normalizeEffort(reasoningEffort) }
      }
    } else {
      body.temperature = temperature
    }
    return body
  }

  /**
   * Build an OpenAI-compatible `/chat/completions` request body by translating
   * our internal (Anthropic-style) conversation — tool_use → `tool_calls`,
   * tool_result → `role:'tool'` messages, images → `image_url` parts. This lets
   * the agent (which always reasons in Anthropic tool style) talk to any
   * OpenAI-compatible provider (Minimax, OpenAI, Groq, DeepSeek, …).
   */
  private buildOpenAIBody(
    messages: ChatMessage[],
    tools: unknown[],
    p: ProviderSettings,
    stripImages: boolean
  ): Record<string, unknown> {
    const { model, maxTokens, temperature, reasoningEffort } = p

    let system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n')
      .trim()
    if (stripImages) {
      const note =
        'Note: the current model cannot view images. Screenshots return no ' +
        'visual data — use text tools like browser_extract_text to understand ' +
        'page or screen content, and continue.'
      system = system ? `${system}\n\n${note}` : note
    }

    const nonSystem = messages.filter((m) => m.role !== 'system')
    const normalized = normalizeConvo(nonSystem)
    const maxOut = effectiveMaxTokens('openai', maxTokens, this.contextLengths.get(model))
    const systemTokens = Math.ceil(system.length / 4)
    const toolTokens = estimateToolTokens(tools)
    const fitted = this.fitToContext(normalized, model, maxOut || 8192, systemTokens + toolTokens)

    const oaMessages: unknown[] = []
    if (system) oaMessages.push({ role: 'system', content: system })
    for (const m of fitted) oaMessages.push(...toOpenAIMessages(m, stripImages))

    const reasoningOn = Boolean(reasoningEffort && reasoningEffort !== 'off')
    const body: Record<string, unknown> = {
      model,
      stream: true,
      stream_options: { include_usage: true },
      messages: oaMessages
    }
    // 0 = auto → omit max_tokens so the model uses its own default ceiling.
    if (maxOut > 0) body.max_tokens = maxOut
    if (tools.length > 0) {
      body.tools = tools.map(toOpenAITool)
      body.tool_choice = 'auto'
    }
    // Reasoning: OpenRouter understands top-level `reasoning.effort`; native
    // OpenAI-compatible endpoints use `reasoning_effort`. Either way the level
    // is normalized to one the provider actually accepts (low/medium/high).
    if (reasoningOn) {
      const level = normalizeEffort(reasoningEffort)
      if (isOpenRouter(p.baseURL)) body.reasoning = { effort: level }
      else body.reasoning_effort = level
    } else {
      body.temperature = temperature
    }
    return body
  }

  /**
   * Session-based context-window management. Keeps the most recent turns that
   * fit the model's context budget (context length − output reservation − the
   * system prompt − a safety margin), dropping the oldest. tool_use/tool_result
   * pairing is preserved because we keep a contiguous tail and then strip any
   * orphaned leading tool_result turn whose tool_use was trimmed away.
   */
  private fitToContext(
    messages: ChatMessage[],
    model: string,
    maxTokens: number,
    systemTokens: number
  ): ChatMessage[] {
    const contextLength = this.contextWindowFor(model)
    const budget = Math.max(2_000, contextLength - maxTokens - systemTokens - 2_000)

    // Walk newest → oldest, keeping messages until the budget is exhausted.
    let total = 0
    let start = 0
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (!msg) continue
      const cost = estimateTokens(msg)
      if (total + cost > budget && i < messages.length - 1) {
        start = i + 1
        break
      }
      total += cost
    }

    let tail = messages.slice(start)
    // The provider requires the first message to be a `user` turn, and a leading
    // tool_result whose tool_use was trimmed away is invalid. Drop leading
    // ORPHANED tool_result turns (their tool_use is gone). Then, if the tail
    // still begins with an assistant turn, PREPEND a minimal synthetic user turn
    // instead of stripping it.
    //
    // Why not strip the leading assistant (the old behavior): a long recursive
    // tool loop has NO "clean" user turn after the very first prompt — every
    // later user turn is a tool_result. Once the budget forced the initial
    // prompt out, "strip assistant + orphaned tool_result until a clean user
    // turn" cascaded through EVERY valid tool_use/tool_result pair and collapsed
    // the entire recent conversation to nothing, so the model was sent an EMPTY
    // history (a hard 400 on the Anthropic wire; total mid-task context loss on
    // OpenAI). A synthetic user boundary keeps the recent working context valid.
    const CONTINUATION =
      '(Continuing the task — earlier turns were trimmed to fit the model context window.)'
    // Preferred path: strip leading assistant + orphaned tool_result turns until
    // the tail begins with a CLEAN user turn — the provider's required start.
    let cleaned = tail
    while (cleaned.length > 0) {
      const head = cleaned[0]
      if (!head) break
      const orphanResult = head.role === 'user' && Boolean(head.toolResults?.length)
      if (head.role === 'assistant' || orphanResult) {
        cleaned = cleaned.slice(1)
        continue
      }
      break
    }
    if (cleaned.length > 0) {
      tail = cleaned
    } else {
      // No clean user turn exists in the retained window — a long RECURSIVE TOOL
      // loop, where every user turn after the first prompt is a tool_result.
      // Stripping to "a clean user turn" (the old behavior) therefore removed the
      // ENTIRE recent conversation and sent the model an EMPTY history (a hard
      // 400 on the Anthropic wire; total mid-task context loss). Instead retain
      // the recent window behind a synthetic user boundary, dropping only a
      // leading orphaned tool_result whose tool_use was trimmed away.
      let recent = messages.slice(start)
      while (recent.length > 0 && recent[0]!.role === 'user' && Boolean(recent[0]!.toolResults?.length)) {
        recent = recent.slice(1)
      }
      tail = recent.length > 0 ? [{ role: 'user', content: CONTINUATION }, ...recent] : [{ role: 'user', content: CONTINUATION }]
    }

    // Safety net: the newest turn is ALWAYS retained (the loop above never
    // trims index length-1), so a single oversized final turn — a huge pasted
    // file, a giant tool_result — would still overflow the window and earn a
    // hard 400 that fails the task. If the retained tail alone exceeds the
    // budget, truncate the text-bearing fields of its largest message so the
    // request fits instead of failing outright. Clone before mutating so the
    // persisted session history is never altered.
    const tailTokens = tail.reduce((n, m) => n + estimateTokens(m), 0)
    if (tailTokens > budget && tail.length > 0) {
      tail = truncateTailToBudget(tail, budget)
    }
    return tail
  }
}

/** Marker appended to any field trimmed by the context-fitting safety net. */
const TRUNCATION_MARKER = '\n\n…[truncated to fit the model context window]'

/**
 * Shrink the text-bearing fields of the retained tail so its estimated token
 * cost fits within `budget`. Targets the single largest text field first
 * (message `content` or a `toolResults[].content`), truncating by characters
 * (≈4 chars/token). Operates on shallow clones so session history is untouched.
 */
function truncateTailToBudget(tail: ChatMessage[], budget: number): ChatMessage[] {
  const budgetChars = Math.max(1_000, budget * 4)
  // Sum current text length across all fields we can trim.
  const clones = tail.map((m) => ({ ...m }))
  const textLen = (m: ChatMessage): number =>
    (m.content?.length ?? 0) + (m.toolResults?.reduce((n, r) => n + (r.content?.length ?? 0), 0) ?? 0)
  let totalChars = clones.reduce((n, m) => n + textLen(m), 0)
  if (totalChars <= budgetChars) return clones

  // Scale every text field down by the same ratio so we keep context from each
  // message rather than nuking one entirely.
  const ratio = budgetChars / totalChars
  for (const m of clones) {
    if (m.content && m.content.length > 200) {
      const keep = Math.max(200, Math.floor(m.content.length * ratio) - TRUNCATION_MARKER.length)
      if (keep < m.content.length) m.content = m.content.slice(0, keep) + TRUNCATION_MARKER
    }
    if (m.toolResults?.length) {
      m.toolResults = m.toolResults.map((r) => {
        if (r.content && r.content.length > 200) {
          const keep = Math.max(200, Math.floor(r.content.length * ratio) - TRUNCATION_MARKER.length)
          if (keep < r.content.length) return { ...r, content: r.content.slice(0, keep) + TRUNCATION_MARKER }
        }
        return r
      })
    }
  }
  // Recompute; if still over (many small fields below the 200-char floor),
  // hard-trim the largest remaining content field.
  totalChars = clones.reduce((n, m) => n + textLen(m), 0)
  if (totalChars > budgetChars) {
    let largest: ChatMessage | undefined
    let largestLen = 0
    for (const m of clones) {
      const len = m.content?.length ?? 0
      if (len > largestLen) { largestLen = len; largest = m }
    }
    if (largest?.content) {
      const overflow = totalChars - budgetChars
      const keep = Math.max(200, largest.content.length - overflow - TRUNCATION_MARKER.length)
      largest.content = largest.content.slice(0, keep) + TRUNCATION_MARKER
    }
  }
  return clones
}

/** Estimate tokens consumed by the tool JSON schemas sent with the request. */
function estimateToolTokens(tools: unknown[]): number {
  if (!tools || tools.length === 0) return 0
  let chars = 0
  for (const t of tools) {
    try { chars += JSON.stringify(t).length } catch { chars += 200 }
  }
  return Math.ceil(chars / 4)
}

/** Rough token estimate (≈4 chars/token; images priced as a flat block cost). */
function estimateTokens(m: ChatMessage): number {
  let chars = m.content?.length ?? 0
  if (m.toolUses) for (const t of m.toolUses) chars += JSON.stringify(t.input).length + t.name.length
  if (m.toolResults) for (const r of m.toolResults) chars += r.content?.length ?? 0
  let tokens = Math.ceil(chars / 4)
  const imgs = (m.images?.length ?? 0) + (m.toolResults?.reduce((n, r) => n + (r.images?.length ?? 0), 0) ?? 0)
  tokens += imgs * 1_400
  return tokens
}

/** True when any message carries image content — either a plain message image
 *  OR an image riding inside a tool result (e.g. a desktop/browser screenshot,
 *  which is where vision content usually enters during autonomous work). The
 *  tool-result case is essential: without it the image strip-and-retry fallback
 *  never fires for screenshots on a non-vision model, and the loop hard-fails. */
function hasImages(messages: ChatMessage[]): boolean {
  return messages.some(
    (m) =>
      (m.images && m.images.length > 0) ||
      (m.toolResults?.some((r) => r.images && r.images.length > 0) ?? false)
  )
}

/**
 * Effort levels to offer for a model. There is no provider API that enumerates
 * exact per-model effort levels, so we offer the standard, provider-honored set
 * (off/low/medium/high — what OpenRouter `reasoning.effort` and OpenAI
 * `reasoning_effort` actually accept) whenever the model supports reasoning. A
 * model the provider reports as NON-reasoning gets NONE, so the control is
 * hidden for it instead of showing options that do nothing.
 */
function effortsFor(reasoning: boolean | undefined): ReasoningEffort[] {
  if (reasoning === false) return []
  return ['off', 'low', 'medium', 'high']
}

/** Collapse our internal effort ladder to a provider-accepted level. */
function normalizeEffort(e: ReasoningEffort): 'low' | 'medium' | 'high' {
  if (e === 'low') return 'low'
  if (e === 'medium') return 'medium'
  return 'high' // high / xhigh / max all map to the provider's "high"
}

/** Anthropic thinking budget (tokens) for an effort level. */
function thinkingBudget(e: ReasoningEffort): number {
  switch (normalizeEffort(e)) {
    case 'low': return 4096
    case 'medium': return 8192
    default: return 16384
  }
}

function isOpenRouter(baseURL: string): boolean {
  return baseURL.toLowerCase().includes('openrouter.ai')
}

function isNativeAnthropic(baseURL: string): boolean {
  return baseURL.toLowerCase().includes('anthropic.com')
}

/**
 * Detect reasoning/effort support from a model's `supported_parameters`
 * (OpenRouter). Returns undefined when the provider doesn't report params, so
 * the UI can fall back to showing the control rather than wrongly hiding it.
 */
function detectReasoning(m: OpenAIModel): boolean | undefined {
  const params = m.supported_parameters
  if (!Array.isArray(params)) return undefined
  return params.some((p) => {
    const x = p.toLowerCase()
    return x === 'reasoning' || x === 'reasoning_effort' || x === 'include_reasoning'
  })
}

/**
 * Detect whether a model accepts a given INPUT modality (image/audio/video)
 * from an OpenRouter model's architecture metadata. Returns undefined when the
 * data is absent (capability unknown) so the UI can stay neutral rather than
 * claiming "unsupported".
 */
function detectInputModality(m: OpenAIModel, kind: 'image' | 'audio' | 'video'): boolean | undefined {
  const arch = m.architecture
  if (!arch) return undefined
  if (Array.isArray(arch.input_modalities)) {
    return arch.input_modalities.some((x) => x.toLowerCase() === kind)
  }
  if (typeof arch.modality === 'string') {
    // e.g. "text+image->text" — inspect the INPUT side (before "->").
    const input = arch.modality.split('->')[0] ?? ''
    return input.toLowerCase().includes(kind)
  }
  return undefined
}

/** Detect image/vision support (kept as a named helper for readability). */
function detectVision(m: OpenAIModel): boolean | undefined {
  return detectInputModality(m, 'image')
}

/**
 * Name-hint tokens for reasoning/thinking support, used ONLY as a fallback by
 * {@link ProviderService.capabilitiesFor} when the registry (`/models`
 * `supported_parameters`) is silent about a model. Mirrors the renderer's
 * `useProviderControls` hint list, but lives here so `capabilitiesFor` is the
 * single main-process authority: a registry-reported value always wins, and
 * this hint only fills the gap. A miss returns `false` (never marks a
 * registry-known reasoning model as non-reasoning).
 */
const REASONING_NAME_HINTS = [
  'o1', 'o3', 'o4', 'gpt-5', 'reason', 'think', 'deepseek-r', 'qwq',
  'claude-3.7', 'claude-sonnet-4', 'claude-opus-4', 'grok-3', 'gemini-2.5', 'gemini-3'
]

/** Reasoning-support name heuristic (fallback only; see {@link REASONING_NAME_HINTS}). */
function detectReasoningByName(model: string): boolean {
  const hay = model.toLowerCase()
  return REASONING_NAME_HINTS.some((h) => hay.includes(h))
}

/**
 * Keyword hints for modality when a provider's `/models` carries NO capability
 * metadata (e.g. NVIDIA NIM returns bare OpenAI records — no `architecture`).
 * These are pattern tokens that generalize across providers and future models,
 * NOT a hardcoded per-provider allow-list. A hit means "supports this input";
 * a miss means "unknown" (never a false negative), so we never wrongly claim a
 * model can't see/hear.
 */
const MODALITY_HINTS: Record<'image' | 'audio' | 'video', string[]> = {
  image: [
    'vision', 'multimodal', 'vlm', '-vl', 'vl-', '-vl-', 'omni', 'kosmos', 'neva', 'vila',
    'pixtral', 'llava', 'internvl', 'qwen-vl', 'qwen2-vl', 'qwen2.5-vl', 'janus', 'molmo',
    'aria', 'fuyu', 'deplot', 'maverick', 'gemma-3n', 'cosmos-reason', 'nemotron-parse',
    'nemoretriever-parse', 'phi-3-vision', 'phi-3.5-vision', 'phi-4-multimodal', 'nano-vl'
  ],
  audio: [
    '-asr', 'asr-', 'asr', 'speech', 'riva', 'whisper', '-tts', 'tts-', 'voice',
    'canary', 'conformer', 'magpie', 'parakeet', 'audio'
  ],
  video: ['video', 'cosmos-transfer', 'cosmos3', 'cosmos-predict', 'videollama']
}

/** Heuristic modality detection from a model id/name. Returns true on a strong
 *  match, undefined (unknown) otherwise — never false. */
function detectModalityByName(idAndName: string, kind: 'image' | 'audio' | 'video'): boolean | undefined {
  const hay = idAndName.toLowerCase()
  return MODALITY_HINTS[kind].some((h) => hay.includes(h)) ? true : undefined
}

/** Id/name hints for EMBEDDING models (asymmetric retrieval + general text). */
const EMBED_HINTS = [
  'embed', 'embedding', 'embedqa', 'text-embedding', 'nv-embed',
  'bge-m3', 'bge-large', 'bge-base', 'bge-small', 'gte-', 'e5-',
  'arctic-embed', 'mxbai-embed', 'nomic-embed', 'jina-embed', 'gte-qwen'
]
/** Id/name hints for IMAGE-GENERATION models. */
const IMAGE_HINTS = [
  'stable-diffusion', 'sdxl', 'sd3', 'flux', 'dall-e', 'dalle', 'kandinsky',
  'text-to-image', 'consistory', 'sana', 'playground-v', 'stable-cascade', 'pixart'
]

/**
 * Classify a model into a coarse {@link ModelKind} from its id/name (and output
 * modalities when the provider reports them). Order matters: rerank first (a
 * `bge-reranker` is NOT an embedder), then embedding, then image generation;
 * everything else is a chat/completions model. Pattern-based so it generalizes
 * across providers (NVIDIA NIM, OpenAI, OpenRouter, local servers) rather than
 * being a hardcoded per-provider allow-list.
 */
function detectModelKind(m: OpenAIModel): ModelKind {
  const hay = `${m.id} ${m.name ?? ''}`.toLowerCase()
  if (hay.includes('rerank')) return 'rerank'
  if (EMBED_HINTS.some((h) => hay.includes(h))) return 'embedding'
  if (IMAGE_HINTS.some((h) => hay.includes(h))) return 'image'
  // Output-modality metadata (OpenRouter-style) that emits ONLY images.
  const out = m.architecture?.output_modalities
  if (Array.isArray(out) && out.length > 0 && out.every((x) => x.toLowerCase() === 'image')) return 'image'
  return 'chat'
}

/**
 * Parse OpenRouter per-token USD pricing. Values are strings like "0.000003"
 * (USD per token). Returns null when absent or non-positive so we don't record
 * a bogus zero price that would mask a real cost.
 */
function parsePricing(m: OpenAIModel): { prompt: number; completion: number } | null {
  const p = m.pricing
  if (!p) return null
  const prompt = Number(p.prompt)
  const completion = Number(p.completion)
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return null
  if (prompt <= 0 && completion <= 0) return null
  return { prompt, completion }
}

/** Heuristic: does this provider error mean "this model can't accept images"? */
function isImageInputError(status: number, detail: string): boolean {
  const d = detail.toLowerCase()
  if (!d.includes('image')) return false
  return (
    d.includes('image input') ||
    d.includes('support image') ||
    d.includes('endpoint') ||
    d.includes('not support') ||
    d.includes('unsupported') ||
    // A malformed/blank image the provider rejected — retry without images
    // rather than hard-failing the whole turn.
    d.includes('invalid image') ||
    d.includes('mime type') ||
    d.includes('expected image') ||
    status === 404
  )
}

function failMessage(res: Response, detail: string): string {
  return `Provider request failed: ${res.status} ${res.statusText}${detail ? ` — ${detail.slice(0, 500)}` : ''}`
}

/** Whether an HTTP status is a transient failure worth retrying (rate limits,
 *  request timeouts, and server-side errors). Permanent client errors
 *  (400/401/403/404 …) are NOT retried. */
function isTransient(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

/** Sleep for `ms`, resolving false if the signal aborts (so callers can stop
 *  the retry loop promptly when the user cancels). */
function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Choose the wire format: explicit setting, or inferred from the base URL. */
function resolveFormat(setting: WireFormat, baseURL: string): 'anthropic' | 'openai' {
  if (setting === 'anthropic' || setting === 'openai') return setting
  const u = baseURL.toLowerCase()
  // OpenRouter and Anthropic expose the native Anthropic Messages API (which
  // streams the assistant's text before tool_use). A base URL that explicitly
  // points at an /anthropic path is Anthropic-format too. Everything else is
  // treated as OpenAI-compatible (/chat/completions) — Minimax /v1, OpenAI, etc.
  if (u.includes('anthropic') || u.includes('openrouter.ai')) return 'anthropic'
  return 'openai'
}

/**
 * Join a base URL with an API suffix, inserting `/v1` when the base doesn't
 * already end in a version segment. Handles both conventions:
 *   - OpenRouter `…/api/v1`  → `…/api/v1/messages`
 *   - Minimax    `…/anthropic` → `…/anthropic/v1/messages`
 *   - Anthropic  `…api.anthropic.com` → `…/v1/messages`
 */
function versionedUrl(base: string, suffix: string): string {
  const t = base.replace(/\/+$/, '')
  if (/\/v\d+$/i.test(t) || /\/api\/v\d+$/i.test(t)) return `${t}/${suffix}`
  return `${t}/v1/${suffix}`
}

/** Candidate /models URLs to probe (different providers host it differently). */
function modelsUrlCandidates(base: string): string[] {
  const t = base.replace(/\/+$/, '')
  const out = new Set<string>()
  out.add(`${t}/models`)
  out.add(versionedUrl(t, 'models'))
  try {
    const origin = new URL(t).origin
    out.add(`${origin}/v1/models`)
    out.add(`${origin}/models`)
  } catch {
    /* non-absolute base — skip origin candidates */
  }
  return [...out]
}

/**
 * Resolve the effective output cap. 0 = auto: OpenAI omits the cap entirely
 * (returns 0 here), Anthropic — which REQUIRES max_tokens — uses a generous
 * default scaled to the model's context window.
 */
function effectiveMaxTokens(format: 'anthropic' | 'openai', setting: number, contextLength?: number): number {
  if (setting > 0) return setting
  if (format === 'openai') return 0 // omit → model decides
  // Anthropic: pick a generous default, capped to ~1/4 of the context window.
  const byContext = contextLength ? Math.floor(contextLength / 4) : 8192
  return Math.max(4096, Math.min(byContext, 32_000))
}

/** Parse an Anthropic Messages SSE stream into internal provider events. */
async function* parseAnthropicStream(
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  signal?: AbortSignal
): AsyncIterable<ProviderStreamEvent> {
  let inputTokens = 0
  let outputTokens = 0
  // Prompt tokens served from Anthropic's prompt cache (cache_read_input_tokens),
  // when caching is active. 0 when the provider reports none (degrades cleanly).
  let cachedTokens = 0
  try {
    for await (const parsed of parseSSE(body)) {
      const ev = parsed as AnthropicStreamEvent
      switch (ev.type) {
        case 'message_start':
          inputTokens = ev.message?.usage?.input_tokens ?? 0
          if (typeof ev.message?.usage?.cache_read_input_tokens === 'number') {
            cachedTokens = ev.message.usage.cache_read_input_tokens
          }
          break
        case 'content_block_start':
          if (ev.content_block?.type === 'tool_use') {
            yield { type: 'tool_use', toolId: ev.content_block.id ?? `tool_${ev.index ?? 0}`, toolName: ev.content_block.name ?? '' }
          }
          break
        case 'content_block_delta': {
          const d = ev.delta
          if (d?.type === 'text_delta' && d.text) yield { type: 'text', text: d.text }
          else if (d?.type === 'thinking_delta' && d.thinking) yield { type: 'reasoning', text: d.thinking }
          else if (d?.type === 'input_json_delta' && d.partial_json) yield { type: 'tool_input', inputJson: d.partial_json }
          break
        }
        case 'message_delta':
          // Accumulate the LATEST usage (Anthropic sends cumulative totals and
          // may emit message_delta more than once) and emit ONE usage event at
          // stop, so downstream cost accrual can't double-count.
          if (ev.usage) {
            if (typeof ev.usage.input_tokens === 'number') inputTokens = ev.usage.input_tokens
            if (typeof ev.usage.output_tokens === 'number') outputTokens = ev.usage.output_tokens
            if (typeof ev.usage.cache_read_input_tokens === 'number') cachedTokens = ev.usage.cache_read_input_tokens
          }
          break
        case 'error':
          yield { type: 'error', message: ev.error?.message ?? 'provider stream error' }
          return
        case 'message_stop':
          if (inputTokens || outputTokens) yield { type: 'usage', usage: { inputTokens, outputTokens, cachedTokens } }
          yield { type: 'stop' }
          return
        default:
          break
      }
    }
    if (inputTokens || outputTokens) yield { type: 'usage', usage: { inputTokens, outputTokens, cachedTokens } }
    yield { type: 'stop' }
  } catch (err) {
    // A caller abort (user cancel) surfaces here as an AbortError on the body
    // read — that's a clean stop, not a provider error worth logging/showing.
    if (signal?.aborted || (err as Error)?.name === 'AbortError') { yield { type: 'stop' }; return }
    yield { type: 'error', message: errorMessage(err) }
  }
}

/**
 * Parse an OpenAI-compatible `/chat/completions` SSE stream into the SAME
 * internal event shape the Anthropic path produces, so the orchestrator is
 * format-agnostic. Tool-call argument fragments are tracked per index and
 * surfaced as tool_use (on first id/name) + tool_input (argument deltas).
 */
async function* parseOpenAIStream(
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  signal?: AbortSignal
): AsyncIterable<ProviderStreamEvent> {
  // Per tool-call index: track id/name and buffer argument fragments until we
  // have a name to emit `tool_use`. Some providers stream an argument chunk
  // before the id/name arrives — buffering prevents that fragment being lost.
  interface ToolAcc { id?: string; name?: string; emitted: boolean; argBuf: string }
  const tools = new Map<number, ToolAcc>()
  // Buffer the latest usage and emit ONE usage event at stop: some OpenAI-
  // compatible providers send usage on multiple chunks (or cumulatively),
  // which the incremental-add consumer would otherwise double-count.
  let usageInput = 0
  let usageOutput = 0
  // Prompt tokens served from the provider cache + reasoning/thinking tokens,
  // when the provider reports the *_tokens_details breakdown. 0 otherwise.
  let usageCached = 0
  let usageReasoning = 0
  let sawUsage = false

  function* flush(idx: number, acc: ToolAcc): Generator<ProviderStreamEvent> {
    if (acc.emitted || !acc.name) return
    acc.emitted = true
    yield { type: 'tool_use', toolId: acc.id ?? `tool_${idx}`, toolName: acc.name }
    if (acc.argBuf) {
      yield { type: 'tool_input', inputJson: acc.argBuf }
      acc.argBuf = ''
    }
  }

  try {
    for await (const parsed of parseSSE(body)) {
      const chunk = parsed as ChatCompletionChunk
      const choice = chunk.choices?.[0]
      const delta = choice?.delta
      if (delta) {
        if (typeof delta.content === 'string' && delta.content) yield { type: 'text', text: delta.content }
        const reasoning = delta.reasoning ?? delta.reasoning_content
        if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', text: reasoning }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = typeof tc.index === 'number' ? tc.index : 0
            let acc = tools.get(idx)
            if (!acc) {
              acc = { emitted: false, argBuf: '' }
              tools.set(idx, acc)
            }
            if (tc.id) acc.id = tc.id
            if (tc.function?.name) acc.name = tc.function.name
            // Emit tool_use as soon as we know the name.
            yield* flush(idx, acc)
            const args = tc.function?.arguments
            if (args) {
              if (acc.emitted) yield { type: 'tool_input', inputJson: args }
              else acc.argBuf += args
            }
          }
        }
      }
      if (chunk.usage) {
        sawUsage = true
        usageInput = chunk.usage.prompt_tokens ?? usageInput
        usageOutput = chunk.usage.completion_tokens ?? usageOutput
        usageCached = chunk.usage.prompt_tokens_details?.cached_tokens ?? usageCached
        usageReasoning = chunk.usage.completion_tokens_details?.reasoning_tokens ?? usageReasoning
      }
    }
    // Emit any tool that never received a name (fallback) so its args aren't
    // silently dropped — the orchestrator can still surface an unknown-tool error.
    for (const [idx, acc] of tools) {
      if (acc.emitted) continue
      if (acc.id || acc.argBuf) {
        yield { type: 'tool_use', toolId: acc.id ?? `tool_${idx}`, toolName: acc.name ?? '' }
        if (acc.argBuf) yield { type: 'tool_input', inputJson: acc.argBuf }
      }
    }
    if (sawUsage) {
      yield {
        type: 'usage',
        usage: { inputTokens: usageInput, outputTokens: usageOutput, cachedTokens: usageCached, reasoningTokens: usageReasoning }
      }
    }
    yield { type: 'stop' }
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === 'AbortError') { yield { type: 'stop' }; return }
    yield { type: 'error', message: errorMessage(err) }
  }
}

/**
 * Translate one internal ChatMessage into one or more OpenAI messages.
 * An assistant tool-use turn becomes an assistant message with `tool_calls`;
 * a user tool-result turn becomes one `role:'tool'` message per result (plus a
 * trailing user message carrying any result images for vision models).
 */
function toOpenAIMessages(m: ChatMessage, stripImages: boolean): unknown[] {
  if (m.role === 'assistant' && m.toolUses && m.toolUses.length > 0) {
    return [
      {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolUses.map((t) => ({
          id: t.id,
          type: 'function',
          function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) }
        }))
      }
    ]
  }

  if (m.role === 'user' && m.toolResults && m.toolResults.length > 0) {
    const out: unknown[] = []
    const images: string[] = []
    for (const r of m.toolResults) {
      out.push({ role: 'tool', tool_call_id: r.toolUseId, content: r.content && r.content.trim() ? r.content : '(no output)' })
      if (!stripImages && r.images) images.push(...r.images.filter(isValidImageUrl))
    }
    // OpenAI tool messages can't hold images, so attach screenshots as a
    // follow-up user message with image_url parts (vision models only).
    if (images.length > 0) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Screenshot(s) from the tool result above:' },
          ...images.map((url) => ({ type: 'image_url', image_url: { url } }))
        ]
      })
    }
    return out
  }

  // Plain message (with optional images for vision models).
  if (!stripImages && m.images && m.images.length > 0) {
    const valid = m.images.filter(isValidImageUrl)
    if (valid.length > 0) {
      return [
        {
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: [
            ...(m.content ? [{ type: 'text', text: m.content }] : []),
            ...valid.map((url) => ({ type: 'image_url', image_url: { url } }))
          ]
        }
      ]
    }
  }
  return [{ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }]
}

/** OpenAI function-tool shape passthrough (our tool defs are already this shape). */
function toOpenAITool(tool: unknown): unknown {
  const t = tool as { function?: { name?: string; description?: string; parameters?: Record<string, unknown> }; name?: string; description?: string; input_schema?: Record<string, unknown> }
  if (t.function) return { type: 'function', function: t.function }
  return {
    type: 'function',
    function: { name: t.name ?? 'tool', description: t.description ?? '', parameters: t.input_schema ?? { type: 'object', properties: {} } }
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}



/**
 * Normalize a conversation for the Anthropic Messages API:
 *  - drop truly empty messages (no text, images, tool calls, or tool results),
 *  - merge consecutive PLAIN same-role turns (which happen after a cancel/
 *    error/empty turn) — but never merge turns that carry tool_use/tool_result
 *    blocks, so the strict tool-call pairing the API requires is preserved,
 *  - keep image content only on the most recent image-bearing turn, so repeated
 *    screenshots don't balloon the context and 400 the request on size.
 */
function normalizeConvo(msgs: ChatMessage[]): ChatMessage[] {
  const kept: ChatMessage[] = []
  for (const m of msgs) {
    const hasContent = Boolean(m.content && m.content.trim())
    const hasImages = Boolean(m.images && m.images.length > 0)
    const hasUses = Boolean(m.toolUses && m.toolUses.length > 0)
    const hasResults = Boolean(m.toolResults && m.toolResults.length > 0)
    if (!hasContent && !hasImages && !hasUses && !hasResults) continue

    const prev = kept[kept.length - 1]
    const mergeable =
      prev &&
      prev.role === m.role &&
      !hasUses &&
      !hasResults &&
      !(prev.toolUses && prev.toolUses.length) &&
      !(prev.toolResults && prev.toolResults.length)
    if (mergeable) {
      prev.content = [prev.content, m.content].filter(Boolean).join('\n\n')
      if (hasImages) prev.images = [...(prev.images ?? []), ...(m.images ?? [])]
    } else {
      kept.push({ ...m })
    }
  }
  const paired = repairToolPairs(kept)
  pruneOldImages(paired)
  return paired
}

/**
 * Repair tool_use/tool_result pairing so a persisted/rehydrated (or cancelled
 * mid-step) trail can never 400 the API. The wire formats require every
 * assistant `tool_use` to be answered by a `tool_result` in the very next user
 * turn, and every `tool_result` to reference a `tool_use` in the preceding
 * assistant turn. A restart or a cancel can leave a dangling tool_use (results
 * never persisted) — this drops the unmatched blocks on both sides, then drops
 * any turn left empty. Balanced conversations pass through unchanged.
 */
function repairToolPairs(msgs: ChatMessage[]): ChatMessage[] {
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (!m || m.role !== 'assistant' || !m.toolUses?.length) continue
    const next = msgs[i + 1]
    const resultIds = new Set(
      next && next.role === 'user' ? (next.toolResults ?? []).map((r) => r.toolUseId) : []
    )
    const keep = m.toolUses.filter((t) => resultIds.has(t.id))
    if (keep.length !== m.toolUses.length) m.toolUses = keep.length ? keep : undefined
  }
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (!m || m.role !== 'user' || !m.toolResults?.length) continue
    const prev = msgs[i - 1]
    const useIds = new Set(
      prev && prev.role === 'assistant' ? (prev.toolUses ?? []).map((t) => t.id) : []
    )
    const keep = m.toolResults.filter((r) => useIds.has(r.toolUseId))
    if (keep.length !== m.toolResults.length) m.toolResults = keep.length ? keep : undefined
  }
  return msgs.filter(
    (m) =>
      Boolean(m.content && m.content.trim()) ||
      (m.images?.length ?? 0) > 0 ||
      (m.toolUses?.length ?? 0) > 0 ||
      (m.toolResults?.length ?? 0) > 0
  )
}

/** Strip image content from every image-bearing turn except the most recent. */
function pruneOldImages(msgs: ChatMessage[]): void {
  let seenLatest = false
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (!m) continue
    const here =
      (m.images?.length ?? 0) > 0 || Boolean(m.toolResults?.some((r) => r.images && r.images.length > 0))
    if (!here) continue
    if (!seenLatest) {
      seenLatest = true
      continue
    }
    if (m.images) m.images = undefined
    if (m.toolResults) m.toolResults = m.toolResults.map((r) => ({ ...r, images: undefined }))
  }
}

/**
 * Map a ChatMessage to an Anthropic message using the real tool protocol:
 *   • assistant turns with tool calls → `[text?, tool_use…]`
 *   • user turns with tool results    → `[tool_result…, text?]`
 *   • plain turns                      → string, or `[text, image…]` for vision
 * `stripImages` drops all image content (model has no vision endpoint).
 */
function toAnthropicMessage(
  m: ChatMessage,
  stripImages: boolean
): { role: string; content: string | AnthropicContentBlock[] } {
  const role = m.role === 'assistant' ? 'assistant' : 'user'

  // Assistant turn that requested tools.
  if (role === 'assistant' && m.toolUses && m.toolUses.length > 0) {
    const blocks: AnthropicContentBlock[] = []
    if (m.content && m.content.trim()) blocks.push({ type: 'text', text: m.content })
    for (const t of m.toolUses) blocks.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input })
    return { role, content: blocks }
  }

  // User turn carrying tool results.
  if (role === 'user' && m.toolResults && m.toolResults.length > 0) {
    const blocks: AnthropicContentBlock[] = []
    for (const r of m.toolResults) {
      const inner: Array<{ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64' | 'url'; media_type?: string; data?: string; url?: string } }> = []
      inner.push({ type: 'text', text: r.content && r.content.trim() ? r.content : '(no output)' })
      if (!stripImages && r.images) {
        for (const url of r.images) {
          const img = imageBlock(url)
          if (img) inner.push(img)
        }
      }
      blocks.push({ type: 'tool_result', tool_use_id: r.toolUseId, content: inner, is_error: r.isError })
    }
    if (m.content && m.content.trim()) blocks.push({ type: 'text', text: m.content })
    return { role, content: blocks }
  }

  // Plain message (with optional images for vision models).
  if (stripImages || !m.images || m.images.length === 0) {
    return { role, content: m.content }
  }
  const blocks: AnthropicContentBlock[] = []
  if (m.content) blocks.push({ type: 'text', text: m.content })
  for (const url of m.images) {
    const img = imageBlock(url)
    if (img) blocks.push(img)
  }
  return { role, content: blocks }
}

/** Build an Anthropic image block from a data-URL or remote URL. */
function imageBlock(
  url: string
): { type: 'image'; source: { type: 'base64' | 'url'; media_type?: string; data?: string; url?: string } } | null {
  const m = /^data:(image\/[a-zA-Z.+-]+);base64,(.+)$/.exec(url)
  // Require a non-trivial payload so a blank/failed capture (empty or a few
  // bytes of base64) is never sent — that decodes to text/plain and 400s.
  if (m && m[1] && m[2] && m[2].length > 100) {
    return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }
  }
  if (/^https?:\/\//.test(url)) {
    return { type: 'image', source: { type: 'url', url } }
  }
  return null
}

/**
 * Whether a URL is safe to send as image content: a base64 image data-URL with
 * a non-trivial payload, or an http(s) URL. Guards against empty/blank captures
 * that providers reject with "invalid image: got text/plain".
 */
function isValidImageUrl(url: string): boolean {
  const m = /^data:image\/[a-zA-Z.+-]+;base64,(.+)$/.exec(url)
  if (m && m[1] && m[1].length > 100) return true
  return /^https?:\/\//.test(url)
}

/**
 * Convert an OpenAI-style function tool definition
 * (`{type:'function', function:{name, description, parameters}}`) to the
 * Anthropic tool shape (`{name, description, input_schema}`).
 */
function toAnthropicTool(tool: unknown): AnthropicTool {
  const t = tool as { function?: { name?: string; description?: string; parameters?: Record<string, unknown> }; name?: string; description?: string; input_schema?: Record<string, unknown> }
  const fn = t.function
  return {
    name: fn?.name ?? t.name ?? 'tool',
    description: fn?.description ?? t.description ?? '',
    input_schema: fn?.parameters ?? t.input_schema ?? { type: 'object', properties: {} }
  }
}
