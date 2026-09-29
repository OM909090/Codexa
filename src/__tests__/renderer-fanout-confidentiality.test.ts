import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import type { AppError } from '@shared/types'
import { EventBus } from '../main/core/EventBus'
import { ErrorLogRegistry, MetricsRegistry } from '../main/core/diagnostics'
import { flushPreSinkErrors, reportError } from '../main/core/ErrorReporter'
import { RendererFanout } from '../main/core/RendererFanout'

const createBackendSource = readFileSync(new URL('../main/backend/createBackend.ts', import.meta.url), 'utf8')
const ipcSource = readFileSync(new URL('../main/backend/ipc.ts', import.meta.url), 'utf8')
const backgroundHookSource = readFileSync(
  new URL('../renderer/main/hooks/useBackgroundActivity.ts', import.meta.url),
  'utf8'
)

interface Sent {
  channel: string
  args: unknown[]
}

interface AudienceModule {
  registeredAppWindowAudience(
    main: BrowserWindow | null,
    island: BrowserWindow | null
  ): BrowserWindow[]
}

async function loadAudienceHelper(): Promise<AudienceModule> {
  const modulePath = '../main/core/RendererFanout'
  return import(modulePath) as Promise<AudienceModule>
}

function liveWindow(sink: Sent[]): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      isCrashed: () => false,
      send: (channel: string, ...args: unknown[]) => sink.push({ channel, args })
    }
  } as unknown as BrowserWindow
}

function destroyedWindow(): BrowserWindow {
  return {
    isDestroyed: () => true,
    webContents: {
      isDestroyed: () => true,
      isCrashed: () => false,
      send: () => undefined
    }
  } as unknown as BrowserWindow
}

function throwingWindow(attempts: { count: number }): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      isCrashed: () => false,
      send: () => {
        attempts.count += 1
        throw new Error('send failed')
      }
    }
  } as unknown as BrowserWindow
}

describe('RendererFanout confidentiality', () => {
  it('builds its audience only from the two registered app windows', async () => {
    const { registeredAppWindowAudience } = await loadAudienceHelper()
    const main = liveWindow([])
    const island = liveWindow([])
    const auxiliary = liveWindow([])

    expect(registeredAppWindowAudience(main, island)).toEqual([main, island])
    expect(registeredAppWindowAudience(main, null)).toEqual([main])
    expect(registeredAppWindowAudience(destroyedWindow(), island)).toEqual([island])
    expect(registeredAppWindowAudience(main, island)).not.toContain(auxiliary)
  })

  it('wires production fanout to Container identities, never BrowserWindow.getAllWindows', () => {
    expect(createBackendSource).not.toContain('BrowserWindow.getAllWindows()')
    expect(createBackendSource).toContain('registeredAppWindowAudience(')
    const construction = createBackendSource.slice(
      createBackendSource.indexOf('new RendererFanout('),
      createBackendSource.indexOf("container.registerDisposable('fanout'")
    )
    expect(construction).toContain('KEYS.windowMain')
    expect(construction).toContain('KEYS.windowIsland')
  })

  it.each([
    ['null target', () => null, null],
    ['destroyed target', () => destroyedWindow(), null],
    ['resolver throw', () => { throw new Error('route failed') }, null]
  ])('drops a routed payload when the route has a %s', (_name, resolve, _unused) => {
    const bus = new EventBus()
    const other: Sent[] = []
    const fanout = new RendererFanout(bus, () => [liveWindow(other)])
    fanout.route(IPC.terminalData, resolve)
    fanout.start()

    expect(() => bus.emit('terminal:data', { id: 'secret', data: 'TOP SECRET' })).not.toThrow()
    expect(other).toEqual([])
    fanout.stop()
  })

  it('does not retry or broadcast when a routed target send throws', () => {
    const bus = new EventBus()
    const attempts = { count: 0 }
    const target = throwingWindow(attempts)
    const other: Sent[] = []
    const fanout = new RendererFanout(bus, () => [target, liveWindow(other)])
    fanout.route(IPC.terminalData, () => target)
    fanout.start()

    bus.emit('terminal:data', { id: 'secret', data: 'TOP SECRET' })

    expect(attempts.count).toBe(1)
    expect(other).toEqual([])
    fanout.stop()
  })

  it('fails closed when a route resolves to an auxiliary window outside the registered audience', () => {
    const bus = new EventBus()
    const main: Sent[] = []
    const auxiliary: Sent[] = []
    const auxiliaryWindow = liveWindow(auxiliary)
    const fanout = new RendererFanout(bus, () => [liveWindow(main)])
    fanout.route(IPC.terminalData, () => auxiliaryWindow)
    fanout.start()

    bus.emit('terminal:data', { id: 'secret', data: 'TOP SECRET' })

    expect(main).toEqual([])
    expect(auxiliary).toEqual([])
    fanout.stop()
  })

  it('still isolates a broadcast send failure and reaches later registered windows', () => {
    const bus = new EventBus()
    const attempts = { count: 0 }
    const healthy: Sent[] = []
    const fanout = new RendererFanout(bus, () => [throwingWindow(attempts), liveWindow(healthy)])
    fanout.start()

    bus.emit('settings:changed', { theme: 'dark' })

    expect(attempts.count).toBe(1)
    expect(healthy).toHaveLength(1)
    expect(healthy[0]?.channel).toBe(IPC.settingsChanged)
    fanout.stop()
  })
})

describe('boot error replay after main renderer readiness', () => {
  it('replays once after sinks/listener exist and seeds diagnostics and metrics exactly once', () => {
    // The queue is process-global. Drain residue from unrelated setup first.
    flushPreSinkErrors(new EventBus())

    const bus = new EventBus()
    reportError(bus, {
      code: 'db.unavailable',
      source: 'database',
      severity: 'error',
      userMessage: 'Database unavailable',
      recoverable: false
    })

    const sent: Sent[] = []
    const fanout = new RendererFanout(bus, () => [liveWindow(sent)])
    fanout.start()
    const errors = new ErrorLogRegistry(bus)
    const metrics = new MetricsRegistry(bus)

    expect(sent).toEqual([])
    expect(flushPreSinkErrors(bus)).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.channel).toBe(IPC.appError)
    expect((sent[0]?.args[0] as AppError).code).toBe('db.unavailable')
    expect(errors.snapshot()).toHaveLength(1)
    expect(metrics.snapshot().totals.errors).toBe(1)

    expect(flushPreSinkErrors(bus)).toBe(0)
    expect(sent).toHaveLength(1)
    expect(errors.snapshot()).toHaveLength(1)
    expect(metrics.snapshot().totals.errors).toBe(1)

    fanout.stop()
    errors.dispose()
    metrics.dispose()
  })

  it('flushes from a main-only renderer-ready invoke, not during pre-window composition', () => {
    expect(createBackendSource).not.toContain('flushPreSinkErrors(bus)')
    const readyHandler = ipcSource.slice(
      ipcSource.indexOf('handle(IPC.rendererReady'),
      ipcSource.indexOf('\n  handle(IPC.', ipcSource.indexOf('handle(IPC.rendererReady') + 1)
    )
    expect(readyHandler).toContain('flushPreSinkErrors(bus)')
  })

  it('subscribes before announcing readiness and returns the owned listener cleanup', () => {
    const effectStart = backgroundHookSource.indexOf('const unsubscribe = codexa.onAppError')
    const ready = backgroundHookSource.indexOf('codexa.rendererReady()', effectStart)
    const cleanup = backgroundHookSource.indexOf('return unsubscribe', ready)

    expect(effectStart).toBeGreaterThan(-1)
    expect(ready).toBeGreaterThan(effectStart)
    expect(cleanup).toBeGreaterThan(ready)
  })
})
