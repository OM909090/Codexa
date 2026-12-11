/**
 * Secret-shaped environment scrubbing for child processes the AGENT spawns
 * (shell tool commands, MCP servers). The parent process env commonly carries
 * exported credentials (API keys, tokens, cloud creds) that a prompt-injected
 * model could exfiltrate with a single `env` / `printenv`. Children that act
 * on behalf of the model get a copy of the env with secret-shaped keys
 * removed; explicitly user-configured env (e.g. an MCP server's own API key)
 * is applied AFTER scrubbing and therefore preserved.
 *
 * User-facing terminals (TerminalService) intentionally do NOT use this —
 * that shell belongs to the human.
 *
 * Hardening:
 *   - Expanded segment detection (PRIVATE, CERT, PEM, RSA, etc.)
 *   - Exact-match list for well-known credential variables.
 *   - Heuristic value scanning: detects values that look like secrets
 *     (high-entropy base64, long hex strings, JWTs) even when the key name
 *     doesn't match a known pattern.
 *   - Connection string detection (URLs with embedded credentials).
 */

/** Key name segments that mark a variable as a secret. Matched on exact
 *  `_`/`-`-separated segments so `AUTHOR`/`KEYBOARD` never false-positive. */
const SECRET_SEGMENTS: ReadonlySet<string> = new Set([
  'KEY',
  'APIKEY',
  'SECRET',
  'TOKEN',
  'PASSWORD',
  'PASSWD',
  'CREDENTIAL',
  'CREDENTIALS',
  'AUTH',
  'BEARER',
  'PRIVATE',
  'CERT',
  'CERTIFICATE',
  'PEM',
  'RSA',
  'DSA',
  'ECDSA',
  'SIGNING',
  'ENCRYPTION',
  'HMAC',
  'HASH',
  'SALT'
])

/** Whole variable names that are secrets without matching the segment rule. */
const SECRET_EXACT: ReadonlySet<string> = new Set([
  'AWS_SESSION_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_API_KEY',
  'NPM_CONFIG__AUTHTOKEN',
  'NPM_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'DOCKER_AUTH_CONFIG',
  'DOCKER_PASSWORD',
  'KUBECONFIG',
  'KUBE_TOKEN',
  'VAULT_TOKEN',
  'VAULT_ROLE_ID',
  'VAULT_SECRET_ID',
  'DATABASE_URL',
  'REDIS_URL',
  'MONGODB_URI',
  'POSTGRES_PASSWORD',
  'MYSQL_PASSWORD',
  'PGPASSWORD',
  'AZURE_CLIENT_SECRET',
  'AZURE_TENANT_ID',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'SENDGRID_API_KEY',
  'TWILIO_AUTH_TOKEN',
  'SLACK_TOKEN',
  'SLACK_WEBHOOK_URL',
  'DISCORD_TOKEN',
  'TELEGRAM_BOT_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'HUGGINGFACE_TOKEN',
  'SENTRY_DSN',
  'DATADOG_API_KEY',
  'NEWRELIC_LICENSE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'FIREBASE_TOKEN',
  'VERCEL_TOKEN',
  'NETLIFY_AUTH_TOKEN',
  'HEROKU_API_KEY',
  'DIGITALOCEAN_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'SSH_PRIVATE_KEY',
  'GPG_PRIVATE_KEY',
  'ENCRYPTION_KEY',
  'MASTER_KEY',
  'SIGNING_KEY',
  'JWT_SECRET',
  'SESSION_SECRET',
  'COOKIE_SECRET'
])

/**
 * Prefixes that mark entire variable families as secrets regardless of the
 * segment split (e.g. AZURE_*, GCP_*).
 */
const SECRET_PREFIXES: readonly string[] = [
  'AZURE_',
  'GCP_',
  'GCLOUD_',
  'FIREBASE_',
  'SUPABASE_'
]

/**
 * Heuristic: values that look like secrets even when the key doesn't match.
 * Detects:
 *   - Long base64 strings (>32 chars, typical of API keys)
 *   - Hex strings (>40 chars, typical of SHA hashes used as secrets)
 *   - JWT tokens (three dot-separated base64 segments)
 *   - URLs with embedded credentials (user:pass@host)
 */
/**
 * PEM private key / key-block markers. Checked BEFORE the length and whitespace
 * early-returns in `isSecretEnvValue` because PEM blocks contain spaces in
 * `-----BEGIN PRIVATE KEY-----` and 4096-bit RSA keys exceed 2048 characters.
 */
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/

/**
 * High-confidence structured secret value patterns that never collide with
 * ordinary POSIX filesystem paths.
 */
const STRUCTURED_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  // JWT: three base64url segments separated by dots
  /^eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
  // URLs with credentials embedded
  /^[a-z][a-z0-9+.-]*:\/\/[^@/]+:[^@/]+@/i,
  // AWS-style keys: AKIA followed by 16 alphanum chars
  /^AKIA[0-9A-Z]{16}$/
]

/** Generic high-entropy base64/token heuristic (>= 40 chars, no spaces). */
const GENERIC_BASE64_SECRET_RE = /^[A-Za-z0-9+/=_-]{40,}$/

/** Pure hexadecimal strings (e.g., 40-char git SHA-1 or 64-char SHA-256 commit/artifact hashes). */
const PURE_HEX_RE = /^[0-9a-f]+$/i

/**
 * Matches an absolute POSIX filesystem path (e.g.
 * `/home/developer/.nvm/versions/node/v22/bin`, `/run/user/1000/pulse/native`)
 * so toolchain environment variables like `XDG_RUNTIME_DIR`, `NVM_BIN`, or
 * `VIRTUAL_ENV` are not misclassified as base64 secrets when >= 40 chars.
 */
const POSIX_PATH_RE = /^\/(?:[A-Za-z0-9._@+-]+\/)+[A-Za-z0-9._@+-]*$/

/**
 * True when a 40+ char token candidate has mixed character classes and enough
 * distinct symbols to look like a real secret rather than a git SHA-1/SHA-256
 * hex hash or repeated placeholder string.
 */
function hasHighEntropyTokenShape(value: string): boolean {
  if (PURE_HEX_RE.test(value)) return false
  let classes = 0
  if (/[a-z]/.test(value)) classes++
  if (/[A-Z]/.test(value)) classes++
  if (/[0-9]/.test(value)) classes++
  if (/[+/=_-]/.test(value)) classes++
  if (classes < 3) return false
  return new Set(value).size >= 12
}

/** True when an env var name looks like it holds a credential. */
export function isSecretEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (SECRET_EXACT.has(upper)) return true
  if (SECRET_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true
  return upper.split(/[_-]+/).some((seg) => SECRET_SEGMENTS.has(seg))
}

/** True when a value looks like it contains a credential (heuristic). */
export function isSecretEnvValue(value: string): boolean {
  // Multi-line or single-line PEM private keys contain spaces and often exceed
  // 2048 chars (e.g. 4096-bit RSA), so detect them BEFORE the length/space gates.
  if (PEM_PRIVATE_KEY_RE.test(value)) return true
  // Skip short values (unlikely to be secrets) and very long values
  // (likely PATH-style or serialized data, not atomic secrets).
  if (value.length < 20 || value.length > 2048) return false
  // Skip values with spaces (likely human-readable, not secrets).
  if (value.includes(' ')) return false
  if (STRUCTURED_SECRET_VALUE_PATTERNS.some((re) => re.test(value))) return true
  // Avoid false positives on absolute POSIX paths (which contain `/` but no
  // base64 `+` or `=` characters).
  if (POSIX_PATH_RE.test(value) && !value.includes('+') && !value.includes('=')) {
    return false
  }
  return GENERIC_BASE64_SECRET_RE.test(value) && hasHighEntropyTokenShape(value)
}

/**
 * Return a copy of `env` with secret-shaped variables removed and undefined
 * values dropped. Everything else (PATH, HOME, locale, toolchain config…)
 * passes through so builds and installs keep working.
 *
 * When `strictValues` is true (default), values that heuristically look like
 * secrets are also removed even if the key name doesn't match. This catches
 * custom-named vars like `MY_THING=sk-proj-abc...`.
 */
export function scrubSecretEnv(
  env: NodeJS.ProcessEnv = process.env,
  strictValues = true
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (isSecretEnvKey(key)) continue
    if (strictValues && isSecretEnvValue(value)) continue
    out[key] = value
  }
  return out
}

/**
 * Returns a list of keys that would be scrubbed from the given env.
 * Useful for diagnostics and audit logging.
 */
export function listScrubbed(env: NodeJS.ProcessEnv = process.env): string[] {
  const scrubbed: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (isSecretEnvKey(key) || isSecretEnvValue(value)) {
      scrubbed.push(key)
    }
  }
  return scrubbed
}

/**
 * Global-flagged variants of the secret-value shapes above, for finding a
 * secret-shaped SUBSTRING inside a larger block of free text (tool output,
 * file contents, subagent summaries) rather than matching a whole string.
 * Kept separate from `SECRET_VALUE_PATTERNS` because a global regex is
 * stateful (`lastIndex`) and must not be shared with the whole-string checks.
 */
const REDACTED = '[redacted secret]'

/**
 * A pattern plus the replacement to substitute for a match. Most patterns match
 * only the secret itself, so they replace the whole span; the key/value forms
 * capture the key so it survives (`"apiKey": "[redacted secret]"` is far more
 * diagnosable than a bare marker, and it keeps a redacted JSON blob parseable).
 */
const TEXT_SECRET_PATTERNS: readonly { re: RegExp; with: string }[] = [
  // Known provider token prefixes — highest-confidence, redact unconditionally.
  // Allow dashed segments so modern OpenAI keys (sk-proj-…, sk-svcacct-…) and
  // sk-or-v1-… / sk-ant-… are all caught, not just the pre-dash prefix.
  { re: /\bsk-(?:proj|svcacct|admin|or-v1|ant)?-?[A-Za-z0-9_-]{16,}\b/g, with: REDACTED },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, with: REDACTED },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, with: REDACTED },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, with: REDACTED },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, with: REDACTED },
  // NVIDIA NIM / build.nvidia.com keys. This app ships an NVIDIA provider, so
  // its own key shape has to be in the list.
  { re: /\bnvapi-[A-Za-z0-9_-]{16,}\b/g, with: REDACTED },
  // Remaining provider families this app can be pointed at, plus the common
  // hosting/CI tokens a shell tool is most likely to encounter in a repo.
  // These were missing, so an xAI / Groq / HuggingFace / Supabase key was
  // written to the log verbatim while an OpenAI key next to it was redacted.
  { re: /\bxai-[A-Za-z0-9_-]{16,}\b/g, with: REDACTED },
  { re: /\bgsk_[A-Za-z0-9_-]{20,}\b/g, with: REDACTED },
  { re: /\bhf_[A-Za-z0-9]{20,}\b/g, with: REDACTED },
  { re: /\bsbp_[A-Za-z0-9]{20,}\b/g, with: REDACTED },
  { re: /\br8_[A-Za-z0-9]{20,}\b/g, with: REDACTED },
  { re: /\bglpat-[A-Za-z0-9_-]{16,}\b/g, with: REDACTED },
  { re: /\bshp(?:at|ca|ss)_[A-Fa-f0-9]{24,}\b/g, with: REDACTED },
  { re: /\bdop_v1_[A-Fa-f0-9]{32,}\b/g, with: REDACTED },
  { re: /\bnpm_[A-Za-z0-9]{30,}\b/g, with: REDACTED },
  { re: /\bfigd_[A-Za-z0-9_-]{20,}\b/g, with: REDACTED },
  { re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, with: REDACTED },
  { re: /\bwhsec_[A-Za-z0-9+/=]{20,}\b/g, with: REDACTED },
  { re: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, with: REDACTED },
  { re: /\bya29\.[A-Za-z0-9_-]{20,}\b/g, with: REDACTED },
  { re: /\bATATT[A-Za-z0-9_\-=]{20,}\b/g, with: REDACTED },
  // Telegram bot tokens: "<bot id>:<35-char secret>". This app runs a Telegram
  // bridge, so this token is genuinely present in its config and logs.
  { re: /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/g, with: REDACTED },
  // Multi-line PEM private key blocks (RSA, EC, OPENSSH, DSA, ENCRYPTED, PGP).
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    with: REDACTED
  },
  // Truncated or JSON-escaped single-line PEM private key headers.
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[^\s"']*/g,
    with: REDACTED
  },
  // JWTs.
  { re: /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, with: REDACTED },
  // Space-separated HTTP `Authorization: Bearer <opaque-token>` headers.
  // Preserves `Bearer ` so logs stay diagnosable while scrubbing the credential.
  {
    re: /\b(Bearer[ \t]+)(?!\[redacted secret\])[A-Za-z0-9._~+/=-]{16,}(?=\s|$|["',;)\]}])/gi,
    with: `$1${REDACTED}`
  },
  // URLs with embedded credentials.
  { re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s@/]+:[^\s@/]+@[^\s]+/gi, with: REDACTED },
  // QUOTED key → value, i.e. JSON / YAML / JS object literals:
  //   "apiKey": "nvapi-…"     'api_key' => 'secret'     "token": "…"
  // This case was previously MISSED entirely: the unquoted pattern below requires
  // the `:`/`=` to follow the key word immediately, and in JSON the closing quote
  // sits between them. That made every settings file, API payload and error body
  // in a log a plaintext credential leak.
  {
    re: /(["'](?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|auth|private[_-]?key|bot[_-]?token)["']\s*[:=]>?\s*)(["'])[^"']{6,}\2/gi,
    with: `$1$2${REDACTED}$2`
  },
  // "<credential-word> ... = / : <longish value>" on one line (unquoted form).
  {
    re: /\b(?:password|passwd|secret|api[_\s-]?key|access[_\s-]?token|bearer|private[_\s-]?key)\b\s*[:=]\s*\S{6,}/gi,
    with: REDACTED
  }
]

/**
 * Redact secret-shaped substrings from a block of free text before it is
 * persisted, forwarded to another agent, or sent off-device. Unlike
 * `scrubSecretEnv` (which drops whole env entries), this operates on
 * arbitrary text — e.g. a subagent's tool-result content or final summary —
 * and replaces only the matched span, leaving surrounding text intact.
 *
 * Intentionally conservative (known token shapes + explicit key=value pairs)
 * to avoid mangling ordinary text; it is defense-in-depth alongside the
 * explicit `remember`-tool boundary and the knowledge-graph `looksSecret`
 * check, not a substitute for keeping secrets out of tool-visible context.
 */
export function redactSecretsInText(text: string): string {
  if (!text) return text
  let out = text
  for (const { re, with: replacement } of TEXT_SECRET_PATTERNS) {
    // `re` is global and therefore stateful. `String.replace` with a /g regex
    // resets `lastIndex` itself, so no manual reset is needed here — but the
    // patterns must never be shared with a `.test()` caller for that reason.
    out = out.replace(re, replacement)
  }
  return out
}
