/**
 * End-to-end lifecycle test that mirrors EXACTLY what BrowserOsEngine does when
 * the agent calls browser_engine_start(engine:"browseros"):
 *
 *   1. probe /system/health   (already running?)
 *   2. spawn the AppRun DETACHED, with --user-data-dir and NO
 *      --remote-debugging-port (overriding it breaks BrowserOS's own sidecar)
 *   3. poll /system/health until ready
 *   4. connect with Codexa's MCP client, list + call a tool
 *   5. shutdown: kill the detached process GROUP (negative pid), like
 *      browser_engine_stop
 */
const { spawn } = require('node:child_process')
const { existsSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')

const HOME = join(homedir(), '.config', 'codexa', 'browseros')
const APPRUN = join(HOME, 'squashfs-root', 'AppRun')
const PROFILE = join(HOME, 'profile')
const MCP_URL = 'http://127.0.0.1:9200/mcp'
const HEALTH = 'http://127.0.0.1:9200/system/health'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

async function healthy() {
  try {
    const res = await fetch(HEALTH, { signal: AbortSignal.timeout(2500) })
    return res.ok
  } catch {
    return false
  }
}

async function main() {
  console.log('1. pre-flight health:', (await healthy()) ? 'already running' : 'not running')
  if (!existsSync(APPRUN)) throw new Error(`AppRun missing: ${APPRUN}`)

  let pid = null
  if (!(await healthy())) {
    const child = spawn(
      APPRUN,
      [`--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check'],
      { detached: true, stdio: 'ignore', env: process.env }
    )
    child.unref()
    pid = child.pid
    console.log('2. spawned detached, pid', pid)

    const deadline = Date.now() + 90_000
    let ready = false
    while (Date.now() < deadline) {
      if (await healthy()) { ready = true; break }
      await delay(1000)
    }
    console.log('3. health after launch:', ready ? 'READY' : 'TIMED OUT')
    if (!ready) throw new Error('never became healthy')
  }

  const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const client = new Client({ name: 'codexa', version: '1.0.0' }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL)))
  const listed = await client.listTools()
  console.log('4. MCP connected — tools:', (listed.tools || []).length)

  const nav = await client.callTool({ name: 'navigate', arguments: { url: 'https://example.com' } })
  const navText = (nav.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
  console.log('5. navigate(example.com) →', navText.slice(0, 200).replace(/\n/g, ' | '))

  const read = await client.callTool({ name: 'read', arguments: {} })
  const readText = (read.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
  console.log('6. read() →', readText.slice(0, 160).replace(/\n/g, ' | '))

  await client.close()
  console.log('7. MCP closed')

  if (pid !== null) {
    try { process.kill(-pid, 'SIGTERM'); console.log('8. killed process group', -pid) }
    catch { try { process.kill(pid, 'SIGTERM'); console.log('8. killed pid', pid) } catch (e) { console.log('8. kill failed:', e.message) } }
    await delay(3000)
    console.log('9. health after stop:', (await healthy()) ? 'STILL UP (bad)' : 'DOWN (correct)')
  } else {
    console.log('8. left the pre-existing instance running (not ours to kill)')
  }
  console.log('LIFECYCLE OK')
}

main().catch((err) => { console.error('FAILED:', err.message || err); process.exit(1) })
