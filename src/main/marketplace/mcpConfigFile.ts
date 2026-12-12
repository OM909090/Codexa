import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readSync, statSync, openSync, closeSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { McpInstallSpec } from '@shared/ipc'
import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import { dataDir } from '../core/paths'

/**
 * `mcp-servers.json` — the owner-facing "registered MCP servers" file.
 *
 * Historically the agent could only register an MCP server by editing this
 * file by hand (or asking a CLI to). Nothing in the app ever read it, so the
 * entry was invisible to the Marketplace, to `mcp:list`, and to the boot
 * reconnect, and the agent concluded the tool "cannot be loaded" even though
 * the file was perfectly valid JSON.
 *
 * This module is the single reader/normalizer for that file. It is pure with
 * respect to the rest of the app: no store, no bus, no I/O beyond one read.
 * `MarketplaceService` decides what to do with the parsed entries.
 *
 * Accepted shapes (both are what real configs look like):
 *   1. an array of server objects — the shape `~/.config/codexa/mcp-servers.json`
 *      ships with;
 *   2. an object with a `servers` or `mcpServers` array — the shape VS Code,
 *      Claude Desktop and most MCP docs use.
 *
 * A missing file is NOT an error (it is simply "no config-registered servers").
 * A present-but-broken file IS an error, reported with the parser's message so
 * the owner sees "Unexpected token … at position …" instead of a silent empty
 * list.
 */

export interface McpConfigFileEntry {
  /** The id as written in the file (before normalization). */
  rawId: string
  /** Sanitized, selector-safe id used as the marketplace record id. */
  id: string
  name: string
  description?: string
  enabled: boolean
  /** stdio launch spec. */
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  /** remote (Streamable HTTP) endpoint. */
  url?: string
  headers?: Record<string, string>
  /** Workspace scoping; absent ⇒ every workspace. */
  workspaces?: WorkspaceId[]
  /** admission control, mirrors McpInstallSpec. */
  explicitLoad?: boolean
  toolAllow?: string[]
  toolDeny?: string[]
  toolReadOnly?: string[]
}

export interface McpConfigFileParse {
  entries: McpConfigFileEntry[]
  /** Human-readable problems, one per rejected/skipped entry, plus at most one fatal (parse) error. */
  errors: string[]
  path: string
}

const MAX_FILE_BYTES = 512 * 1024
const MAX_ENTRIES = 200
const MAX_ARGS = 200
const MAX_ENV_KEYS = 64
const MAX_LIST = 500

/** Where the app looks for the file. */
export function mcpConfigFilePath(): string {
  return join(dataDir(), 'mcp-servers.json')
}

/**
 * Normalize a config id into the id rules the rest of the app assumes:
 * selector-safe (`mcp:<server>` must match `[a-z0-9_-]+`), bounded, and always
 * present. Deterministic: the same raw id always yields the same normalized id,
 * so re-importing never duplicates a row. Ids that already conform (e.g.
 * `shotcut`, `ws-gmail`) pass through unchanged; anything else is slugified
 * (spaces/parens/dots collapse) rather than suffixed, so the row an owner seen
 * in the list is the row they named. Empty/whitespace ids fall back to a hash.
 */
export function normalizeConfigServerId(raw: string): string {
  const trimmed = (raw ?? '').trim()
  let slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  if (!slug) slug = `srv-${createHash('sha1').update(trimmed).digest('hex').slice(0, 8)}`
  if (!/^[a-z0-9_-]/.test(slug)) slug = `srv-${slug}`
  return slug.slice(0, 64)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asStringArray(value: unknown, limit: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((v): v is string => typeof v === 'string').slice(0, limit)
  return out
}

function asStringRecord(value: unknown, limit: number): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  let n = 0
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (n >= limit) break
    if (typeof v !== 'string') continue
    out[k] = v
    n += 1
  }
  return Object.keys(out).length > 0 ? out : {}
}

function asWorkspaces(value: unknown): WorkspaceId[] | undefined {
  const list = asStringArray(value, 8)
  if (!list) return undefined
  const valid = list.filter(isWorkspaceId)
  return valid.length > 0 ? [...new Set(valid)] : undefined
}

function asBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function readShebang(file: string): string | undefined {
  try {
    const fd = openSync(file, 'r')
    try {
      const buf = Buffer.alloc(256)
      const n = readSync(fd, buf, 0, buf.length, 0)
      const first = buf.subarray(0, n).toString('utf8').split('\n', 1)[0] ?? ''
      return first.startsWith('#!') ? first.slice(2).trim() : undefined
    } finally {
      closeSync(fd)
    }
  } catch (err) {
    void err
    return undefined
  }
}

/**
 * Normalize a config-file launch command through its shebang so a config that
 * names an INSTALLED SCRIPT whose shebang is `node`/`python3` still spawns the
 * interpreter (the command allow-list only permits launcher names, not absolute
 * script paths). Without this, `"command": "/home/om/.npm-global/bin/flow-auto-mcp"`
 * — exactly what the live `mcp-servers.json` contains — is refused with
 * "absolute command path is not allowed" even though the binary is an ordinary
 * Node entrypoint. The normalization happens HERE, at import, so the persisted
 * record launches through an allow-listed interpreter with the absolute script
 * as its argument.
 *
 * Returns `{ command, args }` or `undefined` when the command does not exist and
 * has no discernible interpreter (the caller keeps the entry disabled and says so).
 */
export function normalizeLaunchCommand(
  command: string | undefined,
  args: string[] | undefined
): { command: string; args: string[] } | undefined {
  const cmd = (command ?? '').trim()
  if (!cmd) return undefined
  // Already a bare allow-listed name — leave it alone.
  if (!cmd.startsWith('/') && !cmd.startsWith('.')) {
    return { command: cmd, args: [...(args ?? [])] }
  }
  const shebang = readShebang(cmd)
  const allowed = new Set(['node', 'npx', 'uvx', 'uv', 'python', 'python3'])
  if (shebang) {
    const tokens = shebang.split(/\s+/).filter(Boolean)
    const first = (tokens[0] ?? '').split('/').pop() ?? ''
    if (allowed.has(first)) {
      // `#!/usr/bin/env node` (no path component) ⇒ node; `#!/path/node` ⇒ node.
      return { command: first, args: [cmd, ...(args ?? [])] }
    }
    // `env X y` form: `#!/usr/bin/env NODE_OPTIONS=… python3` — rare; take the first
    // bare token that is an allow-listed launcher.
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]
      if (!tok) continue
      const t = tok.split('=').pop() ?? ''
      const bare = t.split('/').pop() ?? t
      if (allowed.has(bare)) return { command: bare, args: [cmd, ...(args ?? [])] }
    }
  }
  // No usable shebang (e.g. a binary, a missing file): only trust it when it is
  // itself an allow-listed interpreter name spelled as a path.
  {
    const bare = basename(cmd)
    if (allowed.has(bare)) return { command: bare, args: [...(args ?? [])] }
  }
  // Plain absolute binary we cannot launch (Serves no purpose running an unknown
  // path) — return undefined so the caller refuses the entry with a clear reason.
  return undefined
}

function toEntry(raw: unknown, index: number, errors: string[]): McpConfigFileEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`entry #${index + 1}: expected an object — skipped`)
    return undefined
  }
  const obj = raw as Record<string, unknown>
  const rawId = asString(obj.id) ?? asString(obj.name)
  if (!rawId) {
    errors.push(`entry #${index + 1}: no \`id\` or \`name\` — skipped`)
    return undefined
  }
  const command = asString(obj.command)
  const url = asString(obj.url)
  if (!command && !url) {
    errors.push(`"${rawId}": no \`command\` or \`url\` — skipped`)
    return undefined
  }
  let launch: { command: string; args: string[] } | undefined
  if (command) {
    const normalized = normalizeLaunchCommand(command, asStringArray(obj.args ?? obj.arguments, MAX_ARGS))
    if (!normalized) {
      errors.push(`"${rawId}": command "${command}" is not an allow-listed launcher and has no node/python shebang — not imported`)
      return undefined
    }
    launch = { command: normalized.command, args: normalized.args }
  }
  const enabled = asBool(obj.enabled) ?? true
  const env = asStringRecord(obj.env, MAX_ENV_KEYS)
  const headers = asStringRecord(obj.headers, 16)
  const description = asString(obj.description)
  const cwd = asString(obj.cwd)
  const entry: McpConfigFileEntry = {
    rawId,
    id: normalizeConfigServerId(rawId),
    name: asString(obj.name) ?? rawId,
    ...(description ? { description } : {}),
    enabled,
    ...(launch ? { command: launch.command, args: launch.args } : {}),
    ...(env ? { env } : {}),
    ...(cwd ? { cwd } : {}),
    ...(url ? { url } : {}),
    ...(headers ? { headers } : {})
  }
  const workspaces = asWorkspaces(obj.workspaces)
  if (workspaces) entry.workspaces = workspaces
  const explicitLoad = asBool(obj.explicitLoad)
  if (explicitLoad !== undefined) entry.explicitLoad = explicitLoad
  const toolAllow = asStringArray(obj.toolAllow, MAX_LIST)
  if (toolAllow) entry.toolAllow = toolAllow
  const toolDeny = asStringArray(obj.toolDeny, MAX_LIST)
  if (toolDeny) entry.toolDeny = toolDeny
  const toolReadOnly = asStringArray(obj.toolReadOnly, MAX_LIST)
  if (toolReadOnly) entry.toolReadOnly = toolReadOnly
  return entry
}

function rawEntries(parsed: unknown): { list: unknown[]; shape: string } | { error: string } {
  if (Array.isArray(parsed)) return { list: parsed, shape: 'array' }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    for (const key of ['servers', 'mcpServers', 'mcp_servers'] as const) {
      const value = obj[key]
      if (Array.isArray(value)) return { list: value, shape: key }
    }
    return { error: 'expected an array of servers, or an object with a `servers`/`mcpServers` array' }
  }
  return { error: 'expected an array of servers, or an object with a `servers`/`mcpServers` array' }
}

/**
 * Read and normalize the config file. Never throws: an unreadable or malformed
 * file yields `entries: []` plus a single `errors` entry describing why.
 * `pathOverride` lets callers point at another file (tests); passing the
 * {@link DISABLED_CONFIG_PATH} sentinel disables the import entirely.
 */
/** Pass as `pathOverride` to skip reading any config file. */
export const DISABLED_CONFIG_PATH = '__disabled__'

export function readMcpConfigFile(pathOverride?: string): McpConfigFileParse {
  const path = pathOverride ?? mcpConfigFilePath()
  if (path === DISABLED_CONFIG_PATH) return { entries: [], errors: [], path: '(disabled)' }
  if (!existsSync(path)) return { entries: [], errors: [], path }
  let text: string
  try {
    const stat = statSync(path)
    if (stat.size > MAX_FILE_BYTES) {
      return { entries: [], errors: [`${path} is ${stat.size} bytes (max ${MAX_FILE_BYTES}) — not read`], path }
    }
    text = readFileSync(path, 'utf8')
  } catch (err) {
    return { entries: [], errors: [`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`], path }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return { entries: [], errors: [`${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`], path }
  }
  const shape = rawEntries(parsed)
  if ('error' in shape) return { entries: [], errors: [`${path}: ${shape.error}`], path }
  const errors: string[] = []
  const entries: McpConfigFileEntry[] = []
  const seen = new Set<string>()
  for (const [index, raw] of shape.list.slice(0, MAX_ENTRIES).entries()) {
    const entry = toEntry(raw, index, errors)
    if (!entry) continue
    if (seen.has(entry.id)) {
      errors.push(`"${entry.rawId}" normalizes to duplicate id "${entry.id}" — skipped`)
      continue
    }
    seen.add(entry.id)
    entries.push(entry)
  }

  if (shape.list.length > MAX_ENTRIES) errors.push(`only the first ${MAX_ENTRIES} entries were read (file has ${shape.list.length})`)
  return { entries, errors, path }
}

/** Launch signature used to detect duplicates across sources. Exact per
 *  command + args, but paths are basename-normalized so `/home/om/.npm-global/bin/foo`
 *  and the same binary reached via a different absolute path still read as the same
 *  server. Flags are order-preserving (the order rarely matters for these servers). */
export function launchSignature(spec: Pick<McpInstallSpec, 'command' | 'args' | 'url'> | undefined): string {
  if (!spec) return ''
  if (spec.url) return `url:${spec.url.trim().toLowerCase().replace(/\/+$/, '')}`
  const command = (spec.command ?? '').trim().toLowerCase()
  const args = [...(spec.args ?? [])]
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a.length > 0 && a !== '-y' && a !== '--yes')
    .map((a) => a.replace(/\.(mjs|cjs|js|py|ts)$/, ''))
    // Basename-normalize any absolute path argument so wrappers resolve to their target.
    .map((a) => (a.includes('/') ? a.split('/').filter(Boolean).pop() ?? a : a))
    .join('\u0000')
  return `cmd:${command} ${args}`
}

/** True when the arg is a path-like (filesystem) value, not a package/name/value.
 *  Positive signals only: explicit leading separators, absolute windows drives, or
 *  an argument anchored in a user's home/config/workspace root. Package prefixes
 *  such as `@scope/foo` or bare `owner/repo` are NOT paths (npm treats them as
 *  spec strings, and two different packages may not collide). */
function isPathLike(a: string): boolean {
  if (a === '.' || a === '..' || a === '/' || a === '\\') return true
  if (a.startsWith('/') || a.startsWith('./') || a.startsWith('../')) return true
  if (/^[a-z]:[\\/]/.test(a)) return true
  // `home/<user>/…`, `tmp/…`, `etc/…`, `Users/<name>/…`, `home/user/servers/foo` —
  // an argument anchored at a known root. Slash-separated values rooted at a
  // first segment that cannot be a package namespace are treated as paths.
  if (/^(home|tmp|etc|var|opt|usr\/local|users)(\/|$)/i.test(a)) return true
  return false
}

/** Alias signature: the launch signature with every filesystem path argument
 *  dropped. Two paths to the SAME server collapse here; servers differing in
 *  package/endpoint do not. Pure: no filesystem access. */
export function aliasLaunchSignature(spec: Pick<McpInstallSpec, 'command' | 'args' | 'url'> | undefined): string {
  if (!spec) return ''
  if (spec.url) return `url:${spec.url.trim().toLowerCase().replace(/\/+$/, '')}`
  const command = (spec.command ?? '').trim().toLowerCase()
  const args = [...(spec.args ?? [])]
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a.length > 0 && a !== '-y' && a !== '--yes')
    .map((a) => a.replace(/\.(mjs|cjs|js|py|ts)$/, ''))
    .filter((a) => !isPathLike(a))
    .map((a) => (a.includes('/') ? a.split('/').filter(Boolean).pop() ?? a : a))
    .join('\u0000')
  return `cmd:${command} ${args}`
}

/**
 * Merge a config-file entry with the previously imported spec (when the row
 * already exists). The file is authoritative for WHAT launches (command/args/
 * url/cwd/env/headers — typing them again is what the owner meant to do when
 * they edited the file), while admission control (workspace scope, allow/deny
 * lists, explicitLoad, read-only overrides) survives an edit that does not
 * mention it, exactly like the marketplace's other merge rules.
 */
export function mergeConfigSpec(current: McpInstallSpec | undefined, entry: McpConfigFileEntry): McpInstallSpec {
  const prev = current ?? {}
  const spec: McpInstallSpec = entry.url
    ? { url: entry.url, ...(entry.headers ?? prev.headers ? { headers: { ...(prev.headers ?? {}), ...(entry.headers ?? {}) } } : {}) }
    : {
        ...(entry.command ? { command: entry.command } : prev.command ? { command: prev.command } : {}),
        ...(entry.args ? { args: [...entry.args] } : prev.args ? { args: [...prev.args] } : {}),
        ...(entry.env ?? prev.env ? { env: { ...(prev.env ?? {}), ...(entry.env ?? {}) } } : {}),
        ...(entry.cwd ?? prev.cwd ? { cwd: entry.cwd ?? prev.cwd } : {})
      }
  const workspaces = entry.workspaces ?? prev.workspaces
  if (workspaces) spec.workspaces = workspaces
  const explicitLoad = entry.explicitLoad ?? prev.explicitLoad
  if (explicitLoad !== undefined) spec.explicitLoad = explicitLoad
  const toolAllow = entry.toolAllow ?? prev.toolAllow
  if (toolAllow) spec.toolAllow = toolAllow
  const toolDeny = entry.toolDeny ?? prev.toolDeny
  if (toolDeny) spec.toolDeny = toolDeny
  const toolReadOnly = entry.toolReadOnly ?? prev.toolReadOnly
  if (toolReadOnly) spec.toolReadOnly = toolReadOnly
  return spec
}

/** A stable copy of a string record with sorted keys. */
function sortedRecord(value: Record<string, string> | undefined): Record<string, string> | null {
  if (!value) return null
  const out: Record<string, string> = {}
  for (const key of Object.keys(value).sort()) {
    const v = value[key]
    if (typeof v === 'string') out[key] = v
  }
  return out
}

/** A compact, stable fingerprint for upsert no-op detection. */
export function specFingerprint(spec: McpInstallSpec): string {
  const canon = {
    command: spec.command ?? null,
    args: spec.args ?? null,
    env: sortedRecord(spec.env),
    cwd: spec.cwd ?? null,
    url: spec.url ?? null,
    headers: sortedRecord(spec.headers),
    workspaces: spec.workspaces ?? null,
    explicitLoad: spec.explicitLoad ?? null,
    toolAllow: spec.toolAllow ?? null,
    toolDeny: spec.toolDeny ?? null,
    toolReadOnly: spec.toolReadOnly ?? null
  }
  return JSON.stringify(canon)
}
