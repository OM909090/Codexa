/**
 * Loop detection for the ReAct loop.
 *
 * The old guard blocked the THIRD consecutive call with identical arguments,
 * whatever those calls returned. That is right for a stuck agent re-reading the
 * same file, but wrong for tools that are meant to be repeated. The owner's logs
 * show it flagging `render_status` (render polling, which the system prompt tells
 * the model to repeat), `get_window_state` (re-reading UI state after each
 * action) and `wait`. These got through only because Full Access happened to be
 * on; in Ask mode the render could never be followed to completion.
 *
 * A repeated call is now judged by whether it is still making progress:
 *
 *   - NORMAL tools: the third identical call in a row is blocked unless the
 *     previous calls returned DIFFERENT results (paging with the same click,
 *     re-reading a growing log). Results are compared with digits masked, so a
 *     stuck command whose output differs only by a timestamp or a duration still
 *     counts as repeating itself.
 *   - POLLING tools (status / progress / wait / *_state): a changing result is
 *     the whole point, so digits count. They are blocked only after returning
 *     the SAME result several times running.
 *   - Capture tools (screenshot / snapshot) are never blocked.
 *
 * Every class also has a hard ceiling on consecutive identical calls. Changing
 * results must not allow unbounded repetition when the step limit is huge.
 *
 * A call the guard refuses produces no result, so it can never look like
 * progress. Identical calls issued together in one step have no results yet and
 * count as repetition, as before.
 */

export type LoopClass = 'normal' | 'poll' | 'exempt'

/** Identical consecutive calls before a NORMAL tool must show progress. */
export const LOOP_REPEAT_THRESHOLD = 3
/** Identical consecutive results after which a POLLING tool is stalled. */
export const POLL_STALL_THRESHOLD = 6
/** Hard ceilings on identical consecutive calls, whatever they return. */
export const NORMAL_HARD_LIMIT = 15
export const POLL_HARD_LIMIT = 40

const CAPTURE_RE = /screenshot|snapshot/i
/**
 * Status, progress, wait and state-reading tools. Matched on name segments so
 * both `mcp__remotion-studio__render_status` and a provider-mangled
 * `mcp_remotion-studio_render_status` qualify, as do `computer_use_status`,
 * `mcp__browseros__wait` and `mcp__cua-driver__get_window_state`.
 */
const POLL_RE = /(^|[_-])(status|progress|poll|wait|sleep|state|health)([_-]|$)/i
/**
 * A name that ACTS is never a polling tool, even if it mentions a status:
 * `whatsapp_send_status` posts a story, and repeating it has side effects, so it
 * keeps the strict threshold.
 */
const MUTATING_RE =
  /(^|[_-])(send|post|write|set|create|delete|remove|update|install|start|stop|click|type|press|save|upload|publish|reply|edit)([_-]|$)/i

export function loopClassOf(name: string): LoopClass {
  if (name === 'share_screenshot' || CAPTURE_RE.test(name)) return 'exempt'
  if (POLL_RE.test(name) && !MUTATING_RE.test(name)) return 'poll'
  return 'normal'
}

/** Why a call was refused (drives the message the model sees). */
export type LoopReason = 'same_result' | 'no_progress' | 'hard_limit'

export interface LoopVerdict {
  looped: boolean
  reason?: LoopReason
  /** Consecutive identical calls including this one. */
  count: number
  /** Report this call's result back (only once it has actually run). */
  settle: (resultText: string, isError: boolean) => void
}

interface Run {
  fingerprint: string
  count: number
  /** One slot per call in the run; undefined until that call has run. */
  results: (string | undefined)[]
}

export class LoopDetector {
  private run: Run | null = null

  /** Record a call about to run and decide whether it is a loop. */
  check(name: string, inputJson: string): LoopVerdict {
    const cls = loopClassOf(name)
    const fingerprint = `${name}:${simpleHash(inputJson)}`
    if (!this.run || this.run.fingerprint !== fingerprint) {
      this.run = { fingerprint, count: 0, results: [] }
    }
    const run = this.run
    run.count++
    const slot = run.results.length
    run.results.push(undefined)
    const settle = (resultText: string, isError: boolean): void => {
      // A later, different call started a new run: this result no longer matters.
      if (this.run !== run) return
      run.results[slot] = resultFingerprint(cls, resultText, isError)
    }
    const verdict = (looped: boolean, reason?: LoopReason): LoopVerdict => ({
      looped,
      ...(reason ? { reason } : {}),
      count: run.count,
      settle
    })

    if (cls === 'exempt') return verdict(false)
    const hardLimit = cls === 'poll' ? POLL_HARD_LIMIT : NORMAL_HARD_LIMIT
    if (run.count >= hardLimit) return verdict(true, 'hard_limit')

    // Compare the results of the calls before this one.
    const window = cls === 'poll' ? POLL_STALL_THRESHOLD : LOOP_REPEAT_THRESHOLD - 1
    if (cls === 'poll' ? run.count <= window : run.count < LOOP_REPEAT_THRESHOLD) return verdict(false)
    const previous = run.results.slice(slot - window, slot)
    // A slot without a result (issued in the same step, or refused) is no
    // evidence of progress.
    const progressed = previous.every((r) => r !== undefined) && new Set(previous).size > 1
    if (progressed) return verdict(false)
    return verdict(true, cls === 'poll' ? 'no_progress' : 'same_result')
  }
}

/** The message a refused call returns to the model. */
export function loopRefusalText(name: string, v: Pick<LoopVerdict, 'reason' | 'count'>): string {
  switch (v.reason) {
    case 'no_progress':
      return (
        `Tool ${name}: polled ${POLL_STALL_THRESHOLD}+ times in a row with no change in the result. ` +
        'Wait before checking again (for example run_command `sleep 20`), or report the current status.'
      )
    case 'hard_limit':
      return (
        `Tool ${name}: called ${v.count} times in a row with the same arguments. ` +
        'Stop repeating it: change approach, or report what you have.'
      )
    default:
      return (
        `Tool ${name}: detected repetitive loop (same call repeated ${LOOP_REPEAT_THRESHOLD}+ times with the same result). ` +
        'Repeating it will not change anything. Breaking loop — try a different approach.'
      )
  }
}

/** Compact fingerprint of a result. NORMAL tools mask digits (see module doc). */
function resultFingerprint(cls: LoopClass, text: string, isError: boolean): string {
  const body = cls === 'poll' ? text : text.replace(/\d+/g, '#')
  return `${isError ? 'E' : 'O'}:${simpleHash(body)}`
}

/** Simple string hash for fingerprinting (not cryptographic). */
export function simpleHash(s: string): string {
  let h = 0
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0
  }
  return `${h >>> 0}:${s.length}`
}
