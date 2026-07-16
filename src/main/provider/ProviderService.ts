import type { ChatMessage } from '@shared/types'
import type { ModelInfo } from '@shared/ipc'
import type { ProviderSettings } from '@shared/settings'
import { createLogger } from '@shared/logger'
import type { IConfigService, IProviderService, ProviderStreamEvent, ProviderCallOptions } from '../contracts'

import { resolveDefaultModel, DEFAULT_MODEL_FALLBACK } from './resolveDefaultModel'
import { ProviderSemaphore } from './semaphore'
import type { OpenAIModel } from './types'
import { type ModelCapabilities } from './modelRegistry'
import type { ModelProfile } from './profile'
import { buildProfile } from './resolve'
import {
  DEFAULT_CONTEXT_WINDOW,
  MODELS_TIMEOUT_MS,
  HEADER_TIMEOUT_MS,
  trimSlash,
  resolveFormat,
  versionedUrl,
  modelsUrlCandidates,
  isNativeAnthropic,
  retryDelayMs,
  isTransient,
  isImageInputError,
  failMessage,
  errorMessage,
  sleep
} from './wire'
import { hasImages } from './conversation'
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
  /**
   * Safe default model, used ONLY when no model is explicitly chosen AND the
   * registry (`/models`) is empty or unreachable (§2.25 / Property 18). It is
   * the historical hardcoded default, demoted from the settings schema to a
   * last-resort fallback — so offline behavior is unchanged while a reachable
   * registry supplies the default via {@link resolveDefaultModel}.
   */
  static readonly FALLBACK_MODEL = DEFAULT_MODEL_FALLBACK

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
  /** Global cap on concurrent in-flight streams. */
  private readonly sem = new ProviderSemaphore(() => this.config.get().limits.providerMaxConcurrent)

  constructor(private readonly config: IConfigService) {}

  private provider(): ProviderSettings {
    return this.config.get().provider
  }

  /**
   * Resolve the model id for a call (§2.25 / Property 18). Precedence:
   *   1. a per-call `explicit` override (subagents) — honored verbatim;
   *   2. the configured `provider.model` when set — honored verbatim;
   *   3. otherwise (the empty "auto" default) derive it from the known-model
   *      registry, falling back to {@link FALLBACK_MODEL} only when the registry
   *      is empty/unreachable. Reads the warm cache (never a per-call probe).
   */
  private resolveModel(explicit?: string): string {
    const override = explicit?.trim()
    if (override) return override
    const chosen = this.provider().model?.trim()
    if (chosen) return chosen
    return resolveDefaultModel(this.cachedModels(), ProviderService.FALLBACK_MODEL)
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
   * cached /models data, falling back to {@link DEFAULT_CONTEXT_WINDOW}. The
   * single source of truth for context-size decisions (fitting + compaction).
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
    return this.profiles.get(model) ?? buildProfile({ id: model })
  }

  /**
   * The single authoritative capability surface for a model (§2.26/§2.27):
   * context window, vision/audio/video input, reasoning (+ effort levels), and
   * pricing — built PURELY from the warm caches (no network probe), so it is
   * synchronous and safe on the hot path.
   *
   * Guarantees:
   *   • `contextLength` is routed through {@link contextWindowFor}, so the two
   *     never disagree (incl. the 128k default for an unlisted model);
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
    const out: ModelInfo[] = []
    for (const p of this.profiles.values()) out.push(this.toModelInfoFromProfile(p))
    return out
  }

  async listModels(): Promise<ModelInfo[]> {
    const { baseURL, apiKey } = this.provider()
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

  /** Parse one provider model record (OpenAI or Anthropic shape) → ModelInfo,
   *  warming every capability cache {@link capabilitiesFor} reads. */
  private toModelInfo(raw: unknown): ModelInfo | null {
    if (typeof raw !== 'object' || raw === null) return null
    const m = raw as OpenAIModel & { display_name?: string }
    if (typeof m.id !== 'string') return null
    const profile = buildProfile(m)
    this.profiles.set(m.id, profile)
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
    // Per-call overrides (subagents run a cheaper model / lower effort). An unset
    // (empty) model is resolved from the registry (§2.25) via resolveModel.
    const p: ProviderSettings = {
      ...this.provider(),
      model: this.resolveModel(opts?.model),
      reasoningEffort: opts?.reasoningEffort ?? this.provider().reasoningEffort
    }
    const { baseURL, apiKey, model } = p

    // First-run UX: with no API key, an empty Bearer just earns a raw 401.
    // Short-circuit with an actionable message and skip the doomed round-trip.
    if (apiKey.trim() === '') {
      yield { type: 'error', message: 'No provider API key — add one in Settings (Provider ▸ API key).' }
      return
    }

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

      // TEMP DIAGNOSTIC: retain the exact body last sent so a 400 can dump it.
      let lastSentBody = ''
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
        lastSentBody = JSON.stringify(
          format === 'anthropic'
            ? this.buildBody(messages, tools, p, strip)
            : this.buildOpenAIBody(messages, tools, p, strip)
        )
        return fetch(url, {
          method: 'POST',
          headers,
          body: lastSentBody,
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

        // TEMP DIAGNOSTIC: on any REQUEST_BODY_INVALID-family 400 ("Invalid tool
        // use format" OR "Improperly formed request"), dump the EXACT request
        // body + error to a TIMESTAMPED file so repeated captures aren't lost.
        // Remove once the telegram-path root cause is pinned.
        if (res.status === 400 && /REQUEST_BODY_INVALID|invalid tool use format|improperly formed/i.test(detail)) {
          try {
            const fs = await import('node:fs')
            const dir = '/home/om/.gemini/antigravity/brain/609bc4bf-1b1f-4f22-94c7-344195b6672e/scratch'
            const stamp = new Date().toISOString().replace(/[:.]/g, '-')
            fs.writeFileSync(`${dir}/cap_${stamp}_body.json`, lastSentBody)
            fs.writeFileSync(`${dir}/cap_${stamp}_detail.txt`, `model=${model}\nstatus=${res.status}\nformat=${format}\n\n${detail}`)
            fs.writeFileSync(`${dir}/last_400_body.json`, lastSentBody)
            fs.writeFileSync(`${dir}/last_400_detail.txt`, `model=${model}\nstatus=${res.status}\nformat=${format}\n\n${detail}`)
            log.warn(`[DIAG] captured REQUEST_BODY_INVALID 400 → ${dir}/cap_${stamp}_body.json`)
          } catch (e) {
            log.warn('[DIAG] failed to capture 400 body:', errorMessage(e))
          }
        }
        // Image-input error → strip images and retry immediately (one-shot).
        // Trigger on an explicit image rejection OR — as a safety net so the loop
        // never dead-ends on a picture — on any generic 400/422 when images are
        // present and we haven't stripped yet.
        const definiteImageError = isImageInputError(res.status, detail)
        if (!stripImages && hasImages(messages) && (definiteImageError || res.status === 400 || res.status === 422)) {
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

        // Permanent error (or retries/budget exhausted) → surface it.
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

  /** Populate the pricing/context/vision caches from /models, once at a time. */
  private ensurePricing(): Promise<void> {
    if (this.pricingFetch) return this.pricingFetch
    this.pricingFetch = this.listModels()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.pricingFetch = null
      })
    return this.pricingFetch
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
    const p = this.profiles.get(this.resolveModel(model))
    return p && p.contextWindow.source === 'provider' ? p.contextWindow.value : undefined
  }
}
