import { describe, expect, it, vi } from 'vitest'
import { ProcessLifecycleCoordinator } from '../main/core/ProcessLifecycleCoordinator'
import { Container } from '../main/di/Container'

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const makeDependencies = (events: string[] = []) => ({
  removeIpcListeners: vi.fn(() => void events.push('ipc-listeners')),
  disposeFileLogging: vi.fn(async () => void events.push('file-logging')),
  exit: vi.fn((code: number) => void events.push(`exit:${code}`)),
  logError: vi.fn()
})

describe('ProcessLifecycleCoordinator', () => {
  it('prevents every repeated quit event while running teardown only once', async () => {
    const slow = deferred()
    const container = {
      dispose: vi.fn(() => slow.promise),
      disposeBudgetMs: vi.fn(() => 10_000)
    }
    const dependencies = makeDependencies()
    const lifecycle = new ProcessLifecycleCoordinator(dependencies)
    lifecycle.setContainer(container)
    const first = { preventDefault: vi.fn() }
    const repeated = { preventDefault: vi.fn() }

    lifecycle.handleBeforeQuit(first)
    lifecycle.handleBeforeQuit(repeated)
    await Promise.resolve()

    expect(first.preventDefault).toHaveBeenCalledOnce()
    expect(repeated.preventDefault).toHaveBeenCalledOnce()
    expect(container.dispose).toHaveBeenCalledOnce()
    expect(dependencies.removeIpcListeners).toHaveBeenCalledOnce()
    expect(dependencies.disposeFileLogging).not.toHaveBeenCalled()
    expect(dependencies.exit).not.toHaveBeenCalled()

    slow.resolve()
    await lifecycle.shutdown(0)

    expect(dependencies.disposeFileLogging).toHaveBeenCalledOnce()
    expect(dependencies.exit).toHaveBeenCalledOnce()
    expect(dependencies.exit).toHaveBeenCalledWith(0)
  })

  it('rolls back an adopted partial composition before a fatal exit', async () => {
    const events: string[] = []
    const container = new Container()
    container.registerDisposable('service', () => void events.push('service'))
    container.registerDisposable('window', () => void events.push('window'))
    container.registerDisposable('ipc-handlers', () => void events.push('ipc-handlers'))
    const dependencies = makeDependencies(events)
    const lifecycle = new ProcessLifecycleCoordinator(dependencies)
    lifecycle.setContainer(container)

    await lifecycle.shutdown(1)

    expect(events).toEqual([
      'ipc-listeners',
      'ipc-handlers',
      'window',
      'service',
      'file-logging',
      'exit:1'
    ])
    expect(dependencies.exit).toHaveBeenCalledWith(1)
  })

  it('uses one global deadline that also bounds file-log disposal', async () => {
    vi.useFakeTimers()
    try {
      const stuckLogging = deferred()
      const events: string[] = []
      const container = {
        dispose: vi.fn(async () => void events.push('container')),
        disposeBudgetMs: vi.fn(() => 25)
      }
      const dependencies = {
        ...makeDependencies(events),
        disposeFileLogging: vi.fn(() => {
          events.push('file-logging')
          return stuckLogging.promise
        })
      }
      const lifecycle = new ProcessLifecycleCoordinator({ ...dependencies, shutdownMarginMs: 0 })
      lifecycle.setContainer(container)

      let settled = false
      const shuttingDown = lifecycle.shutdown(1).then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(25)
      const settledAtDeadline = settled

      stuckLogging.resolve()
      await shuttingDown

      expect(settledAtDeadline).toBe(true)
      expect(events).toEqual(['ipc-listeners', 'container', 'file-logging', 'exit:1'])
      expect(dependencies.logError).toHaveBeenCalledWith(
        expect.stringContaining('shutdown cleanup exceeded its 25ms global deadline')
      )
      expect(dependencies.exit).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not violate Container sequencing when the global deadline expires', async () => {
    vi.useFakeTimers()
    try {
      const stuck = deferred()
      const container = {
        dispose: vi.fn(() => stuck.promise),
        disposeBudgetMs: vi.fn(() => 25)
      }
      const dependencies = makeDependencies()
      const lifecycle = new ProcessLifecycleCoordinator({ ...dependencies, shutdownMarginMs: 0 })
      lifecycle.setContainer(container)

      const shuttingDown = lifecycle.shutdown(1)
      await vi.advanceTimersByTimeAsync(25)
      await shuttingDown
      const loggingCallsAtDeadline = dependencies.disposeFileLogging.mock.calls.length

      stuck.resolve()
      await Promise.resolve()

      expect(dependencies.logError).toHaveBeenCalledWith(
        expect.stringContaining('shutdown cleanup exceeded its 25ms global deadline')
      )
      expect(loggingCallsAtDeadline).toBe(0)
      expect(dependencies.exit).toHaveBeenCalledOnce()
      expect(dependencies.exit).toHaveBeenCalledWith(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects a replacement owner during teardown so the caller can dispose it safely', async () => {
    const slow = deferred()
    const activeOwner = {
      dispose: vi.fn(() => slow.promise),
      disposeBudgetMs: vi.fn(() => 10_000)
    }
    const rejectedOwner = {
      dispose: vi.fn(async () => undefined),
      disposeBudgetMs: vi.fn(() => 0)
    }
    const dependencies = makeDependencies()
    const lifecycle = new ProcessLifecycleCoordinator(dependencies)
    expect(lifecycle.setContainer(activeOwner)).toBe(true)

    const shuttingDown = lifecycle.shutdown(0)
    await Promise.resolve()
    const adopted = lifecycle.setContainer(rejectedOwner)
    if (!adopted) await rejectedOwner.dispose()

    slow.resolve()
    await shuttingDown

    expect(adopted).toBe(false)
    expect(activeOwner.dispose).toHaveBeenCalledOnce()
    expect(rejectedOwner.dispose).toHaveBeenCalledOnce()
    expect(dependencies.disposeFileLogging).toHaveBeenCalledOnce()
    expect(dependencies.exit).toHaveBeenCalledOnce()
  })

  it('raises exit severity when a fatal shutdown joins unresolved cleanup', async () => {
    const slow = deferred()
    const container = {
      dispose: vi.fn(() => slow.promise),
      disposeBudgetMs: vi.fn(() => 10_000)
    }
    const dependencies = makeDependencies()
    const lifecycle = new ProcessLifecycleCoordinator(dependencies)
    lifecycle.setContainer(container)

    const normalShutdown = lifecycle.shutdown(0)
    const fatalShutdown = lifecycle.shutdown(1)

    expect(fatalShutdown).toBe(normalShutdown)
    slow.resolve()
    await normalShutdown

    expect(container.dispose).toHaveBeenCalledOnce()
    expect(dependencies.removeIpcListeners).toHaveBeenCalledOnce()
    expect(dependencies.disposeFileLogging).toHaveBeenCalledOnce()
    expect(dependencies.exit).toHaveBeenCalledOnce()
    expect(dependencies.exit).toHaveBeenCalledWith(1)
  })

  it('still cleans up logging and exits when readiness fails before composition starts', async () => {
    const dependencies = makeDependencies()
    const lifecycle = new ProcessLifecycleCoordinator(dependencies)

    await lifecycle.shutdown(1)

    expect(dependencies.removeIpcListeners).toHaveBeenCalledOnce()
    expect(dependencies.disposeFileLogging).toHaveBeenCalledOnce()
    expect(dependencies.exit).toHaveBeenCalledWith(1)
  })
})
