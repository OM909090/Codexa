#!/usr/bin/env node
/**
 * ensure-native-abi.mjs — make `better-sqlite3` loadable by the runtime that is
 * about to use it.
 *
 * WHY THIS EXISTS
 * ---------------
 * `better-sqlite3` is a NATIVE addon. The binary it ships is compiled against
 * one specific V8/Node ABI:
 *
 *     Node 22 (vitest)      -> NODE_MODULE_VERSION 127
 *     Electron 42 (the app) -> NODE_MODULE_VERSION 146
 *
 * One binary cannot satisfy both. `scripts/postinstall.mjs` rebuilds it for
 * ELECTRON on every `npm install`, which is right for the app and wrong for the
 * test suite: `npm test` then died with 42 `Failed to open database` errors
 * that had nothing to do with the code under test.
 *
 * The reverse is equally true. After a test run rebuilt the addon for Node,
 * `npm run dev` / `npm start` / `npm run package` would fail to open the
 * database at runtime — a crash on launch, with no useful message.
 *
 * So the ABI is not a one-time install detail, it is a property of WHICH
 * RUNTIME IS ABOUT TO LOAD THE ADDON. This script makes that explicit and
 * self-healing:
 *
 *     node scripts/ensure-native-abi.mjs node      # for vitest
 *     node scripts/ensure-native-abi.mjs electron  # for dev / preview / packaging
 *
 * It is wired in as `pretest`, `predev`, `prestart` and `prepackage`.
 *
 * HOW IT DECIDES
 * --------------
 * Rather than trusting a cached ABI number, it PROBES: it runs the target
 * runtime as a child process and has it `require('better-sqlite3')`. A clean
 * load is the ground truth. If the load fails, the addon is rebuilt for that
 * target and re-probed. No lockfile state, no version bookkeeping, no way for
 * the check to disagree with reality.
 *
 * The probe is cheap (a few ms) so running it before every test/dev cycle is
 * not a tax; the rebuild only happens when it is actually needed.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The runtime that will load the native addon. */
const target = process.argv[2]

/** Force a rebuild even when the probe succeeds. */
const force = process.argv.includes('--force')

if (target !== 'node' && target !== 'electron') {
  console.error(
    `[ensure-native-abi] usage: node scripts/ensure-native-abi.mjs <node|electron> [--force]`
  )
  process.exit(2)
}

/** Path to the Electron binary shipped in node_modules (never the system one). */
const electronBin = join(
  ROOT,
  'node_modules',
  'electron',
  'dist',
  'electron'
)

/**
 * Run the target runtime and OPEN A DATABASE inside it.
 * Returns { ok } on success, { ok: false, error } on failure.
 *
 * WHY IT OPENS A DATABASE AND NOT JUST `require()`s THE MODULE:
 * `better-sqlite3` loads its native addon LAZILY. `require('better-sqlite3')`
 * succeeds against a binary built for the WRONG ABI — the `.node` file is not
 * dlopen'd until the first `new Database(...)`. A probe that only required the
 * module therefore reported "OK" while the app would have died at startup with
 * `ERR_DLOPEN_FAILED` / "Module did not self-register".
 *
 * So the probe does exactly what the app does on boot: construct an in-memory
 * database and run a statement against it. That is the real question — "can
 * this runtime open its database?" — and it is the only one that matters.
 */
function probe() {
  const expr = [
    "const Database = require('better-sqlite3')",
    "const db = new Database(':memory:')",
    "db.exec('CREATE TABLE probe (v INTEGER)')",
    "db.prepare('INSERT INTO probe VALUES (?)').run(42)",
    "if (db.prepare('SELECT v FROM probe').get().v !== 42) { throw new Error('probe query returned the wrong value') }",
    "db.close()"
  ].join('; ')
  const res =
    target === 'node'
      ? spawnSync(process.execPath, ['-e', expr], {
          cwd: ROOT,
          encoding: 'utf8'
        })
      : spawnSync(electronBin, ['-e', expr], {
          cwd: ROOT,
          encoding: 'utf8',
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        })

  if (res.error) return { ok: false, error: res.error.message }
  if (res.status !== 0) {
    return { ok: false, error: firstMeaningfulLine(res.stderr || res.stdout || '') }
  }
  return { ok: true }
}

/**
 * The most informative line of a child's stderr.
 *
 * A native-addon failure prints a stack whose FIRST line is a file path
 * (`.../bindings.js:121`), which says nothing. The line that names the actual
 * cause — "compiled against a different Node.js version", "Module did not
 * self-register", "ERR_DLOPEN_FAILED" — is further down, so look for it.
 */
function firstMeaningfulLine(text) {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const cause = lines.find(
    (l) =>
      /NODE_MODULE_VERSION|did not self-register|ERR_DLOPEN|was compiled against|Error:/.test(l)
  )
  return cause ?? lines[0] ?? 'the process exited non-zero'
}

/** Rebuild the addon for the target runtime. */
function rebuild() {
  const binDir = join(ROOT, 'node_modules', '.bin')
  const electronRebuildBin = join(binDir, process.platform === 'win32' ? 'electron-rebuild.cmd' : 'electron-rebuild')
  const nodeGypBin = join(binDir, process.platform === 'win32' ? 'node-gyp.cmd' : 'node-gyp')

  let cmd
  if (target === 'node') {
    if (existsSync(nodeGypBin)) {
      cmd = { command: nodeGypBin, args: ['rebuild', '-C', 'node_modules/better-sqlite3'] }
    } else {
      cmd = { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: ['rebuild', 'better-sqlite3'] }
    }
  } else {
    cmd = {
      command: existsSync(electronRebuildBin) ? electronRebuildBin : (process.platform === 'win32' ? 'electron-rebuild.cmd' : 'electron-rebuild'),
      args: ['-f', '-w', 'better-sqlite3']
    }
  }

  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}` }
  const res = spawnSync(cmd.command, cmd.args, {
    cwd: ROOT,
    stdio: 'inherit',
    env,
    shell: process.platform === 'win32'
  })

  if (res.error) throw new Error(`${cmd.command} could not be run: ${res.error.message}`)
  if (res.status !== 0) {
    throw new Error(`${cmd.command} exited with code ${res.status}`)
  }
}

if (target === 'electron' && !existsSync(electronBin)) {
  console.error(
    `[ensure-native-abi] electron binary not found at ${electronBin}. Run \`npm install\` first.`
  )
  process.exit(1)
}

const first = probe()
if (first.ok && !force) {
  console.log(`[ensure-native-abi] better-sqlite3 opens a database under ${target} — OK.`)
  process.exit(0)
}

console.log(
  `[ensure-native-abi] better-sqlite3 cannot open a database under ${target}` +
    (first.error ? ` (${first.error})` : '') +
    ' — rebuilding for it.'
)

try {
  rebuild()
} catch (err) {
  console.error(`[ensure-native-abi] rebuild failed: ${err.message}`)
  process.exit(1)
}

const second = probe()
if (!second.ok) {
  console.error(
    `[ensure-native-abi] still cannot load better-sqlite3 under ${target} after rebuild` +
      (second.error ? ` (${second.error})` : '') +
      '.'
  )
  process.exit(1)
}

console.log(`[ensure-native-abi] better-sqlite3 now opens a database under ${target} — OK.`)
process.exit(0)
