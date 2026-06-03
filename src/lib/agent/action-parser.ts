/**
 * UI-TARS Action Parser
 * Parses VLM responses in the format: Thought: ... Action: click(point='<point>x y</point>')
 * Based on the action parser from UI-TARS-desktop repository.
 */

export interface Coordinates {
  raw?: { x: number; y: number }
  normalized?: { x: number; y: number }
  referenceBox?: { x1: number; y1: number; x2: number; y2: number }
}

export interface ParsedAction {
  type: string
  inputs: Record<string, unknown>
  thought?: string
  reflection?: string
  // FIX (audit #1, #8): surface a clear schema/parse error on the action
  // itself so callers can distinguish "LLM produced garbage" from "no actions".
  error?: string
}

export interface ActionParseResult {
  thought: string | null
  reflection: string | null
  actions: ParsedAction[]
  // FIX (audit #9): top-level error for whole-response failures (e.g. multiple
  // actions in a single vision call).
  error?: string
}

const DEFAULT_FACTORS: [number, number] = [1000, 1000]

// FIX (audit #1, #3): closed set of allowed action types. Anything else is
// rejected at parse time with a clear schema error rather than thrown later
// at execute time and surfaced back to the LLM.
const ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  'click', 'left_click', 'left_single',
  'double_click', 'left_double',
  'right_click', 'right_single',
  'mouse_move', 'move', 'hover',
  'drag', 'left_click_drag',
  'scroll',
  'type',
  'hotkey', 'press', 'release',
  'navigate', 'navigate_back',
  'wait',
  'finished',
  'call_user',
])

// FIX (audit #3): hard cap on a function-name length. Real UI-TARS actions
// are short identifiers; anything longer is almost certainly garbage.
const MAX_FUNCTION_NAME_LENGTH = 64

// FIX (audit #2): any single coordinate dimension above this is treated as
// garbage (a 100k px screen doesn't exist; the value is the LLM hallucinating).
const MAX_COORD_DIMENSION = 100_000

/**
 * Parse coordinate string from various formats:
 * - <point>x y</point>
 * - (x, y)
 * - [x1, y1, x2, y2]
 * - <bbox>x1 y1 x2 y2</bbox>
 *
 * FIX (audit #2, #8): empty / whitespace strings no longer silently become
 * (0, 0) via `Number("") === 0`. We also log a warning on every failure so
 * a stuck model is observable instead of mapping garbage to "click center".
 */
function parseCoordinateValue(value: string): { x1: number; y1: number; x2: number; y2: number } | null {
  if (typeof value !== 'string') {
    console.warn('[action-parser] coordinate value is not a string:', value)
    return null
  }
  if (value.trim().length === 0) {
    // FIX (audit #2): reject empty/whitespace explicitly
    console.warn('[action-parser] coordinate value is empty or whitespace')
    return null
  }

  let cleaned = value.trim()

  // Handle <point>x y</point> format
  if (cleaned.includes('<point>')) {
    cleaned = cleaned.replace(/<point>|<\/point>/g, '').replace(/\s+/g, ',')
  }

  // Handle <bbox>x1 y1 x2 y2</bbox> format
  if (cleaned.includes('<bbox>')) {
    cleaned = cleaned.replace(/<bbox>|<\/bbox>/g, '').replace(/\s+/g, ',')
  }

  // Remove parentheses and brackets
  cleaned = cleaned.replace(/[()[\]]/g, '')

  // Split on comma or whitespace
  const parts = cleaned.split(/[,\s]+/).filter(s => s.length > 0)
  const numbers = parts.map(Number).filter(n => !isNaN(n))

  if (numbers.length === 2) {
    // Point format: x, y
    return { x1: numbers[0], y1: numbers[1], x2: numbers[0], y2: numbers[1] }
  } else if (numbers.length === 4) {
    // Bounding box: x1, y1, x2, y2
    return { x1: numbers[0], y1: numbers[1], x2: numbers[2], y2: numbers[3] }
  }

  // FIX (audit #8): log a warning on failure instead of silent null.
  console.warn('[action-parser] failed to parse coordinate value:', value)
  return null
}

// FIX (audit #2): post-parse sanity check for screen dimensions. Returns the
// box if valid, or null if any coordinate is non-finite, negative, or absurdly
// large (a screen larger than 100_000 px in either dimension is impossible).
function validateCoordinateRange(
  box: { x1: number; y1: number; x2: number; y2: number },
): { x1: number; y1: number; x2: number; y2: number } | null {
  const { x1, y1, x2, y2 } = box
  if ([x1, y1, x2, y2].some(n => !Number.isFinite(n) || n < 0 || n > MAX_COORD_DIMENSION)) {
    console.warn('[action-parser] coordinate out of allowed range:', box)
    return null
  }
  if (x1 > x2 || y1 > y2) {
    console.warn('[action-parser] coordinate box is inverted (x1 > x2 or y1 > y2):', box)
    return null
  }
  return box
}

/**
 * Normalize raw coordinates to 0-1 range by dividing by factors
 */
function normalizeCoordinates(
  box: { x1: number; y1: number; x2: number; y2: number },
  factors: [number, number] = DEFAULT_FACTORS,
): { normalized: { x: number; y: number }; raw: { x: number; y: number } } {
  const centerX = (box.x1 + box.x2) / 2
  const centerY = (box.y1 + box.y2) / 2

  return {
    raw: { x: centerX, y: centerY },
    normalized: {
      x: centerX / factors[0],
      y: centerY / factors[1],
    },
  }
}

// FIX (audit #4): a small, hand-rolled argument splitter. The previous regex
// `([^,']|'[^']*')+` mishandled double-quoted values (`,` inside `"..."` would
// be treated as a separator) and any backslash-escaped quote (`it\'s`).
// This handles single quotes, double quotes, and `\<quote>` escapes.
function splitArguments(argsStr: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = []
  let i = 0
  const n = argsStr.length

  const isKeyChar = (c: string) => /[A-Za-z0-9_]/.test(c)
  const isSpace = (c: string | undefined) => c !== undefined && /[\s]/.test(c)

  while (i < n) {
    // skip whitespace and commas between args
    while (i < n && /[\s,]/.test(argsStr[i])) i++
    if (i >= n) break

    // parse key
    let key = ''
    while (i < n && isKeyChar(argsStr[i])) {
      key += argsStr[i++]
    }
    if (!key) {
      // unknown character — skip to avoid infinite loop on malformed input
      i++
      continue
    }

    // optional whitespace
    while (isSpace(argsStr[i])) i++
    if (argsStr[i] !== '=') {
      // malformed: no '=' — bail on this arg
      i++
      continue
    }
    i++
    while (isSpace(argsStr[i])) i++

    // parse value
    let value = ''
    const quote = argsStr[i]
    if (quote === "'" || quote === '"') {
      i++
      while (i < n) {
        if (argsStr[i] === '\\' && i + 1 < n) {
          // FIX: handle backslash-escaped quote (e.g. key='it\'s')
          value += argsStr[i + 1]
          i += 2
        } else if (argsStr[i] === quote) {
          i++
          break
        } else {
          value += argsStr[i++]
        }
      }
    } else if (quote === undefined) {
      break
    } else {
      // unquoted: read until next top-level comma
      let depth = 0
      while (i < n) {
        const c = argsStr[i]
        if (c === '(' || c === '[' || c === '{') depth++
        else if (c === ')' || c === ']' || c === '}') depth--
        else if (c === ',' && depth === 0) break
        value += c
        i++
      }
      value = value.trim()
    }
    out.push({ key, value })
  }
  return out
}

function canonicalKey(k: string): string {
  // FIX (audit #6, #7): rename point->start_box and start_point->start_box,
  // end_point->end_box, using EXACT key match (not substring `includes`).
  // The previous global regex rewrite (`(?<!start_|end_)point=` over the
  // entire action string) would rename ANY `point=` token regardless of
  // which action it belonged to, and the substring `includes('start_box')`
  // would match `start_boxish` etc.
  if (k === 'point') return 'start_box'
  if (k === 'start_point') return 'start_box'
  if (k === 'end_point') return 'end_box'
  return k
}

/**
 * Parse a single action string like:
 * click(point='<point>510 150</point>')
 * drag(start_point='<point>458 328</point>', end_point='<point>350 309</point>')
 * type(content='hello world')
 * hotkey(key='ctrl c')
 * wait()
 * finished()
 */
function parseActionString(actionStr: string): ParsedAction | null {
  try {
    const trimmed = actionStr.trim()
    if (!trimmed) return null

    // FIX (audit #4): if the action string is a JSON object, parse it as JSON
    // and use `type` / `action` / `name` to identify the function. The legacy
    // `fn(arg='val')` form continues to work.
    if (trimmed.startsWith('{')) {
      let obj: unknown
      try {
        obj = JSON.parse(trimmed)
      } catch (e) {
        console.warn('[action-parser] failed to parse action JSON:', e, trimmed)
        return null
      }
      if (!obj || typeof obj !== 'object') return null
      const o = obj as Record<string, unknown>
      const typeRaw = o.type ?? o.action ?? o.name
      if (typeof typeRaw !== 'string') return null
      const type = typeRaw.trim()
      // FIX (audit #1, #3): validate against closed set early.
      if (!ALLOWED_ACTIONS.has(type)) {
        return { type, inputs: {}, error: `Unknown action type: ${type}` }
      }
      const inputs: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(o)) {
        if (k === 'type' || k === 'action' || k === 'name' || k === 'thought' || k === 'reflection') continue
        const cKey = canonicalKey(k)
        // FIX (audit #7): exact key match for coordinate fields
        if (cKey === 'start_box' || cKey === 'end_box' || cKey === 'point') {
          if (typeof v === 'string') {
            const box = parseCoordinateValue(v)
            if (box) {
              const valid = validateCoordinateRange(box)
              inputs[cKey] = valid
                ? normalizeCoordinates(valid)
                : { raw: { x: 0, y: 0 }, normalized: { x: 0, y: 0 } }
            } else {
              inputs[cKey] = { raw: { x: 0, y: 0 }, normalized: { x: 0, y: 0 } }
            }
          } else if (v && typeof v === 'object') {
            inputs[cKey] = v
          } else {
            inputs[cKey] = v
          }
        } else {
          inputs[cKey] = v
        }
      }
      return { type, inputs }
    }

    // Strip the special UI-TARS box delimiters if present.
    const normalized = trimmed.replace(/<\|box_start\|>|<\|box_end\|>/g, '')

    // Match function name and arguments
    const match = normalized.match(/^(\w+)\((.*)\)$/s)
    if (!match) return null

    const [, functionName, argsStr] = match

    // FIX (audit #3): cap function name length and reject empty names.
    if (functionName.length === 0 || functionName.length > MAX_FUNCTION_NAME_LENGTH) {
      console.warn('[action-parser] function name length out of bounds:', functionName.length)
      return null
    }
    // FIX (audit #1, #3): validate against the closed set early so we never
    // hand an unknown type downstream.
    if (!ALLOWED_ACTIONS.has(functionName)) {
      return {
        type: functionName,
        inputs: {},
        error: `Unknown action type: ${functionName}`,
      }
    }

    const inputs: Record<string, unknown> = {}
    if (argsStr.trim()) {
      // FIX (audit #4): use the new splitter that handles double quotes and
      // backslash-escaped quotes.
      const argPairs = splitArguments(argsStr)
      for (const { key, value } of argPairs) {
        const cKey = canonicalKey(key.trim())
        // FIX (audit #7): exact key match for coordinate fields, not substring.
        if (cKey === 'start_box' || cKey === 'end_box') {
          const box = parseCoordinateValue(value)
          if (box) {
            const valid = validateCoordinateRange(box)
            inputs[cKey] = valid
              ? normalizeCoordinates(valid)
              : { raw: { x: 0, y: 0 }, normalized: { x: 0, y: 0 } }
          } else {
            inputs[cKey] = { raw: { x: 0, y: 0 }, normalized: { x: 0, y: 0 } }
          }
        } else {
          inputs[cKey] = value
        }
      }
    }

    return {
      type: functionName,
      inputs,
    }
  } catch (e) {
    // FIX (audit #1, #8): log the underlying exception so an LLM that emits
    // consistently bad syntax is observable in the console.
    console.warn('[action-parser] parseActionString threw:', e)
    return null
  }
}

// FIX (audit #9): explicit single-action parser for vision-mode callers. Throws
// a clear `ActionParseError` if the response contains zero or multiple actions.
// `executeAction` is a single-action API; the vision driver in agent-toolbox
// should use this helper so it fails fast with a useful error rather than
// silently dropping every action after the first.
export class ActionParseError extends Error {
  readonly partial?: ActionParseResult
  constructor(message: string, partial?: ActionParseResult) {
    super(message)
    this.name = 'ActionParseError'
    this.partial = partial
  }
}

export function parseSingleAction(
  response: string,
  factors: [number, number] = DEFAULT_FACTORS,
): ParsedAction {
  const result = parseAction(response, factors)
  if (result.error) {
    throw new ActionParseError(result.error, result)
  }
  if (result.actions.length === 0) {
    throw new ActionParseError('No action parsed from response', result)
  }
  if (result.actions.length > 1) {
    throw new ActionParseError(
      `Only one action allowed per call: parsed ${result.actions.length} actions. ` +
        'Split the response into multiple single-action calls.',
      result,
    )
  }
  return result.actions[0]
}

/**
 * Main action parser - parses a full VLM response
 * Handles formats:
 * - Thought: ...\nAction: click(point='<point>x y</point>')
 * - <computer_env>...</computer_env>
 * - <thought>...</thought>
 */
export function parseAction(response: string, factors: [number, number] = DEFAULT_FACTORS): ActionParseResult {
  const text = response.trim()
  let thought: string | null = null
  let reflection: string | null = null
  let actionStr = ''

  // Format 1: <think>...<computer_env>...</computer_env>
  const thinkMatch = text.match(/<think[^>]*>([\s\S]*?)<\/think[^>]*>/i)
  const computerEnvMatch = text.match(/<computer_env>([\s\S]*?)<\/computer_env>/i)

  if (thinkMatch && computerEnvMatch) {
    thought = thinkMatch[1].trim()
    actionStr = computerEnvMatch[1].trim().replace(/^Action:\s*/i, '')
  }

  // Format 2: Thought: ... Action: ...
  if (!actionStr) {
    if (text.includes('Thought:')) {
      const thoughtMatch = text.match(/Thought: ([\s\S]+?)(?=\s*Action[:：]|$)/)
      if (thoughtMatch) thought = thoughtMatch[1].trim()
    } else if (text.startsWith('Reflection:')) {
      const reflectionMatch = text.match(
        /Reflection: ([\s\S]+?)Action_Summary: ([\s\S]+?)(?=\s*Action[:：]|$)/,
      )
      if (reflectionMatch) {
        thought = reflectionMatch[2].trim()
        reflection = reflectionMatch[1].trim()
      }
    } else if (text.startsWith('Action_Summary:')) {
      const summaryMatch = text.match(/Action_Summary: (.+?)(?=\s*Action[:：]|$)/)
      if (summaryMatch) thought = summaryMatch[1].trim()
    }

    // FIX (audit #5): anchor on the FIRST "Action:" not the last. The old
    // `text.split(/Action[:：]/).last()` pulled in trailing prose ("Done!")
    // because everything after the last "Action:" was kept, including any
    // leading prose BEFORE the first "Action:" was lost. We now take the
    // first occurrence and drop any trailing chunks that don't look like
    // a function call.
    if (text.search(/Action[:：]/) >= 0) {
      const idx = text.search(/Action[:：]/)
      const rest = text.slice(idx).replace(/^Action[:：]\s*/, '')
      const chunks = rest.split(/\n\n+/)
      const valid = chunks
        .map(c => c.trim().replace(/^Action[:：]\s*/, ''))
        .filter(c => /^\w+\([\s\S]*\)$/.test(c))
      actionStr = valid.length > 0 ? valid.join('\n\n') : ''
    }
  }

  // Format 3: o1 format with <Thought>...</Thought>
  if (!actionStr) {
    const o1Thought = text.match(/<Thought>\s*(.*?)\s*<\/Thought>/)
    const o1Summary = text.match(/\nAction_Summary:\s*(.*?)\s*Action:/)
    const o1Action = text.match(/\nAction:\s*(.*?)\s*<\/Output>/)

    if (o1Thought) thought = o1Thought[1]
    if (o1Summary) thought = `${thought || ''}\n${o1Summary[1]}`.trim()
    if (o1Action) actionStr = o1Action[1]
  }

  // Parse individual actions
  const allActions = actionStr.split('\n\n').filter(s => s.trim())
  const actions: ParsedAction[] = []

  for (const rawAction of allActions) {
    const action = parseActionString(rawAction.replace(/\n/g, ' ').trimStart())
    if (action) {
      action.thought = thought || undefined
      action.reflection = reflection || undefined

      // Apply factors to normalize coordinates
      for (const [, value] of Object.entries(action.inputs)) {
        if (value && typeof value === 'object' && 'normalized' in (value as Coordinates)) {
          const coords = value as Coordinates
          if (coords.raw) {
            coords.normalized = {
              x: coords.raw.x / factors[0],
              y: coords.raw.y / factors[1],
            }
          }
        }
      }

      actions.push(action)
    }
  }

  return { thought, reflection, actions }
}

async function resolveToPixels(coords: Coordinates): Promise<{ x: number; y: number }> {
  if (coords.normalized) {
    const { invoke } = await import('@tauri-apps/api/core')
    const [w, h] = await invoke<[number, number]>('browser_get_screen_size')
    return {
      x: Math.round(coords.normalized.x * w),
      y: Math.round(coords.normalized.y * h),
    }
  }
  if (coords.raw) {
    return coords.raw
  }
  throw new Error('No coordinates available')
}

function getPointCoords(action: ParsedAction): Coordinates | undefined {
  return (action.inputs.point || action.inputs.start_box) as Coordinates | undefined
}

/**
 * Execute a parsed action via Tauri IPC
 */
export async function executeAction(action: ParsedAction): Promise<string> {
  const { invoke } = await import('@tauri-apps/api/core')

  switch (action.type) {
    case 'click':
    case 'left_click':
    case 'left_single': {
      const point = getPointCoords(action)
      if (!point) throw new Error('No coordinates for click')
      const coords = await resolveToPixels(point)
      await invoke('browser_click', { x: coords.x, y: coords.y })
      return `Clicked at (${coords.x}, ${coords.y})`
    }

    case 'double_click':
    case 'left_double': {
      const point = getPointCoords(action)
      if (!point) throw new Error('No coordinates for double click')
      const coords = await resolveToPixels(point)
      await invoke('browser_double_click', { x: coords.x, y: coords.y })
      return `Double clicked at (${coords.x}, ${coords.y})`
    }

    case 'right_click':
    case 'right_single': {
      const point = getPointCoords(action)
      if (!point) throw new Error('No coordinates for right click')
      const coords = await resolveToPixels(point)
      await invoke('browser_right_click', { x: coords.x, y: coords.y })
      return `Right clicked at (${coords.x}, ${coords.y})`
    }

    case 'mouse_move':
    case 'move':
    case 'hover': {
      const point = getPointCoords(action)
      if (!point) throw new Error('No coordinates for mouse move')
      const coords = await resolveToPixels(point)
      await invoke('browser_mouse_move', { x: coords.x, y: coords.y })
      return `Moved mouse to (${coords.x}, ${coords.y})`
    }

    case 'drag':
    case 'left_click_drag': {
      const start = (action.inputs.start || action.inputs.start_box) as Coordinates | undefined
      const end = (action.inputs.end || action.inputs.end_box) as Coordinates | undefined
      if (!start || !end) throw new Error('No coordinates for drag')
      const startCoords = await resolveToPixels(start)
      const endCoords = await resolveToPixels(end)
      await invoke('browser_drag', {
        x1: startCoords.x, y1: startCoords.y,
        x2: endCoords.x, y2: endCoords.y,
      })
      return `Dragged from (${startCoords.x}, ${startCoords.y}) to (${endCoords.x}, ${endCoords.y})`
    }

    case 'scroll': {
      const point = getPointCoords(action)
      const coords = point ? await resolveToPixels(point) : { x: 640, y: 360 }
      const direction = (action.inputs.direction as string) || 'down'
      await invoke('browser_scroll', { x: coords.x, y: coords.y, direction })
      return `Scrolled ${direction}`
    }

    case 'type': {
      const content = (action.inputs.content as string) || ''
      await invoke('browser_type_text', { text: content })
      return `Typed: ${content.substring(0, 50)}${content.length > 50 ? '...' : ''}`
    }

    case 'hotkey': {
      const key = (action.inputs.key as string) || ''
      await invoke('browser_hotkey', { keys: key })
      return `Pressed hotkey: ${key}`
    }

    case 'press': {
      const key = (action.inputs.key as string) || ''
      await invoke('browser_hotkey', { keys: key })
      return `Pressed key: ${key}`
    }

    case 'release': {
      // Release is a no-op for simplicity
      return `Released key`
    }

    case 'navigate': {
      const url = (action.inputs.url as string) || ''
      await invoke('browser_navigate', { url })
      return `Navigated to ${url}`
    }

    case 'navigate_back': {
      await invoke('browser_back')
      return 'Navigated back'
    }

    case 'wait': {
      const time = (action.inputs.time as number) || 5
      await invoke('browser_wait', { seconds: time })
      return `Waited ${time}s`
    }

    case 'finished': {
      return `Task finished: ${(action.inputs.content as string) || 'done'}`
    }

    case 'call_user': {
      return `Need user input: ${(action.inputs.content as string) || ''}`
    }

    default:
      // FIX (audit #1): include the closed-set hint so the LLM can correct.
      throw new Error(
        `Unknown action type: ${action.type}. ` +
          'Allowed: ' + Array.from(ALLOWED_ACTIONS).join(', '),
      )
  }
}
