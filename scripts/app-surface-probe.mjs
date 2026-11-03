#!/usr/bin/env node
/**
 * DIAGNOSTIC PROBE — re-runs the two failing threads (T3 agent turn, T4
 * approval gate) with deep instrumentation, plus captures the app's own
 * diagnostics ring (which reported an uncaught exception) and the main-process
 * log, so the failure can be classified as HARNESS vs REAL DEFECT.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import net from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, createWriteStream, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ELECTRON = require('electron')
const OUT = process.env.E2E_OUT || join(tmpdir(), 'codexa-probe')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log(...a)

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => res(port))
    })
  })
}

function seedHome(providerPort) {
  const home = mkdtempSync(join(tmpdir(), 'codexa-probe-home-'))
  const project = join(home, 'project')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'alpha.ts'), 'export const alpha = 1\n')
  const cfgDir = join(home, '.config', 'codexa')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, 'settings.json'),
    JSON.stringify(
      {
        provider: {
          type: 'custom',
          baseURL: `http://127.0.0.1:${providerPort}/v1`,
          apiKey: 'probe-key',
          model: 'mock/model',
          wireFormat: 'openai'
        },
        search: { enabled: false },
        limits: { semanticRecall: false },
        code: { lastProjectDir: project, recentProjects: [project] }
      },
      null,
      2
    ),
    { mode: 0o600 }
  )
  return { home, project }
}

function startMockProvider(port) {
  const script = []
  const served = []
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock/model', name: 'Mock', context_length: 128000 }] }))
      return
    }
    if (req.method === 'POST' && url.endsWith('/chat/completions')) {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        let body = {}
        try { body = JSON.parse(raw) } catch { /* ignore */ }
        const offersTools = Array.isArray(body.tools) && body.tools.length > 0
        const step = offersTools ? script.shift() : undefined
        served.push({ offersTools, step: step?.tool ?? (step ? 'text' : 'aux-text') })
        streamStep(res, step)
      })
      return
    }
    res.writeHead(404).end()
  })
  server.listen(port, '127.0.0.1')
  return { script, served, close: () => new Promise((r) => server.close(r)) }
}

function streamStep(res, step) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const base = { id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'mock/model' }
  const send = (o) => res.write(`data: ${JSON.stringify({ ...base, ...o })}\n\n`)
  if (step?.tool) {
    const id = `call_${Math.random().toString(36).slice(2, 10)}`
    send({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name: step.tool, arguments: '' } }] }, finish_reason: null }] })
    send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(step.args) } }] }, finish_reason: null }] })
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
  } else {
    send({ choices: [{ index: 0, delta: { role: 'assistant', content: step?.text ?? 'Done.' }, finish_reason: null }] })
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  }
  send({ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 30, total_tokens: 1230 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.seq = 0
    this.pending = new Map()
    this.listeners = new Map()
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = () => res()
      this.ws.onerror = (e) => rej(new Error(`CDP socket error: ${e.message ?? e}`))
    })
    this.ws.onmessage = (m) => {
      const msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString())
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        if (msg.error) p.rej(new Error(`${p.method}: ${msg.error.message}`))
        else p.res(msg.result)
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params)
      }
    }
  }
  on(method, fn) { this.listeners.set(method, [...(this.listeners.get(method) ?? []), fn]) }
  async send(method, params = {}) {
    await this.ready
    const id = ++this.seq
    const p = new Promise((res, rej) => this.pending.set(id, { res, rej, method }))
    this.ws.send(JSON.stringify({ id, method, params }))
    return p
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  close() { try { this.ws.close() } catch { /* noop */ } }
}

async function attach(cdpPort) {
  for (let i = 0; i < 300; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
      const page = list.find((t) => t.type === 'page' && /\/renderer\/index\.html/.test(t.url))
      if (page) return new Cdp(page.webSocketDebuggerUrl)
    } catch { /* not yet */ }
    await sleep(250)
  }
  throw new Error('renderer never appeared')
}

async function waitFor(cdp, expr, { timeout = 15000, label = expr } = {}) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeout) {
    try { last = await cdp.eval(expr); if (last) return last } catch (e) { last = String(e) }
    await sleep(120)
  }
  throw new Error(`timeout waiting for: ${label} (last: ${JSON.stringify(last)})`)
}

async function clickEl(cdp, elExpr, label = elExpr) {
  const box = await waitFor(
    cdp,
    `(() => { const el = ${elExpr}; if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); if (!r.width) return null; return { x: r.left + Math.min(r.width / 2, 40), y: r.top + r.height / 2 } })()`,
    { label: `clickable ${label}` }
  )
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await cdp.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
  }
  await sleep(250)
}

const KEYS = { Enter: { code: 'Enter', vk: 13, text: '\r' } }
async function press(cdp, key) {
  const k = KEYS[key]
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, text: k.text, unmodifiedText: k.text })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk })
  await sleep(220)
}
const typeText = async (cdp, text) => { await cdp.send('Input.insertText', { text }); await sleep(200) }

const RECORD = `(() => {
  window.__events = []
  const orig = window.codexa.onAgentEvent.bind(window.codexa)
  window.codexa.onAgentEvent((e) => { window.__events.push(e); try { orig(e) } catch {} })
  window.__toasts = []
  const seen = new WeakSet()
  const scan = () => {
    for (const el of document.querySelectorAll('.cdx-toast')) {
      if (seen.has(el)) continue
      seen.add(el)
      window.__toasts.push([...el.classList].find((c) => c.startsWith('cdx-toast--'))?.slice(11) + '|' + (el.querySelector('.cdx-toast__msg')?.textContent ?? ''))
    }
  }
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true })
  scan()
  return true
})()`

async function main() {
  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
  const providerPort = await freePort()
  const cdpPort = await freePort()
  const provider = startMockProvider(providerPort)
  const { home, project } = seedHome(providerPort)
  log(`home: ${home}`)

  const appLog = createWriteStream(join(OUT, 'app.log'))
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent-probe',
    ELECTRON_ENABLE_LOGGING: '1'
  }
  delete env.ELECTRON_RENDERER_URL
  const app = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${cdpPort}`, '--password-store=basic'], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  app.stdout.pipe(appLog)
  app.stderr.pipe(appLog)

  let cdp
  try {
    cdp = await attach(cdpPort)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await waitFor(cdp, `document.readyState === 'complete'`, { timeout: 30000 })
    await waitFor(cdp, `!document.querySelector('.cdx-boot')`, { timeout: 45000, label: 'boot overlay' })
    await cdp.eval(RECORD)
    await cdp.eval(`window.location.hash = '#/dashboard'`)
    await sleep(2000)

    // ── T3: capture EVERY agent event + the rendered transcript ────────────
    log('\n=== T3: agent turn — full event trace ===')
    provider.script.push({ tool: 'list_dir', args: { path: project } }, { text: 'ANSWER_SENTINEL_42 the project directory contains the expected files.' })
    await clickEl(cdp, `document.querySelector('.cdx-composer__textarea')`, 'composer')
    await typeText(cdp, 'list the project directory')
    await press(cdp, 'Enter')
    await sleep(9000)

    const events = await cdp.eval(`window.__events.map((e) => e.type + (e.name ? ':' + e.name : '') + (e.text ? ':' + String(e.text).slice(0, 60) : ''))`)
    log('agent events:', JSON.stringify(events, null, 1))

    const transcript = await cdp.eval(`(() => {
      const root = document.querySelector('.cdx-msglist')
      if (!root) return 'NO .cdx-msglist'
      return root.innerText
    })()`)
    log('\n--- transcript innerText ---')
    log(transcript)
    log('--- end transcript ---')
    log('sentinel present:', String(transcript).includes('ANSWER_SENTINEL_42'))

    const html = await cdp.eval(`(() => {
      const root = document.querySelector('.cdx-msglist')
      if (!root) return 'NO ROOT'
      return [...root.children].map((c) => c.className + ' >> ' + (c.innerText || '').slice(0, 90)).join('\\n')
    })()`)
    log('\n--- transcript children ---')
    log(html)

    // ── T4: approval ───────────────────────────────────────────────────────
    log('\n=== T4: approval gate ===')
    const target = join(project, 'approved.ts')
    provider.script.push({ tool: 'write_file', args: { path: target, content: 'export const ok = true\n' } }, { text: 'Wrote approved.ts.' })
    await clickEl(cdp, `document.querySelector('.cdx-composer__textarea')`, 'composer')
    await typeText(cdp, 'write approved.ts')
    await press(cdp, 'Enter')
    const gotApproval = await waitFor(cdp, `Boolean(document.querySelector('.cdx-approve-inline'))`, { timeout: 20000, label: 'approval card' }).then(() => true).catch(() => false)
    log('approval card present:', gotApproval)
    if (gotApproval) {
      const card = await cdp.eval(`(() => {
        const c = document.querySelector('.cdx-approve-inline')
        return c.innerText + ' || buttons=' + [...c.querySelectorAll('button')].map((b) => b.className + ':' + b.textContent.trim()).join(',')
      })()`)
      log('approval card content:', card)
      log('file exists before allow:', existsSync(target))
      await clickEl(cdp, `document.querySelector('.cdx-approve-inline__allow')`, 'Allow')
      await sleep(4000)
      log('file exists after allow:', existsSync(target))
      const evts2 = await cdp.eval(`window.__events.slice(-14).map((e) => e.type + (e.name ? ':' + e.name : '') + (e.result ? ':' + String(e.result).slice(0, 80) : '') + (e.isError ? ':ERR' : ''))`)
      log('events after allow:', JSON.stringify(evts2, null, 1))
      const toasts = await cdp.eval(`window.__toasts`)
      log('toasts:', JSON.stringify(toasts))
    }

    // ── diagnostics ring: what uncaught exception was reported? ───────────
    log('\n=== diagnostics ring ===')
    const diag = await cdp.eval(`window.codexa.getDiagnostics()`)
    log(JSON.stringify(diag, null, 1).slice(0, 3000))

    // ── the main-process log the app wrote ────────────────────────────────
    const appLogPath = join(home, '.config', 'codexa', 'logs', 'codexa.log')
    if (existsSync(appLogPath)) {
      const content = readFileSync(appLogPath, 'utf8')
      log('\n=== main-process log: ERROR/WARN lines ===')
      const lines = content.split('\n').filter((l) => /\b(ERROR|WARN)\b/.test(l))
      log(lines.slice(-40).join('\n'))
      log('\n=== main-process log: uncaught ===')
      log(content.split('\n').filter((l) => /uncaught|unhandled/i.test(l)).slice(-20).join('\n'))
    } else {
      log('\n(no main-process log at', appLogPath, ')')
    }
  } catch (err) {
    log('PROBE ERROR:', err instanceof Error ? err.message : String(err))
  } finally {
    cdp?.close()
    try { process.kill(-app.pid, 'SIGTERM') } catch { app.kill('SIGTERM') }
    await Promise.race([new Promise((r) => app.once('exit', r)), sleep(6000)])
    if (app.exitCode === null) app.kill('SIGKILL')
    await provider.close()
    if (!process.env.E2E_KEEP) rmSync(home, { recursive: true, force: true })
    else log('kept home:', home)
  }
}

void main()
