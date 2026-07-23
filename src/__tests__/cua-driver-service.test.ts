/**
 * CuaDriverService owns the cua-driver daemon lifecycle: resolve the binary,
 * confirm/serve the daemon, and report availability so the router can fall back
 * to the foreground (xdotool) engine when cua isn't usable. Transport is
 * injected so this is deterministic without a real daemon.
 */
import { describe, it, expect, vi } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CuaDriverService, resolveCuaBin } from '../main/system/cua/CuaDriverService'

describe('resolveCuaBin', () => {
  it('prefers an explicit override', () => {
    expect(resolveCuaBin('/opt/cua/cua-driver', () => true)).toBe('/opt/cua/cua-driver')
  })
  it('uses ~/.local/bin/cua-driver when it exists', () => {
    const local = join(homedir(), '.local', 'bin', 'cua-driver')
    expect(resolveCuaBin('', (p) => p === local)).toBe(local)
  })
  it('falls back to the bare PATH name', () => {
    expect(resolveCuaBin('', () => false)).toBe('cua-driver')
  })
})

const RUNNING = { code: 0, stdout: 'Cua Driver daemon is running\n  pid: 123', stderr: '' }
const NOT_RUNNING = { code: 0, stdout: 'Cua Driver daemon is not running', stderr: '' }

describe('CuaDriverService.ensureRunning', () => {
  it('is available without spawning when the daemon already runs', async () => {
    const spawnDaemon = vi.fn()
    const svc = new CuaDriverService({
      binPath: '/x/cua-driver',
      exists: () => true,
      runCmd: async () => RUNNING,
      spawnDaemon,
      sleep: async () => undefined
    })
    expect(await svc.ensureRunning()).toBe(true)
    expect(svc.isAvailable()).toBe(true)
    expect(spawnDaemon).not.toHaveBeenCalled()
  })

  it('spawns `serve` when not running, then confirms via status', async () => {
    const spawnDaemon = vi.fn()
    let started = false
    const runCmd = vi.fn(async () => (started ? RUNNING : NOT_RUNNING))
    const svc = new CuaDriverService({
      binPath: '/x/cua-driver',
      exists: () => true,
      runCmd,
      spawnDaemon,
      // The poll sleep is where the (mock) daemon "comes up".
      sleep: async () => {
        started = true
      }
    })
    expect(await svc.ensureRunning()).toBe(true)
    expect(spawnDaemon).toHaveBeenCalledTimes(1)
    expect(svc.isAvailable()).toBe(true)
  })

  it('reports unavailable (no spawn) when the binary is not installed', async () => {
    const spawnDaemon = vi.fn()
    const svc = new CuaDriverService({
      binPath: '/x/cua-driver',
      exists: () => false,
      runCmd: async () => NOT_RUNNING,
      spawnDaemon,
      sleep: async () => undefined
    })
    expect(await svc.ensureRunning()).toBe(false)
    expect(svc.isAvailable()).toBe(false)
    expect(spawnDaemon).not.toHaveBeenCalled()
  })

  it('gives up (unavailable) if the daemon never comes up after serve', async () => {
    const svc = new CuaDriverService({
      binPath: '/x/cua-driver',
      exists: () => true,
      runCmd: async () => NOT_RUNNING,
      spawnDaemon: vi.fn(),
      sleep: async () => undefined,
      maxPolls: 3
    })
    expect(await svc.ensureRunning()).toBe(false)
    expect(svc.isAvailable()).toBe(false)
  })

  it('exposes the resolved binary path', () => {
    const svc = new CuaDriverService({ binPath: '/opt/cua/cua-driver', exists: () => true })
    expect(svc.binPath()).toBe('/opt/cua/cua-driver')
  })
})

describe('CuaDriverService.status / version', () => {
  it('reports installed/available/binPath/version', async () => {
    const svc = new CuaDriverService({
      binPath: '/x/cua-driver',
      exists: () => true,
      runCmd: async (_bin, args) =>
        args[0] === '--version' ? { code: 0, stdout: 'cua-driver 0.5.1\n', stderr: '' } : RUNNING,
      spawnDaemon: vi.fn(),
      sleep: async () => undefined
    })
    await svc.ensureRunning()
    expect(await svc.status()).toMatchObject({
      installed: true,
      available: true,
      binPath: '/x/cua-driver',
      version: 'cua-driver 0.5.1'
    })
  })

  it('omits version and reports not-installed when the binary is absent', async () => {
    const svc = new CuaDriverService({ binPath: '/x/cua-driver', exists: () => false })
    expect(await svc.version()).toBeUndefined()
    const s = await svc.status()
    expect(s.installed).toBe(false)
    expect(s.version).toBeUndefined()
  })
})

describe('CuaDriverService.install (user-initiated)', () => {
  it('runs the official installer, re-probes, and engages the daemon', async () => {
    let installed = false
    const runInstall = vi.fn(async () => {
      installed = true // the binary appears only after the installer runs
      return { code: 0, stdout: 'ok', stderr: '' }
    })
    const svc = new CuaDriverService({
      binPath: '/x/cua-driver',
      exists: () => installed,
      runCmd: async () => RUNNING,
      runInstall,
      spawnDaemon: vi.fn(),
      sleep: async () => undefined
    })
    // Before install: not installed → unavailable (foreground fallback).
    expect(await svc.ensureRunning()).toBe(false)
    expect(svc.isAvailable()).toBe(false)
    // Install → installer runs, path re-resolves, daemon confirmed available.
    const s = await svc.install()
    expect(runInstall).toHaveBeenCalledTimes(1)
    expect(s.installed).toBe(true)
    expect(s.available).toBe(true)
    expect(svc.isAvailable()).toBe(true)
  })

  it('stays unavailable when the installer fails (keeps the foreground fallback)', async () => {
    const runInstall = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'network error' }))
    const svc = new CuaDriverService({
      binPath: '/x/cua-driver',
      exists: () => false,
      runCmd: async () => NOT_RUNNING,
      runInstall,
      spawnDaemon: vi.fn(),
      sleep: async () => undefined
    })
    const s = await svc.install()
    expect(runInstall).toHaveBeenCalledTimes(1)
    expect(s.available).toBe(false)
    expect(s.installed).toBe(false)
  })

  it('never runs the installer during ensureRunning (boot must not auto-install)', async () => {
    const runInstall = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }))
    const svc = new CuaDriverService({
      binPath: '/x/cua-driver',
      exists: () => false,
      runCmd: async () => NOT_RUNNING,
      runInstall,
      spawnDaemon: vi.fn(),
      sleep: async () => undefined
    })
    await svc.ensureRunning()
    expect(runInstall).not.toHaveBeenCalled()
  })
})
