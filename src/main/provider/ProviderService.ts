import type { ChatMessage } from '@shared/types'
import type { ModelInfo } from '@shared/ipc'
import { effectiveBaseURL, type ProviderSettings, type ProviderType } from '@shared/settings'
import { createLogger } from '@shared/logger'
import type { IConfigService, IProviderService, ProviderStreamEvent, ProviderCallOptions } from '../contracts'

import { resolveDefaultModel } from './resolveDefaultModel'
import { ProviderSemaphore } from './semaphore'
import type { OpenAIModel } from './types'
import { readContextLength, type ModelCapabilities } from './modelRegistry'
import type { ModelProfile } from './profile'
import { buildProfile } from './resolve'
import {
  MODELS_TIMEOUT_MS,
  HEADER_TIMEOUT_MS,
  trimSlash,
  resolveFormat,
  versionedUrl,
  modelsUrlCandidates,
  modelDetailUrlCandidates,
  isNativeAnthropic,
  retryDelayMs,
  isTransient,
  isImageInputError,
  isCooldownError,
  parseResetHintMs,
  failMessage,
  errorMessage,
  sleep
} from './wire'
import { hasImages } from './conversation'
import { normalizeImageUrl } from './image'
import { buildAnthropicBody, parseAnthropicStream } from './anthropic'
import { buildOpenAIBody as buildOpenAIWireBody, parseOpenAIStream } from './openai'

export type { ModelCapabilities }

const log = createLogger('provider')

/**
 * OpenAI-compatible / Anthropic-Messages provider. Talks to any `${baseURL}`
 * exposing `/models` and a streaming chat endpoint (OpenRouter, OpenAI,
 * Anthropic, Minimax, …).
 *
 * Config (baseURL/apiKey/model/maxTokens/temperature/…) is read fresh from the
 * ConfigService on every call, so settings changes take effect immediately
 * without re-instantiating the service. The heavy lifting — body building,
 * conversation fitting, capability detection, stream parsing — lives in the
 * sibling modules; this class owns the registry caches, model resolution, and
 * the streaming retry loop.
 */
export class ProviderService implements IProviderService {
  /** Models that rejected image input — future calls strip images up-front. */
  private readonly noImageModels = new Set<string>()
  /**
   * model id → unified {@link ModelProfile} (context/vision/reasoning/audio/
   * video/pricing/kind, each tagged with provenance), warmed from `/models`.
   * The SINGLE source of truth for capability queries: every getter derives from
   * here, or from a synthetic profile built from the id alone (see
   * {@link resolvedProfile}) when `/models` hasn't been fetched for that model.
   */
  private readonly profiles = new Map<string, ModelProfile>()
  /** In-flight lazy pricing fetch so we only probe /models once at a time. */
  private pricingFetch: Promise<void> | null = null
  /** Provider identity the in-flight {@link pricingFetch} belongs to. A switch
   *  mid-fetch must start a FRESH fetch for the new provider rather than reuse
   *  the old one (which is warming the previous provider's /models). */
  private pricingFetchIdentity = ''
  /**
   * Identity of the provider the caches were populated for: `type · effective
   * baseURL · apiKey`. When it changes (the user switches provider or edits the
   * endpoint/key), the capability caches are stale — a model id from the old
   * provider must NOT shadow the new one — so {@link provider} flushes them.
   */
  private providerIdentity = ''
  /** Global cap on concurrent in-flight streams. */
  private readonly sem = new ProviderSemaphore(() => this.config.get().limits.providerMaxConcurrent)

  constructor(private readonly config: IConfigService) {
    // Seed the cache identity from the CURRENT provider so the first cache read
    // doesn't spuriously flush (the caches start empty anyway) — only a GENUINE
    // provider change from here on invalidates them.
    this.providerIdentity = this.providerKey(this.config.get().provider)
  }

  /** Cheap identity of the provider a cache belongs to: type · effective base
   *  URL · api key. A change in any of these means the cached model capabilities
   *  belong to a different provider and must be discarded. */
  private providerKey(p: ProviderSettings): string {
    return `${p.type}\u0000${effectiveBaseURL(p)}\u0000${p.apiKey}`
  }

  /**
   * Self-healing cache guard. The model capability caches ({@link profiles},
   * {@link noImageModels}) are specific to ONE provider+endpoint+key, so
   * switching provider (nvidia ↔ custom) or changing the baseURL/apiKey must
   * invalidate them — otherwise a model id cached for provider A would shadow a
   * different provider B, and every workspace would read stale cross-provider
   * data. We detect it lazily by comparing a cheap identity string, and call
   * this from EVERY cache-touching entry point ({@link provider},
   * {@link resolvedProfile}, {@link cachedModels}) so no read path can observe a
   * cache that belongs to a previously-selected provider. Settings are read
   * fresh each call, so the switch takes effect immediately for all workspaces.
   */
  private syncCaches(): void {
    const identity = this.providerKey(this.config.get().provider)
    if (identity !== this.providerIdentity) {
      this.providerIdentity = identity
      this.profiles.clear()
      this.noImageModels.clear()
    }
  }

  private provider(): ProviderSettings {
    this.syncCaches()
    return this.config.get().provider
  }

  /**
   * Resolve the model id for a call (§2.25 / Property 18). Precedence:
   *   1. a per-call `explicit` override (subagents) — honored verbatim;
   *   2. the configured `provider.model` when set — honored verbatim;
   *   3. otherwise (the empty "auto" default) derive it from the known-model
   *      registry, returning the EMPTY string when the registry is empty/
   *      unreachable — NO hardcoded model id. stream() then warms /models and,
   *      if still unresolved, surfaces an actionable error. Reads the warm cache
   *      (never a per-call probe).
   */
  private resolveModel(explicit?: string): string {
    const override = explicit?.trim()
    if (override) return override
    const chosen = this.provider().model?.trim()
    if (chosen) return chosen
    // No explicit/configured model → derive it from the LIVE /models registry.
    // The fallback is the EMPTY string, never a hardcoded model id: a cross-
    // provider slug (a Claude/OpenAI name) would 404 on NVIDIA NIM and break
    // every workspace. An empty result means "still unresolved" and is handled
    // by stream() (warm the registry, then a clear error if truly nothing).
    return resolveDefaultModel(this.cachedModels(), '')
  }

  /**
   * Vision capability of the resolved model. A model that rejected image input
   * at runtime is 'no'; otherwise consult the cached /models data, returning
   * 'unknown' if never listed.
   */
  modelVision(): 'yes' | 'no' | 'unknown' {
    const model = this.resolveModel()
    if (this.noImageModels.has(model)) return 'no'
    const p = this.profiles.get(model)
    // Not listed yet, or NO signal (default provenance) → stay neutral so the
    // caller doesn't pre-strip images from a possibly-vision model.
    if (!p || p.vision.source === 'default') return 'unknown'
    return p.vision.value ? 'yes' : 'no'
  }

  /**
   * Context window (tokens) for the active — or a specified — model, from the
   * cached /models data, falling back to the 200K DEFAULT_CONTEXT_WINDOW floor
   * (defined in ./wire). The single source of truth for context-size decisions
   * (fitting + compaction).
   */
  contextWindowFor(model?: string): number {
    return this.resolvedProfile(this.resolveModel(model)).contextWindow.value
  }

  /**
   * The cached {@link ModelProfile} for a model, or a synthetic one derived from
   * the id ALONE (no provider metadata) via the same {@link buildProfile}
   * pipeline — so capability queries work identically before/after `/models` is
   * fetched (the layered resolver still applies the curated registry + name
   * heuristics + safe default to a bare id).
   */
  private resolvedProfile(model: string): ModelProfile {
    // Flush first so a profile cached for a previously-selected provider can't
    // be returned here (this path is reached with an explicit model id that
    // bypasses provider(), so the guard must run explicitly).
    this.syncCaches()
    return this.profiles.get(model) ?? buildProfile({ id: model }, this.config.get().provider.type)
  }

  /**
   * The single authoritative capability surface for a model (§2.26/§2.27):
   * context window, vision/audio/video input, reasoning (+ effort levels), and
   * pricing — built PURELY from the warm caches (no network probe), so it is
   * synchronous and safe on the hot path.
   *
   * Guarantees:
   *   • `contextLength` is routed through {@link contextWindowFor}, so the two
   *     never disagree (incl. the 200K default-context-window floor for an
   *     unlisted model);
   *   • `reasoning` prefers the REGISTRY's reported value; the name-hint fallback
   *     ({@link detectReasoningByName}) applies ONLY when the registry is silent;
   *   • `vision` treats a model that rejected images at runtime as non-vision,
   *     consistent with {@link modelVision}.
   */
  capabilitiesFor(model?: string): ModelCapabilities {
    const m = this.resolveModel(model)
    const p = this.resolvedProfile(m)
    const vision = this.noImageModels.has(m) ? false : p.vision.value
    return {
      model: m,
      contextLength: p.contextWindow.value,
      vision,
      ...(p.audio ? { audio: p.audio.value } : {}),
      ...(p.video ? { video: p.video.value } : {}),
      reasoning: p.reasoning.value,
      efforts: p.efforts,
      ...(p.pricing ? { pricing: { prompt: p.pricing.prompt, completion: p.pricing.completion } } : {})
    }
  }

  /**
   * Synchronous snapshot of the models already KNOWN to the provider — built
   * from caches populated by earlier `listModels()` calls. This is the read-only
   * registry the subagent model auto-select heuristic consumes; it must NOT
   * trigger a probe, so it returns whatever is warm (empty on a cold start → the
   * heuristic safely falls back to the main model).
   */
  cachedModels(): ModelInfo[] {
    // Drop any entries cached for a previously-selected provider so the subagent
    // auto-select / default resolution never picks a model that doesn't exist on
    // the currently-selected provider.
    this.syncCaches()
    const out: ModelInfo[] = []
    for (const p of this.profiles.values()) out.push(this.toModelInfoFromProfile(p))
    return out
  }

  async listModels(): Promise<ModelInfo[]> {
    const p = this.provider()
    const apiKey = p.apiKey
    const baseURL = effectiveBaseURL(p)
    // Snapshot the provider identity + type for THIS listing. Every await below
    // is a window in which the user could switch providers; we tag cache writes
    // with this owner so a late result can't pollute a different provider's
    // cache, and we build profiles with the type this list was fetched under
    // (never the possibly-changed current type).
    const ownerIdentity = this.providerKey(p)
    const ownerType = p.type
    if (!apiKey) return []

    // Providers host /models at different paths relative to the chat base URL
    // (OpenRouter: <base>/models; Minimax: <base>/v1/models; some at the origin).
    // Try sensible candidates and use the first that returns a usable list.
    for (const url of modelsUrlCandidates(baseURL)) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
          // Bound each probe so a hung provider can't leave the picker awaiting
          // forever; a timeout is caught below and moves to the next candidate.
          signal: AbortSignal.timeout(MODELS_TIMEOUT_MS)
        })
        if (!res.ok) continue
        const body = (await res.json()) as { data?: unknown }
        let data = Array.isArray(body.data) ? body.data : []
        // CUSTOM providers must surface REAL model data, not the 200K default.
        // When the listing omits context_length, best-effort fetch each model's
        // detail endpoint to recover the true window/capabilities.
        if (ownerType === 'custom') data = await this.enrichMissingContext(baseURL, apiKey, data)
        const models = data
          .map((raw) => this.toModelInfo(raw, ownerType, ownerIdentity))
          .filter((m): m is ModelInfo => m !== null)
        if (models.length > 0) return models
      } catch {
        // try the next candidate
      }
    }
    return []
  }

  /**
   * Best-effort enrichment for CUSTOM providers: for each listed record missing
   * a real `context_length`, probe the per-model detail endpoint and merge the
   * returned fields (detail wins) so `buildProfile` sees the provider's OWN
   * data. Bounded concurrency + a short per-probe timeout keep a provider with
   * no detail endpoint (every probe 404s/hangs) from stalling the picker; any
   * failure just leaves the record as-is (→ name heuristic → 200K default).
   */
  private async enrichMissingContext(baseURL: string, apiKey: string, data: unknown[]): Promise<unknown[]> {
    const missing: number[] = []
    data.forEach((raw, i) => {
      const m = raw as OpenAIModel | null
      // "Has a real window" means ANY known key reported one (not just the
      // canonical context_length) — so we don't probe a vLLM model that already
      // told us its window via max_model_len.
      const has = m ? readContextLength(m) !== undefined : false
      if (m && typeof m.id === 'string' && !has) missing.push(i)
    })
    if (missing.length === 0) return data

    // Bound the fan-out: a provider that lists hundreds of models with no
    // context_length could otherwise trigger hundreds of detail probes and stall
    // the picker for minutes. Enrich at most the first MAX_ENRICH; the rest fall
    // back to the 200K default — the documented floor for unknown windows.
    const MAX_ENRICH = 40
    const targets = missing.slice(0, MAX_ENRICH)

    const out = data.slice()
    const CONCURRENCY = 6
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const idx = targets[cursor++]!
        const listed = data[idx] as OpenAIModel
        const detail = await this.fetchModelDetail(baseURL, apiKey, listed.id)
        // Merge the detail's capability fields but PIN the listed id — a detail
        // endpoint that returns a normalized/different id must never relabel the
        // model or collide two listed models onto one cache key.
        if (detail) out[idx] = { ...(listed as object), ...detail, id: listed.id }
      }
    }
    await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker))
    return out
  }

  /** Fetch one model's detail record from the first candidate URL that returns a
   *  JSON object. Bounded + swallows every error (best-effort). */
  private async fetchModelDetail(baseURL: string, apiKey: string, id: string): Promise<Record<string, unknown> | null> {
    for (const url of modelDetailUrlCandidates(baseURL, id)) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(MODELS_TIMEOUT_MS)
        })
        if (!res.ok) continue
        const body = (await res.json()) as Record<string, unknown>
        // Some providers wrap the record as { data: {...} }; unwrap when present.
        // A LIST body ({ data: [...] } or a bare array) is NOT a single record —
        // reject it so we don't merge numeric-index junk into the model record.
        const unwrapped =
          body && typeof body === 'object' && !Array.isArray(body) && typeof body.data === 'object' && body.data !== null
            ? (body.data as Record<string, unknown>)
            : body
        if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) return unwrapped
      } catch {
        // try the next candidate
      }
    }
    return null
  }

  /**
   * Parse one provider model record (OpenAI or Anthropic shape) → ModelInfo,
   * warming every capability cache {@link capabilitiesFor} reads. The profile is
   * built with `ownerType` (the type this listing was fetched under, NOT the
   * possibly-changed current one), and only WRITTEN to the shared cache when the
   * provider identity is still `ownerIdentity` — so a listing that resolves after
   * the user switched providers still returns its ModelInfo to the caller but
   * never pollutes the new provider's cache with the old provider's models.
   */
  private toModelInfo(raw: unknown, ownerType: ProviderType, ownerIdentity: string): ModelInfo | null {
    if (typeof raw !== 'object' || raw === null) return null
    const m = raw as OpenAIModel & { display_name?: string }
    if (typeof m.id !== 'string') return null
    const profile = buildProfile(m, ownerType)
    // Read the live identity WITHOUT syncing (syncCaches would flush here); only
    // warm the cache when this listing still owns the current provider.
    if (this.providerKey(this.config.get().provider) === ownerIdentity) {
      this.profiles.set(m.id, profile)
    }
    return this.toModelInfoFromProfile(profile)
  }

  /**
   * Project a {@link ModelProfile} onto the public {@link ModelInfo} contract.
   * A value with `default` provenance means "no signal" and is OMITTED (kept
   * undefined) so the picker shows nothing rather than a misleading guess —
   * preserving the prior behavior for providers that advertise no metadata,
   * while surfacing every value the provider/registry/heuristic layers DID find.
   */
  private toModelInfoFromProfile(p: ModelProfile): ModelInfo {
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      ...(p.contextWindow.source !== 'default' ? { contextLength: p.contextWindow.value } : {}),
      // Mark the value as inferred unless the provider itself reported it, so the
      // picker can render `~200K` for a registry/heuristic guess vs an exact size.
      ...(p.contextWindow.source === 'registry' || p.contextWindow.source === 'heuristic'
        ? { contextInferred: true }
        : {}),
      ...(p.vision.source !== 'default' ? { vision: p.vision.value } : {}),
      ...(p.audio ? { audio: p.audio.value } : {}),
      ...(p.video ? { video: p.video.value } : {}),
      ...(p.reasoning.source !== 'default' ? { reasoning: p.reasoning.value } : {}),
      efforts: p.efforts,
      kind: p.kind
    }
  }

  async *stream(
    messages: ChatMessage[],
    tools: unknown[],
    signal: AbortSignal,
    opts?: ProviderCallOptions
  ): AsyncIterable<ProviderStreamEvent> {
    const base = this.provider()
    const apiKey = base.apiKey

    // First-run UX: with no API key, an empty Bearer just earns a raw 401.
    // Short-circuit with an actionable message and skip the doomed round-trip.
    if (apiKey.trim() === '') {
      yield { type: 'error', message: 'No provider API key — add one in Settings (Provider ▸ API key).' }
      return
    }

    // Resolve the model for this call. A per-call override (subagents) or the
    // configured model wins verbatim; otherwise derive it from the LIVE /models
    // registry — warming it first on a cold start so the default is a REAL model
    // for the CURRENTLY-SELECTED provider. We NEVER inject a hardcoded model id:
    // a cross-provider slug would 404 on NVIDIA NIM and break every workspace,
    // which is precisely the failure this avoids.
    let model = this.resolveModel(opts?.model)
    if (!model) {
      await Promise.race([this.ensurePricing(), sleep(4_000, signal)])
      if (signal.aborted) {
        yield { type: 'stop' }
        return
      }
      model = this.resolveModel(opts?.model)
    }
    if (!model) {
      yield {
        type: 'error',
        message:
          'No model selected and none could be discovered from the provider — choose one in Settings (Provider ▸ Model), or check the base URL / API key.'
      }
      return
    }

    // Per-call overrides (subagents run a cheaper model / lower effort).
    const p: ProviderSettings = {
      ...base,
      model,
      reasoningEffort: opts?.reasoningEffort ?? base.reasoningEffort
    }
    const { baseURL } = p

    // Bound global stream concurrency (orchestrator + parallel subagents) so a
    // large fan-out can't stampede the provider into rate limits.
    const releaseSlot = await this.sem.acquire(signal)
    if (signal.aborted) {
      releaseSlot()
      yield { type: 'stop' }
      return
    }
    try {
      const limits = this.config.get().limits
      const maxRetries = limits.providerMaxRetries
      const retryBudgetMs = limits.providerRetryBudgetMs
      let retryWaitMs = 0

      const format = resolveFormat(p.wireFormat, baseURL)
      const trimmedBase = trimSlash(baseURL)
      const url =
        format === 'anthropic' ? versionedUrl(trimmedBase, 'messages') : versionedUrl(trimmedBase, 'chat/completions')

      // Native Anthropic authenticates with `x-api-key`; gateways accept Bearer.
      // Trim the key: a trailing newline/space (common on paste) makes fetch throw
      // "Invalid header value", which would be misclassified as a network error
      // and pointlessly retried.
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const key = apiKey.trim()
      if (format === 'anthropic' && isNativeAnthropic(baseURL)) {
        headers['x-api-key'] = key
        headers['anthropic-version'] = '2023-06-01'
      } else {
        headers['Authorization'] = `Bearer ${key}`
        if (format === 'anthropic') headers['anthropic-version'] = '2023-06-01'
      }

      // Pre-strip images when we ALREADY know the model has no vision — from a
      // prior runtime rejection OR the /models capability data — so a screenshot
      // turn on a text-only model continues (with a note) instead of eating a
      // guaranteed error round-trip first.
      const knownProfile = this.profiles.get(model)
      let stripImages =
        this.noImageModels.has(model) ||
        (knownProfile !== undefined && knownProfile.vision.source !== 'default' && !knownProfile.vision.value)

      // Context fitting needs the model's real context length. On a cold start the
      // cache is empty until /models is fetched, so warm it once (bounded, and
      // signal-aware so a user cancel bails immediately) before the first call.
      if (!this.profiles.has(model)) {
        await Promise.race([this.ensurePricing(), sleep(4_000, signal)])
      }

      // Normalize any images to a provider-SAFE format (media type matched to
      // the real bytes; exotic formats transcoded to PNG) BEFORE building the
      // body. A mislabeled/unsupported image is a hard 400 on strict providers
      // (e.g. Bedrock) that can trip a provider-wide cooldown which then fails
      // EVERY subsequent request — normalizing up front is what prevents it.
      // Skipped when already stripping (no-vision model): images are dropped
      // anyway, so there's nothing to convert.
      let convo = messages
      if (!stripImages && hasImages(messages)) {
        const norm = await this.normalizeImages(messages)
        convo = norm.messages
        if (norm.dropped > 0) {
          yield {
            type: 'notice',
            message: `${norm.dropped} image(s) couldn't be converted to a format the model accepts and were omitted from this turn.`
          }
        }
      }

      const request = (strip: boolean): Promise<Response> => {
        // Bound HEADER acquisition only: compose a timeout controller with the
        // caller's signal and clear the timer once the response resolves, so this
        // deadline covers "time to first headers", never the long body stream.
        const timeoutCtl = new AbortController()
        const timer = setTimeout(
          () => timeoutCtl.abort(new Error(`provider did not respond within ${HEADER_TIMEOUT_MS}ms`)),
          HEADER_TIMEOUT_MS
        )
        const combined = AbortSignal.any([signal, timeoutCtl.signal])
        const body = JSON.stringify(
          format === 'anthropic'
            ? this.buildBody(convo, tools, p, strip)
            : this.buildOpenAIBody(convo, tools, p, strip)
        )
        return fetch(url, {
          method: 'POST',
          headers,
          body,
          signal: combined
        }).finally(() => clearTimeout(timer))
      }

      // Acquire a streaming response with retry. Transient failures (429, 5xx,
      // network) back off with escalating delay up to the attempt/budget caps;
      // image-input errors trigger a one-shot image-strip retry (not counted);
      // permanent client errors fail fast.
      let resBody: ReadableStream<Uint8Array> | NodeJS.ReadableStream
      let attempt = 0
      for (;;) {
        if (signal.aborted) {
          yield { type: 'stop' }
          return
        }

        let res: Response
        try {
          res = await request(stripImages)
        } catch (err) {
          // A user Stop aborts the shared signal and rejects the in-flight fetch —
          // a clean cancellation, not a network failure.
          if (signal.aborted) {
            yield { type: 'stop' }
            return
          }
          const delay = retryDelayMs(attempt)
          if (attempt < maxRetries && retryWaitMs + delay <= retryBudgetMs) {
            retryWaitMs += delay
            log.warn(`network error, retry ${attempt + 1}/${maxRetries} in ${delay / 1000}s:`, errorMessage(err))
            yield { type: 'notice', message: `Network issue — retrying (${attempt + 1}/${maxRetries}) in ${delay / 1000}s…` }
            if (!(await sleep(delay, signal))) {
              yield { type: 'stop' }
              return
            }
            attempt++
            continue
          }
          yield { type: 'error', message: `${errorMessage(err)} (gave up after ${attempt + 1} attempt(s))` }
          return
        }

        if (res.ok) {
          if (!res.body) {
            yield { type: 'error', message: 'Provider response had no body' }
            return
          }
          resBody = res.body
          break
        }

        // Not OK — read the detail once to classify the failure.
        const detail = await res.text().catch(() => '')

        // A cooldown replay ("reset after Nm" / REQUEST_BODY_INVALID) is the
        // gateway returning the SAME error to EVERY request until it expires.
        // Stripping images or retrying into it is futile and can EXTEND it, so
        // never treat it as an image error — fall through and surface it.
        const cooldown = isCooldownError(detail)

        // Image-input error → strip images and retry immediately (one-shot).
        // Trigger on an explicit image rejection OR — as a safety net so the loop
        // never dead-ends on a picture — on any generic 400/422 when images are
        // present and we haven't stripped yet. Suppressed during a cooldown.
        const definiteImageError = !cooldown && isImageInputError(res.status, detail)
        if (
          !cooldown &&
          !stripImages &&
          hasImages(convo) &&
          (definiteImageError || res.status === 400 || res.status === 422)
        ) {
          // Only PERMANENTLY brand the model no-vision on a DEFINITIVE rejection;
          // a generic 400/422 can be transient/unrelated, so strip-and-retry once
          // without persisting (a real image problem is still caught by the
          // explicit check above).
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

        // Transient error → back off and retry within the attempt + wait budget.
        // Honor a 429 Retry-After (seconds, capped) so a hostile header can't
        // stall the turn for minutes; otherwise use the backoff ladder.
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
          if (!(await sleep(delay, signal))) {
            yield { type: 'stop' }
            return
          }
          attempt++
          continue
        }

        // Permanent error (or retries/budget exhausted) → surface it. For a
        // cooldown replay, append how long the provider is locked out so the
        // failure reads as "wait", not "broken", and the orchestrator won't
        // burn auto-resume attempts hammering it (it classifies this terminal).
        if (cooldown) {
          const resetMs = parseResetHintMs(detail)
          const hint = resetMs
            ? ` The provider is in a cooldown after a rejected request — try again in ~${Math.ceil(resetMs / 1000)}s.`
            : ' The provider rejected a request and is briefly cooling down — try again shortly.'
          yield { type: 'error', message: failMessage(res, detail) + hint }
          return
        }
        yield { type: 'error', message: failMessage(res, detail) }
        return
      }

      // Ensure per-token pricing is cached so usage events carry a real cost.
      // Fire-and-forget: attaches this turn if it resolves in time, else next.
      if (!this.profiles.get(model)?.pricing) void this.ensurePricing()

      // Enrich every usage event with the resolved model id, computed cost, and
      // generation latency (measured from body start to the usage event).
      const streamStartedAt = Date.now()
      const source =
        format === 'anthropic' ? parseAnthropicStream(resBody, signal) : parseOpenAIStream(resBody, signal)
      for await (const ev of source) {
        // A user cancel mid-body must end the turn cleanly, not keep draining.
        if (signal.aborted) {
          yield { type: 'stop' }
          return
        }
        if (ev.type === 'usage' && ev.usage) {
          const pr = this.profiles.get(model)?.pricing
          if (pr) ev.usage.costUsd = ev.usage.inputTokens * pr.prompt + ev.usage.outputTokens * pr.completion
          ev.usage.model = model
          ev.usage.latencyMs = Date.now() - streamStartedAt
        }
        yield ev
      }
    } finally {
      // Release the concurrency slot on ANY exit path — completion, early return
      // (abort/error), or the consumer stopping iteration (which runs .return()).
      releaseSlot()
    }
  }

  /** Populate the pricing/context/vision caches from /models, once at a time PER
   *  provider. A switch mid-fetch starts a fresh fetch for the new provider
   *  instead of reusing the old provider's in-flight promise. */
  private ensurePricing(): Promise<void> {
    const identity = this.providerKey(this.config.get().provider)
    if (this.pricingFetch && this.pricingFetchIdentity === identity) return this.pricingFetch
    this.pricingFetchIdentity = identity
    const fetchPromise = this.listModels()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        // Only clear if a newer fetch (for a different provider) hasn't replaced
        // us — otherwise we'd wipe the newer in-flight promise.
        if (this.pricingFetch === fetchPromise) this.pricingFetch = null
      })
    this.pricingFetch = fetchPromise
    return this.pricingFetch
  }

  /**
   * Rewrite every image in a message list to a provider-SAFE data URL (media
   * type matched to the real bytes; GIF/WebP/BMP/other transcoded to PNG via
   * {@link normalizeImageUrl}). Returns a shallow-cloned list (persisted history
   * is NEVER mutated) plus the count of images that couldn't be converted and
   * were therefore omitted. Run once per stream, before the body is built, so a
   * bad image never reaches the provider and trips its cooldown.
   */
  private async normalizeImages(
    messages: ChatMessage[]
  ): Promise<{ messages: ChatMessage[]; dropped: number }> {
    let dropped = 0
    const normList = async (urls: string[]): Promise<string[]> => {
      const out: string[] = []
      for (const u of urls) {
        const safe = await normalizeImageUrl(u)
        if (safe) out.push(safe)
        else dropped++
      }
      return out
    }
    const out: ChatMessage[] = []
    for (const m of messages) {
      let mm: ChatMessage = m
      if (m.images && m.images.length > 0) {
        const imgs = await normList(m.images)
        mm = { ...mm, images: imgs.length ? imgs : undefined }
      }
      if (mm.toolResults && mm.toolResults.length > 0) {
        const trs: NonNullable<ChatMessage['toolResults']> = []
        for (const r of mm.toolResults) {
          if (r.images && r.images.length > 0) {
            const imgs = await normList(r.images)
            trs.push({ ...r, images: imgs.length ? imgs : undefined })
          } else {
            trs.push(r)
          }
        }
        mm = { ...mm, toolResults: trs }
      }
      out.push(mm)
    }
    return { messages: out, dropped }
  }

  /**
   * Build the Anthropic `/messages` request body. Thin wrapper: supplies the
   * warm-cache context data to the pure {@link buildAnthropicBody}.
   */
  private buildBody(
    messages: ChatMessage[],
    tools: unknown[],
    p: ProviderSettings,
    stripImages: boolean
  ): Record<string, unknown> {
    return buildAnthropicBody(messages, tools, p, stripImages, {
      contextWindow: this.contextWindowFor(p.model),
      rawContextLength: this.rawContextLength(p.model)
    })
  }

  /**
   * Build an OpenAI-compatible `/chat/completions` request body. Thin wrapper:
   * supplies the warm-cache context data to the pure {@link buildOpenAIWireBody}.
   */
  private buildOpenAIBody(
    messages: ChatMessage[],
    tools: unknown[],
    p: ProviderSettings,
    stripImages: boolean
  ): Record<string, unknown> {
    return buildOpenAIWireBody(messages, tools, p, stripImages, {
      contextWindow: this.contextWindowFor(p.model),
      rawContextLength: this.rawContextLength(p.model)
    })
  }

  /**
   * The RAW, provider-reported context length for a model — i.e. only when the
   * provider itself advertised `context_length` (provenance `provider`). Curated/
   * heuristic/default values are NOT raw, so the wire builders can distinguish a
   * hard provider limit from an inferred one (matches the old `contextLengths`
   * map, which only held provider-reported sizes at body-build time).
   */
  private rawContextLength(model?: string): number | undefined {
    // Route through resolvedProfile (not a bare profiles.get) so the cache guard
    // runs even on the explicit-model path, which bypasses provider().
    const p = this.resolvedProfile(this.resolveModel(model))
    return p.contextWindow.source === 'provider' ? p.contextWindow.value : undefined
  }
}
