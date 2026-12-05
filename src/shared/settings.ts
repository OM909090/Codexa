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
 * OpenCode (Console/inference) default endpoint. The official model catalog
 * (`GET /models`, keyless — 82 models on 2026-11-09, 11 of them `*-free`)
 * carries full capability metadata (`limit.context`, `modalities.input`,
 * `capabilities.reasoning`, `cost`) which Codexa's parser reads directly
 * (see modelRegistry.ts); models.dev lists a wider 51 free models including
 * the stealth-tier ids. Per-family chat paths (`/chat/completions`,
 * `/messages`, `/responses`, `/systemone`) live under this base. Chat requires
 * a Console Bearer key (free models bill $0); keyless chat is rejected with
 * `FreeTierError` (free tier only from within OpenCode). Model ids are bare
 * (`muse-spark-1.3-contributor-free`); the `opencode/` prefix exists only in
 * OpenCode's own config (`opencode/<id>`).
 */
export const OPENCODE_BASE_URL = 'https://opencode.ai/inference/v1'

/**
 * Provider kind. 'nvidia' pins the base URL to NVIDIA NIM and permits curated
 * per-model context/capabilities (NIM advertises none over /models).
 * 'opencode' targets OpenCode's inference endpoint directly: the keyless
 * `/models` catalog advertises limit/modalities/reasoning/cost, which Codexa
 * reads directly; the shared FRONTIER registry only fills what the endpoint
 * doesn't report (and answers for the `oc/` gateway tier, which sets its own
 * caps) — never hardcoded per-model windows. 'custom'
 * is any other OpenAI/Anthropic-compatible endpoint whose real model data is
 * FETCHED, never hardcoded, falling back to 200K when unknown.
 */
export const ProviderType = z.enum(['nvidia', 'opencode', 'custom'])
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
   * Optional cheaper/faster model for delegated helper agents. Empty = use the
   * main `model`. Tiering lets the orchestrator keep a strong model for
   * planning/synthesis while focused, tool-driven helpers run on something
   * faster/cheaper.
   */
  subAgentModel: z.string().default(''),
  /**
   * Re-enable the task-shape model TIER HEURISTIC for subagents (a cheaper model
   * for read/summarize work, a stronger one for build work).
   *
   * OFF by default: a subagent now INHERITS the master agent's model, because it
   * is the same assistant doing a delegated piece of the same task. Auto-tiering
   * meant a subagent silently ran on a different brain — different capabilities,
   * different vision support, different context window — from the master that
   * launched it, which is impossible to reason about from the UI. Turn this on
   * only to trade that uniformity for cost.
   */
  subAgentModelAuto: z.boolean().default(false),
  /**
   * Reasoning effort for subagents. EMPTY (the default) means INHERIT the master
   * agent's `reasoningEffort`, so a subagent thinks as hard as the agent that
   * launched it. Set a value to deliberately override (e.g. 'low' for mechanical
   * work). Applied only when a subagent model turn runs.
   */
  subAgentReasoningEffort: ReasoningEffort.or(z.literal('')).default(''),
  /**
   * Send provider prompt-caching hints (Anthropic `cache_control` on the stable
   * system + tools prefix; OpenAI caches automatically). Cuts input-token cost
   * dramatically on long multi-step runs since the large system prompt + tool
   * schemas are otherwise re-billed every step.
   */
  promptCache: z.boolean().default(true),
  /**
   * Lifetime of the Anthropic prompt-cache entries (`cache_control.ttl`).
   *
   * `'1h'` (DEFAULT) — cache survives an hour. Writes cost ~2x base input but
   * reads stay ~0.1x, so it pays for itself after ~3 reuses. This is the right
   * default for agent work: the compaction hysteresis keeps a LARGE cache-warm
   * prefix, and with the provider default of 5 minutes any think-pause, tool run,
   * or user break longer than that forced a full re-write of that whole prefix at
   * ~1.25x — by far the dominant token cost on long sessions.
   *
   * `'5m'` — the provider default. Emits byte-identical requests to omitting the
   * field, so use it if an endpoint rejects or ignores an explicit `ttl`.
   *
   * Ignored when {@link promptCache} is off or on OpenAI-format endpoints (which
   * cache automatically and expose no TTL control).
   */
  promptCacheTtl: z.enum(['5m', '1h']).default('1h'),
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
 * otherwise the user-configured `baseURL` (the opencode preset stores
 * {@link OPENCODE_BASE_URL}). One source of truth so every consumer
 * (chat stream, /models discovery, embeddings) targets the right host.
 */
export function effectiveBaseURL(p: Pick<ProviderSettings, 'type' | 'baseURL'>): string {
  return p.type === 'nvidia' ? NVIDIA_BASE_URL : p.baseURL
}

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
   * There is no fallback between LOCAL engines: whatever is selected here is
   * what speaks, and if it cannot, the app says so instead of quietly using
   * another voice. See VoiceRuntime.synthWith. The one exception is the remote
   * engine, which has an opt-in substitute in {@link ttsFallbackEngine} below.
   */
  engine: z.string().default('kokoro'),
  /**
   * Which engine speaks when the REMOTE engine is down — the TTS counterpart of
   * {@link sttSource}'s automatic local fallback.
   *
   * STT has always had this: a cloud `/transcribe` that is unreachable or returns
   * an empty transcript falls back to the local Whisper worker for that clip, so
   * a dead tunnel costs latency and never the turn. TTS had no equivalent —
   * VoiceRuntime deliberately refused to substitute ANY engine, because a silent
   * swap speaks in a voice the user did not pick (and only Kokoro speaks Hindi,
   * so the swap read Devanagari as gibberish).
   *
   * An EXPLICIT choice removes the objection: the user picks the substitute from
   * the same discovered catalog they pick the primary from, so the fallback is a
   * decision rather than an accident. `'none'` (the default) keeps the previous
   * behaviour exactly — surface a notice and stay silent — until one is chosen.
   *
   * Scope mirrors STT precisely: it applies only when `engine` is the remote
   * engine, and only for the LINE that failed. The remote is retried on every
   * subsequent line, so a server that comes back is picked up again immediately
   * with no latch to clear.
   */
  ttsFallbackEngine: z.string().default('none'),
  /**
   * Selected voice per engine (engineId → voiceId). Keeping a choice per engine
   * means switching engines remembers each one's voice — and it is what gives the
   * fallback above its own voice, rather than speaking the primary's voice id at
   * an engine that has never heard of it. Populated from the discovered voice
   * catalog — nothing hardcoded.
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
  /**
   * WHERE speech-to-text runs — chosen INDEPENDENTLY of the TTS engine, so the
   * user can mix (e.g. local mic transcription + cloud TTS, or cloud STT + local
   * Kokoro TTS):
   *  - `local`  the built-in faster-whisper worker (default; offline, private,
   *             no server needed). `sttModel` above selects its checkpoint.
   *  - `cloud`  the Kaggle GPU server's `/transcribe` endpoint — high quality,
   *             low latency on a weak machine. Uses the SAME `cloud` block below
   *             as cloud TTS (one server does both). If the server is unreachable
   *             for a clip, that clip falls back to local so voice never dies.
   */
  sttSource: z.enum(['local', 'cloud']).default('local'),
  /** Piper prosody variation (noise_scale): 0 = flat/robotic, 1 = expressive.
   *  Piper-specific; ignored by other engines. */
  piperNoise: z.number().min(0).max(1).default(0.667),
  /**
   * Remote TTS engine config — the `chatterbox-cloud` engine.
   *
   * Chatterbox is a ~0.5B expressive multilingual model too heavy for the live
   * island on CPU (~2 s first word), so it runs on a free Kaggle T4 GPU behind a
   * cloudflared tunnel and Codexa talks to it over HTTP. It is SELECTABLE (set
   * `engine: 'chatterbox-cloud'`) for expressive / non-realtime / Hindi work;
   * Kokoro stays the local default for the instant island path. Nothing in this
   * block affects the local engines (kokoro/piper/kitten).
   *
   * `endpoint`/`token` point at the running server (the trycloudflare URL + its
   * bearer token; both rotate per Kaggle session). `endpoint` is a plain editable
   * field — the user has to see and paste the tunnel URL, and it is not a
   * credential. `token` IS a credential and is registered in `SECRET_PATHS`:
   * encrypted at rest, redacted in the renderer DTO and never written to a log.
   * It used to be treated as "plain editable, not a redacted secret" like the
   * endpoint, which leaked a live bearer token to every renderer and to the log
   * file. `model`/`voice` and the `exaggeration`/
   * `cfgWeight`/`language` knobs are the server's own synthesis controls,
   * surfaced 1:1 in Settings and sent on every /synth request. The Settings UI
   * populates the model/voice choices by probing the live server, never hardcoded.
   */
  cloud: z
    .object({
      /** Base URL of the Chatterbox server (cloudflared tunnel); trailing slash trimmed. */
      endpoint: z.string().default(''),
      /** Bearer token the server requires (sent as `Authorization: Bearer <token>`). */
      token: z.string().default(''),
      /** Server model id to synthesize with (e.g. 'multilingual-v3' or a Hindi pack). */
      model: z.string().default('multilingual-v3'),
      /** Selected server voice id ('default' = the model's built-in speaker). */
      voice: z.string().default('default'),
      /** Expressiveness 0–1 (Chatterbox `exaggeration`); higher = more emotive. */
      exaggeration: z.number().min(0).max(1).default(0.5),
      /** CFG / pace weight 0–1 (Chatterbox `cfg_weight`); lower = faster, looser. */
      cfgWeight: z.number().min(0).max(1).default(0.5),
      /** Default synthesis language id; Devanagari text is auto-routed to 'hi'. */
      language: z.string().default('en')
    })
    .default(() => ({
      endpoint: '',
      token: '',
      model: 'multilingual-v3',
      voice: 'default',
      exaggeration: 0.5,
      cfgWeight: 0.5,
      language: 'en'
    })),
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
   * Endpointing: how long a run of silence AFTER real speech ends one captured
   * utterance, which is then transcribed and answered at once — there is no
   * further "wait for more" window. If the owner turns out to still be talking,
   * the reply is held (never spoken over them) and their next words take it over,
   * so a short endpoint makes replies fast without cutting anyone off. The mic
   * keeps listening indefinitely. Range 0.25–5 s; default 0.35 s.
   */
  endpointMs: z.number().int().min(250).max(5000).default(350),
  /** Hard cap for one renderer VAD utterance clip. Prevents runaway recordings. */
  maxSegmentMs: z.number().int().min(5_000).max(60_000).default(15_000),
  /**
   * Mic sensitivity multiplier for the island's energy VAD (0.5–2, default 1).
   * Higher = more sensitive: the speech-on/off RMS thresholds are divided by
   * this, so a quiet mic trips sooner. 1 is the historical behaviour; the
   * island exposes it as a slider because a too-quiet mic otherwise just
   * looks like "Listening…" forever. Changing it takes effect on the next
   * capture start (the island passes it live to the VAD hook).
   */
  micSensitivity: z.number().min(0.5).max(2).default(1),
  /** Per-utterance STT worker timeout. Larger Whisper models need more time. */
  sttTimeoutMs: z.number().int().min(15_000).max(180_000).default(60_000),
  /**
   * After DICTATION into the composer stops, run the raw transcript through the
   * model once to fix punctuation, filler words and obvious mis-hearings.
   *
   * Applies only to composer dictation, never to spoken conversation (the island),
   * where the agent sees the transcript directly and an extra hop would add
   * latency to every turn. Costs one small completion per dictation session; turn
   * it off to keep dictation fully offline. The deterministic noise filter runs
   * either way, so junk is kept out of the input box regardless.
   */
  refineDictation: z.boolean().default(true),
  /**
   * When the app switches to the island, auto-trigger a spoken greeting from the
   * agent and then enter continuous wake-word listening — no manual mic click.
   */
  islandWelcome: z.boolean().default(true)
})
export type VoiceSettings = z.infer<typeof VoiceSettings>

export const AppearanceSettings = z.object({
  accent: z.string().default('#EDEDF0'),
  /** Dark is the default (and the historical behaviour); 'system' follows the OS. */
  theme: z.enum(['dark', 'light', 'system']).default('dark'),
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
   * How many recent group messages SEED the agent's first turn in a group (each
   * later turn gets everything since its previous reply instead). The complete
   * history is always in the group's transcript file. 0 disables the seed.
   */
  groupContextDepth: z.number().int().min(0).max(500).default(500),
  /** Same as {@link groupContextDepth}, for direct chats. DM turns additionally
   *  seed the whole conversation start-to-end (full-history mode), so this is
   *  only the fallback when that read is unavailable. */
  dmContextDepth: z.number().int().min(0).max(500).default(500),
  /**
   * Write the FULL synced history of every chat to
   * `~/.codexa/workspaces/whatsapp/<chat>/chat-history.md` — the folder the
   * agent's file tools use for that chat — so nothing older than the prompt's
   * window is out of reach.
   */
  syncTranscripts: z.boolean().default(true),
  /**
   * Ask the linked phone for OLDER history of recently active chats (one small
   * on-demand request per chat per app run), so the store — and the transcripts —
   * keep deepening past the window WhatsApp syncs at link time.
   */
  deepHistorySync: z.boolean().default(true),
  /**
   * Optional line appended to every reply the AGENT sends, e.g. "— Om's
   * assistant 🤖", so contacts (and the owner) can tell the assistant's messages
   * from the owner's own. Empty = no signature.
   */
  replySignature: z.string().max(80).default(''),
  /**
   * While the agent works on a reply: 'placeholder' posts "💭 Thinking…" and
   * edits it into the answer; 'none' posts nothing until the answer is ready.
   */
  thinkingIndicator: z.enum(['placeholder', 'none']).default('placeholder'),
  /**
   * When a group's worker may answer. 'mention-only' (default): ONLY when the
   * agent is tagged, natively @-mentioned, or a participant replies to one of
   * its own messages — never to the group's unrelated conversation. 'active':
   * the previous behaviour — once summoned it sees every message and decides
   * (NO_REPLY allowed) whether to speak.
   */
  groupResponsePolicy: z.enum(['mention-only', 'active']).default('mention-only'),
  /**
   * Owner approval for requests OTHER workspaces relay to WhatsApp through the
   * master: 'sensitive' (default) holds financial / legal / credential /
   * irreversible requests, 'always' holds every relayed send, 'never' holds none.
   */
  masterApproval: z.enum(['sensitive', 'always', 'never']).default('sensitive'),
  /**
   * Hold a worker's drafted reply for the owner when it would COMMIT him
   * (payment, purchase, booking, signature, money amount, banking data). The
   * draft waits in the master's approval queue instead of being sent.
   */
  holdSensitiveReplies: z.boolean().default(true)
})
export type WhatsAppSettings = z.infer<typeof WhatsAppSettings>

/**
 * Free, unlimited web search via a self-hosted SearXNG instance
 * (github.com/vksco/free-web-search — SearXNG wrapped in Docker). No API keys,
 * no rate limits. `endpoint` is the local SearXNG JSON API; `engines` is the
 * comma-list of engines to query. It defaults to a CURATED set because several
 * default SearXNG engines (startpage, brave, qwant, mojeek) chronically
 * CAPTCHA/rate-limit a self-hosted instance — when enough of them fail at once,
 * an all-engines query collapses to ZERO results intermittently (the "search
 * returns nothing" symptom). Pinning bing/duckduckgo/google/wikipedia/github/
 * stackoverflow keeps results consistent (bing is the reliable anchor). Set to
 * "" to query every engine (NOT recommended for a self-hosted instance). The
 * endpoint host is added to SafeFetch's allow-list so the SSRF firewall permits
 * this one local target while still blocking every other private address.
 */
/**
 * Is `value` a SearXNG endpoint we are willing to trust by NAME?
 *
 * This predicate is a security boundary, not a formatting check.
 * `WebSearchTools` passes the endpoint's host into `safeFetch`'s `allowHosts`,
 * which is the documented BYPASS of the SSRF firewall — the host is exempted from
 * DNS resolution and the private-address check, because a self-hosted SearXNG is
 * meant to be on localhost.
 *
 * With a free-form `z.string()`, saving `endpoint: 'http://169.254.169.254'` (or
 * any internal hostname) made that host trusted by name, and every subsequent
 * `web_search` call would fetch it happily. The agent could then read the cloud
 * metadata service through a tool it is allowed to call without approval.
 *
 * The endpoint must therefore be an explicit loopback address. A user running
 * SearXNG on another machine has to put it behind a loopback proxy — which is the
 * correct posture anyway, since the firewall exemption is what is being granted.
 */
export function isAllowedSearchEndpoint(value: string): boolean {
  if (!value) return true // empty → the tool treats search as unconfigured
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true
  // The whole 127/8 loopback range.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/**
 * Is `value` a Crawl4AI endpoint we are willing to trust by NAME?
 *
 * Same security posture as {@link isAllowedSearchEndpoint}: the endpoint's host
 * is passed to SafeFetch's `allowHosts` (the documented SSRF-firewall bypass),
 * so it must be an explicit loopback address. Empty means "no extractor
 * configured" — web_extract falls back to direct fetch.
 */
export function isAllowedExtractEndpoint(value: string): boolean {
  return isAllowedSearchEndpoint(value)
}

export const SearchSettings = z.object({
  enabled: z.boolean().default(true),
  /**
   * SearXNG base URL. LOOPBACK ONLY — see {@link isAllowedSearchEndpoint} for
   * why this is validated rather than free-form: its host is granted an
   * exemption from the SSRF firewall.
   */
  endpoint: z
    .string()
    .default('http://localhost:8888')
    .refine(isAllowedSearchEndpoint, {
      message:
        'The search endpoint must be a loopback URL (http://localhost:8888, http://127.0.0.1:8888). ' +
        'Its host is exempted from the SSRF firewall, so a non-local address would let web_search reach ' +
        'internal services. Put a remote SearXNG behind a local proxy instead.'
    }),
  /**
   * Comma-separated SearXNG engine names to pin EVERY query to. Empty (the
   * default) means the web-search tool queries its verified-working general
   * set (`bing,yandex,yep` — live-probed; SearXNG's own default routing is
   * skipped because its mix CAPTCHAs/rate-limits a self-hosted instance and
   * returns empty for most queries).
   *
   * WHY THE DEFAULT IS EMPTY: it used to be
   * {@link RETIRED_SEARCH_ENGINE_DEFAULT} — a fixed six-engine list that mixed
   * general-web engines with the `github`/`stackoverflow` IT verticals. Because
   * `engines=` OVERRIDES SearXNG's category routing, every query was served by
   * that mix: a current-affairs search spent slots on code verticals, which
   * return unrelated hits with empty `content` snippets. Leaving it empty lets
   * the tool use the working set. Setting it is still supported for anyone who
   * wants a deliberate, narrow engine set (an empty pinned result falls back
   * to the working set once).
   */
  engines: z.string().default(''),
  /** Cap on results returned per query (the agent may request fewer). */
  maxResults: z.number().int().min(1).max(50).default(10),
  /**
   * Crawl4AI extraction-engine base URL. LOOPBACK ONLY — same SSRF posture as
   * `endpoint` above: its host is granted an exemption from the SafeFetch
   * firewall so the web_extract tool can POST crawl jobs to it. An empty value
   * disables the engine and web_extract falls back to direct fetch.
   */
  extractEndpoint: z
    .string()
    .default('http://localhost:11235')
    .refine(isAllowedExtractEndpoint, {
      message:
        'The extract endpoint must be a loopback URL (http://localhost:11235, http://127.0.0.1:11235). ' +
        'Its host is exempted from the SSRF firewall, so a non-local address would let web_extract reach ' +
        'internal services. Put a remote Crawl4AI behind a local proxy instead.'
    }),
  /**
   * Bearer token for the Crawl4AI server (required since Crawl4AI 0.9, which is
   * secure-by-default — every endpoint except /health needs it). SECRET —
   * encrypted at rest, redacted in the renderer DTO. Auto-generated on first
   * boot when the managed container is launched; paste your own container's
   * token here if you run Crawl4AI yourself.
   */
  extractToken: z.string().default('')
})

/**
 * The retired `search.engines` default, kept ONLY so the boot-time settings
 * migration can recognize it and clear it.
 *
 * A zod default applies to an ABSENT field, and this value was materialized into
 * every existing `settings.json` the first time it was written — so changing the
 * default alone would have fixed new installs and left every current one pinned
 * to the bad engine mix. See `ConfigService.load`.
 */
export const RETIRED_SEARCH_ENGINE_DEFAULT = 'bing,duckduckgo,google,wikipedia,github,stackoverflow'
export type SearchSettings = z.infer<typeof SearchSettings>

/**
 * Operational limits — the runtime knobs that used to be hardcoded module
 * constants scattered across the brain (`bugfix.md` §1.14/§2.14). Every value
 * is validated + bounded; the defaults equal the historical constants (except
 * the deliberately-raised `commandTimeoutMs` and `treeMaxDepth`) so an untuned
 * install behaves exactly as before. Consumers read via `config.get().limits.*`.
 */
/**
 * An integer limit that is CLAMPED into `[min, max]` rather than rejected.
 *
 * Rejection is the wrong failure for a limit. `ConfigService.recover()` salvages
 * an invalid settings file one top-level SECTION at a time, so a single
 * out-of-range limit reset EVERY limit the owner had tuned back to its default.
 * Clamping keeps the rest and moves the bad value to the nearest sane one.
 * Fractions are rounded. A value that is not a number at all still fails, as
 * before.
 *
 * The ceilings also guard timers: `setTimeout` treats any delay above 2^31-1 ms
 * (~24.8 days) as 1 ms, so an "effectively infinite" timeout became an instant
 * one.
 */
function clampedInt(min: number, max: number, fallback: number) {
  return z
    .number()
    .transform((v) => Math.min(max, Math.max(min, Math.round(v))))
    .default(fallback)
}

/** Longest a single timer-backed limit may be (24h; well under setTimeout's 2^31-1 ms). */
export const MAX_TIMER_LIMIT_MS = 24 * 60 * 60 * 1000

export const OperationalLimits = z.object({
  /**
   * run_command hard timeout. Raised from the old 20s so real builds finish.
   * Clamped to [10s, 24h]: below ~10s even `git status` on a cold cache or a
   * small test run is killed. A stored 1000 (one second) had made nearly every
   * command fail with "timed out", with no UI left to change it.
   */
  commandTimeoutMs: clampedInt(10_000, MAX_TIMER_LIMIT_MS, 600_000),
  /** Captured stdout/stderr cap before truncation (was 128 KiB). */
  commandOutputBytes: z.number().int().min(16 * 1024).default(1024 * 1024),
  /** Largest file read_file will load into memory. */
  fileReadMaxBytes: z.number().int().min(64 * 1024).default(10 * 1024 * 1024),
  /** Directory tree walk depth cap (was 5). */
  treeMaxDepth: z.number().int().min(1).default(8),
  /** Directory tree total-node cap. */
  treeMaxNodes: z.number().int().min(100).default(4_000),
  /** Provider retry attempts on transient failures (was fixed 10). Clamped to [0, 20]. */
  providerMaxRetries: clampedInt(0, 20, 6),
  /**
   * Wall-clock retry ceiling for one provider request before it fails fast.
   * Clamped to [0, 10 min]; beyond that a dead endpoint just holds the turn.
   */
  providerRetryBudgetMs: clampedInt(0, 10 * 60_000, 90_000),
  /**
   * Orchestrator runaway-loop ceiling (was MAX_STEPS = 500). Clamped to
   * [1, 10 000]. That is still hours of continuous autonomous work, but it keeps
   * a backstop when the token budget is set to unlimited (0). A stored
   * 999 999 999 had removed the only bound on a loop the detector cannot see
   * (e.g. two calls alternating).
   */
  maxSteps: clampedInt(1, 10_000, 500),
  /** Concurrent subagents. */
  subAgentMaxParallel: z.number().int().min(1).max(16).default(4),
  /** ReAct steps allowed per subagent. Clamped to [1, 2 000] for the same reason as maxSteps. */
  subAgentMaxSteps: clampedInt(1, 2_000, 60),
  /** Cumulative token budget for one parent task's subagent waves (input+output
   *  across every subagent it spawns). 0 = unbounded. Stops a fan-out of many
   *  subagents burning tokens without a ceiling. */
  subAgentTokenBudget: z.number().int().min(0).default(4_000_000),
  /** Max concurrent in-flight provider streams across the whole app (orchestrator
   *  + all parallel subagents). Prevents a thundering herd of 429s when many
   *  subagents stream at once. 0 = unbounded. */
  providerMaxConcurrent: z.number().int().min(0).max(64).default(6),
  /** Live memory window size (TURNS) before older turns roll into the digest.
   *  This is a safety valve, not the primary gate: the real governor is the
   *  token-based compaction hysteresis (fill to 85% of the usable context, then
   *  compact to the ~10% carryover). It is deliberately generous so the TOKEN
   *  trigger fires first — at the old 400 a light-turn session (~500 tokens/turn)
   *  capped the live window near 200k, so on a 1M-window model the token trigger
   *  could never fire and turns rolled into the digest far earlier than needed. */
  memoryWindowSize: z.number().int().min(10).default(2_000),
  /** Size (tokens) of the VERBATIM tail a compaction cycle keeps. Every turn
   *  re-sends the whole conversation until the calibrated context reaches 85% of
   *  the usable capacity; the cycle then folds older turns into the session
   *  summary and keeps this much recent history verbatim. 0 (DEFAULT) = AUTO: 10%
   *  of the usable capacity. A POSITIVE value overrides that carryover size. */
  historyTokenBudget: z.number().int().min(0).default(0),
  /** Runaway ceiling (tokens) for ONE task turn, counting FRESH (non-cache-read)
   *  input + output — the real new-token spend, not the re-sent cached prefix.
   *  Stops a pathological loop; not a normal-work budget. 0 = UNLIMITED (no token
   *  ceiling; runaway protection then relies on the loop detector + maxSteps).
   *  Sized for a LARGE window: cache WRITES count as fresh input (only cache
   *  reads are excluded), so on a 1M-window model working near the compaction
   *  trigger a single cache re-creation charges ~900k. At the old 2M ceiling two
   *  such re-creations (e.g. after the cache TTL lapses mid-task) aborted a
   *  perfectly healthy long task. 20M still catches a true runaway loop. */
  taskTokenBudget: z.number().int().min(0).default(20_000_000),
  /**
   * Runaway ceiling (tokens) for ONE SESSION, counting FRESH (non-cache-read)
   * input + output across EVERY run in the session — typed turns, live turns,
   * subagent runs charged to their parent session, and resumed runs — with the
   * SAME accounting as {@link taskTokenBudget} (cache reads excluded: only
   * cache WRITES count as fresh input). 0 = UNLIMITED (no session ceiling; the
   * per-run budget + maxSteps remain the only bounds).
   *
   * Default 20M = 10× the per-run fallback ceiling (2M): a long session of
   * many normal turns fits comfortably (a normal turn spends far less than the
   * per-run ceiling, which is a runaway guard, not a work budget), while a
   * session that keeps burning — runaway loops, endless subagent waves —
   * still stops. Warns once at 80%; at 100% new runs in the session are
   * refused and a running one stops at the next loop-top / pre-tool check,
   * classified `context_exhausted` like the per-run exhaustion. The spent
   * total is persisted per session (ContextLedger), so a new run, a resume,
   * or a restart never resets it — only a NEW session (different session id)
   * starts at zero. Raising the limit un-blocks a spent session (exhaustion
   * is derived from the persisted total, never latched).
   */
  sessionTokenBudget: z.number().int().min(0).default(20_000_000),
  /** Token budget for the rolling conversation digest pinned into the prompt
   *  every turn — the compressed record of everything older than the live window,
   *  and the part of the post-compaction CARRYOVER that carries continuity.
   *  0 (DEFAULT) = AUTO: 1.5% of the active model's context window, clamped to
   *  [2k, 32k] (see `digestBudgetFor`). It is also the digest's RESERVED share of
   *  the prompt, so the summary is never dropped for lack of room. A positive
   *  value is a manual override. Larger = better recall of earlier work, higher
   *  per-turn cost. */
  memoryDigestTokenBudget: z.number().int().min(0).default(0),
  /** Use the LLM to WRITE the post-compaction carryover summary instead of the
   *  deterministic (regex/section) digest. When the calibrated context crosses
   *  85% of the usable capacity and is compacted to the ~10% carryover, the model
   *  itself summarizes what was dropped — capturing intent, decisions, and what's
   *  left far better than the heuristic. The deterministic digest is ALWAYS
   *  produced first as the always-available fallback. A typed turn waits for the
   *  summary (bounded, 90 s) so the turn that compacted already carries it; a
   *  voice turn writes it in the background. ON by default. */
  llmCompaction: z.boolean().default(true),
  /** Token budget for the cross-session knowledge block pinned into the system
   *  prompt (people/projects/facts/topics). Larger = more recall, higher cost. */
  knowledgeContextTokenBudget: z.number().int().min(0).default(800),
  /** Token budget for the "past experience" block (prior successes/failures the
   *  Orchestrator replays into the next task). 0 disables the block. */
  experienceTokenBudget: z.number().int().min(0).default(500),
  /** Fully-OFFLINE semantic recall: blend a LOCAL embedding-similarity score
   *  into knowledge-graph retrieval so relevant facts are recalled even when the
   *  wording differs (lexical FTS misses them). Also powers the hybrid
   *  `search_knowledge` RAG over the whole graph.
   *
   *  ON by default. It activates a LOCAL embedding model — no provider, no
   *  network, no chat dependency, no cost — and is self-disabling: when the model
   *  is not installed (`npm run setup:embeddings`) every retrieval path degrades
   *  to exactly the prior lexical behaviour and reports `embeddings.unavailable`
   *  once, so enabling it by default cannot break a machine that lacks the model.
   *  It defaulted to OFF while the local model was optional, which meant the
   *  embedding layer shipped inert and semantic recall silently never happened.
   *  Never calls the chat provider for embeddings. */
  semanticRecall: z.boolean().default(true),
  /** Max decoded mic audio bytes accepted over IPC for one utterance. */
  voiceAudioMaxBytes: z.number().int().min(256 * 1024).max(64 * 1024 * 1024).default(9 * 1024 * 1024)
})
export type OperationalLimits = z.infer<typeof OperationalLimits>

/**
 * Two-way voice CALL policy — the owner-configurable half of
 * `CallOrchestrator`'s `CallPolicy` (see `src/main/calls/CallOrchestrator.ts`).
 *
 * The orchestrator's defaults stay the code-level fallback (tests, no-settings
 * boots); when settings exist, `createBackend` applies THIS section onto the
 * orchestrator at boot and re-applies it on every `settings:changed`. The shape
 * mirrors `DEFAULT_CALL_POLICY` field for field so the mapping is 1:1 and a new
 * policy knob cannot be added on one side and forgotten on the other.
 */
export const CallPolicySettings = z.object({
  /** Master switch for agent-initiated calls. Off ⇒ every request is denied. */
  agentCallsEnabled: z.boolean().default(true),
  /**
   * Which workspaces may initiate calls. Empty = all workspaces. A non-empty
   * list is an allow-list of workspace ids; anything else is denied.
   */
  allowedWorkspaces: z.array(z.string()).default([]),
  /**
   * Local-time quiet-hours window `[start, end)` in whole hours, or null for
   * no quiet hours. Wraps past midnight (`22 → 7` means 22:00–06:59).
   */
  quietHours: z.object({ start: z.number().int().min(0).max(23), end: z.number().int().min(0).max(23) }).nullable().default(null),
  /** Whether URGENT may break quiet hours. Off by default. */
  allowUrgentBypassQuietHours: z.boolean().default(false),
  /** How many calls may hold media at once; extras queue. */
  maxConcurrentCalls: z.number().int().min(1).max(8).default(1),
  /** Longest a call may stay live before it is ended. */
  maxCallDurationMs: z.number().int().min(60_000).max(4 * 60 * 60_000).default(15 * 60_000),
  /** Minimum gap between two agent-initiated calls in one workspace. */
  cooldownMs: z.number().int().min(0).max(60 * 60_000).default(60_000),
  /** Sliding-window cap per workspace, applied independently of priority. */
  rateLimitMax: z.number().int().min(1).max(1_000).default(5),
  rateLimitWindowMs: z.number().int().min(60_000).max(24 * 60 * 60_000).default(60 * 60_000),
  /** How long the phone may ring before it counts as missed. */
  ringTimeoutMs: z.number().int().min(5_000).max(5 * 60_000).default(45_000),
  /** Whether call transcripts are retained at all. */
  retainTranscripts: z.boolean().default(true)
})
export type CallPolicySettings = z.infer<typeof CallPolicySettings>

/**
 * Update-detection settings. On launch (and, if configured, periodically)
 * Codexa polls {@link feedUrl} for the latest published version and, when a
 * newer one exists, surfaces an "update available" banner. It only DETECTS and
 * notifies — it never downloads or installs.
 *
 * `feedUrl` is EMPTY by default, so update detection is a complete NO-OP until
 * the owner points it at their web endpoint: the app ships inert and never calls
 * an unconfigured host. The service appends platform/arch/channel/current-version
 * query params so one endpoint can serve the right build per OS.
 */
export const UpdateSettings = z.object({
  /** The update-manifest URL to poll (JSON; see UpdateService). Empty = disabled. */
  feedUrl: z.string().default(''),
  /** Check once shortly after each launch (the "every load" detection point). */
  checkOnLaunch: z.boolean().default(true),
  /** Release channel requested from the feed. */
  channel: z.enum(['stable', 'beta']).default('stable'),
  /** Re-check interval while running, in hours (0 = launch-only). */
  intervalHours: z.number().int().min(0).max(168).default(6)
})
export type UpdateSettings = z.infer<typeof UpdateSettings>

/**
 * Which engine backs the agent-driven browser.
 *
 *  • `embedded`  — the in-window Electron WebContentsView (default). Fully
 *    self-contained, no external dependency. This is the safe fallback the app
 *    has always shipped.
 *  • `browseros` — attach to an EXTERNAL BrowserOS Chromium over the DevTools
 *    Protocol and drive it with playwright-core. Codexa issues every action; the
 *    BrowserOS built-in agent is never used. Requires BrowserOS to be running
 *    with remote debugging on `cdpUrl`. Browsing happens in the BrowserOS window
 *    (not embedded in-app). Reverting is just flipping this back to `embedded`.
 */
export const BrowserSettings = z.object({
  /**
   * Which browser(s) the agent can drive, and which one mirrors live in the
   * render area:
   *  - 'embedded'  → only Codexa's own in-process browser (default; unchanged).
   *  - 'browseros' → only BrowserOS, driven via its built-in MCP server.
   *  - 'both'      → both are available and the agent picks per task.
   * Reverting is just flipping this back to 'embedded'.
   */
  engine: z.enum(['embedded', 'browseros', 'both']).default('both'),
  /**
   * BrowserOS's built-in MCP server endpoint — the DRIVE path (the agent calls
   * BrowserOS's own tools: tabs/navigate/snapshot/act/read/screenshot/… plus
   * `execute_action` for its 40+ app integrations). Loopback, so it bypasses the
   * https-only MCP guard.
   *
   * PORTS ARE OWNED BY BROWSEROS, not by us: it writes
   * `<user-data-dir>/.browseros/config.json` with `ports.cdp=9100`,
   * `ports.proxy=9000`, `ports.server=9200`. Hence 9200 here and 9100 below.
   */
  browserOsMcpUrl: z.string().default('http://127.0.0.1:9200/mcp'),
  /** BrowserOS Chromium DevTools endpoint — used ONLY to screencast a live,
   *  view-only mirror into the render area (no driving happens over CDP).
   *  This is BrowserOS's own `ports.cdp`. */
  cdpUrl: z.string().default('http://127.0.0.1:9100'),
  /**
   * Executable Codexa launches for BrowserOS. Empty ⇒ use the managed install at
   * `~/.config/codexa/browseros/squashfs-root/AppRun` (the AppImage is
   * pre-extracted because this platform may lack FUSE2).
   *
   * NEVER pass `--remote-debugging-port` to it: overriding the port breaks the
   * bundled `browseros_server` (it expects CDP on its configured 9100), which
   * then crash-loops and the MCP endpoint never comes up.
   */
  browserOsPath: z.string().default(''),
  /** Profile/user-data dir for the BrowserOS instance Codexa launches. Empty ⇒
   *  `~/.config/codexa/browseros/profile`. */
  browserOsProfileDir: z.string().default(''),
  /**
   * WHICH profile inside that user-data dir to open (Chromium
   * `--profile-directory`), e.g. `Default`, `Profile 1`, `Profile 2`. This is how
   * the agent inherits the owner's real signed-in session: point it at the profile
   * where the owner is logged into Google/etc. and every navigation carries those
   * cookies, so Google-auth flows complete without re-entering credentials.
   * Defaults to `Default` — always naming a profile explicitly means BrowserOS
   * never shows its profile-picker window, which the agent cannot click through.
   * Keep exactly ONE profile in the user-data dir for the same reason.
   */
  browserOsProfileDirectory: z.string().default('Default'),
  /** Let the agent auto-launch BrowserOS on demand (and close it when done). */
  autoLaunch: z.boolean().default(true),
  /** Upper bound (ms) on the initial CDP attach before the mirror gives up. */
  attachTimeoutMs: z.number().int().min(1_000).max(120_000).default(15_000),
  /** Upper bound (ms) to wait for a freshly-launched BrowserOS to report healthy
   *  on `/system/health` before giving up. Cold start is slow (large binary). */
  launchTimeoutMs: z.number().int().min(5_000).max(300_000).default(90_000)
})
export type BrowserSettings = z.infer<typeof BrowserSettings>

/**
 * Native computer-use settings. The agent controls the REAL desktop (apps,
 * windows, keyboard, mouse, AT-SPI element reads, screenshots) through the
 * EXTERNAL Cua Driver MCP server (trycua/cua — `cua-driver mcp`), which drives
 * apps in the BACKGROUND via AT-SPI + XTEST without stealing focus. Cua Driver
 * is a native binary installed out-of-band (`curl -fsSL https://cua.ai/driver/
 * install.sh | bash`); Codexa launches it through a `node` shim. Its tools
 * register as `mcp__cua-driver__*` (the lazy `computer` group) once the agent
 * opens it with `computer_use_start`.
 */
export const ComputerUseSettings = z.object({
  /** Master switch. Off ⇒ `computer_use_start` refuses to launch the server. */
  enabled: z.boolean().default(true),
  /**
   * Intent to allow the agent's shell (`shell_execute`) through Cua Driver.
   * RESERVED: Cua Driver gates shell by its own permission mode/policy and the
   * engine runs in `standard` mode (no shell); this flag is NOT auto-escalated
   * to `unrestricted`, so enabling shell is a deliberate, separate Cua Driver
   * configuration step. OFF by default (highest-blast-radius capability).
   */
  enableShell: z.boolean().default(false)
})
export type ComputerUseSettings = z.infer<typeof ComputerUseSettings>

/**
 * Remotion Studio (opt-in) — a bundled Remotion project + stdio MCP server that
 * renders motion-graphics video (spring entrances, Ken Burns, dissolves, kinetic
 * word-by-word captions) from the assistant/code workspaces. Other video editing
 * goes through whichever MCP servers the owner configures. This gate keeps it
 * completely inert until the owner turns it on; the first `remotion_start`
 * provisions it (copy + npm install + headless render browser).
 */
export const RemotionSettings = z.object({
  /** Master switch. Off ⇒ `remotion_start` refuses to launch the server. */
  enabled: z.boolean().default(false)
})
export type RemotionSettings = z.infer<typeof RemotionSettings>

/**
 * Persisted CODE-workspace state so a restart resumes where the user was: the
 * last-opened project folder (auto-reopened on boot) and a bounded, deduped,
 * most-recent-first history of opened folders (the click-to-reimport list).
 * Paths only — never file contents. Empty defaults = "no project opened yet".
 */
export const CodeWorkspaceSettings = z.object({
  /** Absolute path of the most recently opened project folder ('' = none). */
  lastProjectDir: z.string().default(''),
  /** Most-recent-first history of opened project folders (deduped, bounded). */
  recentProjects: z.array(z.string()).default([]),
  /**
   * Which layout preset the Code workspace opens with — 'developer' hides the
   * agent panel; 'agent' hides sidebar+terminal and widens the agent column.
   * The renderer persists per-project layout in its own versioned document; this
   * is the global default applied when no per-project document exists yet.
   */
  defaultLayout: z.enum(['default', 'developer', 'agent']).default('default'),
  /**
   * Change-review behaviour: 'auto-approved' silently accepts agent changes on
   * save/revert paths (NOT implemented for agent edits — the review pane always
   * shows pending files; kept as a schema marker for a future auto-accept mode).
   */
  reviewDefault: z.enum(['review', 'auto-approved']).default('review'),
  /**
   * CODE MODE — MCP tools are never blanket-loaded on code-workspace runs.
   * When ON, the agent gets a compact one-line-per-tool MCP index instead of
   * every MCP schema, and loads exactly the tool it needs via
   * `find_mcp_tools` + a single-tool `load_tools` selector
   * (`mcp:<server>:<domain>:<tool>`). Engine servers (browseros, cua-driver,
   * remotion-studio) and WhatsApp tools keep their usual group loading and
   * are never put behind the index.
   *
   * Explicit owner toggle only — never auto-enabled by keyword or by the
   * agent. OFF by default: existing installs behave exactly as before.
   */
  codeMode: z.boolean().default(false)
})
export type CodeWorkspaceSettings = z.infer<typeof CodeWorkspaceSettings>

/**
 * Keyboard-shortcut remapping. Only the command palette is remappable so
 * far — the proof of the remap path (schema → Settings UI → the App keydown
 * handler → Help). The other shortcuts stay fixed in
 * `src/renderer/main/lib/shortcuts.ts` until each is migrated here one at a
 * time; the schema deliberately holds no field for them yet, so nothing
 * promises a remap the handler does not honour.
 *
 * `key` is the non-modifier key as KeyboardEvent.key (lowercase, one
 * character); `mod` requires Cmd (macOS) / Ctrl (Linux/Windows). An empty
 * `key` disables the shortcut entirely.
 */
export const ShortcutsSettings = z.object({
  palette: z
    .object({
      key: z.string().max(20).default('k'),
      mod: z.boolean().default(true)
    })
    .default(() => ({ key: 'k', mod: true }))
})
export type ShortcutsSettings = z.infer<typeof ShortcutsSettings>

/**
 * KNOWLEDGE FABRIC (LightRAG + Qdrant) — the graph-RAG + hybrid-vector retrieval
 * layer that sits behind the Knowledge Gateway, alongside the always-present
 * SQLite knowledge graph.
 *
 * OFF by default and SELF-DISABLING, exactly like `limits.semanticRecall`: with
 * this disabled — or when Qdrant is unreachable / LightRAG is not installed —
 * every retrieval path degrades to the built-in SQLite knowledge graph and the
 * fabric reports `knowledge.fabric_unavailable` once. So enabling it by default
 * could never break a machine that lacks the two out-of-process services; the
 * owner turns it on after `npm run setup:knowledge-fabric`.
 *
 * Both services are LOCAL: Qdrant over loopback (default 127.0.0.1:6333) and the
 * LightRAG server as a managed Python sidecar (default 127.0.0.1:9621). Neither
 * key is ever required for a loopback deployment; when set they are redacted +
 * encrypted like every other secret (see SECRET_KEYS).
 */
export const QdrantSettings = z.object({
  /** Base URL of the local Qdrant instance. Loopback only unless https+public. */
  url: z.string().default('http://127.0.0.1:6333'),
  /** Optional API key (blank for a local, auth-less instance). */
  apiKey: z.string().default(''),
  /** Collection name for Codexa's knowledge points (dense + sparse per point). */
  collection: z.string().default('codexa_knowledge')
})
export type QdrantSettings = z.infer<typeof QdrantSettings>

export const LightRagSettings = z.object({
  /** Spawn + supervise the LightRAG server as a local Python sidecar. When
   *  false, the fabric expects an already-running server at host:port. */
  autostart: z.boolean().default(true),
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(1).max(65535).default(9621),
  /** LightRAG working dir (its own graph/kv/vector store). Blank ⇒ a managed
   *  folder under the Codexa data dir (`<dataDir>/knowledge-fabric/lightrag`). */
  workingDir: z.string().default(''),
  /** Optional server API key header (blank for a local, auth-less sidecar). */
  apiKey: z.string().default(''),
  /** Retrieval mode LightRAG uses for a query: local | global | hybrid | mix | naive. */
  mode: z.enum(['local', 'global', 'hybrid', 'mix', 'naive']).default('mix'),
  /** Max time (ms) to wait for LightRAG's graph SYNTHESIS during a retrieval
   *  before returning the structured evidence without the synthesis. Kept
   *  below the ReAct tool timeout so a slow (high-reasoning) model can't time
   *  out the whole operation — the fast SQLite+Qdrant hits always come back. */
  queryTimeoutMs: z.number().int().min(1000).max(120000).default(20000),
  /** Feed conversation CONTENT into LightRAG's graph (entity/relationship
   *  extraction). This runs on the configured LLM binding — with `codexa` that is
   *  YOUR connected model, so a large backfill costs real tokens. Qdrant vector
   *  ingestion (local embeddings, free) is always on regardless; turning this off
   *  keeps the (free) vector leg working while skipping the costly graph build.
   *
   *  OFF by default: the agent's knowledge door is `search_knowledge`, which
   *  reads the SQLite graph — NOT LightRAG — so with the fabric on, graph
   *  ingest spent connected-model tokens on a leg nothing queried at recall
   *  time. Turn it on only when the owner deliberately wants the graph built
   *  (e.g. a dedicated low-cost `ollama` binding). */
  ingest: z.boolean().default(false),
  /** LLM binding LightRAG uses for graph extraction + query synthesis.
   *   • `codexa` (DEFAULT) — routes through the loopback bridge to Codexa's OWN
   *     connected provider/model, so LightRAG uses exactly the LLM you configured
   *     (no second key, no separate model).
   *   • `ollama` — a local Ollama at `llmHost` running `llmModel`.
   *   • `openai` — an OpenAI-compatible endpoint at `llmHost`. */
  llmBinding: z.string().default('codexa'),
  /** Model id for `ollama`/`openai` bindings. Empty for `codexa` (the bridge uses
   *  whatever model Codexa's provider is configured with). */
  llmModel: z.string().default(''),
  llmHost: z.string().default('http://127.0.0.1:11434'),
  /** Embedding binding LightRAG uses for its OWN internal vectors.
   *   • `codexa` (DEFAULT) — routes through the loopback bridge to Codexa's LOCAL
   *     embedding model (BAAI/bge-small-en-v1.5, 384-dim), the SAME model that
   *     feeds Qdrant, so there is exactly one embedding space and no extra model.
   *   • `ollama` / `openai` — an external embedder at `embeddingHost`. */
  embeddingBinding: z.string().default('codexa'),
  embeddingModel: z.string().default('bge-small-en-v1.5'),
  embeddingHost: z.string().default('http://127.0.0.1:11434'),
  /** Concurrent LLM calls LightRAG may make for graph extraction. With the
   *  `codexa` binding these run on YOUR model and compete with your chats, so
   *  the default is one at a time (LightRAG's own default is 4). */
  maxAsync: z.number().int().min(1).max(8).catch(1).default(1),
  /** Backpressure: LightRAG refuses new documents (HTTP 429) once this many are
   *  queued for extraction, so a slow model cannot accumulate an unbounded
   *  backlog; the ingestor pauses and resumes when the queue drains. 0 = no cap. */
  maxPendingDocs: z.number().int().min(0).max(1000).catch(16).default(16)
})
export type LightRagSettings = z.infer<typeof LightRagSettings>

/**
 * Cloud embedding provider for the unified knowledge-graph vector layer
 * (§10). The local 384-dim embedder stays the default/offline path; when a
 * cloud provider is configured here, ingestion + re-indexing + retrieval use
 * it through the shared EmbeddingProviderRegistry, with lexical fallback when
 * it is unreachable. All fields are optional-with-defaults so existing
 * installs parse unchanged (provider 'local' = prior behaviour).
 *
 * STATUS — FUTURE INTEGRATION: today the registry is only exercised by the
 * `embeddings:test`/`embeddings:stats` IPC channels (the "Test connection"
 * button in Settings). No retrieval or ingestion path embeds through it yet —
 * semantic recall runs on the LOCAL embedder. Do not rely on a cloud dim here
 * matching the local 384-dim index; wiring the registry in requires a
 * re-index, which is a deliberate future change, not a config flip.
 *
 * SECURITY (§10.2): `apiKey` is a SECRET_PATH — encrypted at rest, redacted in
 * the renderer DTO + diagnostics trace, never logged. `allowInsecure` defaults
 * false: remote providers require HTTPS unless the owner explicitly opts a
 * private-network endpoint out with full warning in the UI.
 *
 * DIMENSION SAFETY (§10.4): `dim` is validated against the provider's actual
 * output on test/apply; a mismatch refuses writes rather than mixing vector
 * spaces. Changing models requires a re-index (tracked in ukg_embed_jobs).
 */
export const EmbedProviderType = z.enum(['local', 'openai', 'azure-openai', 'voyage', 'cohere', 'ollama', 'custom'])
export type EmbedProviderType = z.infer<typeof EmbedProviderType>
export const EmbeddingsSettings = z.object({
  /** Active embedding provider. 'local' = the built-in offline model (default). */
  provider: EmbedProviderType.default('local'),
  /** Cloud embedding model id (ignored for 'local'). */
  model: z.string().default('text-embedding-3-small'),
  /** Expected vector dimension (validated before writes). */
  dim: z.number().int().min(1).max(8192).default(1536),
  /** Provider base URL (OpenAI-compatible endpoint, Azure endpoint, or Ollama host). Blank ⇒ provider default. */
  baseUrl: z.string().default(''),
  /** API key / bearer credential. SECRET — encrypted at rest, redacted everywhere else. Blank for keyless local endpoints (Ollama). */
  apiKey: z.string().default(''),
  /** Azure OpenAI deployment id (azure-openai only). */
  deploymentId: z.string().default(''),
  /** Batch size for embed calls (bounded per provider capabilities). */
  batchSize: z.number().int().min(1).max(2048).default(128),
  /** Per-request timeout (ms). */
  timeoutMs: z.number().int().min(1000).max(300000).default(30000),
  /** Max retries per batch (exponential backoff + jitter). */
  maxRetries: z.number().int().min(0).max(10).default(3),
  /** Allow non-HTTPS endpoints (private-network only, explicit opt-in). */
  allowInsecure: z.boolean().default(false),
  /** Fall back to the local embedder when the cloud provider is unreachable. */
  localFallback: z.boolean().default(true),
})
export type EmbeddingsSettings = z.infer<typeof EmbeddingsSettings>
export const KnowledgeFabricSettings = z.object({
  /** Master switch. OFF ⇒ the Knowledge Gateway uses only the SQLite graph
   *  (current behaviour). ON ⇒ it ALSO ingests into + retrieves from LightRAG and
   *  Qdrant, fusing all three. Self-disabling when a service is unreachable. */
  enabled: z.boolean().default(false),
  /** Dense-vector dimensionality for the Qdrant collection. Must equal the local
   *  embedder's output (BAAI/bge-small-en-v1.5 ⇒ 384). Changing it requires a
   *  fresh collection (a re-embed), so it is fixed unless the embedder changes. */
  embedDim: z.number().int().min(1).max(8192).default(384),
  qdrant: QdrantSettings.default(() => QdrantSettings.parse({})),
  lightrag: LightRagSettings.default(() => LightRagSettings.parse({}))
})
export type KnowledgeFabricSettings = z.infer<typeof KnowledgeFabricSettings>

export const Settings = z.object({
  provider: ProviderSettings.default(() => ProviderSettings.parse({})),
  voice: VoiceSettings.default(() => VoiceSettings.parse({})),
  appearance: AppearanceSettings.default(() => AppearanceSettings.parse({})),
  shortcuts: ShortcutsSettings.default(() => ShortcutsSettings.parse({})),
  island: IslandSettings.default(() => IslandSettings.parse({})),
  telegram: TelegramSettings.default(() => TelegramSettings.parse({})),
  whatsapp: WhatsAppSettings.default(() => WhatsAppSettings.parse({})),
  search: SearchSettings.default(() => SearchSettings.parse({})),
  updates: UpdateSettings.default(() => UpdateSettings.parse({})),
  browser: BrowserSettings.default(() => BrowserSettings.parse({})),
  computerUse: ComputerUseSettings.default(() => ComputerUseSettings.parse({})),
  remotion: RemotionSettings.default(() => RemotionSettings.parse({})),
  code: CodeWorkspaceSettings.default(() => CodeWorkspaceSettings.parse({})),
  knowledgeFabric: KnowledgeFabricSettings.default(() => KnowledgeFabricSettings.parse({})),
  embeddings: EmbeddingsSettings.default(() => EmbeddingsSettings.parse({})),
  limits: OperationalLimits.default(() => OperationalLimits.parse({})),
  calls: CallPolicySettings.default(() => CallPolicySettings.parse({}))
})
export type Settings = z.infer<typeof Settings>

export function defaultSettings(): Settings {
  return Settings.parse({})
}

/**
 * Keys whose values must never leave the main process unredacted.
 *
 * Membership has THREE consequences, which is why this list has to be complete:
 *  1. the value is encrypted at rest (`enc:v1:` envelope via `safeStorage`);
 *  2. it is blanked to {@link REDACTED} in the settings DTO the renderer gets,
 *     and in the `settings:changed` broadcast;
 *  3. the save→consume diagnostic trace records only that the key changed.
 *
 * `voice.cloud.token` was MISSING. It is a bearer credential for the Chatterbox
 * server, and its own doc comment described it as "plain editable, not a redacted
 * secret" — so it sat in plaintext in `settings.json`, was shipped to every
 * renderer on boot and on every change, and its value was written into the
 * settings diff line in the log file. Anyone with the log or the config file
 * could take over the voice endpoint. It behaves exactly like `telegram.botToken`
 * and belongs in the same list.
 *
 * The `endpoint` next to it is deliberately NOT secret: the user needs to see and
 * edit the tunnel URL, and it is not a credential. That asymmetry is the whole
 * reason the token was overlooked.
 */
export const SECRET_PATHS: readonly string[] = [
  'provider.apiKey',
  'telegram.botToken',
  'voice.cloud.token',
  // Knowledge-fabric service credentials. Blank for the default local/loopback
  // deployment, but a bearer key for a secured Qdrant / LightRAG server — same
  // treatment as every other credential (encrypted at rest, redacted in the DTO
  // and the diagnostics trace).
  'knowledgeFabric.qdrant.apiKey',
  'knowledgeFabric.lightrag.apiKey',
  // Cloud embedding provider credential (§10.2). Same treatment as every other
  // bearer key: encrypted at rest, redacted in the DTO + diagnostics trace,
  // never in a log line, graph row, embedding, or agent-readable memory book.
  'embeddings.apiKey',
  // Crawl4AI extraction-engine token (secure-by-default bearer auth for the
  // loopback /crawl + /md endpoints). Same treatment as every other credential.
  'search.extractToken'
]

/**
 * Redaction marker used in the settings save→consume diagnostic trace (defect
 * 1.24 / §2.24). A secret leaf (see {@link SECRET_PATHS}) records ONLY that its
 * key changed — its value is replaced with this marker so a raw secret never
 * reaches a log line or the in-memory {@link SettingsChange}.
 */
export const REDACTED = '***'

/**
 * Is a secret CONFIGURED? The renderer only ever holds a redacted copy, so
 * `Boolean(settings.provider.apiKey)` is not the question — the question is
 * whether the field is non-empty, where {@link REDACTED} counts as "set".
 *
 * The one helper for every "do I have a key?" check in the UI. Those checks used
 * to be inline truthiness tests against a value that had been blanked to `''`,
 * so they were all permanently false: Telegram reported its bridge inactive
 * while it was connected, and the Settings key fields could never show their
 * "(saved)" placeholder.
 */
export function isSecretSet(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.length > 0
}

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
