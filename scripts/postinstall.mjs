#!/usr/bin/env node
/**
 * postinstall — rebuild `better-sqlite3` against Electron's ABI.
 *
 * WHY THIS IS A SCRIPT AND NOT A ONE-LINER
 * ----------------------------------------
 * It used to be:
 *
 *     electron-rebuild -f -w better-sqlite3 || node -e "console.error('… FAILED …')"
 *
 * The `|| node -e "…"` swallows the failure: the fallback command SUCCEEDS, so the
 * whole postinstall exits 0. `npm ci` reported a clean install, CI went green, and
 * the app started with a `better-sqlite3` built for the wrong ABI — which means NO
 * DATABASE: no chat history, no usage ledger, no knowledge graph, all silently
 * non-persistent. The CI workflow even documented this as intentional ("it has a
 * `|| echo` fallback so a rebuild hiccup never fails install"), which is precisely
 * the property that made a broken build indistinguishable from a working one.
 *
 * The right split is by AUDIENCE:
 *
 *  - In CI / a production install, a failed rebuild is FATAL. Exit non-zero so the
 *    pipeline stops at the install step, where the cause is obvious, instead of at
 *    a mystifying runtime symptom weeks later.
 *  - On a developer machine, a failed rebuild is a WARNING. Someone running
 *    `npm install` to poke at the renderer should not be blocked by a native
 *    toolchain problem — but they must be told loudly, with the fix.
 *
 * `CODEXA_SKIP_REBUILD=1` opts out entirely (useful for Docker layers that rebuild
 * later, and for `--ignore-scripts` workflows).
 */
import { spawnSync } from 'node:child_process'

/** Truthy for the standard CI environment variables. */
const isCi =
  process.env.CI === 'true' ||
  process.env.CI === '1' ||
  process.env.GITHUB_ACTIONS === 'true' ||
  process.env.CONTINUOUS_INTEGRATION === 'true'

const FIX = 'npm run rebuild'

if (process.env.CODEXA_SKIP_REBUILD === '1') {
  console.log('[postinstall] CODEXA_SKIP_REBUILD=1 — skipping the better-sqlite3 rebuild.')
  process.exit(0)
}

if ((process.env.K_SERVICE || process.env.CONTROL_PLANE_PORT) && !process.env.CODEXA_FORCE_REBUILD) {
  console.log('[postinstall] Hosted web preview environment detected — skipping Electron native rebuild.')
  process.exit(0)
}

const result = spawnSync('electron-rebuild', ['-f', '-w', 'better-sqlite3'], {
  stdio: 'inherit',
  shell: process.platform === 'win32'
})

if (result.status === 0) process.exit(0)

const reason =
  result.error?.code === 'ENOENT'
    ? 'electron-rebuild was not found (are devDependencies installed?)'
    : `electron-rebuild exited with code ${String(result.status ?? 'unknown')}`

const message = [
  '',
  '[postinstall] FAILED to rebuild better-sqlite3 for Electron.',
  `  Reason: ${reason}`,
  '',
  '  Consequence: the native SQLite binding is built for the wrong ABI, so the app',
  '  starts with NO DATABASE — chat history, the usage ledger and the knowledge',
  '  graph will not persist, and nothing at runtime will say so.',
  '',
  `  Fix: ${FIX}`,
  ''
].join('\n')

if (isCi) {
  // FATAL in CI. A green pipeline must not be able to ship this.
  console.error(message)
  console.error('[postinstall] Failing the install because this is a CI environment.')
  process.exit(1)
}

console.warn(message)
console.warn('[postinstall] Continuing anyway (developer machine). Run the fix above before packaging.')
process.exit(0)
