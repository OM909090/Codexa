import type { ChatMessage } from '@shared/types'
import type { ModelInfo } from '@shared/ipc'
import { effectiveBaseURL, type ProviderSettings, type ProviderType, type ReasoningEffort } from '@shared/settings'
import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { IConfigService, IProviderService, ProviderStreamEvent, ProviderCallOptions, ProviderUsage } from '../contracts'

import { resolveDefaultModel } from './resolveDefaultModel'
import type { OpenAIModel } from './types'
import { readContextLength, sameModelId, type ModelCapabilities } from './modelRegistry'
import type { ModelProfile } from './profile'
import { buildProfile, isLocalBaseURL } from './resolve'
import {
  trimSlash,
  resolveFormat,
  effectiveMaxTokens,
  versionedUrl,
  modelsUrlCandidates,
  modelDetailUrlCandidates,
  isNativeAnthropic,
  retryDelayMs,
  isTransient,
  isServerFailure,
  parseRetryAfter,
  serverDirectedDelayMs,
  isImageInputError,
  isCooldownError,
  parseResetHintMs,
  failMessage,
  errorMessage,
  describeFetchError,
  sleep,
  HEADER_TIMEOUT_MS,
  BACKGROUND_HEADER_TIMEOUT_MS,
  BACKGROUND_RETRY_BUDGET_MS
} from './wire'
import { ProviderBusyError } from './semaphore'
import { hasImages } from './conversation'
import { classifyProviderStatus } from './errorKind'
import { estimateMessageTokens, estimateToolTokens, StreamOutputEstimate, tokenService } from './TokenService'
import {
  adaptiveWindows,
  isContextOverflowError,
  parseOverflowTokens
} from './adaptiveWindow'

/** Default ceiling for abort/mismatch stream body teardown (`cancel()` + `destroy()`). */
export const STREAM_TEARDOWN_TIMEOUT_MS = 1_500

/** Race stream body `cancel()` and `destroy()` against a short timeout so a
 *  stalled HTTP/2 or undici socket never delays retry/fallback. */
export async function teardownStreamWithTimeout(
  resBody: unknown,
  timeoutMs: number = STREAM_TEARDOWN_TIMEOUT_MS
): Promise<void> {
  if (!resBody || typeof resBody !== 'object') return
  const maybeCancelable = resBody as { cancel?: () => Promise<unknown> }
  const maybeDestroyable = resBody as { destroy?: () => void }
  try {
    if (typeof maybeCancelable.cancel === 'function') {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cancelPromise = Promise.resolve()
        .then(() => maybeCancelable.cancel?.())
        .catch((err: unknown) => swallow(err, 'provider.body_cancel', {}, 'debug'))
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(10, timeoutMs))
        ;(timer as { unref?: () => void }).unref?.()
      })
      try {
        await Promise.race([cancelPromise, timeoutPromise])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    if (typeof maybeDestroyable.destroy === 'function') {
      maybeDestroyable.destroy()
    }
  } catch (err) {
    swallow(err, 'provider.body_cleanup', {}, 'debug')
  }
}
import { usageCostUsd } from './cost'
import { normalizeImageUrl } from './image'
import { ProviderGateway, summarizeWireBody, type VisionCapability } from './gateway'
import { clampEffort, effortsFor, thinkingBudget } from './reasoning'
import { buildAnthropicBody, parseAnthropicStream } from './anthropic'
import { buildOpenAIBody as buildOpenAIWireBody, parseOpenAIStream } from './openai'
import { captureWireBody } from './capture'

export type { ModelCapabilities }

const log = createLogger('provider')

/**
 * Wait for `work`, but no longer than `ms` (and not past `signal`).
 *
 * `Promise.race([work, sleep(ms, signal)])` left the losing sleep's timer and its
 * abort listener on the turn's signal for the full `ms` after `work` won — one
 * leaked timer + listener per turn. This cancels the sleep as soon as the race
 * settles. Rejections of `work` propagate exactly as they did through the race.
 */
async function waitAtMost(work: Promise<unknown>, ms: number, signal: AbortSignal): Promise<void> {
  const local = new AbortController()
  const onAbort = (): void => local.abort()
  if (signal.aborted) local.abort()
  else signal.addEventListener('abort', onAbort, { once: true })
  try {
    await Promise.race([work, sleep(ms, local.signal)])
  } finally {
    signal.removeEventListener('abort', onAbort)
    local.abort()
  }
}

/**
 * Minimum gap between {@link ProviderService.warmModel} discovery attempts for the
 * same provider+model. Bounds the cost when an endpoint does not list the active
 * model (common with proxies and single-model gateways) while still recovering
 * from a transient `/models` failure within a minute.
 */
const WARM_RETRY_MS = 60_000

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
   * model id → unified {@link ModelProfile} (context/vision/reasoning/audio/
   * video/pricing/kind, each tagged with provenance), warmed from `/models`.
   * The SINGLE source of truth for capability queries: every getter derives from
   * here, or from a synthetic profile built from the id alone (see
   * {@link resolvedProfile}) when `/models` hasn't been fetched for that model.
   */
  private readonly profiles = new Map<string, ModelProfile>()
  /** In-flight lazy pricing fetch so we only probe /models once at a time. */
  private pricingFetch: Promise<void> | null = null
  /**
   * `providerIdentity\0model` for every model whose pricing has already been
   * probed — INCLUDING the ones that came back without any. Without this negative
   * cache, a provider that never reports pricing triggered a full model-list
   * refresh on every stream call. Cleared with the profile cache on a provider
   * switch, since a different account may well report pricing.
   */
  private readonly pricingProbed = new Set<string>()
  /**
   * `providerIdentity\0model` → last {@link warmModel} attempt (epoch ms). Rate-
   * limits capability discovery so a provider that never lists the active model
   * costs one probe per {@link WARM_RETRY_MS}, not one per turn — while still
   * RETRYING (unlike {@link pricingProbed}, which latches permanently), because a
   * missing context window is a discovery failure that would otherwise pin the
   * model to the 200K default for the whole process.
   */
  private readonly warmAttempts = new Map<string, number>()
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
  /**
   * The single provider GATEWAY every request funnels through: PER-MODEL
   * cooldown, global concurrency, image + wire-body preflight, and the actual
   * network calls. Because this service is the one path every workspace /
   * subagent / channel reaches the provider by, wiring the gateway here guards
   * the whole app. Keying the cooldown by model means a route the upstream
   * rejects (a Claude 400 that trips the proxy breaker) fast-fails ONLY that
   * model — the models that work keep working, so one bad model can no longer
   * break every workspace. Injectable so tests can pre-arm a model's cooldown or
   * cap concurrency; defaults to one sized from the live concurrency limit.
   */
  private readonly gateway: ProviderGateway

  constructor(private readonly config: IConfigService, gateway?: ProviderGateway) {
    // Seed the cache identity from the CURRENT provider so the first cache read
    // doesn't spuriously flush (the caches start empty anyway) — only a GENUINE
    // provider change from here on invalidates them.
    this.providerIdentity = this.providerKey(this.config.get().provider)
    this.gateway = gateway ?? new ProviderGateway(() => this.config.get().limits.providerMaxConcurrent)
  }

  /** Cheap identity of the provider a cache belongs to: type · effective base
   *  URL · api key. A change in any of these means the cached model capabilities
   *  belong to a different provider and must be discarded. */
  private providerKey(p: ProviderSettings): string {
    return `${p.type}\u0000${effectiveBaseURL(p)}\u0000${p.apiKey}`
  }

  /**
   * Self-healing cache guard. The model capability cache ({@link profiles}) is
   * specific to ONE provider+endpoint+key, so switching provider (nvidia ↔
   * custom) or changing the baseURL/apiKey must invalidate it — otherwise a
   * model id cached for provider A would shadow a different provider B, and
   * every workspace would read stale cross-provider data. We detect it lazily by
   * comparing a cheap identity string, and call this from EVERY cache-touching
   * entry point ({@link provider}, {@link resolvedProfile}, {@link cachedModels})
   * so no read path can observe a cache that belongs to a previously-selected
   * provider. Settings are read fresh each call, so the switch takes effect
   * immediately for all workspaces.
   */
  private syncCaches(): void {
    const identity = this.providerKey(this.config.get().provider)
    if (identity !== this.providerIdentity) {
      this.providerIdentity = identity
      this.profiles.clear()
      // The negative pricing cache is per-provider: a different account/base URL
      // may report pricing where the previous one did not.
      this.pricingProbed.clear()
      // Capability discovery must be re-attempted immediately for the NEW provider
      // rather than waiting out the previous one's retry window.
      this.warmAttempts.clear()
      // Cooldowns belong to the PREVIOUS provider account. Switching provider /
      // editing the base URL or API key means those lockouts are irrelevant to
      // the freshly-configured one, so stale cooldowns must never block it.
      this.gateway.clearCooldowns()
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
   * Vision capability of the resolved model: the user's per-model override
   * (Layer 7) when set, otherwise the cached /models data — returning 'unknown'
   * when the model is unlisted or advertised no modality metadata. This is the
   * SINGLE source of truth for whether images are sent; there is no runtime
   * "learned no-vision" signal (a genuine rejection surfaces as a clear error,
   * never a silent image strip).
   */
  modelVision(model?: string): VisionCapability {
    return this.visionStateFor(this.resolveModel(model))
  }

  /** Resolve vision once from override + profile provenance for every caller. */
  private visionStateFor(model: string): VisionCapability {
    const ov = this.overrideFor(model)
    if (ov?.vision !== undefined) return ov.vision ? 'yes' : 'no'
    const vision = this.resolvedProfile(model).vision
    return vision.source === 'default' ? 'unknown' : vision.value ? 'yes' : 'no'
  }

  /** Layer 7 — the user's per-model capability override for `model`, if any. The
   *  TOP precedence layer: a set field wins over every inference layer (an
   *  explicit user assertion is authoritative). Read fresh from config so an
   *  edit takes effect on the very next call. */
  private overrideFor(model: string): { vision?: boolean; reasoning?: boolean; contextWindow?: number } | undefined {
    return this.config.get().provider.modelOverrides?.[model]
  }

  /**
   * Context window (tokens) for the active — or a specified — model, from the
   * cached /models data, falling back to the 200K DEFAULT_CONTEXT_WINDOW floor
   * (defined in ./wire). The single source of truth for context-size decisions
   * (fitting + compaction).
   */
  /**
   * Tokens the WIRE will reserve for the response BEFORE it fits history — i.e.
   * the `maxTokens` argument `fitToContext` receives on the next request. Mirrors
   * the two wire builders exactly: the OpenAI path omits the cap (0, the model
   * decides), the Anthropic path must send one and derives it from the window.
   *
   * The context engine sizes its compaction trigger from this, so compaction
   * fires BEFORE `fitToContext` starts silently dropping turns. A reasoning turn's
   * extra `thinkBudget` headroom (native Anthropic only) is deliberately NOT added
   * here — it only ever RAISES the wire reserve, and reserving less makes the
   * trigger later, so it is folded in by the caller's safety margin instead of
   * duplicating the wire's effort-dependent arithmetic.
   */
  outputReserveFor(model?: string): number {
    const p = this.provider()
    const m = this.resolveModel(model)
    const format = resolveFormat(p.wireFormat, effectiveBaseURL(p), m)
    return effectiveMaxTokens(format, p.maxTokens, this.contextWindowFor(m), this.maxOutputTokensFor(m))
  }

  /** Maximum single-response output tokens for the active or specified model. */
  maxOutputTokensFor(model?: string): number {
    const m = this.resolveModel(model)
    const window = this.contextWindowFor(m)
    const prof = this.resolvedProfile(m)
    const resolved = prof.maxOutputTokens?.value ?? Math.min(32_768, Math.max(4_096, Math.floor(window / 4)))
    return Math.min(resolved, Math.max(1024, Math.floor(window * 0.75)))
  }

  contextWindowFor(model?: string): number {
    const m = this.resolveModel(model)
    const ov = this.overrideFor(m)
    // Layer 7 (user override) stays absolute: an explicit assertion is never
    // second-guessed by evidence.
    if (ov?.contextWindow !== undefined) return ov.contextWindow
    // Otherwise refine the STATIC guess with what this endpoint has actually
    // proven it accepts/rejects. Provider-agnostic: a gateway that under-reports
    // gets raised, a small local server that overflows gets capped, and a correct
    // provider value passes through untouched. See ./adaptiveWindow.
    const resolved = this.resolvedProfile(m).contextWindow
    return adaptiveWindows.adapt(this.windowKey(m), resolved.value, resolved.source)
  }

  fitReserveFor(model?: string, reasoningEffort?: ReasoningEffort): number {
    const p = this.provider()
    const m = this.resolveModel(model)
    const baseURL = effectiveBaseURL(p)
    const format = resolveFormat(p.wireFormat, baseURL, m)
    const window = this.contextWindowFor(m)
    const maxOutModel = this.maxOutputTokensFor(m)
    if (format === 'anthropic') {
      const reserveBase = effectiveMaxTokens('anthropic', p.maxTokens, window, maxOutModel)
      const selectedEffort = reasoningEffort ?? p.reasoningEffort
      const reasoningOn = Boolean(selectedEffort && selectedEffort !== 'off')
      const thinkBudget =
        reasoningOn && isNativeAnthropic(baseURL) ? Math.max(1024, thinkingBudget(selectedEffort)) : 0
      return thinkBudget > 0 ? Math.max(reserveBase, thinkBudget + 1024) : reserveBase
    }
    const raw = this.rawContextLength(m)
    const maxOut = effectiveMaxTokens('openai', p.maxTokens, raw, maxOutModel)
    return maxOut || 8192
  }

  /**
   * Evidence key for the adaptive window store: provider identity + model.
   *
   * Scoped by identity (type · base URL · key) on purpose — the SAME model id
   * served by a 4K local llama and a 1M cloud router must never teach each other.
   * Read fresh from config so a provider switch re-scopes immediately.
   */
  private windowKey(model: string): string {
    return `${this.providerKey(this.config.get().provider)}\u0000${model}`
  }

  /**
   * Record a CONTEXT-OVERFLOW rejection for `model`, if that is what `message`
   * describes.
   *
   * The bound is taken from the provider's own message when it states the
   * requested size ("…you requested 12500 tokens…"), because that is the figure
   * the provider actually measured. Otherwise it falls back to a local estimate
   * of what this request carried, which is the best available proxy.
   *
   * Best-effort and never throwing: failing to learn only means the next request
   * repeats the same mistake, whereas throwing here would break the error path
   * that is already reporting a failure.
   */
  private noteOverflow(
    model: string,
    message: string | undefined,
    convo: ChatMessage[],
    tools: unknown[]
  ): void {
    try {
      if (!isContextOverflowError(message)) return
      const stated = parseOverflowTokens(message)
      const estimated =
        convo.reduce((n, m) => n + estimateMessageTokens(m), 0) + estimateToolTokens(tools)
      const bound = stated ?? estimated
      if (!(bound > 0)) return
      adaptiveWindows.observeOverflow(this.windowKey(model), bound)
      log.warn('context overflow — learned a tighter window bound', {
        model,
        bound,
        source: stated !== undefined ? 'provider-reported' : 'estimated'
      })
    } catch (err) {
      // SILENT-OK: diagnostics only. This runs inside an error path; a failure to
      // record evidence must not mask the provider error being reported.
      log.debug('could not record overflow evidence', err)
    }
  }

  /**
   * The ACTIVE model projected onto {@link ModelInfo}, resolved through the SAME
   * authority the agent budgets against ({@link capabilitiesFor} / {@link
   * contextWindowFor}, overrides included).
   *
   * Exists so the UI cannot disagree with the agent. `listModels()` deliberately
   * OMITS `contextLength` when its provenance is `default` (so the picker shows
   * nothing rather than a misleading guess), and the renderer then substituted its
   * own fallback — which is how the meter could read 200K while the agent used the
   * real window (or vice versa). Here `contextLength` is ALWAYS populated with the
   * number actually in force, so a caller that wants agreement gets it.
   *
   * Reads warm caches only — no network probe. Null when nothing is selected.
   */
  activeModelInfo(): ModelInfo | null {
    const id = this.resolveModel()
    if (!id) return null
    const caps = this.capabilitiesFor(id)
    const p = this.resolvedProfile(id)
    return {
      id,
      name: p.name?.trim() || id,
      ...(p.description ? { description: p.description } : {}),
      contextLength: caps.contextLength,
      vision: caps.vision,
      ...(caps.audio !== undefined ? { audio: caps.audio } : {}),
      ...(caps.video !== undefined ? { video: caps.video } : {}),
      reasoning: (caps.efforts?.length ?? 0) > 1,
      // Provenance so the UI can distinguish a REPORTED window from an inferred
      // one. `!== 'provider'` — the SAME rule `toModelInfoFromProfile` applies.
      // They used to disagree (`default|heuristic` here vs `registry|heuristic`
      // there), so a curated-registry window rendered `~200K` in the model picker
      // and a bare `200K` in the context meter for one and the same model.
      ...(p.contextWindow.source !== 'provider' ? { contextInferred: true } : {})
    }
  }

  /**
   * Warm `/models` for `model` so the SYNCHRONOUS capability getters stop
   * answering from the id-only synthetic profile. See {@link IProviderService.warmModel}
   * for why this must be awaited before any context budget is computed.
   *
   * Cheap to call per turn:
   *   • no-op once the model has a real cached profile;
   *   • no-op when the user pinned an explicit contextWindow override (nothing
   *     left to discover for the number that actually drives budgeting);
   *   • de-duplicates through {@link ensurePricing}'s in-flight promise;
   *   • rate-limits to one attempt per {@link WARM_RETRY_MS} per provider+model,
   *     so an endpoint that never lists the model (or is down) costs at most one
   *     probe a minute instead of one per turn;
   *   • never throws — `ensurePricing` already swallows and traces failures.
   *
   * Unlike the pricing probe this does NOT use a permanent negative cache: pricing
   * is legitimately absent on many providers, but a missing context window is
   * always a discovery failure worth retrying, and latching it would pin the model
   * to the 200K default for the rest of the process.
   */
  async warmModel(model?: string): Promise<void> {
    const m = this.resolveModel(model)
    // An explicit per-model override already decides the window; and a model we
    // have real metadata for needs nothing.
    if (m && (this.profiles.has(m) || this.overrideFor(m)?.contextWindow !== undefined)) return
    const key = `${this.providerKey(this.config.get().provider)}\u0000${m}`
    const last = this.warmAttempts.get(key) ?? 0
    const now = Date.now()
    if (now - last < WARM_RETRY_MS) return
    this.warmAttempts.set(key, now)
    await this.ensurePricing()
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
    const p = this.config.get().provider
    return this.profiles.get(model) ?? buildProfile({ id: model }, p.type, effectiveBaseURL(p))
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
   *   • `vision` is the user override (Layer 7) when set, else the resolved
   *     profile value — consistent with {@link modelVision}.
   */
  capabilitiesFor(model?: string): ModelCapabilities {
    const m = this.resolveModel(model)
    const p = this.resolvedProfile(m)
    const ov = this.overrideFor(m)
    // Layer 7 override wins over inference; preserve provenance as tri-state so
    // unknown custom models are never mislabeled as definitively text-only.
    const visionState = this.visionStateFor(m)
    const vision = visionState === 'yes'
    const reasoning = ov?.reasoning !== undefined ? ov.reasoning : p.reasoning.value
    return {
      model: m,
      // Routed through contextWindowFor so the override (and default) are applied
      // identically — capabilitiesFor.contextLength must equal contextWindowFor.
      contextLength: this.contextWindowFor(m),
      maxOutputTokens: this.maxOutputTokensFor(m),
      vision,
      visionState,
      ...(p.audio ? { audio: p.audio.value } : {}),
      ...(p.video ? { video: p.video.value } : {}),
      reasoning,
      // When the user overrides reasoning, offer the matching effort ladder.
      efforts: ov?.reasoning !== undefined ? effortsFor(ov.reasoning) : p.efforts,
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
    // Model discovery needs a key — EXCEPT opencode (public catalog) and local
    // self-hosted servers (Ollama, LM Studio, vLLM, llama.cpp on localhost/LAN).
    if (!apiKey && ownerType !== 'opencode' && !isLocalBaseURL(baseURL)) return []

    // Providers host /models at different paths relative to the chat base URL
    // (OpenRouter: <base>/models; Minimax: <base>/v1/models; some at the origin).
    // Try sensible candidates and use the first that returns a usable list.
    // Every candidate's failure reason is collected so an all-candidates-failed
    // outcome is diagnosable instead of an empty picker with no explanation.
    const discoveryFailures: string[] = []
    for (const url of modelsUrlCandidates(baseURL)) {
      try {
        // Every probe goes through the gateway's single bounded fetch so a hung
        // provider can't leave the picker awaiting forever; a timeout throws and
        // is caught below, moving on to the next candidate URL.
        const res = await this.gateway.fetchModels(url, apiKey)
        if (!res.ok) continue
        const body = (await res.json()) as { data?: unknown }
        let data = Array.isArray(body.data) ? body.data : []
        // CUSTOM providers must surface REAL model data, not the 200K default.
        // When the listing omits context_length, best-effort fetch each model's
        // detail endpoint to recover the true window/capabilities. Opencode is
        // excluded: its detail endpoint is 404 (verified), so probing would
        // only burn up to 160 failing requests — FRONTIER covers its families.
        if (ownerType === 'custom') data = await this.enrichMissingContext(baseURL, apiKey, data)
        const models = data
          .map((raw) => this.toModelInfo(raw, ownerType, ownerIdentity, baseURL))
          .filter((m): m is ModelInfo => m !== null)
        if (models.length > 0) return models
      } catch (err) {
        // Try the next candidate URL — but RECORD why this one failed. When every
        // candidate fails the user sees only "no model could be discovered", and
        // the actual cause (401 bad key, 404 wrong base URL, DNS, TLS) used to be
        // discarded here, leaving the single most common setup failure in the app
        // with zero diagnostics.
        discoveryFailures.push(`${hostOf(url)}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    // Nothing discovered. This is the app's most common setup failure and it used
    // to leave no trace at all — the picker was simply empty. Surface the real
    // reasons (host + message only; never the key, never a path) exactly once per
    // listing so `grep 'provider.models_discovery_failed'` explains it.
    if (discoveryFailures.length > 0) {
      logEvent(
        'provider',
        'models_discovery_failed',
        { attempts: discoveryFailures.length, reasons: discoveryFailures.slice(0, 4).join(' | ') },
        'warn'
      )
    } else {
      logEvent('provider', 'models_discovery_empty', { host: hostOf(baseURL) }, 'warn')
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
        const idx = targets[cursor++]
        if (idx === undefined) break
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
        const res = await this.gateway.fetchModels(url, apiKey)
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
      } catch (err) {
        // Per-model detail enrichment is optional (the model still works with its
        // registry defaults), so keep trying candidates and stay at debug — this
        // runs once per model and would be noisy at a higher level. Counted
        // (Wave 2.3) so a gateway where EVERY probe fails is visible as a number
        // instead of a silently degraded model list.
        swallow(err, 'provider.model_detail_probe_failed', { url })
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
  private toModelInfo(raw: unknown, ownerType: ProviderType, ownerIdentity: string, baseURL: string): ModelInfo | null {
    if (typeof raw !== 'object' || raw === null) return null
    const m = raw as OpenAIModel & { display_name?: string }
    if (typeof m.id !== 'string') return null
    const profile = buildProfile(m, ownerType, baseURL)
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
      // `default` cannot reach here (contextLength is omitted above), but the rule
      // is written as `!== 'provider'` to match `activeModelInfo` exactly.
      ...(p.contextWindow.source !== 'provider' ? { contextInferred: true } : {}),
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
    // Exempt: opencode (public catalog / FreeTierError) and local self-hosted
    // servers (Ollama, LM Studio, vLLM, llama.cpp on localhost/LAN).
    if (apiKey.trim() === '' && base.type !== 'opencode' && !isLocalBaseURL(effectiveBaseURL(base))) {
      yield { type: 'error', message: 'No provider API key — add one in Settings (Provider ▸ API key).', kind: 'auth' }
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
      await waitAtMost(this.ensurePricing(), 4_000, signal)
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

    // ── Per-model cooldown gate ─────────────────────────────────────────────
    // The upstream (or the proxy's circuit breaker) may have put THIS model on a
    // multi-minute cooldown after a rejected request; while it's active every
    // request for it is replayed the same error, and sending into the window can
    // EXTEND it. Fast-fail locally WITHOUT a network call — but ONLY for this
    // model, so a broken route (e.g. a Claude model the proxy rejects) can't
    // lock out the models that still work (a GPT route on the same account).
    // This is what stops one bad model from breaking every workspace.
    if (this.gateway.cooldownActive(model)) {
      yield { type: 'error', message: this.gateway.cooldownMessage(model), kind: 'cooldown' }
      return
    }

    // Per-call overrides (subagents run a cheaper model / lower effort). The
    // effort is clamped to what THIS model advertises — a stored 'xhigh' for a
    // model whose ladder tops out at 'high' would be rejected by strict
    // backends, and a level it never offered must not reach the wire.
    const supported = this.capabilitiesFor(model).efforts ?? []
    // `baseURL` is the EFFECTIVE one on `p` too: the wire builders decide which
    // dialect to emit (native-Anthropic thinking, OpenRouter reasoning) from
    // `p.baseURL`, so a stale stored URL from a previous provider preset sent
    // that vendor's payload shape to the host actually being called.
    const p: ProviderSettings = {
      ...base,
      baseURL: effectiveBaseURL(base),
      model,
      maxTokens: opts?.maxTokens !== undefined && opts.maxTokens > 0 ? opts.maxTokens : base.maxTokens,
      reasoningEffort: clampEffort(opts?.reasoningEffort ?? base.reasoningEffort, supported)
    }
    // Resolve the base URL through the SAME contract every other consumer uses
    // (providerKey, listModels, resolvedProfile). For pinned provider types
    // (e.g. nvidia) this ignores a stale stored baseURL and targets the correct
    // host — so the credential-carrying chat request can never be sent to a
    // different vendor than model discovery/cooldown are using.
    const baseURL = effectiveBaseURL(p)

    // Bound global stream concurrency (orchestrator + parallel subagents) so a
    // large fan-out can't stampede the provider into rate limits.
    //
    // ACQUIRED LATE — see the acquire call further down, after the image
    // preflight. It used to be taken HERE, which meant a slot was held for the
    // whole of `ensurePricing()` (up to 4s) plus every remote image fetch (up to
    // 8s each, sequentially). With only ~6 slots app-wide, one turn carrying four
    // images could hold a slot for half a minute doing nothing but downloading —
    // starving every other workspace, subagent and channel behind a queue that
    // was supposed to be bounding PROVIDER concurrency, not network I/O.
    //
    // `release` is null until a slot is held; the `finally` releases only if one
    // is. It lives in an object because the helper closures below take and give
    // back the slot, which a plain `let` would hide from control-flow typing.
    const slot: { release: (() => void) | null } = { release: null }
    if (signal.aborted) {
      yield { type: 'stop' }
      return
    }
    const priority = opts?.priority ?? 'interactive'
    /**
     * Take a concurrency slot. Returns null once held, or the reason no slot
     * could be had. A full queue or an expired wait used to throw straight out
     * of this generator, and the Orchestrator then saw a "crash" and
     * auto-resumed into the same queue.
     */
    const takeSlot = async (): Promise<string | null> => {
      try {
        slot.release = await this.gateway.acquire(signal, priority)
        return null
      } catch (err) {
        if (err instanceof ProviderBusyError) return err.message
        throw err
      }
    }
    /**
     * Wait `ms` WITHOUT holding a slot, then take one again. The slot used to be
     * held through every backoff sleep, so one failing request could keep a
     * slot for its whole retry budget and starve every other workspace, even
     * ones on a healthy model.
     */
    const pauseOutsideSlot = async (ms: number): Promise<'ok' | 'aborted' | { busy: string }> => {
      slot.release?.()
      slot.release = null
      if (!(await sleep(ms, signal))) return 'aborted'
      const busy = await takeSlot()
      if (busy) return { busy }
      return signal.aborted ? 'aborted' : 'ok'
    }
    try {
      const limits = this.config.get().limits
      const maxRetries = limits.providerMaxRetries
      // Background work (a delegated task) waits longer on a slow provider — see
      // ProviderCallOptions.patience. Interactive calls keep the configured budget.
      const patient = opts?.patience === 'background'
      const retryBudgetMs = patient
        ? Math.max(limits.providerRetryBudgetMs, BACKGROUND_RETRY_BUDGET_MS)
        : limits.providerRetryBudgetMs
      const headerTimeoutMs = patient ? BACKGROUND_HEADER_TIMEOUT_MS : HEADER_TIMEOUT_MS

      const format = resolveFormat(p.wireFormat, baseURL, p.model)
      const trimmedBase = trimSlash(baseURL)
      const url =
        format === 'anthropic' ? versionedUrl(trimmedBase, 'messages') : versionedUrl(trimmedBase, 'chat/completions')

      // Native Anthropic authenticates with `x-api-key`; gateways accept Bearer.
      // Trim the key: a trailing newline/space (common on paste) makes fetch throw
      // "Invalid header value", which would be misclassified as a network error
      // and pointlessly retried. An EMPTY key sends no auth header at all: some
      // endpoints (opencode's public catalog + free tier) treat an empty Bearer
      // as invalid credentials rather than anonymous.
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const key = apiKey.trim()
      if (format === 'anthropic' && isNativeAnthropic(baseURL)) {
        if (key) headers['x-api-key'] = key
        headers['anthropic-version'] = '2023-06-01'
      } else {
        if (key) headers['Authorization'] = `Bearer ${key}`
        if (format === 'anthropic') headers['anthropic-version'] = '2023-06-01'
      }

      // Context fitting + capability resolution need the model's real /models
      // data. On a cold start the cache is empty until fetched, so warm it once
      // (bounded, signal-aware so a user cancel bails immediately) up front, so
      // the gateway below sees the most-informed vision capability.
      if (!this.profiles.has(model)) {
        await waitAtMost(this.ensurePricing(), 4_000, signal)
      }

      // ── Preflight gateway ──────────────────────────────────────────────────
      // Every workspace/subagent/channel funnels through this single stream(),
      // so this is the ONE chokepoint that guards the provider. Resolve the
      // model's vision capability (user override → resolved profile → 'unknown')
      // and VERIFY/normalize every image BEFORE the body is built: a mislabeled/
      // oversized/unsupported image is a hard 400 that can trip a provider-wide
      // cooldown, so we never let one reach the provider. A model KNOWN to lack
      // vision omits images with a clear notice instead of eating a guaranteed
      // error round-trip (the UI also blocks attaching images to such models).
      // `unknown` stays optimistic (a capable-but-unlisted model is never denied
      // vision); if such a model turns out to reject the image, that surfaces as
      // a CLEAR error below — images are NEVER silently stripped and re-sent.
      const knownProfile = this.profiles.get(model)
      const visionOverride = this.overrideFor(model)?.vision
      const vision: VisionCapability =
        visionOverride !== undefined
          ? visionOverride
            ? 'yes'
            : 'no'
          : !knownProfile || knownProfile.vision.source === 'default'
            ? 'unknown'
            : knownProfile.vision.value
              ? 'yes'
              : 'no'
      const pre = await this.gateway.preflightImages(
        { messages, vision },
        { normalizeImage: (u) => normalizeImageUrl(u) }
      )
      // ── Concurrency slot: taken HERE, not at the top of stream() ───────────
      // Everything above is local computation plus network I/O that is NOT a
      // provider request (the /models warm-up and remote image fetches). Holding
      // a provider slot through it converted a limiter on PROVIDER concurrency
      // into a limiter on unrelated downloads, and an image-heavy turn could
      // occupy one of ~6 app-wide slots for tens of seconds while making no
      // provider request at all. It also polluted the retry/cooldown accounting,
      // which assumes a held slot means a request is in flight.
      const busy = await takeSlot()
      if (busy) {
        logEvent('provider', 'error', { model, kind: 'busy' }, 'warn')
        yield { type: 'error', message: `Provider is busy — ${busy}`, kind: 'busy' }
        return
      }
      if (signal.aborted) {
        yield { type: 'stop' }
        return
      }
      // The image policy is decided ONCE, up front. There is deliberately no
      // runtime strip-and-retry fallback: `stripImages` is fixed for the whole
      // request (true only for a model KNOWN to lack vision).
      const stripImages = pre.stripImages
      const convo = pre.messages
      for (const message of pre.notices) {
        yield { type: 'notice', message }
      }

      // ── Wire-body preflight (the LAST gate before the network) ─────────────
      // Build the body ONCE (the image-strip decision is fixed for the whole
      // request, so it never changes across retries), then:
      //   1. SANITIZE every tool schema to a conservative, broadly-accepted
      //      JSON-Schema subset — a strict backend (CodeWhisperer behind the
      //      Kiro proxy, Bedrock) rejects the WHOLE request over one MCP tool
      //      schema that uses $ref/anyOf/oneOf/allOf/not/nullable, and answers
      //      with a multi-minute account cooldown that then fails even valid text;
      //   2. VALIDATE the result and, if a structural invariant is still broken,
      //      REJECT it here with a clear reason — so a malformed body never
      //      reaches the provider, burns a request, or trips the cooldown.
      // WhatsApp compaction-only context (non-privileged runs set
      // `preserveHistory` / `keepAllImages` on the call options — see
      // Orchestrator.streamTurn): the wire fitter never drops turns and the
      // image pruner never strips the live turn's media. Every other caller
      // leaves both unset and keeps the historical behaviour.
      const buildWireBody = (omitStreamOptions = false): Record<string, unknown> =>
        format === 'anthropic'
          ? this.buildBody(convo, tools, p, stripImages, {
              preserveHistory: opts?.preserveHistory,
              keepAllImages: opts?.keepAllImages,
              requestMaxOutput: opts?.requestMaxOutput
            })
          : this.buildOpenAIBody(convo, tools, p, stripImages, {
              preserveHistory: opts?.preserveHistory,
              keepAllImages: opts?.keepAllImages,
              requestMaxOutput: opts?.requestMaxOutput,
              cacheKey: opts?.cacheKey,
              omitStreamOptions
            })
      const builtBody = buildWireBody(false)
      const pf = this.gateway.preflightBody(builtBody, format)
      if (!pf.ok) {
        // Terminal + local: do NOT hit the provider. Retrying an invalid body
        // only earns a 400 and can extend the model's cooldown.
        yield {
          type: 'error',
          message:
            `Request blocked before sending — ${pf.reason}. ` +
            'This was rejected locally to avoid a provider 400 and account cooldown; fix the input rather than retrying.'
        }
        return
      }
      let safeBody = pf.body
      let bodyJson = JSON.stringify(safeBody)
      let retriedWithoutStreamOptions = false

      // Debug capture: dump the EXACT wire body (post-fit, post-sanitize) when
      // CODEXA_CAPTURE=1 — this is what the model actually receives.
      {
        const wireMessages = Array.isArray((safeBody as { messages?: unknown }).messages)
          ? ((safeBody as { messages?: unknown[] }).messages as Record<string, unknown>[])
          : []
        const wireTools = Array.isArray((safeBody as { tools?: unknown }).tools)
          ? ((safeBody as { tools?: unknown[] }).tools as unknown[])
          : []
        const sysTexts = wireMessages
          .filter((m) => m.role === 'system' || m.role === 'developer')
          .map((m) =>
            Array.isArray(m.content)
              ? m.content.map((c) => String((c as { text?: unknown }).text ?? '')).join('\n')
              : String(m.content ?? '')
          )
        captureWireBody({
          layer: 'wire',
          timestamp: new Date().toISOString(),
          workspace: opts?.workspace ?? 'unknown',
          taskId: opts?.taskId ?? null,
          model,
          format,
          url,
          host: hostOf(url),
          priority,
          patience: opts?.patience ?? 'interactive',
          messagesHanded: convo.length,
          sentMessages: countBodyMessages(safeBody),
          toolCount: Array.isArray(tools) ? tools.length : 0,
          toolNames: Array.isArray(tools)
            ? tools
                .map((t) => (t as { function?: { name?: unknown }; name?: unknown })?.function?.name ?? (t as { name?: unknown })?.name)
                .filter((n): n is string => typeof n === 'string')
            : [],
          messagesHandedDetailed: convo.map((m, i) => ({
            index: i,
            role: m.role,
            chars:
              typeof m.content === 'string'
                ? m.content.length
                : JSON.stringify(m.content ?? '').length,
            toolResults: Array.isArray(m.toolResults) ? m.toolResults.length : 0,
            images: Array.isArray(m.images) ? m.images.length : 0,
            content: m.content
          })),
          wireMessages,
          systemPrompt: sysTexts.join('\n\n--- SYSTEM SPLIT ---\n\n'),
          wireToolTokensEstimate: estimateToolTokens(wireTools),
          wireToolChars: JSON.stringify(wireTools).length,
          body: safeBody
        })
      }

      // Trace the outbound request SHAPE only — model, wire format, host, and
      // message/tool COUNTS. Never the prompt/messages, tool arguments, or the
      // api key (host is credential-free). This is the "what did we send, to
      // whom" half of the provider trace; the response/error half is below.
      logEvent('provider', 'request', {
        model,
        format,
        host: hostOf(url),
        // Messages HANDED to the wire builder (post image-verification, PRE-fit).
        messages: convo.length,
        // Messages ACTUALLY in the outbound body — i.e. what survived
        // `fitToContext` inside the wire builder. THE TWO CAN DIFFER, and until
        // now only the first was traced: the fit runs after this point, so a
        // request that handed over 1,100 turns and sent 40 logged as "1100" and
        // the loss was invisible. Any `sent` < `messages` means history was
        // dropped for budget on THIS request — the one number that distinguishes
        // "the model was given the conversation" from "the model was given a
        // stub", which is otherwise only inferable by diffing consecutive lines.
        sent: countBodyMessages(safeBody),
        tools: Array.isArray(tools) ? tools.length : 0,
        // Image blocks ACTUALLY present in the outbound body. Without this, a
        // model claiming it cannot see a screenshot is undiagnosable: there is no
        // way to tell "the app dropped the image" from "the gateway/proxy in front
        // of the model stripped it". A non-zero count here means we sent it.
        images: countBodyImages(safeBody),
        vision,
        stripImages
      })
      const requestStartedAt = Date.now()

      // Every chat POST goes through the gateway's single bounded fetch (a header
      // timeout composed with the caller's signal) — the ONE place a provider
      // chat request leaves the app.
      const request = (): Promise<Response> => this.gateway.fetchChat(url, headers, bodyJson, signal, headerTimeoutMs)

      // Acquire a streaming response with retry. Transient failures (429, 5xx,
      // network) back off with escalating delay up to the attempt/budget caps;
      // permanent client errors fail fast. A genuine image rejection is a
      // permanent client error too: it surfaces with a clear, actionable hint
      // (see below) — images are NEVER silently stripped and re-sent.
      //
      // The budget is WALL-CLOCK: a retry is only scheduled if it can start
      // before `retryDeadline`. Counting only the sleeps let slow failures
      // (a 502 that takes 20s to come back, a 60s header timeout) stretch one
      // request to many minutes.
      //
      // Every attempt is also gated by the breaker SHARED across all streams:
      // network failures are recorded against the host, server failures against
      // host|model. Once an endpoint is known to be down, other streams wait for
      // one probe instead of each running its own ladder into it.
      const host = hostOf(url)
      const routeKey = `${host}|${model}`
      const breakerKeys = [host, routeKey]
      const retryDeadline = Date.now() + retryBudgetMs
      let lastBreakerNotice = 0
      let resBody: ReadableStream<Uint8Array> | NodeJS.ReadableStream
      let attempt = 0
      for (;;) {
        if (signal.aborted) {
          yield { type: 'stop' }
          return
        }

        // ── Shared breaker gate (nothing is sent while the endpoint is down) ──
        const gate = this.gateway.admit(breakerKeys)
        if (!gate.ok) {
          const failingHost = gate.key === host
          if (Date.now() + gate.waitMs > retryDeadline) {
            logEvent('provider', 'error', { model, kind: 'breaker_open', key: gate.key, failures: gate.failures, attempts: attempt }, 'warn')
            yield {
              type: 'error',
              message:
                `The provider at ${host} is not responding (${gate.failures} failed request(s) in a row` +
                `${gate.reason ? `: ${gate.reason}` : ''}). Requests to it are paused so it can recover — ` +
                'check that the server is running, then try again.',
              kind: failingHost ? 'network' : 'overloaded',
              retriesExhausted: true
            }
            return
          }
          if (!gate.probing && gate.openUntil !== lastBreakerNotice) {
            lastBreakerNotice = gate.openUntil
            yield {
              type: 'notice',
              message:
                `The provider at ${host} is failing (${gate.failures} failed request(s) in a row` +
                `${gate.reason ? `: ${gate.reason}` : ''}) — holding requests, next try in ${Math.ceil(gate.waitMs / 1000)}s…`
            }
          }
          const paused = await pauseOutsideSlot(gate.waitMs)
          if (paused === 'aborted') {
            yield { type: 'stop' }
            return
          }
          if (paused !== 'ok') {
            yield { type: 'error', message: `Provider is busy — ${paused.busy}`, kind: 'busy' }
            return
          }
          continue
        }

        let res: Response
        try {
          res = await request()
        } catch (err) {
          // A user Stop aborts the shared signal and rejects the in-flight fetch —
          // a clean cancellation, not a network failure.
          if (signal.aborted) {
            if (gate.probe) this.gateway.abandonProbe(breakerKeys)
            yield { type: 'stop' }
            return
          }
          // Undici's bare "fetch failed" hides errno one level deep in
          // err.cause; describe it ONCE so "proxy down vs offline vs DNS"
          // is readable straight from this log line instead of opaque.
          const why = describeFetchError(err, host)
          this.gateway.recordFailure(host, why)
          const delay = retryDelayMs(attempt)
          if (attempt < maxRetries && Date.now() + delay <= retryDeadline) {
            log.warn(`network error, retry ${attempt + 1}/${maxRetries} in ${delay / 1000}s:`, why)
            yield { type: 'notice', message: `Network issue (${why}) — retrying (${attempt + 1}/${maxRetries}) in ${delay / 1000}s…` }
            const paused = await pauseOutsideSlot(delay)
            if (paused === 'aborted') {
              yield { type: 'stop' }
              return
            }
            if (paused !== 'ok') {
              yield { type: 'error', message: `Provider is busy — ${paused.busy}`, kind: 'busy' }
              return
            }
            attempt++
            continue
          }
          logEvent('provider', 'error', { model, kind: 'network', attempts: attempt + 1 }, 'warn')
          yield {
            type: 'error',
            message: `${why}. Gave up after ${attempt + 1} attempt(s) — check the provider base URL/API key and your connection.`,
            kind: 'network',
            // Exhausted also when the FIRST attempt's backoff already overran the
            // wall-clock budget: the ladder cannot continue, so the Orchestrator
            // must not run it again via auto-resume.
            retriesExhausted: attempt > 0 || Date.now() + delay > retryDeadline
          }
          return
        }

        // The endpoint answered. Only a server failure (5xx/408/425) counts
        // against its route; anything else, a 4xx included, proves it is up.
        if (isServerFailure(res.status)) this.gateway.recordFailure(routeKey, `${res.status} ${res.statusText}`.trim())
        else this.gateway.recordSuccess(breakerKeys)

        if (res.ok) {
          if (!res.body) {
            yield { type: 'error', message: 'Provider response had no body' }
            return
          }
          logEvent('provider', 'response', { model, status: res.status, ttfbMs: Date.now() - requestStartedAt })
          resBody = res.body

          // Ensure per-token pricing is cached in background
          const probeKey = `${this.providerKey(this.config.get().provider)}\u0000${model}`
          if (!this.profiles.get(model)?.pricing && !this.pricingProbed.has(probeKey)) {
            this.pricingProbed.add(probeKey)
            this.ensurePricing().catch((err) => {
              log.debug('background pricing refresh failed; cost will be omitted this turn:', err)
            })
          }

          const streamStartedAt = Date.now()
          const source =
            format === 'anthropic' ? parseAnthropicStream(resBody, signal) : parseOpenAIStream(resBody, signal)

          let sawUsage = false
          let invalidUsage = false
          let streamedText = 0
          let cleanEnd = false
          let servedModel: string | undefined
          let toolUses = 0
          let sawError = false
          let modelMismatched = false
          let modelVerified = false
          const earlyBuffer: ProviderStreamEvent[] = []
          let eventIndex = 0

          const lastTurn = [...messages].reverse().find((m) => m.role !== 'system')
          const freshUserTurn =
            !!lastTurn && lastTurn.role === 'user' && !(lastTurn.toolResults && lastTurn.toolResults.length > 0)
          const bufferForEscalation =
            format === 'openai' && p.type === 'custom' && Array.isArray(tools) && tools.length > 0 && freshUserTurn
          const buffered: ProviderStreamEvent[] = []
          const outputEstimate = new StreamOutputEstimate()

          const processVerifiedEvent = (item: ProviderStreamEvent): ProviderStreamEvent[] => {
            const out: ProviderStreamEvent[] = []
            outputEstimate.add(item)
            if (item.type === 'text' && typeof item.text === 'string') streamedText += item.text.length
            if (item.type === 'tool_use') toolUses++
            if (item.type === 'error') sawError = true

            if (item.type === 'usage' && item.usage) {
              // The response is external JSON, not a runtime-checked ProviderUsage.
              // Never let invalid totals train a window or subtract away spend.
              const u = item.usage
              const counts = [u.inputTokens, u.outputTokens, u.cachedTokens ?? 0, u.cacheWriteTokens ?? 0, u.reasoningTokens ?? 0]
              if (counts.some(n => !Number.isSafeInteger(n) || n < 0) ||
                  (u.cachedTokens ?? 0) + (u.cacheWriteTokens ?? 0) > u.inputTokens ||
                  (u.reasoningTokens ?? 0) > u.outputTokens) {
                invalidUsage = true
                return [{ type: 'notice', message: 'Invalid provider usage totals. Using local estimates for this generation.' }]
              }
              sawUsage = true
              const itemModel =
                (typeof item.servedModel === 'string' && item.servedModel.trim() ? item.servedModel.trim() : undefined) ??
                (typeof item.usage.model === 'string' && item.usage.model.trim() ? item.usage.model.trim() : undefined)
              if (itemModel) servedModel = itemModel

              item.usage.requestedModel = model
              item.usage.servedModel = servedModel
              item.usage.model = servedModel ?? model

              const servedProfile = servedModel ? this.profiles.get(servedModel) : undefined
              const pr = servedProfile?.pricing ?? this.profiles.get(model)?.pricing
              if (pr) item.usage.costUsd = usageCostUsd(item.usage, pr)

              item.usage.latencyMs = Date.now() - streamStartedAt

              const estimatedSentTokens = convo.reduce((n, m) => n + estimateMessageTokens(m), 0) + estimateToolTokens(tools)
              // Both parseAnthropicStream and parseOpenAIStream normalize
              // `usage.inputTokens` as the TOTAL prompt tokens (with `cachedTokens`
              // as a subset). Adding `cachedTokens` again double-counted cached
              // input and corrupted truncation detection.
              const reportedTotalPrompt = item.usage.inputTokens ?? 0
              let isTruncated = false
              if (estimatedSentTokens >= 8_000 && reportedTotalPrompt > 0 && reportedTotalPrompt < estimatedSentTokens * 0.70) {
                isTruncated = true
                const dropPercent = Math.round((1 - reportedTotalPrompt / estimatedSentTokens) * 100)
                item.usage.upstreamTruncated = true
                item.usage.expectedTokens = estimatedSentTokens
                item.usage.dropPercent = dropPercent
                logEvent('provider', 'upstream_context_truncation', {
                  requested: model,
                  served: servedModel ?? model,
                  estimatedSent: estimatedSentTokens,
                  reportedInput: item.usage.inputTokens,
                  reportedCached: item.usage.cachedTokens,
                  reportedTotal: reportedTotalPrompt,
                  dropPercent
                }, 'warn')
                out.push({
                  type: 'notice',
                  message: `[UPSTREAM WARNING] Context was truncated upstream by provider (${dropPercent}% drop: sent ~${estimatedSentTokens} tokens, provider received only ${reportedTotalPrompt}). Earlier instructions or context may have been dropped.`
                })
              }

              const prompt = item.usage.inputTokens
              if (typeof prompt === 'number' && prompt > 0 && !isTruncated) {
                adaptiveWindows.observeAccepted(this.windowKey(servedModel ?? model), prompt)
              }
            }

            if (item.type === 'error') this.noteOverflow(model, item.message, convo, tools)

            if (
              bufferForEscalation &&
              (item.type === 'text' || item.type === 'reasoning' || item.type === 'tool_use' || item.type === 'tool_input')
            ) {
              buffered.push(item)
            } else {
              out.push(item)
            }
            return out
          }

          const flushEarlyBuffer = (processItems: boolean): ProviderStreamEvent[] => {
            if (earlyBuffer.length === 0) return []
            const drained = earlyBuffer.splice(0, earlyBuffer.length)
            if (!processItems) return drained
            const out: ProviderStreamEvent[] = []
            for (const item of drained) {
              for (const outEv of processVerifiedEvent(item)) out.push(outEv)
            }
            return out
          }

          for await (const ev of source) {
            if (signal.aborted) {
              for (const b of flushEarlyBuffer(false)) yield b
              for (const b of buffered) yield b
              yield { type: 'stop' }
              return
            }

            const streamModel =
              (typeof ev.servedModel === 'string' && ev.servedModel.trim() ? ev.servedModel.trim() : undefined) ??
              (typeof ev.usage?.model === 'string' && ev.usage.model.trim() ? ev.usage.model.trim() : undefined)
            if (streamModel && !servedModel) {
              servedModel = streamModel
            }
            if (ev.type === 'stop') {
              if (streamModel && !sameModelId(model, streamModel)) {
                servedModel = streamModel
                modelMismatched = true
              } else {
                cleanEnd = true
              }
              break
            }

            // --- MODEL VERIFICATION: Reject substituted models ---
            if (!modelVerified) {
              eventIndex++
              if (servedModel) {
                if (!sameModelId(model, servedModel)) {
                  modelMismatched = true
                  break // Stop reading this stream immediately!
                }
                modelVerified = true
                for (const outEv of flushEarlyBuffer(true)) yield outEv
              } else {
                earlyBuffer.push(ev)
                if (eventIndex >= 5) {
                  modelVerified = true
                  for (const outEv of flushEarlyBuffer(true)) yield outEv
                }
                continue
              }
            } else {
              // Late check: if usage event reveals a model mismatch, reject
              if (streamModel && !sameModelId(model, streamModel)) {
                servedModel = streamModel
                modelMismatched = true
                break
              }
            }

            for (const outEv of processVerifiedEvent(ev)) yield outEv
          }

          if (modelMismatched && servedModel) {
            await teardownStreamWithTimeout(resBody)
            earlyBuffer.length = 0
            buffered.length = 0

            const delay = retryDelayMs(attempt)
            // Do not concatenate a retry onto an already forwarded tool stream.
            const canRestart = bufferForEscalation || (!toolUses && !streamedText && !outputEstimate.total())
            if (canRestart && attempt < maxRetries && Date.now() + delay <= retryDeadline) {
              log.warn(`Provider returned response from different model than requested (${servedModel} instead of ${model}) — rejecting response and resending request (${attempt + 1}/${maxRetries})`)
              yield {
                type: 'notice',
                message: `Provider substituted model with ${servedModel} instead of requested ${model} — rejecting response and resending request to ${model} (${attempt + 1}/${maxRetries})…`
              }
              const paused = await pauseOutsideSlot(delay)
              if (paused === 'aborted') {
                yield { type: 'stop' }
                return
              }
              if (paused !== 'ok') {
                yield { type: 'error', message: `Provider is busy — ${paused.busy}`, kind: 'busy' }
                return
              }
              attempt++
              continue
            }

            logEvent('provider', 'error', { requested: model, served: servedModel, kind: 'model_mismatch', attempts: attempt + 1 }, 'warn')
            yield {
              type: 'error',
              message: `Provider substituted requested model ${model} with ${servedModel}. The response was rejected to prevent task and context corruption. Retried ${attempt + 1} time(s). Check your provider/gateway configuration.`,
              kind: 'model_mismatch',
              retriesExhausted: true
            }
            return
          }

          // Short streams (< 5 events without a servedModel frame) still hold their
          // events in earlyBuffer when `stop`/EOF arrives; flush them before checking
          // tool-choice escalation so text, tool calls, and usage are never dropped.
          if (earlyBuffer.length > 0) {
            modelVerified = true
            for (const outEv of flushEarlyBuffer(true)) yield outEv
          }

          const willEscalate =
            format === 'openai' &&
            p.type === 'custom' &&
            Array.isArray(tools) &&
            tools.length > 0 &&
            cleanEnd &&
            !sawError &&
            toolUses === 0 &&
            !sawUsage &&
            !invalidUsage &&
            freshUserTurn &&
            streamedText >= 400 &&
            !signal.aborted

          // Each HTTP generation has its own usage. Never merge an estimate for
          // the first reply with a measured usage block for the forced request.
          const estimateUsage = (output: StreamOutputEstimate, extraInput: number, started: number): ProviderStreamEvent => {
            const usage: ProviderUsage = {
              inputTokens: convo.reduce((n, m) => n + estimateMessageTokens(m), 0) + estimateToolTokens(tools) + extraInput,
              outputTokens: output.total(),
              model, requestedModel: model, latencyMs: Date.now() - started, estimated: true
            }
            const pricing = this.profiles.get(model)?.pricing
            if (pricing) usage.costUsd = usageCostUsd(usage, pricing)
            return { type: 'usage', usage }
          }
          if (cleanEnd && !sawUsage) yield estimateUsage(outputEstimate, 0, streamStartedAt)

          if (willEscalate) {
            logEvent('provider', 'escalate', { model, host: hostOf(url), tools: tools.length, reason: 'no_tool_no_usage' })
            let recovered = false
            try {
              const instruction = 'Use one of the available tools now to act on the request above. Respond with the tool call only — no prose.'
              const escalatedMessages = Array.isArray(safeBody.messages)
                ? [...safeBody.messages, { role: 'user', content: instruction }]
                : safeBody.messages
              const escalatedJson = JSON.stringify({
                ...safeBody,
                messages: escalatedMessages,
                tool_choice: 'required'
              })
              const escStart = Date.now()
              const escRes = await this.gateway.fetchChat(url, headers, escalatedJson, signal, headerTimeoutMs)
              if (escRes.ok && escRes.body) {
                // Commit the replacement as one validated stream. In particular
                // an error after tool_use must never expose a partial call.
                const escBuffered: ProviderStreamEvent[] = []
                const escOutput = new StreamOutputEstimate()
                let complete = false
                let measured = false
                for await (const ev of parseOpenAIStream(escRes.body, signal)) {
                  if (signal.aborted || ev.type === 'error' || ev.type === 'notice') break
                  if (ev.servedModel && !sameModelId(model, ev.servedModel)) break
                  if (ev.type === 'stop') { complete = true; break }
                  if (ev.type === 'usage' && ev.usage) {
                    for (const item of processVerifiedEvent(ev)) {
                      if (item.type === 'usage') measured = true
                      yield item
                    }
                  } else {
                    escOutput.add(ev)
                    escBuffered.push(ev)
                  }
                }
                if (complete && !measured) yield estimateUsage(escOutput, tokenService.countText(instruction), escStart)
                if (complete && escBuffered.some(ev => ev.type === 'tool_use')) {
                  recovered = true
                  for (const ev of escBuffered) {
                    if (ev.type === 'tool_use') toolUses++
                    yield ev
                  }
                  logEvent('provider', 'escalate_recovered', { model, toolCalls: toolUses })
                } else if (!complete && !signal.aborted) {
                  yield { type: 'notice', message: 'The replacement tool stream was incomplete or invalid. No replacement call ran.' }
                }
              } else {
                await escRes.body?.cancel().catch((err: unknown) => swallow(err, 'provider.escalate_body_cancel', {}, 'debug'))
              }
            } catch (err) {
              log.debug('tool-choice escalation retry failed; keeping original response', err)
            }
            if (!recovered) {
              for (const b of buffered) yield b
            }
          } else if (bufferForEscalation) {
            for (const b of buffered) yield b
          }

          logEvent('provider', 'parsed', {
            model,
            toolCalls: toolUses,
            textChars: streamedText,
            sawUsage,
            errored: sawError,
            ttfbMs: Date.now() - streamStartedAt
          })
          if (cleanEnd) yield { type: 'stop', ...(servedModel ? { servedModel } : {}) }
          return
        }

        // Not OK — read the detail once to classify the failure.
        const detail = await res.text().catch(() => '')

        // A cooldown replay ("reset after Nm" / REQUEST_BODY_INVALID) is the
        // gateway returning the SAME error to EVERY request until it expires.
        // Retrying into it is futile and can EXTEND it, so it is terminal.
        const cooldown = isCooldownError(detail)

        // Diagnostic (secret-free): a 400 / cooldown means the strict backend
        // rejected the body we sent AFTER our local sanitize+validate passed —
        // i.e. the sanitizer missed a construct this provider dislikes. Log the
        // body's SHAPE (tool names, message roles, sizes — never content or
        // secrets) so a recurring REQUEST_BODY_INVALID is diagnosable instead of
        // opaque: the offending tool schema or message structure is right here.
        if (res.status === 400 || cooldown) {
          log.warn(`provider rejected the request body (status ${res.status}); ${summarizeWireBody(safeBody, format)}`)
        }
        // Compatibility fallback: some older local/proxy OpenAI-compatible servers
        // reject `stream_options: { include_usage: true }` with HTTP 400. Retry once
        // without `stream_options` so those endpoints work seamlessly.
        if (
          format === 'openai' &&
          res.status === 400 &&
          !retriedWithoutStreamOptions &&
          /stream_options/i.test(detail)
        ) {
          const fallbackPf = this.gateway.preflightBody(buildWireBody(true), format)
          if (fallbackPf.ok) {
            retriedWithoutStreamOptions = true
            safeBody = fallbackPf.body
            bodyJson = JSON.stringify(safeBody)
            continue
          }
        }

        // Does the provider's OWN error text implicate an image we sent
        // (IMAGE_FORMAT_UNSUPPORTED / mime mismatch / "could not process
        // image")? Used ONLY to enrich the surfaced error with an actionable
        // hint — there is deliberately NO image-strip retry. The user asked that
        // images never be silently dropped and re-sent, so a real rejection is
        // reported plainly and the user decides (remove the image, or switch to
        // a vision-capable model).
        const imageError = isImageInputError(res.status, detail)

        // Transient error → back off and retry within the attempt + wall-clock
        // budget. A 429 or 503 that says when to come back (Retry-After, seconds
        // or HTTP-date) is honored, capped and jittered upward; otherwise the
        // backoff ladder applies.
        const retryAfterMs =
          res.status === 429 || res.status === 503 ? parseRetryAfter(res.headers.get('retry-after')) : undefined
        const delay = retryAfterMs !== undefined ? serverDirectedDelayMs(retryAfterMs) : retryDelayMs(attempt)
        const transient = !cooldown && isTransient(res.status)
        if (transient && attempt < maxRetries && Date.now() + delay <= retryDeadline) {
          const secs = (delay / 1000).toFixed(delay % 1000 === 0 ? 0 : 1)
          log.warn(`provider ${res.status}, retry ${attempt + 1}/${maxRetries} in ${secs}s`)
          const reason = res.status === 429 ? 'rate limited' : `provider error ${res.status}`
          yield { type: 'notice', message: `${reason} — retrying (${attempt + 1}/${maxRetries}) in ${secs}s…` }
          const paused = await pauseOutsideSlot(delay)
          if (paused === 'aborted') {
            yield { type: 'stop' }
            return
          }
          if (paused !== 'ok') {
            yield { type: 'error', message: `Provider is busy — ${paused.busy}`, kind: 'busy' }
            return
          }
          attempt++
          continue
        }
        // A transient failure that is terminal only because the attempts or the
        // budget ran out: the ladder already ran, so the Orchestrator must not
        // run it again by auto-resuming.
        // Includes a first attempt whose server-directed wait (a long Retry-After)
        // or backoff overruns the budget — auto-resuming would hammer it anyway.
        const exhausted = transient && (attempt > 0 || Date.now() + delay > retryDeadline)

        // Permanent error (or retries/budget exhausted) → surface it with an
        // actionable hint. When an image we sent was the cause, say so plainly
        // and point to the fix (remove the image or switch to a vision-capable
        // model) — the image is never silently stripped and retried. For a
        // cooldown replay, append how long the provider is locked out so the
        // failure reads as "wait", not "broken", and the orchestrator won't burn
        // auto-resume attempts hammering it (it classifies this terminal).
        const imageWasRejected = imageError && hasImages(convo)
        if (cooldown) {
          const resetMs = parseResetHintMs(detail)
          // Record THIS model's cooldown once so every other in-flight/next
          // request for the same model (any workspace, any subagent) fast-fails
          // locally until it lifts — instead of each one hammering the upstream
          // and extending the window. Keyed by model, so a rejected route can't
          // knock out the models that are still working.
          this.gateway.recordCooldown(model, resetMs, imageWasRejected ? 'a rejected image' : 'a rejected request')
          const wait = resetMs ? `try again in ~${Math.ceil(resetMs / 1000)}s` : 'try again shortly'
          const hint = imageWasRejected
            ? ` This model rejected the attached image — it can\u2019t process images. Remove the image (or switch to a vision-capable model), then ${wait}.`
            : ` The provider is in a cooldown after a rejected request — ${wait}.`
          logEvent('provider', 'error', { model, status: res.status, kind: 'cooldown' }, 'warn')
          yield {
            type: 'error',
            message: failMessage(res, detail) + hint,
            kind: imageWasRejected ? 'image_rejected' : 'cooldown',
            status: res.status
          }
          return
        }
        const imageHint = imageWasRejected
          ? ' This model rejected the attached image \u2014 it likely can\u2019t process images. Remove the image or switch to a vision-capable model.'
          : ''
        logEvent(
          'provider',
          'error',
          { model, status: res.status, kind: exhausted ? 'retries_exhausted' : 'permanent', attempts: attempt + 1 },
          'warn'
        )
        // OVERFLOW EVIDENCE: a context-length rejection is hard proof the window
        // is smaller than we assumed — record it so the NEXT request is budgeted
        // below the failure point instead of repeating it.
        this.noteOverflow(model, detail, convo, tools)
        yield {
          type: 'error',
          message:
            failMessage(res, detail) +
            imageHint +
            (exhausted ? ` Gave up after ${attempt + 1} attempt(s).` : ''),
          kind: imageWasRejected ? 'image_rejected' : classifyProviderStatus(res.status, detail),
          status: res.status,
          ...(exhausted ? { retriesExhausted: true } : {})
        }
        return
      }
    } finally {
      // Release the concurrency slot on ANY exit path — completion, early return
      // (abort/error), or the consumer stopping iteration (which runs .return()).
      // `?.` because the slot is now acquired AFTER the image preflight, so an
      // abort or a preflight rejection can exit before one was ever taken.
      slot.release?.()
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
      .catch((err) => {
        // Model discovery is best-effort warming (stream() still surfaces a
        // clear error if the model is ultimately unresolved), but swallowing the
        // reason made a mis-set base URL / key look like an empty picker with no
        // clue why. Record it in the trace at debug so it's diagnosable.
        logEvent('provider', 'models_discovery_failed', { error: errorMessage(err) })
        return undefined
      })
      .finally(() => {
        // Only clear if a newer fetch (for a different provider) hasn't replaced
        // us — otherwise we'd wipe the newer in-flight promise.
        if (this.pricingFetch === fetchPromise) this.pricingFetch = null
      })
    this.pricingFetch = fetchPromise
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
    stripImages: boolean,
    opts?: { preserveHistory?: boolean; keepAllImages?: boolean; requestMaxOutput?: boolean }
  ): Record<string, unknown> {
    return buildAnthropicBody(messages, tools, p, stripImages, {
      contextWindow: this.contextWindowFor(p.model),
      rawContextLength: this.rawContextLength(p.model),
      maxOutputTokens: this.maxOutputTokensFor(p.model),
      ...(opts?.requestMaxOutput ? { requestMaxOutput: true } : {}),
      ...(opts?.preserveHistory ? { preserveHistory: true } : {}),
      ...(opts?.keepAllImages ? { keepAllImages: true } : {})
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
    stripImages: boolean,
    opts?: {
      preserveHistory?: boolean
      keepAllImages?: boolean
      requestMaxOutput?: boolean
      cacheKey?: string
      omitStreamOptions?: boolean
    }
  ): Record<string, unknown> {
    const m = this.resolveModel(p.model)
    const prof = this.resolvedProfile(m)
    const ov = this.overrideFor(m)
    const supportsReasoning = ov?.reasoning !== undefined ? ov.reasoning : prof.reasoning.value
    return buildOpenAIWireBody(messages, tools, p, stripImages, {
      contextWindow: this.contextWindowFor(p.model),
      rawContextLength: this.rawContextLength(p.model),
      maxOutputTokens: this.maxOutputTokensFor(p.model),
      supportsReasoning,
      ...(opts?.requestMaxOutput ? { requestMaxOutput: true } : {}),
      ...(opts?.cacheKey ? { cacheKey: opts.cacheKey } : {}),
      ...(opts?.omitStreamOptions ? { omitStreamOptions: true } : {}),
      ...(opts?.preserveHistory ? { preserveHistory: true } : {}),
      ...(opts?.keepAllImages ? { keepAllImages: true } : {})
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

/**
 * Count the messages in a built wire body — what the request ACTUALLY carries,
 * after the wire builder's `fitToContext` pass.
 *
 * Paired with the pre-fit count in the request trace so a budget-driven history
 * drop is visible on the line itself. `fitToContext` is silent by design (it only
 * prefixes an in-band notice for the model), so without this the app could send a
 * single synthetic "(Continuing the task…)" turn in place of a thousand-message
 * conversation and nothing in the log would say so.
 */
function countBodyMessages(body: Record<string, unknown>): number {
  return Array.isArray(body.messages) ? body.messages.length : 0
}

/**
 * Count the image blocks in a built wire body, for the outbound request trace.
 *
 * Counts STRUCTURALLY (walking content parts) rather than by string-matching the
 * serialized body, so a base64 payload that happens to contain the marker text
 * can't inflate it. Covers both wire shapes: OpenAI `{type:'image_url'}` parts
 * and Anthropic `{type:'image'}` blocks, including those nested inside a
 * `tool_result`'s content array.
 */
function countBodyImages(body: Record<string, unknown>): number {
  const messages = body.messages
  if (!Array.isArray(messages)) return 0
  let n = 0
  const walk = (content: unknown): void => {
    if (!Array.isArray(content)) return
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const p = part as { type?: unknown; content?: unknown }
      if (p.type === 'image_url' || p.type === 'image') n++
      // Anthropic nests image blocks inside tool_result content.
      else if (p.type === 'tool_result') walk(p.content)
    }
  }
  for (const m of messages) {
    if (m && typeof m === 'object') walk((m as { content?: unknown }).content)
  }
  return n
}

/** Hostname of a URL for the trace — never the path/query (which can carry ids)
 *  and never credentials. Returns 'unknown' for an unparseable URL. */
function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch (err) {
    void err // an unparseable URL has no host to trace; 'unknown' is the answer
    return 'unknown'
  }
}
