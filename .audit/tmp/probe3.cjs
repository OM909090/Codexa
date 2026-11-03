"use strict";

// src/main/agent/context/volatileBudget.ts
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

// .audit/tmp/probe3.ts
var lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
var hits = 0;
var firstMsg = "";
for (let n = 1; n < 400; n++) {
  const text = ("\u{1F600}" + "a".repeat(n)).repeat(3);
  for (const limit of [5, 12, 25, 40, 77, 150, 333, 900]) {
    const out = fitTextToTokens(text, limit, tokenService);
    if (lone.test(out)) {
      hits++;
      if (!firstMsg) firstMsg = `n=${n} limit=${limit} out=${JSON.stringify(out.slice(0, 60))}`;
    }
  }
}
console.log("lone-surrogate hits =", hits);
console.log(firstMsg);
