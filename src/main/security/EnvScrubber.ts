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
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  // JWT: three base64url segments separated by dots
  /^eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
  // URLs with credentials embedded
  /^[a-z][a-z0-9+.-]*:\/\/[^@/]+:[^@/]+@/i,
  // AWS-style keys: AKIA followed by 16 alphanum chars
  /^AKIA[0-9A-Z]{16}$/,
  // Long hex string (likely a hash/secret)
  /^[0-9a-f]{40,}$/i,
  // Generic high-entropy base64 (>40 chars, no spaces)
  /^[A-Za-z0-9+/=_-]{40,}$/
]

/** True when an env var name looks like it holds a credential. */
export function isSecretEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (SECRET_EXACT.has(upper)) return true
  if (SECRET_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true
  return upper.split(/[_-]+/).some((seg) => SECRET_SEGMENTS.has(seg))
}

/** True when a value looks like it contains a credential (heuristic). */
export function isSecretEnvValue(value: string): boolean {
  // Skip short values (unlikely to be secrets) and very long values
  // (likely PATH-style or serialized data, not atomic secrets).
  if (value.length < 20 || value.length > 2048) return false
  // Skip values with spaces (likely human-readable, not secrets).
  if (value.includes(' ')) return false
  return SECRET_VALUE_PATTERNS.some((re) => re.test(value))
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
const TEXT_SECRET_PATTERNS: readonly RegExp[] = [
  // Known provider token prefixes — highest-confidence, redact unconditionally.
  // Allow dashed segments so modern OpenAI keys (sk-proj-…, sk-svcacct-…) and
  // sk-or-v1-… / sk-ant-… are all caught, not just the pre-dash prefix.
  /\bsk-(?:proj|svcacct|admin|or-v1|ant)?-?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  // JWTs.
  /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  // URLs with embedded credentials.
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s@/]+:[^\s@/]+@[^\s]+/gi,
  // "<credential-word> ... = / : <longish value>" on one line.
  /\b(?:password|passwd|secret|api[_\s-]?key|access[_\s-]?token|bearer|private[_\s-]?key)\b\s*[:=]\s*\S{6,}/gi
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
  for (const re of TEXT_SECRET_PATTERNS) {
    out = out.replace(re, '[redacted secret]')
  }
  return out
}
