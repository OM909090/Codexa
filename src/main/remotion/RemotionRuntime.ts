import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, cp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createLogger } from '@shared/logger'
import { dataSubdir, augmentedPath } from '../core/paths'
import { scrubSecretEnv } from '../security/EnvScrubber'

const log = createLogger('remotion:runtime')

/**
 * Bump when the vendored Remotion project (src/*, server.mjs, package.json)
 * changes so the runtime re-copies the sources into the writable data dir and
 * re-runs `npm install`.
 */
const RUNTIME_VERSION = '2026.09-remotion-trial-1'

export interface RemotionReadiness {
  ok: boolean
  reason?: string
}

/** PATH augmented with the usual node/npm install locations a GUI-launched app
 *  does not inherit, so `npm` resolves even off a bare login PATH. */
function nodeAugmentedPath(): string {
  return augmentedPath([
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/opt/homebrew/bin',
    '/snap/bin',
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.nvm', 'current', 'bin'),
    join(homedir(), '.volta', 'bin')
  ])
}

/** Locate an executable on PATH; null when absent. */
function whichCmd(cmd: string): Promise<string | null> {
  return new Promise((resolve) => {
    const finder = process.platform === 'win32' ? 'where' : 'which'
    execFile(finder, [cmd], { timeout: 5_000, env: { ...process.env, PATH: nodeAugmentedPath() } }, (err, stdout) => {
      const first = String(stdout || '').trim().split(/\r?\n/)[0]?.trim()
      resolve(!err && first ? first : null)
    })
  })
}

/**
 * Provisions the bundled Remotion project into a writable data dir and installs
 * its dependencies + render browser on first use — the render backend for the
 * `remotion-studio` MCP server. Modeled on WhatsAppMcpRuntime: idempotent,
 * version-cached, and NEVER throws (returns a reason instead).
 */
export class RemotionRuntime {
  private prepared: Promise<RemotionReadiness> | null = null
  readonly root = dataSubdir('remotion-mcp')

  get serverPath(): string {
    return join(this.root, 'server.mjs')
  }
  get outDir(): string {
    return join(this.root, 'out')
  }
  private get marker(): string {
    return join(this.root, '.codexa-remotion-version')
  }
  private get nodeModules(): string {
    return join(this.root, 'node_modules')
  }

  /** True when the project is copied + installed at the current version. */
  isPrepared(): boolean {
    try {
      if (!existsSync(this.serverPath) || !existsSync(this.nodeModules)) return false
      return true
    } catch (err) {
      log.debug('remotion isPrepared check failed', err)
      return false
    }
  }

  /** Resolve the vendored source dir (packaged extraResources → dev repo). */
  private vendorDir(): string | null {
    const dirName = typeof __dirname !== 'undefined' ? __dirname : process.cwd()
    const candidates = [
      process.resourcesPath ? join(process.resourcesPath, 'remotion-mcp') : '',
      // Bundled main lives at <root>/out/main/*, resources at <root>/resources.
      join(dirName, '..', '..', 'resources', 'remotion-mcp'),
      join(dirName, '..', '..', '..', 'resources', 'remotion-mcp'),
      join(process.cwd(), 'resources', 'remotion-mcp')
    ].filter(Boolean)
    for (const c of candidates) {
      if (existsSync(join(c, 'server.mjs'))) return c
    }
    return null
  }

  /**
   * Copy the vendored sources (if the version changed) then `npm install` and
   * ensure the render browser. Idempotent + cached; never throws.
   */
  ensurePrepared(): Promise<RemotionReadiness> {
    if (this.prepared) return this.prepared
    const fail = (reason: string): RemotionReadiness => {
      // Clear cached promise on EVERY failure so a transient offline error or
      // missing npm never permanently poisons the session (BUG-178).
      this.prepared = null
      return { ok: false, reason }
    }
    this.prepared = (async (): Promise<RemotionReadiness> => {
      const vendor = this.vendorDir()
      if (!vendor) return fail('bundled remotion-mcp source not found (resources/remotion-mcp).')
      try {
        await mkdir(this.root, { recursive: true })

        let fresh = false
        try {
          const prev = (await readFile(this.marker, 'utf8')).trim()
          fresh = prev === RUNTIME_VERSION && existsSync(this.serverPath) && existsSync(this.nodeModules)
        } catch (err) {
          log.debug('remotion version marker absent or unreadable', err)
          fresh = false
        }
        if (fresh) return { ok: true }

        // (Re)copy the vendored sources — never the install output or renders.
        await cp(vendor, this.root, {
          recursive: true,
          force: true,
          filter: (src) => !src.includes(`${'node_modules'}`) && !/[/\\]out([/\\]|$)/.test(src)
        })

        const npm = (await whichCmd(process.platform === 'win32' ? 'npm.cmd' : 'npm')) || (await whichCmd('npm'))
        if (!npm) {
          return fail(
            'npm was not found on PATH. Install Node.js 20+ (which includes npm), then call remotion_start again.'
          )
        }

        // Scrub all Codexa secrets before invoking third-party npm install scripts (BUG-172).
        const env: NodeJS.ProcessEnv = { ...scrubSecretEnv(process.env), PATH: nodeAugmentedPath() }
        const install = await this.exec(npm, ['install', '--no-audit', '--no-fund', '--loglevel', 'error'], env, 15 * 60_000)
        if (!install.ok) {
          return fail(`npm install failed: ${install.detail.slice(0, 500)}`)
        }

        // Best-effort: fetch Remotion's headless render browser. A failure here is
        // non-fatal — server.mjs also calls ensureBrowser() at first render.
        const browser = await this.exec(npm, ['exec', '--', 'remotion', 'browser', 'ensure'], env, 5 * 60_000)
        if (!browser.ok) log.warn('remotion browser ensure did not complete cleanly (will retry at render):', browser.detail.slice(0, 300))

        await writeFile(this.marker, RUNTIME_VERSION, 'utf8')
        log.info('remotion runtime prepared at', this.root)
        return { ok: true }
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
    })()
    return this.prepared
  }

  private exec(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<{ ok: boolean; detail: string }> {
    // On Windows Node 18.20+/22+, execFile('npm.cmd') throws EINVAL unless `shell: true`
    // is passed; args here are strictly fixed constants (BUG-173).
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)
    return new Promise((resolve) => {
      execFile(
        cmd,
        args,
        { cwd: this.root, env, timeout, maxBuffer: 32 * 1024 * 1024, ...(useShell ? { shell: true } : {}) },
        (err, stdout, stderr) => {
          if (err) resolve({ ok: false, detail: String(stderr || err.message || stdout || '') })
          else resolve({ ok: true, detail: String(stdout || '') })
        }
      )
    })
  }
}
