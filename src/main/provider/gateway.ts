/**
 * ProviderGateway — the SINGLE middle-man every provider request passes through
 * before the network is touched. It is the one chokepoint that guards the whole
 * app: every workspace, subagent, and channel funnels through
 * `ProviderService`, and `ProviderService` funnels through THIS gateway, so
 * there is no path to the provider that skips these guards.
 *
 * The gateway owns four reliability concerns, in the order a request meets them:
 *
 *   1. PER-MODEL COOLDOWN — a strict upstream (the kiro/CodeWhisperer proxy,
 *      Bedrock) answers a rejected body with a 400 and a multi-minute circuit
 *      breaker ("reset after 2m") that then replays the SAME error to every
 *      request for that model. The cooldown is keyed BY MODEL (mirroring the
 *      proxy's own per-model breaker) so a model the upstream rejects — e.g. a
 *      Claude route that 400s — can NOT lock out the models that are working
 *      (a GPT route on the same account). This is the fix for the observed
 *      "one bad model broke every workspace" outage.
 *   2. CONCURRENCY — one global semaphore bounds in-flight streams so a large
 *      subagent fan-out can't stampede the endpoint into 429s.
 *   3. IMAGE PREFLIGHT — verify/normalize every image up front (a mislabeled or
 *      oversized image is a hard 400 that can trip the breaker); see
 *      {@link preflightRequest}.
 *   4. WIRE-BODY PREFLIGHT — sanitize every tool schema to the conservative
 *      subset all backends accept, then VALIDATE the final body against the
 *      provider contract. A structurally-malformed body is rejected LOCALLY
 *      with a clear, surfaced reason — it never burns a request or trips the
 *      breaker, and it is never silently dropped.
 *
 * The pure functions (preflight, sanitize, validate, summarize) are exported on
 * their own so they stay unit-testable without Electron/network; the class wires
 * them together and owns the stateful cooldown/semaphore + the actual `fetch`.
 */
import type { ChatMessage } from '@shared/types'
import { isPlainObject } from '@shared/utils'
import { hasImages } from './conversation'
import { ProviderCooldown } from './ProviderCooldown'
import { ProviderHostBreaker, type BreakerAdmission, type BreakerKeyStatus } from './hostBreaker'
import { ProviderSemaphore, type SlotPriority } from './semaphore'
import { HEADER_TIMEOUT_MS, MODELS_TIMEOUT_MS } from './wire'

// ═══════════════════════════════════════════════════════════════════════════
// Image preflight — decide + normalize image content BEFORE the body is built.
// ═══════════════════════════════════════════════════════════════════════════

/** Resolved vision capability of the target model (from the layered resolver). */
export type VisionCapability = 'yes' | 'no' | 'unknown'

export interface PreflightDeps {
  /**
   * Verify + normalize ONE image URL to a provider-safe form (a corrected
   * PNG/JPEG `data:` URL, an already-safe remote URL, …) or `null` to DROP it.
   * Injected so the gateway is testable and so the heavy Electron/`nativeImage`
   * transcode path lives in `image.ts`.
   */
  normalizeImage: (url: string) => Promise<string | null>
}

export interface PreflightInput {
  /** The conversation about to be sent (never mutated). */
  messages: ChatMessage[]
  /** Vision capability of the model this request targets. */
  vision: VisionCapability
}

export interface PreflightResult {
  /** The conversation to send — shallow-cloned when adapted; originals intact. */
  messages: ChatMessage[]
  /**
   * Whether the wire body must OMIT images (the model is KNOWN — from the
   * registry or a user override — to lack vision). The body builders drop image
   * blocks when this is set. This is the ONLY place images are ever omitted:
   * there is no runtime strip-and-retry fallback, so this flag is fixed for the
   * whole request.
   */
  stripImages: boolean
  /** Images dropped because they couldn't be made provider-safe. */
  droppedImages: number
  /** User-facing notices to surface for this turn (may be empty). */
  notices: string[]
}

const NO_VISION_NOTICE =
  'The selected model can\u2019t see images, so the attached image(s) were omitted from this turn. ' +
  'Switch to a vision-capable model to use them.'

/** The latest user message is the request's active turn (including tool results). */
const currentTurnHasImages = (messages: ChatMessage[]): boolean => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role === 'user') return hasImages([message])
  }
  return false
}

/**
 * Run the image preflight for one request.
 *
 * Policy:
 *   • `vision === 'no'`  → STRIP: leave the conversation intact (the wire
 *     builders omit image blocks when `stripImages` is set) and surface a clear
 *     notice so the omission is never silent.
 *   • `vision === 'yes' | 'unknown'` → SEND: verify + normalize every image so
 *     only provider-safe bytes go out; drop (and count) anything that can't be
 *     converted. `unknown` is optimistic on purpose — a capable-but-unlisted
 *     model must not be denied vision — but because inputs are verified here,
 *     the ONLY failure that can still reach the provider is a genuine capability
 *     rejection, which the stream loop surfaces as a CLEAR, actionable error
 *     (the image is never silently stripped and re-sent).
 */
export async function preflightRequest(
  input: PreflightInput,
  deps: PreflightDeps
): Promise<PreflightResult> {
  const { messages, vision } = input
  const strip = vision === 'no'
  const imagesPresent = hasImages(messages)

  // Nothing to verify/adapt — return the policy flag for the body builder.
  if (!imagesPresent) {
    return { messages, stripImages: strip, droppedImages: 0, notices: [] }
  }

  // No-vision model: wire builders omit every image for protocol safety, but
  // only the active user turn warrants a new notice. Historical attachments
  // were already explained when submitted and must not warn on every follow-up.
  if (strip) {
    const notices = currentTurnHasImages(messages) ? [NO_VISION_NOTICE] : []
    return { messages, stripImages: true, droppedImages: 0, notices }
  }

  // Vision / unknown → VERIFY every image up front. A shallow clone is built so
  // persisted history is never mutated.
  let dropped = 0
  const verifyList = async (urls: string[]): Promise<string[]> => {
    const out: string[] = []
    for (const url of urls) {
      const safe = await deps.normalizeImage(url)
      if (safe) out.push(safe)
      else dropped++
    }
    return out
  }

  const out: ChatMessage[] = []
  for (const m of messages) {
    let mm: ChatMessage = m
    if (m.images && m.images.length > 0) {
      const imgs = await verifyList(m.images)
      mm = { ...mm, images: imgs.length ? imgs : undefined }
    }
    if (mm.toolResults && mm.toolResults.length > 0) {
      const trs: NonNullable<ChatMessage['toolResults']> = []
      for (const r of mm.toolResults) {
        if (r.images && r.images.length > 0) {
          const imgs = await verifyList(r.images)
          trs.push({ ...r, images: imgs.length ? imgs : undefined })
        } else {
          trs.push(r)
        }
      }
      mm = { ...mm, toolResults: trs }
    }
    out.push(mm)
  }

  const notices: string[] = []
  if (dropped > 0) {
    notices.push(
      `${dropped} image(s) couldn\u2019t be converted to a format the model accepts and were omitted from this turn.`
    )
  }
  return { messages: out, stripImages: false, droppedImages: dropped, notices }
}

// ═══════════════════════════════════════════════════════════════════════════
// Wire-body preflight — sanitize tool schemas + validate the final body.
// ═══════════════════════════════════════════════════════════════════════════

/** The two concrete wire formats the app speaks (post `resolveFormat`). */
export type WireFormat = 'anthropic' | 'openai'

/** JSON-Schema keywords we KEEP on a sanitized node. Everything else is dropped
 *  — including the union/composition keywords ($ref, anyOf, oneOf, allOf, not,
 *  if/then/else, patternProperties, unevaluated*, dependent*, nullable, title,
 *  $schema, $id, examples) that strict backends reject. */
const ALLOWED_SCHEMA_KEYS = new Set([
  'type', 'description', 'properties', 'required', 'items', 'enum', 'const',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'pattern',
  'format', 'default'
])

/** Max recursion depth walked into a tool schema; deeper nodes collapse to a
 *  permissive string so a pathological/recursive schema can't blow the stack or
 *  balloon the request. */
const MAX_SCHEMA_DEPTH = 6
/** Max properties kept per object node (bounds a hostile/huge schema). */
const MAX_SCHEMA_PROPS = 100
/** Max enum entries kept. */
const MAX_ENUM_ITEMS = 200


function isScalar(v: unknown): boolean {
  return v === null || ['string', 'number', 'boolean'].includes(typeof v)
}

/**
 * Collapse a union/composition node into a single plain node the model can
 * fully read. `allOf` merges every object branch's properties/required (an
 * intersection type: all constraints apply at once). `anyOf`/`oneOf` merge the
 * SUPERSET of every object branch's properties — the value may take any one of
 * several shapes, so advertising ONLY the first branch (the old behavior) hid
 * every OTHER legal field and the model then guessed it. Requiredness for a
 * union is the INTERSECTION of the branches' `required` (a field mandatory in
 * only some branches must not become globally required), and a discriminant
 * that differs per branch (per-branch `const`) is widened to an `enum` of those
 * values so all legal discriminants are visible. Sibling keys are preserved and
 * win over branch keys, so `{ type:'object', anyOf:[…] }` keeps its type. The
 * union keyword itself is removed (strict backends reject it). Nested unions
 * inside the merged result are handled by the recursive {@link sanitizeNode}
 * pass that calls this.
 */
const MAX_UNION_DEPTH = 16

export function flattenUnion(
  src: Record<string, unknown>,
  depth = 0,
  visited: WeakSet<object> = new WeakSet()
): Record<string, unknown> {
  const union = src.allOf ?? src.anyOf ?? src.oneOf
  if (!Array.isArray(union) || union.length === 0) return src
  if (depth >= MAX_UNION_DEPTH || visited.has(src)) {
    const stripped: Record<string, unknown> = {}
    for (const k of Object.keys(src)) {
      if (k === 'allOf' || k === 'anyOf' || k === 'oneOf') continue
      stripped[k] = src[k]
    }
    return stripped
  }
  visited.add(src)
  // Resolve each branch FIRST: a branch may itself be a union (real drivers nest
  // `anyOf:[ {oneOf:[…]}, {type:'null'} ]` for an optional discriminated value),
  // so flatten it so its object shape surfaces instead of being dropped as a
  // stray `oneOf` key. A pure `{type:'null'}` branch only marks the value
  // optional — it carries no fields, so drop it rather than let it shadow the
  // real object shape.
  const branches = union
    .filter(isPlainObject)
    .map((b) => flattenUnion(b, depth + 1, visited))
    .filter((b) => b.type !== 'null')
  visited.delete(src)

  const merged: Record<string, unknown> = {}
  for (const k of Object.keys(src)) {
    if (k === 'allOf' || k === 'anyOf' || k === 'oneOf') continue
    merged[k] = src[k]
  }

  if (Array.isArray(src.allOf)) {
    const props: Record<string, unknown> = isPlainObject(merged.properties) ? { ...merged.properties } : {}
    const required = new Set<string>(Array.isArray(merged.required) ? (merged.required as unknown[]).filter((r): r is string => typeof r === 'string') : [])
    for (const b of branches) {
      if (b.type && merged.type === undefined) merged.type = b.type
      if (isPlainObject(b.properties)) Object.assign(props, b.properties)
      if (Array.isArray(b.required)) for (const r of b.required) if (typeof r === 'string') required.add(r)
    }
    if (Object.keys(props).length > 0) merged.properties = props
    if (required.size > 0) merged.required = [...required]
  } else {
    // anyOf/oneOf: merge the SUPERSET of every object-like branch so no legal
    // field is hidden. A non-object-only union (e.g. anyOf:[{string},{number}])
    // has nothing to merge — fall back to the first branch's scalar keys.
    const objBranches = branches.filter((b) => b.type === 'object' || isPlainObject(b.properties))
    if (objBranches.length === 0) {
      const pick = branches[0]
      if (pick) for (const k of Object.keys(pick)) if (merged[k] === undefined) merged[k] = pick[k]
    } else {
      const props: Record<string, unknown> = isPlainObject(merged.properties) ? { ...merged.properties } : {}
      const constByProp = new Map<string, Set<unknown>>()
      let requiredIntersection: Set<string> | null = null
      for (const b of objBranches) {
        if (b.type && merged.type === undefined) merged.type = b.type
        if (isPlainObject(b.properties)) {
          for (const [pk, pv] of Object.entries(b.properties)) {
            if (isPlainObject(pv) && 'const' in pv) {
              const set = constByProp.get(pk) ?? new Set<unknown>()
              set.add(pv.const)
              constByProp.set(pk, set)
            }
            if (!(pk in props)) props[pk] = pv // first branch wins on a key collision
          }
        }
        const reqList = Array.isArray(b.required) ? (b.required as unknown[]).filter((r): r is string => typeof r === 'string') : []
        const req = new Set<string>(reqList)
        if (requiredIntersection === null) {
          requiredIntersection = req
        } else {
          const prev: Set<string> = requiredIntersection
          requiredIntersection = new Set<string>([...prev].filter((r) => req.has(r)))
        }
      }
      // Widen a per-branch discriminant `const` into an `enum` of its values so
      // the model sees ALL legal discriminants, not just the first branch's.
      for (const [pk, vals] of constByProp) {
        if (vals.size > 1 && isPlainObject(props[pk])) {
          const p: Record<string, unknown> = { ...props[pk] }
          delete p.const
          p.enum = [...vals]
          props[pk] = p
        }
      }
      if (Object.keys(props).length > 0) merged.properties = props
      if (merged.required === undefined && requiredIntersection && requiredIntersection.size > 0) {
        merged.required = [...requiredIntersection]
      }
    }
  }
  return merged
}

function sanitizeProps(val: unknown, depth: number): Record<string, unknown> {
  if (!isPlainObject(val)) return {}
  const out: Record<string, unknown> = {}
  let n = 0
  for (const key of Object.keys(val)) {
    if (n >= MAX_SCHEMA_PROPS) break
    n++
    out[key] = sanitizeNode(val[key], depth + 1) ?? { type: 'string' }
  }
  return out
}

/**
 * Recursively rewrite one JSON-Schema node into the safe subset: flatten any
 * union, keep only {@link ALLOWED_SCHEMA_KEYS}, recurse into `properties`/
 * `items`, and bound depth/size. Returns `undefined` for a non-object input so
 * callers can substitute a permissive default.
 */
function sanitizeNode(raw: unknown, depth: number): Record<string, unknown> | undefined {
  if (depth > MAX_SCHEMA_DEPTH) return { type: 'string' }
  if (!isPlainObject(raw)) return undefined
  const src = flattenUnion(raw)

  const out: Record<string, unknown> = {}
  for (const key of Object.keys(src)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key)) continue // drops $ref/$defs/not/nullable/title/if/then/else/patternProperties/additionalProperties/…
    const val = src[key]
    if (key === 'properties') {
      out.properties = sanitizeProps(val, depth)
    } else if (key === 'items') {
      // `items` may be a single schema or (rare, tuple form) an array — take the
      // first schema so the wire form stays a single-schema `items`.
      const first = Array.isArray(val) ? val[0] : val
      out.items = sanitizeNode(first, depth + 1) ?? { type: 'string' }
    } else if (key === 'enum') {
      const kept = Array.isArray(val) ? val.filter(isScalar).slice(0, MAX_ENUM_ITEMS) : []
      if (kept.length > 0) out.enum = kept
    } else if (key === 'required') {
      const kept = Array.isArray(val) ? val.filter((r): r is string => typeof r === 'string').slice(0, MAX_SCHEMA_PROPS) : []
      if (kept.length > 0) out.required = kept
    } else {
      out[key] = val
    }
  }
  return out
}

/**
 * Sanitize a tool's INPUT SCHEMA to a provider-safe object schema. Always
 * returns a valid root: `type:'object'` + a `properties` map (empty when the
 * tool takes no args), with `required` pruned to declared properties. This is
 * the shape OpenAI, Anthropic and CodeWhisperer all accept.
 */
export function sanitizeWireToolSchema(raw: unknown): Record<string, unknown> {
  const node = sanitizeNode(raw, 0) ?? {}
  node.type = 'object'
  if (!isPlainObject(node.properties)) node.properties = {}
  if (Array.isArray(node.required)) {
    const props = node.properties as Record<string, unknown>
    const req = (node.required as unknown[]).filter((r): r is string => typeof r === 'string' && r in props)
    if (req.length > 0) node.required = req
    else delete node.required
  }
  return node
}

/**
 * Return a shallow-cloned body whose every tool schema has been sanitized. The
 * OpenAI shape carries the schema at `tool.function.parameters`; the Anthropic
 * shape at `tool.input_schema`. All OTHER tool keys are preserved verbatim —
 * critically `cache_control` on the Anthropic prompt-cache breakpoint, so
 * caching is undisturbed. Non-tool requests pass through untouched.
 */
export function sanitizeBodyToolSchemas(body: Record<string, unknown>, format: WireFormat): Record<string, unknown> {
  const tools = body.tools
  if (!Array.isArray(tools) || tools.length === 0) return body
  const sanitized = tools.map((t) => {
    if (!isPlainObject(t)) return t
    if (format === 'openai') {
      if (!isPlainObject(t.function)) return t
      return { ...t, function: { ...t.function, parameters: sanitizeWireToolSchema(t.function.parameters) } }
    }
    return { ...t, input_schema: sanitizeWireToolSchema(t.input_schema) }
  })
  return { ...body, tools: sanitized }
}

function coerceMessageContent(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return fallback
  try {
    return JSON.stringify(value)
  } catch (err) {
    void err
    return String(value)
  }
}

/**
 * Return a shallow-cloned body whose `messages` entries satisfy strict wire
 * content invariants — critically ensuring OpenAI `role:'tool'` messages always
 * carry a non-empty string (or non-empty array) `content` so Chat→Responses
 * translating gateways (e.g. `opencode/subq-*`) never reject
 * `input/<n>/output` with a schema `anyOf` 400, and assistant `tool_calls`
 * turns never leak `null` content to translators that reject it.
 */
export function sanitizeBodyMessages(body: Record<string, unknown>, format: WireFormat): Record<string, unknown> {
  const messages = body.messages
  if (!Array.isArray(messages) || messages.length === 0) return body
  let changed = false
  const out = messages.map((raw) => {
    if (!isPlainObject(raw)) return raw
    if (format === 'openai') {
      if (raw.role === 'tool') {
        const next: Record<string, unknown> = { ...raw }
        let mod = false
        if (typeof next.tool_call_id !== 'string' && next.tool_call_id !== undefined && next.tool_call_id !== null) {
          next.tool_call_id = String(next.tool_call_id)
          mod = true
        }
        if (Array.isArray(next.content)) {
          if (next.content.length === 0) {
            next.content = '(no output)'
            mod = true
          }
        } else if (typeof next.content === 'string') {
          if (next.content.trim() === '') {
            next.content = '(no output)'
            mod = true
          }
        } else {
          const coerced = coerceMessageContent(next.content, '')
          next.content = coerced.trim() ? coerced : '(no output)'
          mod = true
        }
        if (mod) {
          changed = true
          return next
        }
        return raw
      }
      if (raw.role === 'assistant') {
        if (typeof raw.content !== 'string' && !Array.isArray(raw.content)) {
          changed = true
          return { ...raw, content: coerceMessageContent(raw.content, '') }
        }
        return raw
      }
      if (typeof raw.content !== 'string' && !Array.isArray(raw.content)) {
        changed = true
        return { ...raw, content: coerceMessageContent(raw.content, '') }
      }
      return raw
    }
    // Anthropic format: ensure top-level content is string or array, and every
    // tool_result block carries string or array content (never null/object).
    if (Array.isArray(raw.content)) {
      let blockChanged = false
      const blocks = raw.content.map((b) => {
        if (!isPlainObject(b) || b.type !== 'tool_result') return b
        if (b.content === undefined || typeof b.content === 'string' || Array.isArray(b.content)) return b
        blockChanged = true
        const coerced = coerceMessageContent(b.content, '')
        return { ...b, content: coerced.trim() ? coerced : '(no output)' }
      })
      if (blockChanged) {
        changed = true
        return { ...raw, content: blocks }
      }
      return raw
    }
    if (typeof raw.content !== 'string') {
      changed = true
      return { ...raw, content: coerceMessageContent(raw.content, '') }
    }
    return raw
  })
  return changed ? { ...body, messages: out } : body
}

/** Result of a wire-body validation: ok, or a human-readable rejection reason. */
export interface WireValidationResult {
  ok: boolean
  reason?: string
}

const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/

function fail(reason: string): WireValidationResult {
  return { ok: false, reason }
}

/**
 * Assert a built wire body meets the invariants EVERY provider requires, so a
 * malformed request is rejected locally (clear reason, no network) instead of
 * earning a provider 400 + cooldown. Deliberately conservative: it only flags
 * genuinely-broken bodies, never a currently-valid one. Covers every input the
 * app actually sends today and guards the edge cases that are a hard 400
 * upstream:
 *   • model present + non-empty;
 *   • at least one message, each an object with a non-empty role and valid
 *     content shape (string or array; OpenAI `role:'tool'` requires a non-empty
 *     `tool_call_id` and string/array `content`);
 *   • `max_tokens` (when present) a finite number > 0 — a NaN/0/negative cap is
 *     a hard 400 (Anthropic REQUIRES a positive value; OpenAI rejects ≤0);
 *   • `stream` (when present) a boolean;
 *   • tools (when present) an array of well-formed function/tool defs with a
 *     legal name and an object input schema.
 * Run AFTER {@link sanitizeBodyToolSchemas} and {@link sanitizeBodyMessages},
 * so a fixable schema or message is already repaired and only a real
 * structural fault trips this.
 */
export function validateWireBody(body: unknown, format: WireFormat): WireValidationResult {
  if (!isPlainObject(body)) return fail('request body is not an object')
  if (typeof body.model !== 'string' || body.model.trim() === '') return fail('no model resolved for the request')

  const messages = body.messages
  if (!Array.isArray(messages) || messages.length === 0) {
    return fail('the conversation is empty (no messages to send)')
  }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (!isPlainObject(m)) return fail(`message #${i} is not an object`)
    if (typeof m.role !== 'string' || m.role === '') return fail(`message #${i} has no role`)
    if (format === 'openai') {
      if (m.role === 'tool') {
        if (typeof m.tool_call_id !== 'string' || m.tool_call_id.trim() === '') {
          return fail(`message #${i} (tool) is missing a non-empty tool_call_id`)
        }
        if (typeof m.content !== 'string' && !Array.isArray(m.content)) {
          return fail(`message #${i} (tool) content must be a string or array`)
        }
      } else if (m.role === 'assistant') {
        const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0
        const validContent =
          typeof m.content === 'string' || Array.isArray(m.content) || (m.content === null && hasToolCalls)
        if (!validContent) {
          return fail(`message #${i} (assistant) content must be a string or array`)
        }
      } else if (typeof m.content !== 'string' && !Array.isArray(m.content)) {
        return fail(`message #${i} (${m.role}) content must be a string or array`)
      }
    } else {
      if (typeof m.content !== 'string' && !Array.isArray(m.content)) {
        return fail(`message #${i} (${m.role}) content must be a string or array`)
      }
      if (Array.isArray(m.content)) {
        for (let bIdx = 0; bIdx < m.content.length; bIdx++) {
          const block = m.content[bIdx]
          if (!isPlainObject(block) || block.type !== 'tool_result') continue
          if (typeof block.tool_use_id !== 'string' || block.tool_use_id.trim() === '') {
            return fail(`message #${i} block #${bIdx} (tool_result) is missing a non-empty tool_use_id`)
          }
          if (block.content !== undefined && typeof block.content !== 'string' && !Array.isArray(block.content)) {
            return fail(`message #${i} block #${bIdx} (tool_result) content must be a string or array`)
          }
        }
      }
    }
  }

  // A present output cap must be a real positive number in EITHER format — a
  // NaN/0/negative value is a hard 400 on strict backends.
  if (body.max_tokens !== undefined) {
    if (typeof body.max_tokens !== 'number' || !Number.isFinite(body.max_tokens) || body.max_tokens <= 0) {
      return fail('max_tokens must be a positive number when present')
    }
  }

  // Anthropic REQUIRES a positive max_tokens; a missing/zero value is a hard 400.
  if (format === 'anthropic') {
    if (typeof body.max_tokens !== 'number' || !Number.isFinite(body.max_tokens) || body.max_tokens <= 0) {
      return fail('Anthropic request is missing a positive max_tokens')
    }
  }

  // `stream`, when present, must be a boolean (a string "true" is a 400).
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    return fail('stream must be a boolean when present')
  }

  const tools = body.tools
  if (tools !== undefined) {
    if (!Array.isArray(tools)) return fail('tools is present but not an array')
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i]
      if (!isPlainObject(t)) return fail(`tool #${i} is not an object`)
      let name: unknown
      let schema: unknown
      if (format === 'openai') {
        if (t.type !== 'function') return fail(`tool #${i} is missing type:'function'`)
        const fn = isPlainObject(t.function) ? t.function : undefined
        name = fn?.name
        schema = fn?.parameters
      } else {
        name = t.name
        schema = t.input_schema
      }
      if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
        return fail(`tool #${i} has an invalid name ${JSON.stringify(name)} (must match ${TOOL_NAME_RE})`)
      }
      if (!isPlainObject(schema)) return fail(`tool "${name}" has a non-object input schema`)
      if (schema.type !== 'object') return fail(`tool "${name}" input schema root must be type:'object'`)
    }
  }

  return { ok: true }
}

/**
 * Compact, SECRET-FREE one-line summary of a wire body for diagnostics. Logged
 * when the provider rejects a body (400 / cooldown) that PASSED local
 * sanitize+validate — meaning the sanitizer missed a construct this particular
 * backend dislikes. It reports only STRUCTURAL facts (format, model id, message
 * count + role sequence, tool count + names, max_tokens) so a recurring
 * REQUEST_BODY_INVALID becomes diagnosable — WITHOUT ever logging message
 * content, tool arguments, images, or credentials. Pure.
 */
export function summarizeWireBody(body: unknown, format: WireFormat): string {
  if (!isPlainObject(body)) return `format=${format} (body is not an object)`
  const msgs = Array.isArray(body.messages) ? body.messages : []
  const roles = msgs
    .map((m) => {
      if (!isPlainObject(m) || typeof m.role !== 'string') return '?'
      const kind =
        m.content === null
          ? 'null'
          : Array.isArray(m.content)
            ? `arr(${m.content.length})`
            : typeof m.content
      const tc = Array.isArray(m.tool_calls) && m.tool_calls.length > 0 ? `+tc(${m.tool_calls.length})` : ''
      return `${m.role}:${kind}${tc}`
    })
    .join(',')
  const tools = Array.isArray(body.tools) ? body.tools : []
  const toolNames = tools
    .map((t) => {
      if (!isPlainObject(t)) return undefined
      if (format === 'openai') return isPlainObject(t.function) ? t.function.name : undefined
      return t.name
    })
    .filter((n): n is string => typeof n === 'string')
  const model = typeof body.model === 'string' ? body.model : '(none)'
  const maxTokens = typeof body.max_tokens === 'number' ? ` max_tokens=${body.max_tokens}` : ''
  return `format=${format} model=${model} messages=${msgs.length} roles=[${roles}] tools=${tools.length} toolNames=[${toolNames.join(', ')}]${maxTokens}`
}

// ═══════════════════════════════════════════════════════════════════════════
// ProviderGateway — the stateful single choke point (cooldown + concurrency +
// preflight + the actual network calls).
// ═══════════════════════════════════════════════════════════════════════════

/** Outcome of the wire-body preflight: either the sanitized body to send, or a
 *  clear reason it was rejected locally (never sent, surfaced to the UI). */
export type BodyPreflight =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; reason: string }

export class ProviderGateway {
  /**
   * model id → its own cooldown gate. Keyed by model so a route the upstream
   * rejects (a Claude 400 that trips the proxy's breaker) fast-fails ONLY that
   * model — the models that are working keep working, in every workspace. A
   * plain Map (not an LRU) is fine: the key space is the handful of models a
   * user actually calls.
   */
  private readonly cooldowns = new Map<string, ProviderCooldown>()

  /** Global cap on concurrent in-flight streams (orchestrator + subagents). */
  private readonly sem: ProviderSemaphore

  /** Endpoint health shared by every stream (see {@link ProviderHostBreaker}). */
  private readonly breaker: ProviderHostBreaker

  constructor(maxConcurrent: () => number, breaker: ProviderHostBreaker = new ProviderHostBreaker()) {
    this.sem = new ProviderSemaphore(maxConcurrent)
    this.breaker = breaker
  }

  // ── shared endpoint breaker ──────────────────────────────────────────────

  /** May a request covered by `keys` go out now? See {@link ProviderHostBreaker.admit}. */
  admit(keys: readonly string[]): BreakerAdmission {
    return this.breaker.admit(keys)
  }

  /** The endpoint answered: close these breaker keys. */
  recordSuccess(keys: readonly string[]): void {
    this.breaker.recordSuccess(keys)
  }

  /** A network error or server failure against `key`. */
  recordFailure(key: string, reason: string): void {
    this.breaker.recordFailure(key, reason)
  }

  /** A probe was cancelled before it produced a verdict. */
  abandonProbe(keys: readonly string[]): void {
    this.breaker.abandonProbe(keys)
  }

  /** Endpoint health for diagnostics. */
  breakerSnapshot(): BreakerKeyStatus[] {
    return this.breaker.snapshot()
  }

  /** Slots held right now (diagnostics and tests). */
  get inFlight(): number {
    return this.sem.inFlight
  }

  // ── per-model cooldown ────────────────────────────────────────────────────

  private cooldownFor(model: string): ProviderCooldown {
    let cd = this.cooldowns.get(model)
    if (!cd) {
      cd = new ProviderCooldown()
      this.cooldowns.set(model, cd)
    }
    return cd
  }

  /** Whether `model` is currently cooling down (fast-fail without a network call). */
  cooldownActive(model: string): boolean {
    return this.cooldownFor(model).active()
  }

  /** The user-facing "cooling down — try again in Ns" message for `model`. */
  cooldownMessage(model: string): string {
    return this.cooldownFor(model).message()
  }

  /**
   * Record that `model` just returned a cooldown from the upstream, so the next
   * request for THAT model fast-fails locally (nothing sent to extend the
   * window). Other models are unaffected.
   */
  recordCooldown(model: string, resetMs: number | undefined, reason: string): void {
    this.cooldownFor(model).enter(resetMs, reason)
  }

  /**
   * Clear EVERY model's cooldown, and the endpoint breaker with it. Called when
   * the provider identity changes (the user switched provider / edited the base
   * URL or API key): the previous account's lockouts and failure history are
   * irrelevant to a freshly-configured one.
   */
  clearCooldowns(): void {
    this.cooldowns.clear()
    this.breaker.clear()
  }

  // ── concurrency ─────────────────────────────────────────────────────────

  /** Acquire a global concurrency slot; returns a release fn (see semaphore).
   *  `background` work only uses spare capacity and never overtakes a turn. */
  acquire(signal: AbortSignal, priority: SlotPriority = 'interactive'): Promise<() => void> {
    return this.sem.acquire(signal, priority)
  }

  // ── image preflight ───────────────────────────────────────────────────────

  /** Verify/normalize image content up front (see {@link preflightRequest}). */
  preflightImages(input: PreflightInput, deps: PreflightDeps): Promise<PreflightResult> {
    return preflightRequest(input, deps)
  }

  // ── wire-body preflight ─────────────────────────────────────────────────

  /**
   * Sanitize the body's tool schemas then validate the result against the
   * provider contract. Returns the sanitized body to send, or a clear reason
   * the request was rejected locally — the caller surfaces that to the UI and
   * never touches the network (so a malformed body can't burn a request or trip
   * the cooldown).
   */
  preflightBody(body: Record<string, unknown>, format: WireFormat): BodyPreflight {
    const safe = sanitizeBodyMessages(sanitizeBodyToolSchemas(body, format), format)
    const v = validateWireBody(safe, format)
    if (!v.ok) return { ok: false, reason: v.reason ?? 'malformed request body' }
    return { ok: true, body: safe }
  }

  // ── network (the ONLY place a provider request is sent) ───────────────────

  /**
   * POST one chat request. Bounds ONLY header acquisition (time-to-first-byte)
   * with {@link HEADER_TIMEOUT_MS} composed with the caller's abort signal, so
   * the deadline never truncates a long body stream. Rejects on a network error
   * or the header timeout, exactly like a bare `fetch`, so the caller's retry
   * loop classifies it.
   */
  fetchChat(
    url: string,
    headers: Record<string, string>,
    bodyJson: string,
    signal: AbortSignal,
    headerTimeoutMs: number = HEADER_TIMEOUT_MS
  ): Promise<Response> {
    const timeoutCtl = new AbortController()
    const timer = setTimeout(
      () => timeoutCtl.abort(new Error(`provider did not respond within ${headerTimeoutMs}ms`)),
      headerTimeoutMs
    )
    const combined = AbortSignal.any([signal, timeoutCtl.signal])
    return fetch(url, { method: 'POST', headers, body: bodyJson, signal: combined }).finally(() => clearTimeout(timer))
  }

  /**
   * GET a `/models`-style endpoint, bounded by {@link MODELS_TIMEOUT_MS} so a
   * provider that accepts the connection but never responds can't hang model
   * discovery. Rejects on error/timeout; the caller tries the next candidate.
   */
  fetchModels(url: string, apiKey: string): Promise<Response> {
    // Model discovery must ALWAYS reflect the provider's current catalog — the
    // moment the user adds a model (muse/spark/…) and hits Refresh, it has to
    // appear. `cache: 'no-store'` + no-cache request headers force every probe
    // to hit the provider and never be answered from an HTTP cache: Electron/
    // Chromium's on-disk cache (which survives even an app restart), a corporate
    // proxy, or any future caching layer. Without this, discovery inherits
    // default cache semantics and a once-fetched list can go stale — exactly the
    // "new models don't show after refresh" symptom. `listModels()` itself keeps
    // NO in-memory copy of the list (it re-fetches on every call), so this closes
    // the last place staleness could hide.
    //
    // No auth header when the key is empty: public catalogs (opencode's) reject
    // an empty Bearer as invalid credentials instead of serving anonymously.
    const headers: Record<string, string> = {
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache'
    }
    if (apiKey.trim() !== '') headers['Authorization'] = `Bearer ${apiKey.trim()}`
    return fetch(url, {
      method: 'GET',
      cache: 'no-store',
      headers,
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS)
    })
  }
}
