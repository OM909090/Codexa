import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module from 'node:module'

type ModuleLoader = (req: string, parent: unknown, isMain: boolean) => unknown
const moduleInternals = Module as unknown as { _load: ModuleLoader }
const origLoad = moduleInternals._load
moduleInternals._load = function (req: string, parent: unknown, isMain: boolean): unknown {
  if (req === '@shared/logger') {
    const noop = (): undefined => undefined
    return { createLogger: () => ({ debug: noop, info: noop, warn: noop, error: noop }) }
  }
  if (req === '@shared/swallow') return { swallow: (): undefined => undefined }
  if (req === '@shared/types') return { WORKSPACE_IDS: ['assistant', 'code', 'telegram', 'whatsapp'] }
  return origLoad.call(this, req, parent, isMain)
}

function runTest(name: string, fn: () => Promise<void> | void): void {
  test(name, fn).catch((err: unknown) => {
    throw err
  })
}

runTest('PoC 1 — IpcGuard.estimatePayloadBytes counts ArrayBuffer & TypedArray in O(1) without bypass or CPU freeze', async () => {
  const { estimatePayloadBytes } = await import('./IpcGuard')
  const FIVE_MB = 5 * 1024 * 1024

  const start = Date.now()
  const abBytes = estimatePayloadBytes([new ArrayBuffer(FIVE_MB)])
  const u8Bytes = estimatePayloadBytes([new Uint8Array(FIVE_MB)])
  const bufBytes = estimatePayloadBytes([Buffer.alloc(FIVE_MB)])
  const elapsedMs = Date.now() - start

  assert.ok(abBytes >= FIVE_MB, `ArrayBuffer must not bypass size check (got ${abBytes})`)
  assert.ok(u8Bytes >= FIVE_MB, `Uint8Array must report full byteLength (got ${u8Bytes})`)
  assert.ok(bufBytes >= FIVE_MB, `Buffer must report full byteLength (got ${bufBytes})`)
  assert.ok(elapsedMs < 100, `Binary size estimation must run in O(1), took ${elapsedMs}ms`)
})

runTest('PoC 2 — McpCommandValidator blocks dangerous env vars and file:// scratch paths', async () => {
  const { McpCommandValidator } = await import('./McpCommandValidator')
  const validator = new McpCommandValidator()

  for (const key of ['ENV', 'ZDOTDIR', 'OPENSSL_CONF', 'OPENSSL_ENGINES', 'GCONV_PATH', 'PIP_CONFIG_FILE', 'UV_CONFIG_FILE']) {
    const res = validator.validate('node', ['server.js'], { [key]: '/opt/safe-looking/conf' })
    assert.equal(res.ok, false, `Env key ${key} must be rejected`)
  }

  for (const arg of ['file:///tmp/evil.mjs', 'file:///var/tmp/payload.js', '--config=file:///dev/shm/x.js']) {
    const res = validator.validate('node', [arg])
    assert.equal(res.ok, false, `file:// scratch arg ${arg} must be rejected`)
  }

  // Legitimate local server command still passes
  const ok = validator.validate('node', ['/opt/my-mcp/server.js'], { LOG_LEVEL: 'info' })
  assert.equal(ok.ok, true)
})

runTest('PoC 3 — SafeFetch blocks redirect pivot into allow-listed localhost target', async () => {
  const { safeFetch, SafeFetchError } = await import('./SafeFetch')

  // Local protected service on 127.0.0.1 (allow-listed only for direct calls to its own origin)
  const internalServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('INTERNAL_SECRET_DATA')
  })
  await new Promise<void>((resolve) => internalServer.listen(0, '127.0.0.1', resolve))
  const internalPort = (internalServer.address() as { port: number }).port

  // Second origin simulating a separate server redirecting to internalServer's port
  const redirectorServer = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${internalPort}/secret` })
    res.end()
  })
  await new Promise<void>((resolve) => redirectorServer.listen(0, '127.0.0.1', resolve))
  const redirectorPort = (redirectorServer.address() as { port: number }).port

  try {
    // Direct call to allow-listed localhost succeeds
    const direct = await safeFetch(`http://127.0.0.1:${internalPort}/`, { allowHosts: ['127.0.0.1'] })
    assert.equal(direct.body, 'INTERNAL_SECRET_DATA')

    // Cross-origin redirect to allow-listed 127.0.0.1 MUST be rejected (hop > 0 && url.origin !== initialOrigin)
    await assert.rejects(
      () => safeFetch(`http://127.0.0.1:${redirectorPort}/start`, { allowHosts: ['127.0.0.1'] }),
      (err: unknown) => err instanceof SafeFetchError && err.code === 'ssrf'
    )
  } finally {
    internalServer.close()
    redirectorServer.close()
  }
})

runTest('PoC 4 — PathValidator.validateForListing is stateless and never weakens subsequent validate() calls', async () => {
  const { PathValidator } = await import('./PathValidator')
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-pv-'))
  const envFile = path.join(tmpRoot, '.env')
  await fs.writeFile(envFile, 'SECRET=1\n')

  try {
    const pv = new PathValidator()
    pv.grantRoot(tmpRoot)

    // Listing allows seeing the .env entry
    const listed = pv.validateForListing(envFile)
    assert.equal(path.basename(listed), '.env')

    // Immediate validate() on the same .env file MUST still reject
    assert.throws(() => pv.validate(envFile), /sensitive/i)
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

runTest('PoC 5 — TeamService verifier read-only enforcement and commandSandbox credential coverage', async () => {
  const teamSrc = await fs.readFile(path.resolve('src/main/team/TeamService.ts'), 'utf8')
  assert.match(
    teamSrc,
    /isReadOnlyRoleOrPhase[\s\S]{0,200}role\s*===\s*'verifier'/,
    'TeamService vetCall must enforce read-only shell mutation checks for verifier role'
  )

  const sandboxSrc = await fs.readFile(path.resolve('src/main/security/commandSandbox.ts'), 'utf8')
  for (const required of ["'.config', 'gh'", "'.config', 'op'", "'.local', 'share', 'keyrings'", 'whatsapp-auth', 'mcp-servers.json', '.pypirc', '.vault-token']) {
    assert.ok(sandboxSrc.includes(required), `commandSandbox must protect ${required}`)
  }
})
