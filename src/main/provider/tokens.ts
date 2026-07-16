/**
 * Token accounting for the provider domain — the ONLY place message/tool token
 * budgeting happens, and it defers every estimate to the shared
 * {@link tokenService}.
 *
 * WHY: ProviderService used to sprinkle `Math.ceil(chars / 4)` through several
 * local helpers. That flat heuristic is wrong for code, URLs/paths, and CJK
 * (see context-fundamentals, "character-based token estimates silently drift"),
 * and each copy was a place to drift. Routing through {@link tokenService}
 * makes budgeting content-aware and identical to every other consumer, and lets
 * a precise tokenizer be dropped in app-wide from one seam.
 */
import type { ChatMessage } from '@shared/types'
import { tokenService } from './TokenService'

/**
 * Flat per-image token charge. Vision blocks aren't text, so the tokenizer
 * can't size them; providers bill a roughly fixed cost per image, so we reserve
 * a conservative block cost to keep image-heavy turns inside the window.
 */
const IMAGE_TOKEN_COST = 1_400

/**
 * Estimate the tokens one conversation turn consumes: its text content, any
 * tool-call inputs (as JSON) and names, any tool-result text, plus a flat block
 * cost per attached image (message images + images riding inside tool results).
 */
export function estimateMessageTokens(m: ChatMessage): number {
  let tokens = tokenService.countText(m.content)
  if (m.toolUses) {
    for (const t of m.toolUses) tokens += tokenService.countJson(t.input) + tokenService.countText(t.name)
  }
  if (m.toolResults) {
    for (const r of m.toolResults) tokens += tokenService.countText(r.content)
  }
  const imageCount =
    (m.images?.length ?? 0) + (m.toolResults?.reduce((n, r) => n + (r.images?.length ?? 0), 0) ?? 0)
  return tokens + imageCount * IMAGE_TOKEN_COST
}

/**
 * Estimate the tokens the tool JSON schemas add to the request. A large tool
 * set (built-ins + MCP) can consume thousands of tokens after serialization
 * (context-fundamentals, "tool schemas inflate 2-3x after JSON serialization"),
 * so this reservation keeps them from silently pushing a request over the
 * window.
 */
export function estimateToolTokens(tools: unknown[]): number {
  if (!tools || tools.length === 0) return 0
  let tokens = 0
  for (const t of tools) tokens += tokenService.countJson(t)
  return tokens
}
