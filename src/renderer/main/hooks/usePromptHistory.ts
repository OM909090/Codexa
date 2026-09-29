import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'

/**
 * Shell-style prompt history for a chat composer: ↑ walks back through the
 * prompts you have sent, ↓ walks forward and finally restores the draft you were
 * typing.
 *
 * DESIGN NOTES
 * ────────────
 * • SCOPED per conversation (workspace/channel), because recalling a Telegram
 *   prompt inside the code workspace would be noise, not help.
 * • PERSISTED to localStorage so history survives an app restart — the point of
 *   history is the prompt you wrote yesterday, not just this session.
 * • CARET-AWARE so it never fights normal text editing. ↑ only recalls while the
 *   caret sits on the FIRST line of the draft, ↓ only while it sits on the LAST
 *   line; anywhere else the arrows move the cursor exactly as usual. That is what
 *   makes it safe for multi-line prompts, which the naive "↑ always recalls"
 *   implementation breaks.
 * • VERBATIM: entries are stored exactly as sent, including newlines, code
 *   fences, and pasted blocks, so any kind of prompt round-trips unchanged.
 * • The in-progress DRAFT is stashed on entry and restored when you walk past the
 *   newest entry, so opening history is never destructive.
 */

/** Max prompts retained per scope (bounds localStorage growth). */
export const PROMPT_HISTORY_LIMIT = 100

function storageKey(scope: string): string {
  return `codexa.promptHistory.${scope}`
}

/** Read a scope's history, tolerating absent/corrupt/foreign storage payloads. */
function loadHistory(scope: string): string[] {
  try {
    const raw = localStorage.getItem(storageKey(scope))
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0).slice(0, PROMPT_HISTORY_LIMIT)
  } catch {
    // Corrupt/unavailable storage (private mode, quota, hand-edited value) must
    // never break the composer — history is a convenience, not a requirement.
    return []
  }
}

function saveHistory(scope: string, entries: string[]): void {
  try {
    localStorage.setItem(storageKey(scope), JSON.stringify(entries))
  } catch {
    // Quota/permission failures are non-fatal: the in-memory list still works
    // for this session.
  }
}

/**
 * Prepend `text` to `entries`, de-duplicating and capping. Pure so the ordering
 * rules are unit-testable without React or a DOM.
 *
 * A repeat of an EXISTING prompt moves it to the front rather than adding a
 * second copy — re-running the same instruction is common, and a history full of
 * duplicates is a worse tool than one ordered by recency.
 */
export function addPrompt(entries: string[], text: string): string[] {
  if (!text.trim()) return entries
  if (entries[0] === text) return entries
  return [text, ...entries.filter((e) => e !== text)].slice(0, PROMPT_HISTORY_LIMIT)
}

/** True when the caret sits on the first visual line of `value`. */
export function onFirstLine(value: string, caret: number): boolean {
  return !value.slice(0, caret).includes('\n')
}

/** True when the caret sits on the last visual line of `value`. */
export function onLastLine(value: string, caret: number): boolean {
  return !value.slice(caret).includes('\n')
}

export interface PromptHistoryApi {
  /** Current entries, newest first (exposed for tests/debug surfaces). */
  entries: string[]
  /** Record a sent prompt and leave navigation mode. */
  record: (text: string) => void
  /** Called when the user edits the draft, so ↑ starts from the newest again. */
  noteEdit: () => void
  /**
   * Handle a composer keydown. Returns true when the event was CONSUMED (the
   * caller should stop processing it), false to let normal editing proceed.
   */
  handleKeyDown: (
    e: KeyboardEvent<HTMLTextAreaElement>,
    value: string,
    setValue: (next: string) => void
  ) => boolean
}

export function usePromptHistory(scope: string): PromptHistoryApi {
  const [entries, setEntries] = useState<string[]>(() => loadHistory(scope))
  /** -1 = editing the live draft; 0 = newest entry; n = n entries back. */
  const indexRef = useRef(-1)
  /** The draft stashed when navigation began, restored on the way back down. */
  const draftRef = useRef('')

  // Switching conversation loads that scope's history and drops any in-progress
  // navigation (the stashed draft belongs to the scope we just left).
  useEffect(() => {
    setEntries(loadHistory(scope))
    indexRef.current = -1
    draftRef.current = ''
  }, [scope])

  const record = useCallback(
    (text: string) => {
      indexRef.current = -1
      draftRef.current = ''
      if (!text.trim()) return
      setEntries((prev) => {
        const next = addPrompt(prev, text)
        if (next !== prev) saveHistory(scope, next)
        return next
      })
    },
    [scope]
  )

  const noteEdit = useCallback(() => {
    indexRef.current = -1
  }, [])

  const handleKeyDown = useCallback<PromptHistoryApi['handleKeyDown']>(
    (e, value, setValue) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false
      // Modified arrows are editor/OS gestures (select, jump, history in some
      // widgets) — never hijack them.
      if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false
      const el = e.currentTarget
      const start = el.selectionStart ?? 0
      const end = el.selectionEnd ?? 0
      // An active selection means the user is manipulating text, not navigating.
      if (start !== end) return false

      const navigating = indexRef.current >= 0

      const apply = (text: string): void => {
        setValue(text)
        // Caret to the end of the recalled prompt, after React paints the new
        // value (setting it synchronously would be overwritten by the re-render).
        requestAnimationFrame(() => {
          try {
            el.setSelectionRange(text.length, text.length)
          } catch {
            // The textarea may have unmounted (conversation switch) — harmless.
          }
        })
      }

      if (e.key === 'ArrowUp') {
        // While already navigating the caret is always at the end of a recalled
        // entry, so only the FIRST step has to respect the caret position.
        if (!navigating && !onFirstLine(value, start)) return false
        if (entries.length === 0) return false
        const next = Math.min(indexRef.current + 1, entries.length - 1)
        if (!navigating) draftRef.current = value
        // Already at the oldest entry: consume the key so the caret does not jump
        // instead, but leave the text alone.
        if (next === indexRef.current) {
          e.preventDefault()
          return true
        }
        indexRef.current = next
        apply(entries[next] ?? '')
        e.preventDefault()
        return true
      }

      // ArrowDown only means "forward through history" while navigating;
      // otherwise it is ordinary cursor movement.
      if (!navigating) return false
      if (!onLastLine(value, end)) return false
      const next = indexRef.current - 1
      indexRef.current = next
      apply(next < 0 ? draftRef.current : (entries[next] ?? ''))
      e.preventDefault()
      return true
    },
    [entries]
  )

  return { entries, record, noteEdit, handleKeyDown }
}
