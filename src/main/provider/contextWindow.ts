/**
 * Context-window name heuristic — a fallback for providers whose `/models`
 * endpoint does NOT advertise `context_length` (e.g. NVIDIA NIM's
 * OpenAI-compatible listing, which exposes only id/created/owned_by). Mirrors
 * the {@link detectReasoningByName} pattern in `reasoning.ts`: the registry's
 * reported value ALWAYS wins; this only fills the gap, and a miss returns
 * `undefined` so the caller falls back to `DEFAULT_CONTEXT_WINDOW` rather than
 * guessing a wrong number.
 *
 * Two signals, checked in order:
 *   1. an explicit size token in the id (`...-128k`, `...-1m`, `32768`-style);
 *   2. a curated map of common model families whose window is well-known but
 *      never advertised over the API.
 */

/** Curated windows (tokens) for well-known families NIM/others don't advertise. */
const FAMILY_WINDOWS: Array<[RegExp, number]> = [
  // ── Explicitly-pinned models (highest priority; must precede the broader
  //    family patterns below so e.g. Nemotron-3-Ultra wins over generic
  //    `nemotron`). Curated per user request for windows the API won't report.
  // NVIDIA Nemotron 3 Ultra (550B) — 1M context
  [/nemotron-?3.*ultra|nemotron.*550b/, 1_000_000],
  // GLM 5.2 — 1M context
  [/glm-?5\.2/, 1_000_000],
  // MiniMax M3 — 500K context
  [/minimax-?m3/, 500_000],
  // Llama 3.1 / 3.2 / 3.3 — 128K
  [/llama-?3\.[123]/, 128_000],
  // NVIDIA Nemotron (Llama-derived) — 128K
  [/nemotron/, 128_000],
  // Qwen2.5 / Qwen3 — 128K (long-context variants advertise their own token)
  [/qwen-?[23]/, 128_000],
  // DeepSeek R1 / V3 — 128K (NIM-hosted)
  [/deepseek-(r1|v3)/, 128_000],
  // Mixtral 8x7B / 8x22B — 64K
  [/mixtral/, 64_000],
  // Mistral 7B / small / large — 32K
  [/mistral/, 32_000]
]

/**
 * Best-effort context window (tokens) inferred from a model id, or `undefined`
 * when no confident signal is present. NEVER returns a fabricated default —
 * that decision belongs to the caller.
 */
export function detectContextWindowByName(model: string): number | undefined {
  const id = model.toLowerCase()

  // (1) Explicit size token: `-128k`, `_1m`, `128k`, etc. Bounded so a random
  //     number embedded in a name (a date, a param count) can't masquerade as a
  //     window: only 1k–10,000k (10M) is accepted.
  const size = id.match(/(?<![a-z0-9])(\d{1,5})\s*([km])(?![a-z0-9])/)
  if (size) {
    const n = Number(size[1])
    const mult = size[2] === 'm' ? 1_000_000 : 1_000
    const tokens = n * mult
    if (tokens >= 1_000 && tokens <= 10_000_000) return tokens
  }

  // (2) Curated family map.
  for (const [pattern, window] of FAMILY_WINDOWS) {
    if (pattern.test(id)) return window
  }

  return undefined
}
