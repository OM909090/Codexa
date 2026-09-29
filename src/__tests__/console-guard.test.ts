import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Writable } from 'node:stream'
import { createLogger, isConsoleEnabled, setConsoleEnabled, setLogSink, type LogLevel } from '@shared/logger'
import { installConsoleGuard, isLostConsoleError } from '../main/core/consoleGuard'

/**
 * A closed terminal must not turn logging into a crash loop.
 *
 * Observed: `uncaughtException: Error: write EIO` thousands of times. A
 * console.warn to the dead TTY raised an unhandled stream `error`, the crash
 * handler logged it to the same console, and that write failed again.
 */
const eio = (): NodeJS.ErrnoException => Object.assign(new Error('write EIO'), { code: 'EIO', syscall: 'write', errno: -5 })

afterEach(() => {
  setConsoleEnabled(true)
  setLogSink(null)
  vi.restoreAllMocks()
})

describe('logger console switch', () => {
  it('never throws when a console write fails synchronously, and still reaches the file sink', () => {
    const lines: Array<[LogLevel, string]> = []
    setLogSink((level, _scope, args) => lines.push([level, String(args[0])]))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      throw eio()
    })
    const log = createLogger('t')

    expect(() => log.warn('first')).not.toThrow()
    expect(isConsoleEnabled()).toBe(false)
    log.warn('second')

    expect(warn).toHaveBeenCalledTimes(1) // the console is no longer touched
    expect(lines).toEqual([
      ['warn', 'first'],
      ['warn', 'second']
    ])
  })

  it('keeps the console on after an unrelated synchronous failure', () => {
    vi.spyOn(console, 'log').mockImplementationOnce(() => {
      throw new TypeError('bad arg formatting')
    })
    const log = createLogger('t')
    expect(() => log.info('x')).not.toThrow()
    expect(isConsoleEnabled()).toBe(true)
  })

  it('skips the console entirely while disabled', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    setConsoleEnabled(false)
    createLogger('t').error('quiet')
    expect(error).not.toHaveBeenCalled()
  })
})

describe('installConsoleGuard', () => {
  it('absorbs a stream error that would otherwise be thrown as uncaught', () => {
    const stdout = new EventEmitter()
    // Baseline: an EventEmitter 'error' with no listener throws, which is how
    // the EIO reached uncaughtException.
    expect(() => new EventEmitter().emit('error', eio())).toThrow(/EIO/)

    const dispose = installConsoleGuard({ streams: [stdout] })
    expect(() => stdout.emit('error', eio())).not.toThrow()
    expect(isConsoleEnabled()).toBe(false)
    dispose()
  })

  it('reports the loss exactly once, however many writes fail afterwards', () => {
    const stdout = new EventEmitter()
    const stderr = new EventEmitter()
    const onConsoleLost = vi.fn()
    const dispose = installConsoleGuard({ streams: [stdout, stderr], onConsoleLost })
    stdout.emit('error', eio())
    stderr.emit('error', eio())
    stdout.emit('error', Object.assign(new Error('write after destroy'), { code: 'ERR_STREAM_DESTROYED' }))
    expect(onConsoleLost).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('survives a real stream whose writes fail asynchronously', async () => {
    const dead = new Writable({
      write(_chunk, _enc, cb) {
        setImmediate(() => cb(eio()))
      }
    })
    const dispose = installConsoleGuard({ streams: [dead] })
    dead.write('line one\n')
    dead.write('line two\n')
    await new Promise((r) => setTimeout(r, 20))
    expect(dead.destroyed).toBe(true)
    expect(isConsoleEnabled()).toBe(false)
    dispose()
  })
})

describe('isLostConsoleError', () => {
  it('does not swallow an EPIPE while the console still works (a child stdin EPIPE is a real fault)', () => {
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' })
    expect(isLostConsoleError(epipe)).toBe(false)
  })

  it('matches a failed console write once the guard has turned the console off', () => {
    setConsoleEnabled(false)
    expect(isLostConsoleError(eio())).toBe(true)
    expect(isLostConsoleError(Object.assign(new Error('x'), { code: 'EPIPE', syscall: 'write' }))).toBe(true)
  })

  it('never matches other failures, even with the console off', () => {
    setConsoleEnabled(false)
    expect(isLostConsoleError(new Error('boom'))).toBe(false)
    expect(isLostConsoleError(Object.assign(new Error('x'), { code: 'EIO', syscall: 'read' }))).toBe(false)
    expect(isLostConsoleError(Object.assign(new Error('x'), { code: 'ECONNRESET', syscall: 'write' }))).toBe(false)
    expect(isLostConsoleError(null)).toBe(false)
  })
})
