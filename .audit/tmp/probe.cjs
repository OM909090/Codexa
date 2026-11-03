"use strict";

// src/main/agent/context/volatileBudget.ts
var VOLATILE_CONTEXT_BUDGET_RATIO = 0.25;
var VOLATILE_CONTEXT_BUDGET_FLOOR = 2e3;
var VOLATILE_CONTEXT_BUDGET_CEILING = 12e3;
var INITIAL_CONTEXT_TARGET = 1e4;
var INITIAL_CONTEXT_RATIO = 0.35;
var INITIAL_CONTEXT_FLOOR = 2e3;
function initialContextBudgetFor(contextWindow) {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 2e5;
  return Math.max(INITIAL_CONTEXT_FLOOR, Math.min(INITIAL_CONTEXT_TARGET, Math.floor(win * INITIAL_CONTEXT_RATIO)));
}
function volatileAllowanceFor(contextWindow, promptTokens, minCeiling = 0) {
  const base = volatileBudgetFor(contextWindow, minCeiling);
  const budget = initialContextBudgetFor(contextWindow);
  const prompt = Number.isFinite(promptTokens) && promptTokens > 0 ? Math.floor(promptTokens) : 0;
  const remaining = budget - prompt;
  return Math.min(base, Math.max(VOLATILE_CONTEXT_BUDGET_FLOOR, remaining));
}
var TRUNCATION_MARKER = "\n\u2026[summary truncated to fit the context budget]\u2026\n";
function fitTextToTokens(text, maxTokens, tokens) {
  const limit = Math.max(0, Math.floor(maxTokens));
  if (!text || tokens.countText(text) <= limit) return text;
  if (limit <= 0) return "";
  const total = tokens.countText(text);
  let chars = Math.floor(text.length * (limit / Math.max(1, total)) * 0.95);
  for (let i = 0; i < 12 && chars > 0; i++) {
    const head = Math.floor(chars * 0.4);
    const tail = chars - head;
    const out = `${text.slice(0, head)}${TRUNCATION_MARKER}${text.slice(text.length - tail)}`;
    if (tokens.countText(out) <= limit) return out;
    chars = Math.floor(chars * 0.85);
  }
  return "";
}
function volatileBudgetFor(contextWindow, minCeiling = 0) {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 2e5;
  const ratioBudget = Math.floor(win * VOLATILE_CONTEXT_BUDGET_RATIO);
  const floorForCeiling = Number.isFinite(minCeiling) && minCeiling > 0 ? minCeiling : 0;
  const ceiling = Math.max(VOLATILE_CONTEXT_BUDGET_CEILING, floorForCeiling);
  return Math.min(ceiling, Math.max(VOLATILE_CONTEXT_BUDGET_FLOOR, ratioBudget));
}

// src/shared/logger.ts
var sink = null;
var consoleOn = true;
var DEAD_CONSOLE_CODES = /* @__PURE__ */ new Set(["EIO", "EPIPE", "EBADF", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"]);
function isDeadConsoleCode(code) {
  return typeof code === "string" && DEAD_CONSOLE_CODES.has(code);
}
function toConsole(method, tag, args) {
  if (!consoleOn) return;
  try {
    console[method](tag, ...args);
  } catch (err) {
    if (isDeadConsoleCode(err?.code)) consoleOn = false;
  }
}
function emit(level, scope, args) {
  if (!sink) return;
  try {
    sink(level, scope, args);
  } catch (err) {
    void err;
  }
}
function fmt(scope) {
  return `[codexa:${scope}]`;
}
function createLogger(scope) {
  const tag = fmt(scope);
  return {
    info: (...a) => {
      toConsole("log", tag, a);
      emit("info", scope, a);
    },
    warn: (...a) => {
      toConsole("warn", tag, a);
      emit("warn", scope, a);
    },
    error: (...a) => {
      toConsole("error", tag, a);
      emit("error", scope, a);
    },
    debug: (...a) => {
      if (process.env.CODEXA_DEBUG) toConsole("debug", tag, a);
      emit("debug", scope, a);
    },
    child: (sub) => createLogger(`${scope}:${sub}`)
  };
}
var eventLog = createLogger("event");

// src/main/provider/TokenService.ts
var log = createLogger("provider:tokens");
var CHARS_PER_TOKEN_PROSE = 4;
var CHARS_PER_TOKEN_CODE = 3.1;
var CODE_PUNCTUATION_RATIO = 0.15;
var CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/g;
var TokenService = class {
  precise = null;
  /** Whether the precise-tokenizer failure has already been reported. */
  preciseFailureReported = false;
  setTokenizer(fn) {
    this.precise = fn;
    this.preciseFailureReported = false;
  }
  /**
   * Report the FIRST failure of an installed precise tokenizer. `countText` is a
   * hot path called many times per turn, so this must fire once — but it must
   * fire: after it, every token count in the app silently becomes an estimate,
   * which changes how much history and how many tool schemas fit in the context
   * window. A silent downgrade here looks like unexplained context loss later.
   */
  notePreciseFailure(err) {
    if (this.preciseFailureReported) return;
    this.preciseFailureReported = true;
    log.warn("precise tokenizer failed \u2014 falling back to the heuristic estimate for this session:", err);
  }
  countText(text) {
    if (!text) return 0;
    if (this.precise) {
      try {
        return this.precise(text);
      } catch (err) {
        this.notePreciseFailure(err);
      }
    }
    return this.estimate(text);
  }
  countJson(value) {
    let serialized;
    try {
      serialized = JSON.stringify(value) ?? "";
    } catch (err) {
      void err;
      return 50;
    }
    return this.countText(serialized);
  }
  /** The built-in heuristic: split CJK (≈1 token/char) from the rest, and pick a
   *  chars-per-token ratio for the rest by punctuation density. */
  estimate(text) {
    const cjkMatches = text.match(CJK_RE);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const rest = cjkCount > 0 ? text.replace(CJK_RE, "") : text;
    if (rest.length === 0) return cjkCount;
    let punctuation = 0;
    for (let i = 0; i < rest.length; i++) {
      const c = rest.charCodeAt(i);
      const isAlnum = c >= 48 && c <= 57 || // 0-9
      c >= 65 && c <= 90 || // A-Z
      c >= 97 && c <= 122;
      const isSpace = c === 32 || c === 9 || c === 10 || c === 13;
      if (!isAlnum && !isSpace) punctuation++;
    }
    const ratio = punctuation / rest.length > CODE_PUNCTUATION_RATIO ? CHARS_PER_TOKEN_CODE : CHARS_PER_TOKEN_PROSE;
    return cjkCount + Math.ceil(rest.length / ratio);
  }
};
var tokenService = new TokenService();

// src/main/agent/context/handoff.ts
var HANDOFF_HEADING = "## Continuing from the previous session (context handoff)";
var HANDOFF_TOKEN_BUDGET = 1100;
var MAX_CARRIED_TODOS = 12;
var MAX_CARRIED_EPISODES = 3;
function buildSessionHandoff(sources) {
  const digest = (sources.digest ?? "").trim();
  const plan = (sources.plan ?? "").trim();
  const episodes = sources.episodes ?? [];
  const sections = [];
  if (digest) sections.push(`### What happened so far
${digest}`);
  const openPlan = unfinishedPlanLines(plan);
  if (openPlan) sections.push(`### Still to do (carried over)
${openPlan}`);
  const notes = (sources.notes ?? "").trim();
  if (notes) sections.push(`### Your notes (carried over)
${notes}`);
  const recent = episodes.slice(0, MAX_CARRIED_EPISODES).map((e) => `- ${e.outcome === "end_turn" ? "\u2714" : "\u2718"} ${oneLine(e.goal, 90)} \u2014 ${oneLine(e.summary, 110)}`).filter((l) => l.trim().length > 0);
  if (recent.length > 0) sections.push(`### Recently finished tasks
${recent.join("\n")}`);
  if (sections.length === 0) return "";
  const instruction = 'This is a COMPRESSED handoff, not the transcript. The previous session hit the model context limit and was rolled into this one. Resume from "Still to do" rather than restarting, and before you state any specific from above \u2014 a path, a value, a decision, the contents of a file \u2014 RE-READ it with a tool (read_file / search_workspace / search_knowledge). Do not treat this summary as verification.';
  const budget = typeof sources.budget === "number" && Number.isFinite(sources.budget) && sources.budget > HANDOFF_TOKEN_BUDGET ? Math.floor(sources.budget) : HANDOFF_TOKEN_BUDGET;
  return renderBounded(HANDOFF_HEADING, sections, instruction, budget);
}
function unfinishedPlanLines(planBlock) {
  if (!planBlock.trim()) return "";
  const open = planBlock.split("\n").filter((l) => /^\s*-\s*\[[ ~]\]/.test(l)).slice(0, MAX_CARRIED_TODOS).map((l) => l.trim());
  return open.join("\n");
}
function oneLine(s, max) {
  const one = (s ?? "").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}\u2026` : one;
}
function renderBounded(heading, sections, instruction, budget) {
  const reserved = tokenService.countText(`${heading}

${instruction}`);
  const bodyBudget = Math.max(0, budget - reserved);
  const kept = [];
  let spent = 0;
  for (const section of sections) {
    const cost = tokenService.countText(section);
    if (spent + cost <= bodyBudget) {
      kept.push(section);
      spent += cost;
      continue;
    }
    const room = bodyBudget - spent;
    if (room >= 40) {
      const fitted = fitTextToTokens(section, room - 6, tokenService) || truncateToTokens(section, room - 6);
      kept.push(`${fitted}
\u2026 [truncated]`);
    }
    break;
  }
  return [heading, ...kept, instruction].join("\n\n");
}
function truncateToTokens(text, maxTokens) {
  if (maxTokens <= 0) return "";
  if (tokenService.countText(text) <= maxTokens) return text;
  let out = text.slice(0, Math.max(1, maxTokens * 4));
  for (let i = 0; i < 24 && out.length > 1 && tokenService.countText(out) > maxTokens; i++) {
    out = out.slice(0, Math.floor(out.length * 0.75));
  }
  return out.trimEnd();
}

// src/main/agent/context/triviality.ts
var GREETING_WORDS = /* @__PURE__ */ new Set([
  "hi",
  "hii",
  "hiii",
  "hey",
  "heya",
  "hello",
  "helo",
  "hullo",
  "yo",
  "sup",
  "wassup",
  "wsup",
  "hola",
  "hiya",
  "howdy",
  "greetings",
  "morning",
  "evening",
  "afternoon",
  "thanks",
  "thx",
  "thankyou",
  "ty",
  "tysm",
  "cheers",
  "ok",
  "okay",
  "k",
  "kk",
  "cool",
  "nice",
  "great",
  "awesome",
  "perfect",
  "np",
  "yw",
  "welcome",
  "good",
  "fine",
  "yes",
  "yep",
  "yeah",
  "yup",
  "no",
  "nope",
  "nah",
  "lol",
  "haha",
  "hehe",
  "hmm",
  "oh",
  "ah",
  "ping"
]);
var GREETING_PHRASES = [
  /^(hi|hii|hey|heya|hello|helo|yo|hiya|howdy|sup|greetings)\s+(there|codexa|jarvis|friday|buddy|man|bro|dude|mate|pal|assistant)$/,
  /^good\s+(morning|afternoon|evening|night|day)$/,
  /^(thank you|thanks a lot|thanks so much|thank you so much|many thanks|thanks again|thank u)$/,
  /^how('?s| is| are)\s+(it going|you|you doing|things|u|ya|it)$/,
  /^(what'?s up|whats up|wassup|how'?s life|how goes it)$/,
  /^(are you|you)\s+(there|awake|up|online|ready|listening)$/,
  /^(nice|good|great)\s+to\s+(meet|see)\s+you$/,
  /^(no problem|not a problem|all good|sounds good|got it|makes sense|will do)$/,
  /^good\s+(to know|stuff)$/
];
var TRIVIAL_MAX_CHARS = 40;
var TRIVIAL_MAX_WORDS = 4;
var NON_TRIVIAL_SIGNAL = /[/\\`$@#{}<>|=*]|https?:|www\.|\.\w{2,4}\b/;
function isTrivialTurn(prompt) {
  const raw = (prompt ?? "").trim();
  if (!raw || raw.length > TRIVIAL_MAX_CHARS) return false;
  const lower = raw.toLowerCase();
  if (NON_TRIVIAL_SIGNAL.test(lower)) return false;
  const words = lower.replace(/[^a-z0-9'\s]/g, " ").split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > TRIVIAL_MAX_WORDS) return false;
  const joined = words.join(" ");
  if (words.every((w) => GREETING_WORDS.has(w))) return true;
  return GREETING_PHRASES.some((re) => re.test(joined));
}

// .audit/tmp/probe.ts
var t = (s) => tokenService.countText(s);
console.log("--- A: fitTextToTokens budget conformance ---");
var mk = (n) => "x".repeat(n);
for (const limit of [10, 50, 100, 500, 1e3, 3e3]) {
  const text = mk(limit * 6);
  const out = fitTextToTokens(text, limit, tokenService);
  console.log(`limit=${limit} inTok=${t(text)} outTok=${t(out)} within=${t(out) <= limit}`);
}
console.log("\n--- B: fitTextToTokens head/tail integrity ---");
var prose = "HEAD_MARKER_" + mk(200) + "_TAIL_MARKER";
var outB = fitTextToTokens(prose, 20, tokenService);
console.log("out=", JSON.stringify(outB));
console.log("keeps head:", outB.includes("HEAD_MARKER"), "keeps tail:", outB.includes("TAIL_MARKER"));
console.log("\n--- C: handoff budget conformance ---");
var handoff = buildSessionHandoff({ digest: mk(4e3), budget: 1100 });
console.log("handoff tokens =", t(handoff), "budget = 1100, within =", t(handoff) <= 1100);
var handoff2 = buildSessionHandoff({ digest: mk(4e3), budget: 5e3 });
console.log("handoff(5000) tokens =", t(handoff2), "within =", t(handoff2) <= 5e3);
console.log("\n--- D: volatileAllowanceFor vs volatileBudgetFor (large window) ---");
for (const win of [2e5, 1e6]) {
  const vb = volatileBudgetFor(win);
  const allow = volatileAllowanceFor(win, 5300);
  console.log(`win=${win} volatileBudgetFor=${vb} allowance(prompt=5300)=${allow}`);
}
console.log("\n--- E: triviality false positives ---");
for (const s of ["ok", "yes", "no", "done", "sure", "go on", "continue", "thanks", "k", "good", "fine", "nice", "cool", "great", "yep", "nope"]) {
  console.log(JSON.stringify(s), "->", isTrivialTurn(s));
}
