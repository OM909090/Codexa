import type { ChatMessage } from '@shared/types'
import type { ModelInfo } from '@shared/ipc'
import { effectiveBaseURL, type ProviderSettings, type ProviderType } from '@shared/settings'
import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { IConfigService, IProviderService, ProviderStreamEvent, ProviderCallOptions } from '../contracts'

import { resolveDefaultModel } from './resolveDefaultModel'
import type { OpenAIModel } from './types'
import { readContextLength, type ModelCapabilities } from './modelRegistry'
import type { ModelProfile } from './profile'
import { buildProfile } from './resolve'
import {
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
import { usageCostUsd } from './cost'
import { normalizeImageUrl } from './image'
import { ProviderGateway, summarizeWireBody, type VisionCapability } from './gateway'
import { effortsFor } from './reasoning'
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
  modelVision(): VisionCapability {
    return this.visionStateFor(this.resolveModel())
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
  contextWindowFor(model?: string): number {
    const m = this.resolveModel(model)
    const ov = this.overrideFor(m)
    if (ov?.contextWindow !== undefined) return ov.contextWindow
    return this.resolvedProfile(m).contextWindow.value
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
    if (!apiKey) return []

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
        // detail endpoint to recover the true window/capabilities.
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

    // ── Per-model cooldown gate ─────────────────────────────────────────────
    // The upstream (or the proxy's circuit breaker) may have put THIS model on a
    // multi-minute cooldown after a rejected request; while it's active every
    // request for it is replayed the same error, and sending into the window can
    // EXTEND it. Fast-fail locally WITHOUT a network call — but ONLY for this
    // model, so a broken route (e.g. a Claude model the proxy rejects) can't
    // lock out the models that still work (a GPT route on the same account).
    // This is what stops one bad model from breaking every workspace.
    if (this.gateway.cooldownActive(model)) {
      yield { type: 'error', message: this.gateway.cooldownMessage(model) }
      return
    }

    // Per-call overrides (subagents run a cheaper model / lower effort).
    const p: ProviderSettings = {
      ...base,
      model,
      reasoningEffort: opts?.reasoningEffort ?? base.reasoningEffort
    }
    // Resolve the base URL through the SAME contract every other consumer uses
    // (providerKey, listModels, resolvedProfile). For pinned provider types
    // (e.g. nvidia) this ignores a stale stored baseURL and targets the correct
    // host — so the credential-carrying chat request can never be sent to a
    // different vendor than model discovery/cooldown are using.
    const baseURL = effectiveBaseURL(p)

    // Bound global stream concurrency (orchestrator + parallel subagents) so a
    // large fan-out can't stampede the provider into rate limits.
    const releaseSlot = await this.gateway.acquire(signal)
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

      const format = resolveFormat(p.wireFormat, baseURL, p.model)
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

      // Context fitting + capability resolution need the model's real /models
      // data. On a cold start the cache is empty until fetched, so warm it once
      // (bounded, signal-aware so a user cancel bails immediately) up front, so
      // the gateway below sees the most-informed vision capability.
      if (!this.profiles.has(model)) {
        await Promise.race([this.ensurePricing(), sleep(4_000, signal)])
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
      const builtBody =
        format === 'anthropic'
          ? this.buildBody(convo, tools, p, stripImages)
          : this.buildOpenAIBody(convo, tools, p, stripImages)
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
      const safeBody = pf.body
      const bodyJson = JSON.stringify(safeBody)

      // Trace the outbound request SHAPE only — model, wire format, host, and
      // message/tool COUNTS. Never the prompt/messages, tool arguments, or the
      // api key (host is credential-free). This is the "what did we send, to
      // whom" half of the provider trace; the response/error half is below.
      logEvent('provider', 'request', {
        model,
        format,
        host: hostOf(url),
        messages: convo.length,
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
      const request = (): Promise<Response> => this.gateway.fetchChat(url, headers, bodyJson, signal)

      // Acquire a streaming response with retry. Transient failures (429, 5xx,
      // network) back off with escalating delay up to the attempt/budget caps;
      // permanent client errors fail fast. A genuine image rejection is a
      // permanent client error too: it surfaces with a clear, actionable hint
      // (see below) — images are NEVER silently stripped and re-sent.
      let resBody: ReadableStream<Uint8Array> | NodeJS.ReadableStream
      let attempt = 0
      for (;;) {
        if (signal.aborted) {
          yield { type: 'stop' }
          return
        }

        let res: Response
        try {
          res = await request()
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
          logEvent('provider', 'error', { model, kind: 'network', attempts: attempt + 1 }, 'warn')
          yield { type: 'error', message: `${errorMessage(err)} (gave up after ${attempt + 1} attempt(s))` }
          return
        }

        if (res.ok) {
          if (!res.body) {
            yield { type: 'error', message: 'Provider response had no body' }
            return
          }
          logEvent('provider', 'response', { model, status: res.status, ttfbMs: Date.now() - requestStartedAt })
          resBody = res.body
          break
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

        // Does the provider's OWN error text implicate an image we sent
        // (IMAGE_FORMAT_UNSUPPORTED / mime mismatch / "could not process
        // image")? Used ONLY to enrich the surfaced error with an actionable
        // hint — there is deliberately NO image-strip retry. The user asked that
        // images never be silently dropped and re-sent, so a real rejection is
        // reported plainly and the user decides (remove the image, or switch to
        // a vision-capable model).
        const imageError = isImageInputError(res.status, detail)

        // Transient error → back off and retry within the attempt + wait budget.
        // Honor a 429 Retry-After (seconds, capped) so a hostile header can't
        // stall the turn for minutes; otherwise use the backoff ladder.
        const retryAfter = Number(res.headers.get('retry-after'))
        const delay =
          res.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 60_000)
            : retryDelayMs(attempt)
        if (!cooldown && isTransient(res.status) && attempt < maxRetries && retryWaitMs + delay <= retryBudgetMs) {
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
          yield { type: 'error', message: failMessage(res, detail) + hint }
          return
        }
        const imageHint = imageWasRejected
          ? ' This model rejected the attached image \u2014 it likely can\u2019t process images. Remove the image or switch to a vision-capable model.'
          : ''
        logEvent('provider', 'error', { model, status: res.status, kind: 'permanent' }, 'warn')
        yield { type: 'error', message: failMessage(res, detail) + imageHint }
        return
      }

      // Ensure per-token pricing is cached so usage events carry a real cost.
      // Deliberately not awaited: it attaches to THIS turn if it resolves in
      // time, otherwise the next one. The rejection handler is what makes it a
      // safe fire-and-forget — without it a pricing-probe failure escaped as an
      // unattributable process-level unhandled rejection.
      if (!this.profiles.get(model)?.pricing) {
        this.ensurePricing().catch((err) => {
          log.debug('background pricing refresh failed; cost will be omitted this turn:', err)
        })
      }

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
          if (pr) ev.usage.costUsd = usageCostUsd(ev.usage, pr)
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
