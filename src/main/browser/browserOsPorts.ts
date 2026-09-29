import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * BrowserOS chooses its own ports when it starts. Its DevTools (CDP) port is 9100
 * when that is free and a different one when it is not, and it records the ports
 * it actually chose in `<user-data-dir>/.browseros/config.json`:
 *
 *   { "ports": { "cdp": 9106, "proxy": 9001, "server": 9200 }, … }
 *
 * The `browser.cdpUrl` setting only knows the documented default, so with the
 * default in place the live mirror dialled 9100 while BrowserOS listened on 9106:
 * every attach was refused and the owner could never watch a task drive the
 * browser. These helpers read the record and decide where to attach.
 */

export interface BrowserOsPorts {
  cdp?: number
  server?: number
}

function asPort(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 65_536 ? v : undefined
}

/** The ports BrowserOS recorded for `profileDir`, or `{}` when there is no readable record. */
export function readBrowserOsPorts(
  profileDir: string,
  read: (file: string) => string = (file) => readFileSync(file, 'utf8')
): BrowserOsPorts {
  try {
    const parsed = JSON.parse(read(join(profileDir, '.browseros', 'config.json'))) as { ports?: Record<string, unknown> } | null
    const cdp = asPort(parsed?.ports?.cdp)
    const server = asPort(parsed?.ports?.server)
    return { ...(cdp ? { cdp } : {}), ...(server ? { server } : {}) }
  } catch {
    // SILENT-OK: no record yet (BrowserOS never ran with this profile) or an
    // unreadable one — the caller falls back to the configured endpoint.
    return {}
  }
}

const trimSlash = (u: string): string => u.replace(/\/+$/, '')

/**
 * DevTools endpoints to try for the mirror, in order. An explicitly configured
 * URL is used as it is — whoever set it knows where their BrowserOS listens. With
 * the setting at its default, the port BrowserOS recorded comes first and the
 * default stays as the fallback (the record can be stale when a BrowserOS on
 * another profile is the one running).
 */
export function cdpUrlCandidates(configured: string, defaultUrl: string, recordedPort: number | undefined): string[] {
  const chosen = trimSlash(configured.trim() || defaultUrl)
  if (chosen !== trimSlash(defaultUrl) || !recordedPort) return [chosen]
  let recorded: string
  try {
    const u = new URL(chosen)
    u.port = String(recordedPort)
    recorded = trimSlash(u.toString())
  } catch {
    return [chosen]
  }
  return recorded === chosen ? [chosen] : [recorded, chosen]
}
