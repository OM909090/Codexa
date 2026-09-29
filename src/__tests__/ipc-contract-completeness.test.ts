import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * IPC CONTRACT COMPLETENESS — the structural lock behind "no broken integrations".
 *
 * The renderer↔main bridge is a frozen three-part contract (`src/shared/ipc.ts`):
 *   1. `IPC` — the channel-name constants (single source of truth).
 *   2. main handlers — every request/response channel is registered with
 *      `handle(IPC.x, …)` in `src/main/backend/ipc.ts`.
 *   3. preload — `window.codexa` exposes each channel via `invoke(IPC.x)`
 *      (request/response) or `on(IPC.x)` (push), and every push channel is
 *      rebroadcast by `RendererFanout.FORWARDS`.
 *
 * A drift in any leg is a SILENT runtime break: a renderer that invokes a channel
 * with no handler rejects at call time; a handler with no preload method is
 * unreachable; a declared channel wired nowhere is dead. `spine-isolation.test.ts`
 * proves a handful of FORWARDS entries fire behaviourally — this proves the WHOLE
 * surface is wired both directions, so adding a channel without its handler +
 * `CodexaApi` method fails here instead of in production.
 *
 * Read as source (this env is node, no Electron): the invariants are purely
 * structural set-relations over `IPC.<key>` references, robust to formatting.
 */
function src(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
}

/** All keys defined inside the `export const IPC = { … } as const` block. */
function ipcKeys(ipcSrc: string): Set<string> {
  const start = ipcSrc.indexOf('export const IPC = {')
  const end = ipcSrc.indexOf('} as const', start)
  expect(start, 'IPC block start not found').toBeGreaterThan(-1)
  expect(end, 'IPC block end not found').toBeGreaterThan(start)
  const block = ipcSrc.slice(start, end)
  const keys = new Set<string>()
  for (const m of block.matchAll(/^\s*(\w+):\s*'/gm)) keys.add(m[1]!)
  return keys
}

/** Every `IPC.<key>` captured by `re` in `text`. */
function refs(text: string, re: RegExp): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(re)) out.add(m[1]!)
  return out
}

/** Members of `a` absent from `b`, as a sorted array (for readable failures). */
function missing(a: Set<string>, b: Set<string>): string[] {
  return [...a].filter((k) => !b.has(k)).sort()
}

describe('IPC contract completeness (no broken renderer↔main integrations)', () => {
  const ipcSrc = src('../shared/ipc.ts')
  const backendSrc = src('../main/backend/ipc.ts')
  const preloadSrc = src('../preload/index.ts')
  const fanoutSrc = src('../main/core/RendererFanout.ts')

  const declared = ipcKeys(ipcSrc)
  const handled = refs(backendSrc, /handle\(IPC\.(\w+)/g)
  const invoked = refs(preloadSrc, /invoke(?:<[^>]*>)?\(IPC\.(\w+)/g)
  const subscribed = refs(preloadSrc, /\bon\(IPC\.(\w+)/g)
  const forwarded = refs(fanoutSrc, /IPC\.(\w+)/g)

  it('declares a non-trivial surface (guards against a broken extraction)', () => {
    // If the regexes ever silently match nothing, every set-diff below is
    // vacuously true — so first prove the extraction actually found the contract.
    expect(declared.size).toBeGreaterThan(100)
    expect(handled.size).toBeGreaterThan(50)
    expect(invoked.size).toBeGreaterThan(50)
    expect(subscribed.size).toBeGreaterThan(20)
  })

  it('every preload invoke has a main-process handler (no MISSING HANDLER)', () => {
    // A renderer calling an unhandled channel rejects at runtime — the classic
    // silent break. This is the single most important integration invariant.
    expect(missing(invoked, handled)).toEqual([])
  })

  it('every main-process handler is reachable through preload (no orphan handler)', () => {
    // A handler with no `CodexaApi`/preload method is dead: no renderer can call it.
    expect(missing(handled, invoked)).toEqual([])
  })

  it('every push subscription is backed by a RendererFanout forwarder', () => {
    // A preload `on(IPC.x)` whose channel is never forwarded can never fire.
    expect(missing(subscribed, forwarded)).toEqual([])
  })

  it('every declared channel is wired as request/response OR push (nothing dangling)', () => {
    const wired = new Set<string>([...handled, ...invoked, ...subscribed])
    expect(missing(declared, wired)).toEqual([])
  })

  it('request/response and push surfaces do not overlap (each channel has one shape)', () => {
    const both = [...invoked].filter((k) => subscribed.has(k)).sort()
    expect(both).toEqual([])
  })
})
