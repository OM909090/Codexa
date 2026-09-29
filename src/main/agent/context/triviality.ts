/**
 * Trivial-turn detection for token-budget control.
 *
 * A bare greeting ("hi", "thanks", "good morning") needs NONE of the agent's
 * heavy machinery — yet every request otherwise ships the full tool catalog
 * (~8k tokens of schemas) AND gathers every volatile memory block (identity +
 * knowledge + experience + skills + digest, up to ~8k more, plus a dozen SQLite
 * queries). That is why a single "hi" was costing 30–40k input tokens.
 *
 * {@link isTrivialTurn} identifies those turns so the caller can:
 *   • skip GATHERING the knowledge/experience/skill blocks (keep identity +
 *     digest) — the retrieval blocks are supplementary and still pullable on
 *     demand via `search_knowledge`, so nothing is lost; and
 *   • ship only the small {@link CORE_TOOL_NAMES} set on a FRESH trivial first
 *     turn instead of all ~59 tools — a greeting is answered in one text turn
 *     with no tools, and the full catalog returns the instant the conversation
 *     becomes substantive.
 *
 * The detector is deliberately CONSERVATIVE: it returns true ONLY for short,
 * unmistakable greeting/smalltalk/acknowledgement input. Anything with a task
 * verb, a path/URL/code, a file extension, or more than a few words is treated
 * as a real request (full tools + full memory). Erring toward "not trivial" is
 * the safe direction — a false negative just keeps the old behavior, while the
 * core-tool set (which still includes file/search/shell/web/memory tools) is a
 * safety net for the rare borderline case.
 *
 * Pure — no I/O, no services — so it is trivially unit-testable.
 */

/** Single-token greetings / acknowledgements (matched case-insensitively). */
const GREETING_WORDS = new Set([
  'hi', 'hii', 'hiii', 'hey', 'heya', 'hello', 'helo', 'hullo', 'yo', 'sup',
  'wassup', 'wsup', 'hola', 'hiya', 'howdy', 'greetings', 'morning', 'evening',
  'afternoon', 'thanks', 'thx', 'thankyou', 'ty', 'tysm', 'cheers', 'ok', 'okay',
  'k', 'kk', 'cool', 'nice', 'great', 'awesome', 'perfect', 'np', 'yw',
  'welcome', 'good', 'fine', 'yes', 'yep', 'yeah', 'yup', 'no', 'nope', 'nah',
  'lol', 'haha', 'hehe', 'hmm', 'oh', 'ah', 'ping'
])

/** Whole-phrase greetings/smalltalk that span a few words. */
const GREETING_PHRASES: RegExp[] = [
  /^(hi|hii|hey|heya|hello|helo|yo|hiya|howdy|sup|greetings)\s+(there|codexa|jarvis|friday|buddy|man|bro|dude|mate|pal|assistant)$/,
  /^good\s+(morning|afternoon|evening|night|day)$/,
  /^(thank you|thanks a lot|thanks so much|thank you so much|many thanks|thanks again|thank u)$/,
  /^how('?s| is| are)\s+(it going|you|you doing|things|u|ya|it)$/,
  /^(what'?s up|whats up|wassup|how'?s life|how goes it)$/,
  /^(are you|you)\s+(there|awake|up|online|ready|listening)$/,
  /^(nice|good|great)\s+to\s+(meet|see)\s+you$/,
  /^(no problem|not a problem|all good|sounds good|got it|makes sense|will do)$/,
  /^good\s+(to know|stuff)$/
]

/** Max characters a trivial turn may have — real requests run longer. */
const TRIVIAL_MAX_CHARS = 40
/** Max words a trivial turn may have — greetings are short. */
const TRIVIAL_MAX_WORDS = 4
/**
 * Signals of a REAL request that immediately disqualify a turn from "trivial":
 * a path/URL/code punctuation, or a filename extension. Kept intentionally
 * broad — when in doubt, treat as a real request (full tools + memory).
 */
const NON_TRIVIAL_SIGNAL = /[/\\`$@#{}<>|=*]|https?:|www\.|\.\w{2,4}\b/

/**
 * True when `prompt` is an unmistakable greeting / acknowledgement / smalltalk
 * turn that needs neither the full tool catalog nor the retrieval memory blocks.
 * Conservative by construction (see the module doc): a false result is always
 * safe (it just preserves the previous full-context behavior).
 */
export function isTrivialTurn(prompt: string): boolean {
  const raw = (prompt ?? '').trim()
  if (!raw || raw.length > TRIVIAL_MAX_CHARS) return false
  const lower = raw.toLowerCase()
  // A path/URL/code/extension is a real request, never a greeting.
  if (NON_TRIVIAL_SIGNAL.test(lower)) return false
  // Tokenize on non-word chars (keep apostrophes for "what's"/"how's").
  const words = lower.replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/).filter(Boolean)
  if (words.length === 0 || words.length > TRIVIAL_MAX_WORDS) return false
  const joined = words.join(' ')
  // Every word is a known greeting/ack token (covers "ok thanks", "hi hi", "yo sup").
  if (words.every((w) => GREETING_WORDS.has(w))) return true
  // Or the whole phrase matches a known smalltalk pattern.
  return GREETING_PHRASES.some((re) => re.test(joined))
}

/**
 * The small set of lightweight tools offered on a FRESH trivial first turn in
 * place of the full ~59-tool catalog. A greeting needs none of these, but they
 * are a functional safety net if the detector ever misfires on a borderline
 * short request: read/inspect files, search the codebase, run a command, search
 * the web, and recall/save memory — WITHOUT the token-heavy desktop, browser,
 * messaging, document, and orchestration surfaces (which a greeting never
 * needs, and which return in full the moment the conversation is substantive).
 */
export const CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  // files + code search
  'read_file', 'list_dir', 'search_files', 'write_file', 'edit_file',
  // shell
  'run_command',
  // web
  'parallel_web_search', 'web_extract',
  // durable memory (recall + save). The EXTENDED ops (remember_owner, forget,
  // knowledge_neighbors) are the lazy `extras` group per toolGroupOf — the single
  // source of truth — reachable via load_tools, so they are deliberately NOT
  // listed here (listing them made CORE and toolGroupOf disagree; F5).
  'search_knowledge', 'remember',
  // lightweight planning
  'write_todos',
  // the lazy tool-group loader is always available (never hide the way to reach
  // the heavier capabilities)
  'load_tools'
])
