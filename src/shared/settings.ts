import { z } from 'zod'

/**
 * Settings schema (zod) — the single source of truth for persisted config.
 * Stored at ~/.config/codexa/settings.json. Secrets (apiKey, botToken) are
 * redacted before being sent to the renderer (see ConfigService.redacted()).
 */

export const ReasoningEffort = z.enum(['off', 'low', 'medium', 'high', 'xhigh', 'max'])
export type ReasoningEffort = z.infer<typeof ReasoningEffort>

/**
 * Wire format the provider speaks. The agent always reasons in the Anthropic
 * tool-call style internally; this only controls how we talk to the endpoint:
 *   - 'anthropic' → POST /messages (Anthropic Messages API; OpenRouter, Anthropic)
 *   - 'openai'    → POST /chat/completions (OpenAI-compatible; Minimax, OpenAI, …)
 *   - 'auto'      → pick based on the base URL.
 */
export const WireFormat = z.enum(['auto', 'anthropic', 'openai'])
export type WireFormat = z.infer<typeof WireFormat>

/**
 * NVIDIA NIM's fixed OpenAI-compatible endpoint. When `provider.type` is
 * 'nvidia' this is the EFFECTIVE base URL regardless of the stored `baseURL`
 * (see {@link effectiveBaseURL}) — NIM is the one provider whose /models omits
 * context_length, so curated per-model context is justified only for it.
 */
export const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1'

/**
 * Provider kind. 'nvidia' pins the base URL to NVIDIA NIM and permits curated
 * per-model context/capabilities (NIM advertises none over /models). 'custom'
 * is any other OpenAI/Anthropic-compatible endpoint whose real model data is
 * FETCHED, never hardcoded, falling back to 200K when unknown.
 */
export const ProviderType = z.enum(['nvidia', 'custom'])
export type ProviderType = z.infer<typeof ProviderType>

export const ProviderSettings = z.object({
  /** Which provider this config targets (see {@link ProviderType}). Defaults to
   *  'custom' so existing installs (with a user baseURL) are unchanged. */
  type: ProviderType.default('custom'),
  baseURL: z.string().default('https://openrouter.ai/api/v1'),
  apiKey: z.string().default(''),
  /**
   * Active model id. Default is the EMPTY "auto/unset" sentinel: an empty value
   * means "no model explicitly chosen", so `ProviderService` derives the default
   * FROM the live `/models` registry (`resolveDefaultModel`) for the CURRENTLY-
   * selected provider — never a hardcoded model string. When the registry is
   * empty/unreachable and no model is chosen, the provider surfaces an actionable
   * error instead of guessing a (likely-invalid) id. A NON-EMPTY value is an
   * explicit user choice and is always honored verbatim.
   */
  model: z.string().default(''),
  wireFormat: WireFormat.default('auto'),
  // 0 = auto: let the model decide its output length (OpenAI omits the cap;
  // Anthropic, which requires a cap, uses a generous default).
  maxTokens: z.number().int().min(0).default(0),
  temperature: z.number().min(0).max(2).default(0.7),
  reasoningEffort: ReasoningEffort.default('off'),
  /**
   * Optional cheaper/faster model for SUBAGENTS (mapper/analyzer/fixer/verifier
   * waves + spawn_subagents). Empty = use the main `model`. Tiering lets the
   * orchestrator keep a strong model for planning/synthesis while focused,
   * tool-driven subagents run on something faster/cheaper.
   */
  subAgentModel: z.string().default(''),
  /** Reasoning effort for subagents (mechanical work rarely needs deep thinking).
   *  Applied only when a subagent model turn runs. */
  subAgentReasoningEffort: ReasoningEffort.default('low'),
  /**
   * Send provider prompt-caching hints (Anthropic `cache_control` on the stable
   * system + tools prefix; OpenAI caches automatically). Cuts input-token cost
   * dramatically on long multi-step runs since the large system prompt + tool
   * schemas are otherwise re-billed every step.
   */
  promptCache: z.boolean().default(true),
  /**
   * Layer 7 — per-model capability OVERRIDES (the user escape hatch). When
   * automatic resolution (provider metadata → curated DB → name/URL heuristics)
   * gets a model wrong, the user pins the correct value here and it WINS over
   * every inference layer — and over a runtime-learned no-vision flag, since an
   * explicit user assertion is authoritative (if wrong, the failure is visible
   * and the override can be cleared). Keyed by EXACT model id; each field is
   * optional (omitted = don't override that dimension). Empty by default, so
   * existing installs are unchanged and resolution behaves exactly as before.
   */
  modelOverrides: z
    .record(
      z.string(),
      z.object({
        vision: z.boolean().optional(),
        reasoning: z.boolean().optional(),
        contextWindow: z.number().int().min(1).max(10_000_000).optional()
      })
    )
    .default({})
})
export type ProviderSettings = z.infer<typeof ProviderSettings>

/**
 * Effective chat base URL: NVIDIA's fixed endpoint when `type === 'nvidia'`,
 * otherwise the user-configured `baseURL`. One source of truth so every consumer
 * (chat stream, /models discovery, embeddings) targets the right host.
 */
export function effectiveBaseURL(p: Pick<ProviderSettings, 'type' | 'baseURL'>): string {
  return p.type === 'nvidia' ? NVIDIA_BASE_URL : p.baseURL
}

/** Per-workspace voice profile — voice is ISOLATED per workspace so the code
 *  workspace and the assistant don't share a brain or speak when they shouldn't. */
export const VoiceWorkspaceProfile = z.object({
  /** Whether this workspace's replies are spoken aloud. */
  speak: z.boolean().default(true)
})
export type VoiceWorkspaceProfile = z.infer<typeof VoiceWorkspaceProfile>

export const VoiceSettings = z.object({
  enabled: z.boolean().default(false),
  /**
   * Active TTS engine id (open string for extensibility — any engine reported
   * by runtime discovery is valid). Defaults to Kokoro. The synth path
   * dispatches on this; the Settings UI lists only engines actually installed.
   *
   * Declared engines today, best-quality first:
   *  - `kokoro` Neural, multilingual, and the only engine here that speaks Hindi.
   *             A single Kokoro voice covers Hindi AND English: Devanagari is
   *             routed to the Hindi frontend, Latin to the English one, with the
   *             same speaker across both, so a code-switched sentence keeps one
   *             identity. Measured ~0.6× realtime on CPU. Apache-2.0. The default.
   *             Hindi voices: hf_alpha, hf_beta (female), hm_omega, hm_psi (male).
   *  - `piper`  Neural, optional/legacy. One voice per language, so it cannot do
   *             bilingual speech in a single voice.
   *  - `kitten` Tiny and fastest, lowest quality, English only.
   *
   * There is no fallback between engines: whatever is selected here is what
   * speaks, and if it cannot, the app says so instead of quietly using another
   * voice. See VoiceRuntime.synthWith.
   */
  engine: z.string().default('kokoro'),
  /**
   * Selected voice per engine (engineId → voiceId). Keeping a choice per engine
   * means switching engines remembers each one's voice. Populated from the
   * discovered voice catalog — nothing hardcoded.
   */
  voices: z.record(z.string(), z.string()).default({}),
  /** Speaking rate multiplier for all engines (Kokoro speed / Piper 1÷speed). */
  rate: z.number().min(0.5).max(2.0).default(1.0),
  wakeWord: z.boolean().default(false),
  /**
   * faster-whisper model id for speech-to-text.
   *
   * MULTILINGUAL by default (`base`, not `base.en`). Whisper's `.en` checkpoints
   * are English-only: given Hindi they emit English-shaped nonsense rather than
   * Devanagari, and because the TTS side picks its language FROM the text's
   * script, an English-only ear silently forces the entire conversation into
   * English — including replies in a Hindi voice. The `.en` variants are still
   * selectable (they are marginally better on pure English) but they are a
   * language commitment, not just a size choice.
   */
  sttModel: z.string().default('base'),
  /** Piper prosody variation (noise_scale): 0 = flat/robotic, 1 = expressive.
   *  Piper-specific; ignored by other engines. */
  piperNoise: z.number().min(0).max(1).default(0.667),
  /** Per-workspace voice isolation (which workspaces speak). */
  profiles: z
    .object({
      assistant: VoiceWorkspaceProfile.default(() => VoiceWorkspaceProfile.parse({})),
      code: VoiceWorkspaceProfile.default(() => VoiceWorkspaceProfile.parse({}))
    })
    .default(() => ({ assistant: { speak: true }, code: { speak: true } })),
  /** WebAudio earcon blips in the island (listen / done / error chimes). */
  earcons: z.boolean().default(true),
  /**
   * Barge-in: keep the mic hot WHILE the assistant is speaking so the user can
   * cut it off just by talking — the reply stops instantly and their words become
   * the next turn. DEFAULT ON: this is the conversational, full-duplex feel the
   * island is for. Three layers keep the assistant from hearing ITSELF and
   * looping: the browser's acoustic echo cancellation, a raised VAD threshold +
   * sustained-speech gate during playback (renderer), and a text-level echo guard
   * that drops any transcript matching the assistant's own recent speech (engine).
   * Turn OFF only if a machine with no working AEC still self-triggers; the mic
   * then stays idle during playback and the Stop button / a spoken "stop" interrupt.
   */
  bargeIn: z.boolean().default(true),
  /**
   * Endpointing: how long a run of silence AFTER real speech ends ONE captured
   * clip (a "phrase"). Kept SHORT and paired with `aggregateMs`: a phrase that
   * ends on a mid-thought pause is finalized quickly, then stitched back onto
   * the next phrase by the aggregation window — so short endpointing never cuts
   * the user off, it just lets the aggregator do the "wait for more" job. The
   * mic keeps listening indefinitely; only real speech followed by this much
   * silence finalizes a clip. Range 0.5–5s; default 0.9s.
   */
  // Range 0.25–5 s; default 0.35 s. The previous 0.9 s default was the single
  // largest unconditional delay in the voice loop — it fired on EVERY turn, after
  // the user had already stopped speaking. It is safe to be this aggressive
  // because `aggregateMs` re-stitches a phrase that was cut at a mid-thought
  // pause, so a short endpoint finalizes fast without ever cutting the user off.
  endpointMs: z.number().int().min(250).max(5000).default(350),
  /**
   * Aggregation window (ms) — how long to keep waiting for MORE speech before
   * answering. The owner's turn-taking model, and the pause the assistant leaves
   * before it responds.
   *
   * This sits ON TOP of `endpointMs` (which ends one clip). Each finalized clip
   * is transcribed and buffered, and this window (re)starts; while the user keeps
   * talking in bursts the deadline keeps sliding, so several sentences become ONE
   * turn. Only after this much continuous silence is the whole buffer dispatched
   * to the agent (listening → thinking). 0 → floored to 250 ms. Default 2 s.
   */
  aggregateMs: z.number().int().min(0).max(10_000).default(2_000),
  /** Hard cap for one renderer VAD utterance clip. Prevents runaway recordings. */
  maxSegmentMs: z.number().int().min(5_000).max(60_000).default(15_000),
  /** Per-utterance STT worker timeout. Larger Whisper models need more time. */
  sttTimeoutMs: z.number().int().min(15_000).max(180_000).default(60_000),
  /**
   * When the app switches to the island, auto-trigger a spoken greeting from the
   * agent and then enter continuous wake-word listening — no manual mic click.
   */
  islandWelcome: z.boolean().default(true)
})
export type VoiceSettings = z.infer<typeof VoiceSettings>

export const AppearanceSettings = z.object({
  accent: z.string().default('#EDEDF0'),
  reducedMotion: z.boolean().default(false)
})
export type AppearanceSettings = z.infer<typeof AppearanceSettings>

export const IslandSettings = z.object({
  mode: z.enum(['hidden', 'compact', 'persistent']).default('compact')
})
export type IslandSettings = z.infer<typeof IslandSettings>

export const TelegramSettings = z.object({
  enabled: z.boolean().default(false),
  botToken: z.string().default(''),
  /**
   * Owner allowlist: numeric Telegram chat ids permitted to drive the agent.
   * A Telegram bot is reachable by anyone who knows its @username, and the
   * `telegram` workspace can run shell/desktop/browser tools — so senders NOT
   * in this list are ignored. FAIL-CLOSED: an empty allowlist means the bot
   * answers no one until an owner id is added (unless `allowAll` is set).
   * The first sender's id is auto-captured here on first contact when the list
   * is empty (a lightweight pairing flow), then enforced from then on.
   */
  allowedChatIds: z.array(z.number()).default([]),
  /** Explicit, dangerous opt-out of the allowlist (serves every Telegram user). */
  allowAll: z.boolean().default(false)
})
export type TelegramSettings = z.infer<typeof TelegramSettings>

export const WhatsAppSettings = z.object({
  enabled: z.boolean().default(false),
  /** Master switch: when off, messages are logged but not auto-answered. */
  autoReply: z.boolean().default(true),
  /**
   * Contact allowlist: bare WhatsApp JIDs (e.g. "1555…@s.whatsapp.net") whose
   * messages may drive the agent. FAIL-CLOSED like Telegram: with an empty
   * list and `allowAll` off, no inbound contact is auto-answered. This stops an
   * arbitrary contact from steering the autonomous agent + its tools.
   */
  allowedJids: z.array(z.string()).default([]),
  /** Explicit, dangerous opt-out of the allowlist (auto-answers every contact). */
  allowAll: z.boolean().default(false),
  /**
   * Handle that SUMMONS the agent inside a GROUP chat. In a group the agent is
   * silent by default. ACTIVATE it with "@jarvis <request>" or "@jarvis_message
   * <request>"; PAUSE it with "@jarvis_hold" (or "@jarvis _hold"); RESUME with
   * "@jarvis_resume". Both the underscore-joined and spaced control forms work,
   * matched case-insensitively, with or without a leading '@', plus WhatsApp's
   * native @-mention of the linked number.
   */
  agentTag: z.string().default('jarvis'),
  /**
   * Who may summon the agent in a group. FALSE (default) = only the OWNER (you,
   * from your own phone) can @-tag it — safest, so a stranger in a group can't
   * drive your agent. TRUE = any participant who @-tags it can.
   */
  groupAllowAnyone: z.boolean().default(false),
  /**
   * How many recent group messages are handed to the agent as context when it
   * is summoned, so it understands the ongoing conversation instead of replying
   * cold. 0 disables context seeding.
   */
  groupContextDepth: z.number().int().min(0).max(100).default(25)
})
export type WhatsAppSettings = z.infer<typeof WhatsAppSettings>

/**
 * Free, unlimited web search via a self-hosted SearXNG instance
 * (github.com/vksco/free-web-search — SearXNG wrapped in Docker). No API keys,
 * no rate limits. `endpoint` is the local SearXNG JSON API; `engines` is an
 * optional default comma-list (empty = all 70+ engines). The endpoint host is
 * added to SafeFetch's allow-list so the SSRF firewall permits this one local
 * target while still blocking every other private address.
 */
export const SearchSettings = z.object({
  enabled: z.boolean().default(true),
  endpoint: z.string().default('http://localhost:8888'),
  engines: z.string().default(''),
  /** Cap on results returned per query (the agent may request fewer). */
  maxResults: z.number().int().min(1).max(50).default(10)
})
export type SearchSettings = z.infer<typeof SearchSettings>

/**
 * Operational limits — the runtime knobs that used to be hardcoded module
 * constants scattered across the brain (`bugfix.md` §1.14/§2.14). Every value
 * is validated + bounded; the defaults equal the historical constants (except
 * the deliberately-raised `commandTimeoutMs` and `treeMaxDepth`) so an untuned
 * install behaves exactly as before. Consumers read via `config.get().limits.*`.
 */
export const OperationalLimits = z.object({
  /** run_command hard timeout. Raised from the old 20s so real builds finish. */
  commandTimeoutMs: z.number().int().min(1_000).default(600_000),
  /** Captured stdout/stderr cap before truncation (was 128 KiB). */
  commandOutputBytes: z.number().int().min(16 * 1024).default(1024 * 1024),
  /** Largest file read_file will load into memory. */
  fileReadMaxBytes: z.number().int().min(64 * 1024).default(10 * 1024 * 1024),
  /** Directory tree walk depth cap (was 5). */
  treeMaxDepth: z.number().int().min(1).default(8),
  /** Directory tree total-node cap. */
  treeMaxNodes: z.number().int().min(100).default(4_000),
  /** Provider retry attempts on transient failures (was fixed 10). */
  providerMaxRetries: z.number().int().min(0).default(6),
  /** Cumulative retry-wait ceiling before fast-failing a stuck provider. */
  providerRetryBudgetMs: z.number().int().min(0).default(90_000),
  /** Orchestrator runaway-loop ceiling (was MAX_STEPS = 500). */
  maxSteps: z.number().int().min(1).default(500),
  /** Concurrent subagents. */
  subAgentMaxParallel: z.number().int().min(1).max(16).default(4),
  /** ReAct steps allowed per subagent. */
  subAgentMaxSteps: z.number().int().min(1).default(60),
  /** How long a blocked subagent waits for human guidance. */
  subAgentInterventionMs: z.number().int().min(1_000).default(600_000),
  /** Cumulative token budget for one parent task's subagent waves (input+output
   *  across every subagent it spawns). 0 = unbounded. Stops a fan-out of many
   *  subagents burning tokens without a ceiling. */
  subAgentTokenBudget: z.number().int().min(0).default(4_000_000),
  /** Max concurrent in-flight provider streams across the whole app (orchestrator
   *  + all parallel subagents). Prevents a thundering herd of 429s when many
   *  subagents stream at once. 0 = unbounded. */
  providerMaxConcurrent: z.number().int().min(0).max(64).default(6),
  /** Live memory window size (turns) before older turns roll into the digest. */
  memoryWindowSize: z.number().int().min(10).default(400),
  /** Absolute cap (tokens) on the per-turn VERBATIM conversation history re-sent
   *  to the model each ReAct step; older turns fold into the rolling digest
   *  (compressed, not lost). This is the dominant token drain on long tool-heavy
   *  tasks — on a 1M-window model the old `window * 0.5` reserved ~500k tokens of
   *  history PER STEP. 0 = fall back to the window-ratio (legacy, unbounded). */
  historyTokenBudget: z.number().int().min(0).default(64_000),
  /** Runaway ceiling (tokens) for ONE task turn, counting FRESH (non-cache-read)
   *  input + output — the real new-token spend, not the re-sent cached prefix.
   *  Stops a pathological loop; not a normal-work budget. 0 = UNLIMITED (no token
   *  ceiling; runaway protection then relies on the loop detector + maxSteps).
   *  A genuinely absent value falls back to the 2M default. */
  taskTokenBudget: z.number().int().min(0).default(2_000_000),
  /** Token budget for the rolling conversation digest pinned into the prompt
   *  every turn. Larger = more retained context, higher per-turn input cost. */
  memoryDigestTokenBudget: z.number().int().min(200).default(1_200),
  /** Token budget for the cross-session knowledge block pinned into the system
   *  prompt (people/projects/facts/topics). Larger = more recall, higher cost. */
  knowledgeContextTokenBudget: z.number().int().min(0).default(800),
  /** Token budget for the "past experience" block (prior successes/failures the
   *  Orchestrator replays into the next task). 0 disables the block. */
  experienceTokenBudget: z.number().int().min(0).default(500),
  /** Fully-OFFLINE semantic recall: blend a LOCAL embedding-similarity score
   *  into knowledge-graph retrieval so relevant facts are recalled even when the
   *  wording differs (lexical FTS misses them). OFF by default — it activates a
   *  local embedding model (no provider/network, no chat dependency); when off,
   *  or when the local model isn't installed, retrieval stays purely lexical and
   *  nothing changes. Never calls the chat provider for embeddings. */
  semanticRecall: z.boolean().default(false),
  /** Max decoded mic audio bytes accepted over IPC for one utterance. */
  voiceAudioMaxBytes: z.number().int().min(256 * 1024).max(64 * 1024 * 1024).default(9 * 1024 * 1024)
})
export type OperationalLimits = z.infer<typeof OperationalLimits>

/**
 * Desktop-control settings. Two engines coexist:
 *   • BACKGROUND (cua-driver) — the default. Drives apps without moving the
 *     user's real pointer or stealing focus, element-aware (AT-SPI), with a
 *     painted agent cursor + trajectory "live tracks".
 *   • FOREGROUND (xdotool) — the visible takeover, used when the user
 *     explicitly asks for foreground control.
 * The agent uses `defaultMode` unless the user asks for a specific mode. When
 * cua-driver isn't installed/running, background requests transparently fall
 * back to the foreground engine so desktop control never dead-ends.
 */
export const DesktopControlSettings = z.object({
  defaultMode: z.enum(['background', 'foreground']).default('background'),
  /** Master switch for the cua-driver background engine. Off ⇒ xdotool only. */
  cuaEnabled: z.boolean().default(true),
  /** Explicit cua-driver binary path. Empty ⇒ auto-detect (~/.local/bin, PATH). */
  cuaBinPath: z.string().default('')
})
export type DesktopControlSettings = z.infer<typeof DesktopControlSettings>

export const Settings = z.object({
  provider: ProviderSettings.default(() => ProviderSettings.parse({})),
  voice: VoiceSettings.default(() => VoiceSettings.parse({})),
  appearance: AppearanceSettings.default(() => AppearanceSettings.parse({})),
  island: IslandSettings.default(() => IslandSettings.parse({})),
  telegram: TelegramSettings.default(() => TelegramSettings.parse({})),
  whatsapp: WhatsAppSettings.default(() => WhatsAppSettings.parse({})),
  search: SearchSettings.default(() => SearchSettings.parse({})),
  desktopControl: DesktopControlSettings.default(() => DesktopControlSettings.parse({})),
  limits: OperationalLimits.default(() => OperationalLimits.parse({}))
})
export type Settings = z.infer<typeof Settings>

export function defaultSettings(): Settings {
  return Settings.parse({})
}

/** Keys whose values must never leave the main process unredacted. */
export const SECRET_PATHS: readonly string[] = ['provider.apiKey', 'telegram.botToken']

/**
 * Redaction marker used in the settings save→consume diagnostic trace (defect
 * 1.24 / §2.24). A secret leaf (see {@link SECRET_PATHS}) records ONLY that its
 * key changed — its value is replaced with this marker so a raw secret never
 * reaches a log line or the in-memory {@link SettingsChange}.
 */
export const REDACTED = '***'

/**
 * One changed leaf in a {@link SettingsChange}. `path` is the dotted key-path
 * (e.g. `provider.model`). For a secret leaf, `secret` is true and both `from`
 * and `to` are {@link REDACTED} — the real secret value is never stored.
 */
export interface SettingsChangeEntry {
  path: string
  secret: boolean
  from: unknown
  to: unknown
}

/**
 * The redacted diff of the most recent `ConfigService.save`, exposed via
 * `IConfigService.lastChange()` for the dev-only settings diagnostics surface
 * (§2.24). `changed` lists the dotted key-paths whose value changed (empty for
 * a no-op save); `entries` carries the parallel per-path redacted diff. This is
 * purely observational — it never affects what is saved or which consumer fires.
 */
export interface SettingsChange {
  at: number
  changed: string[]
  entries: SettingsChangeEntry[]
}

/** Recursive partial used for settings patches crossing the IPC boundary. */
export type DeepPartialSettings = {
  [K in keyof Settings]?: Settings[K] extends object
    ? { [P in keyof Settings[K]]?: Settings[K][P] }
    : Settings[K]
}
