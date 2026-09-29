#!/usr/bin/env node
/**
 * REAL-APP check of the Code workspace editor: tabs, undo and save — including
 * while the AGENT edits the same file.
 *
 * What it drives is the shipped app, not a mock of it:
 *   • the BUILT app (`out/`) in Electron, under Xvfb, with an ISOLATED home
 *     (HOME / XDG_* point into a temp dir, `--password-store=basic`, no session
 *     bus) — the real ~/.config/codexa and keyring are never touched;
 *   • a scripted OpenAI-compatible MOCK PROVIDER on loopback, so the agent's
 *     write_file / run_command calls travel the real path: Orchestrator →
 *     approval → ToolRegistry → FileTools/ShellTools → events → renderer;
 *   • the renderer over the Chrome DevTools Protocol with REAL input: mouse
 *     clicks on the tree/tabs/editor, key events into Monaco (Ctrl+Z/Y/S), and
 *     text typed through Input.insertText. Screenshots land in the output dir.
 *
 * It reports what it SEES (editor text, unsaved dots, disk content, toasts,
 * dialogs, renderer exceptions) against what an editor should do, and exits 1 on
 * any failed check.
 *
 * Usage:  npm run build && npm run test:e2e:editor
 *         (= xvfb-run -a -s "-screen 0 1600x1000x24" node scripts/code-editor-e2e.mjs)
 * Env:    E2E_OUT=<dir> (default /tmp/codexa-editor-e2e), E2E_KEEP=1 keeps the temp home.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import net from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ELECTRON = require('electron') // the binary path when required from Node
const OUT = process.env.E2E_OUT || join(tmpdir(), 'codexa-editor-e2e')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ─── results ────────────────────────────────────────────────────────────────
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? `  — ${detail}` : ''}`)
}
const norm = (s) => (s ?? '').replace(/\s+$/, '')
const same = (a, b) => norm(a) === norm(b)

// ─── isolated home + project ────────────────────────────────────────────────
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
  const home = mkdtempSync(join(tmpdir(), 'codexa-e2e-home-'))
  const project = join(home, 'project')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'alpha.ts'), 'export const alpha = 1\n')
  writeFileSync(join(project, 'beta.ts'), 'export const beta = 2\n')
  const cfgDir = join(home, '.config', 'codexa')
  mkdirSync(cfgDir, { recursive: true })
  const settings = {
    provider: {
      type: 'custom',
      baseURL: `http://127.0.0.1:${providerPort}/v1`,
      apiKey: 'e2e-key',
      model: 'mock/model',
      wireFormat: 'openai'
    },
    // Nothing that would reach out of the sandbox on boot.
    search: { enabled: false },
    limits: { semanticRecall: false },
    code: { lastProjectDir: project, recentProjects: [project] }
  }
  writeFileSync(join(cfgDir, 'settings.json'), JSON.stringify(settings, null, 2), { mode: 0o600 })
  return { home, project }
}

// ─── scripted mock provider (OpenAI-compatible, streaming) ──────────────────
function startMockProvider(port) {
  const script = [] // steps for requests that OFFER tools; others get plain text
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
        try {
          body = JSON.parse(raw)
        } catch {
          /* malformed → plain text */
        }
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
  send({ choices: [], usage: { prompt_tokens: 12000, completion_tokens: 30, total_tokens: 12030 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

// ─── CDP client (Node 22 global WebSocket) ──────────────────────────────────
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
  on(method, fn) {
    this.listeners.set(method, [...(this.listeners.get(method) ?? []), fn])
  }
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
  close() {
    try {
      this.ws.close()
    } catch {
      /* already closed */
    }
  }
}

async function attach(cdpPort) {
  for (let i = 0; i < 240; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
      const page = list.find((t) => t.type === 'page' && /\/renderer\/index\.html/.test(t.url))
      if (page) return new Cdp(page.webSocketDebuggerUrl)
    } catch {
      /* not listening yet */
    }
    await sleep(250)
  }
  throw new Error('main renderer never appeared on the DevTools endpoint')
}

// ─── UI helpers (real input) ────────────────────────────────────────────────
async function waitFor(cdp, expr, { timeout = 15000, label = expr } = {}) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeout) {
    try {
      last = await cdp.eval(expr)
      if (last) return last
    } catch (err) {
      last = String(err)
    }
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
  await sleep(150)
}

const KEYS = {
  End: { code: 'End', vk: 35 },
  Home: { code: 'Home', vk: 36 },
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  z: { code: 'KeyZ', vk: 90 },
  y: { code: 'KeyY', vk: 89 },
  s: { code: 'KeyS', vk: 83 }
}
async function press(cdp, key, { ctrl = false } = {}) {
  const k = KEYS[key]
  const modifiers = ctrl ? 2 : 0
  const withText = k.text && !ctrl
  await cdp.send('Input.dispatchKeyEvent', {
    type: withText ? 'keyDown' : 'rawKeyDown',
    key,
    code: k.code,
    windowsVirtualKeyCode: k.vk,
    nativeVirtualKeyCode: k.vk,
    modifiers,
    ...(withText ? { text: k.text, unmodifiedText: k.text } : {})
  })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers })
  await sleep(200)
}
const typeText = async (cdp, text) => {
  await cdp.send('Input.insertText', { text })
  await sleep(200)
}

const treeRow = (name) =>
  `[...document.querySelectorAll('.cdx-tree__row')].find((b) => b.querySelector('.cdx-tree__name')?.textContent === ${JSON.stringify(name)})`
const fileTab = (name) =>
  `[...document.querySelectorAll('.cdx-code__tab')].find((t) => !t.classList.contains('cdx-code__tab--diff') && t.querySelector('.cdx-code__tab-name')?.textContent === ${JSON.stringify(name)})`
const EDITOR_LINES = `document.querySelector('.cdx-code__editor .monaco-editor:not(.monaco-diff-editor *) .view-lines')`

/** The text on screen in the file editor (small files render every line). */
async function editorText(cdp) {
  return cdp.eval(`(() => {
    if (document.querySelector('.cdx-code__editor .monaco-diff-editor')) return '<diff editor shown>'
    const vl = ${EDITOR_LINES}
    if (!vl) return null
    const rows = [...vl.querySelectorAll('.view-line')].map((l) => ({ top: parseFloat(l.style.top) || 0, t: l.textContent.replace(/\\u00a0/g, ' ') }))
    rows.sort((a, b) => a.top - b.top)
    return rows.map((r) => r.t).join('\\n')
  })()`)
}
async function waitEditor(cdp, expected) {
  const t0 = Date.now()
  let got
  while (Date.now() - t0 < 6000) {
    got = await editorText(cdp)
    if (same(got, expected)) return got
    await sleep(120)
  }
  return got
}
/** Wait for the editor to show `expected`, then record the check. */
async function expectEditor(cdp, name, expected) {
  const got = await waitEditor(cdp, expected)
  check(name, same(got, expected), same(got, expected) ? '' : `saw ${JSON.stringify(norm(got))}`)
}
const tabDirty = (cdp, name) => cdp.eval(`Boolean(${fileTab(name)}?.querySelector('.cdx-code__tab-dirty'))`)
/** The unsaved dot settles a render after the change; poll briefly for `want`. */
async function expectDirty(cdp, name, tab, want) {
  let got
  for (let i = 0; i < 15; i++) {
    got = await tabDirty(cdp, tab)
    if (got === want) break
    await sleep(100)
  }
  check(name, got === want, got === want ? '' : `unsaved dot is ${got ? 'shown' : 'not shown'}`)
}
const hasDiffTab = (cdp) => cdp.eval(`Boolean(document.querySelector('.cdx-code__tab--diff'))`)

/**
 * Every toast the app shows, recorded as it appears (toasts expire, so sampling
 * the DOM later would miss them). Entries are "<kind>|<message>".
 */
const RECORD_TOASTS = `(() => {
  window.__e2eToasts = []
  const seen = new WeakSet()
  const scan = () => {
    for (const el of document.querySelectorAll('.cdx-toast')) {
      if (seen.has(el)) continue
      seen.add(el)
      const kind = [...el.classList].find((c) => c.startsWith('cdx-toast--'))?.slice(11) ?? '?'
      window.__e2eToasts.push(kind + '|' + (el.querySelector('.cdx-toast__msg')?.textContent ?? ''))
    }
  }
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true })
  scan()
  return true
})()`
const allToasts = async (cdp) => (await cdp.eval(`window.__e2eToasts`)) ?? []

/**
 * Click into the editor, then put the caret at the end of LINE 1. (Not Ctrl+End:
 * every fixture ends in a newline, so the end of the file is an empty line 2.)
 * Everything typed is a single space-free token — Monaco undoes typing word by
 * word, and one token keeps "one Ctrl+Z" meaning one known step.
 */
async function focusEditorEnd(cdp) {
  await clickEl(cdp, EDITOR_LINES, 'editor')
  await press(cdp, 'Home', { ctrl: true })
  await press(cdp, 'End')
}

async function sendToAgent(cdp, text) {
  await clickEl(cdp, `document.querySelector('.cdx-code__agent-composer textarea')`, 'composer')
  await typeText(cdp, text)
  await press(cdp, 'Enter')
}

async function allowPending(cdp) {
  await clickEl(cdp, `document.querySelector('.cdx-approve-inline__allow')`, 'Allow')
}

/**
 * Stand-in for window.confirm. The app asks before a save would overwrite a newer
 * disk version, and a native Electron dialog under Xvfb would block the renderer
 * with nobody to click it. The stub records the question through a CDP binding
 * and answers with the current policy.
 */
const STUB_CONFIRM = `(() => {
  window.__e2eConfirm = false
  window.confirm = (m) => {
    try { window.__e2eDialog(String(m)) } catch {}
    return window.__e2eConfirm === true
  }
  return true
})()`
async function setDialogPolicy(cdp, policy) {
  dialogPolicy = policy
  await cdp.eval(`window.__e2eConfirm = ${policy === 'accept'}`)
}

let shotN = 0
async function shot(cdp, name) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const file = join(OUT, `${String(++shotN).padStart(2, '0')}-${name}.png`)
  writeFileSync(file, Buffer.from(data, 'base64'))
  return file
}

async function waitDisk(path, expected, timeout = 15000) {
  const t0 = Date.now()
  let got
  while (Date.now() - t0 < timeout) {
    got = readFileSync(path, 'utf8')
    if (same(got, expected)) return got
    await sleep(120)
  }
  return got
}
async function expectDisk(name, path, expected, timeout) {
  const got = await waitDisk(path, expected, timeout)
  check(name, same(got, expected), same(got, expected) ? '' : `disk holds ${JSON.stringify(norm(got))}`)
}

/** Wait until the mock has served every scripted step and the UI settled. */
async function waitAgentIdle(cdp, provider, timeout = 20000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const approving = await cdp.eval(`Boolean(document.querySelector('.cdx-approve-inline'))`)
    if (provider.script.length === 0 && !approving) {
      const busy = await cdp.eval(`Boolean(document.querySelector('.cdx-code__agent-composer [aria-label="Stop"]'))`)
      if (!busy) {
        await sleep(600)
        return
      }
    }
    await sleep(150)
  }
  throw new Error('agent run did not settle')
}

// ─── the scenarios ──────────────────────────────────────────────────────────
// Text on line 1 of each fixture as the scenarios change it. Typed additions are
// single tokens with no spaces (see focusEditorEnd).
const A0 = 'export const alpha = 1'
const A1 = `${A0}//A1`
const B0 = 'export const beta = 2'
const B1 = `${B0}//B1`

async function scenarios(cdp, provider, project) {
  const alpha = join(project, 'alpha.ts')
  const beta = join(project, 'beta.ts')

  console.log('\nS1 — tabs keep per-file text; undo stays in its own file; save')
  await clickEl(cdp, treeRow('alpha.ts'), 'tree alpha.ts')
  await expectEditor(cdp, 'open alpha.ts shows its disk text', A0)
  await focusEditorEnd(cdp)
  await typeText(cdp, '//A1')
  await expectEditor(cdp, 'typing in alpha shows the edit', A1)
  await expectDirty(cdp, 'alpha shows the unsaved dot', 'alpha.ts', true)
  await clickEl(cdp, treeRow('beta.ts'), 'tree beta.ts')
  await expectEditor(cdp, 'switching to beta shows BETA, not alpha’s edit', B0)
  await focusEditorEnd(cdp)
  await typeText(cdp, '//B1')
  await expectEditor(cdp, 'typing in beta shows the edit', B1)
  await expectDirty(cdp, 'beta shows the unsaved dot', 'beta.ts', true)
  await clickEl(cdp, fileTab('alpha.ts'), 'tab alpha.ts')
  await expectEditor(cdp, 'back on alpha: the unsaved edit survived the switch', A1)
  await expectDirty(cdp, 'alpha is still unsaved after the switch', 'alpha.ts', true)
  await shot(cdp, 's1-two-unsaved-tabs')
  await focusEditorEnd(cdp)
  await press(cdp, 'z', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Z undoes alpha’s typing', A0)
  await expectDirty(cdp, 'undoing back to the saved text clears the unsaved dot', 'alpha.ts', false)
  await press(cdp, 'z', { ctrl: true })
  await expectEditor(cdp, 'a 2nd Ctrl+Z never pours another file’s text into alpha', A0)
  await press(cdp, 'y', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Y redoes', A1)
  await press(cdp, 's', { ctrl: true })
  await expectDisk('Ctrl+S writes alpha to disk', alpha, A1)
  await expectDirty(cdp, 'alpha is clean after the save', 'alpha.ts', false)
  await clickEl(cdp, fileTab('beta.ts'), 'tab beta.ts')
  await expectEditor(cdp, 'beta still holds its own unsaved edit', B1)
  await focusEditorEnd(cdp)
  await press(cdp, 'z', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Z in beta undoes beta’s typing', B0)
  await expectDirty(cdp, 'beta is clean again (matches disk)', 'beta.ts', false)
  await clickEl(cdp, fileTab('alpha.ts'), 'tab alpha.ts')
  await expectEditor(cdp, 'beta’s undo did not touch alpha', A1)

  console.log('\nS2 — the agent edits the OPEN, clean file twice; undo walks back through both')
  const A100 = 'export const alpha = 100'
  const A200 = 'export const alpha = 200'
  provider.script.push(
    { tool: 'write_file', args: { path: 'alpha.ts', content: `${A100}\n` } },
    { tool: 'write_file', args: { path: 'alpha.ts', content: `${A200}\n` } },
    { text: 'Bumped alpha twice.' }
  )
  await sendToAgent(cdp, 'bump alpha twice')
  await allowPending(cdp)
  await waitDisk(alpha, A100)
  await allowPending(cdp)
  await expectDisk('agent write #2 reached disk', alpha, A200)
  await waitAgentIdle(cdp, provider)
  check('a diff tab shows the agent’s change', await hasDiffTab(cdp))
  await shot(cdp, 's2-agent-diff')
  await clickEl(cdp, fileTab('alpha.ts'), 'tab alpha.ts')
  await expectEditor(cdp, 'the editor shows the agent’s latest text', A200)
  await expectDirty(cdp, 'alpha is clean after the agent’s write', 'alpha.ts', false)
  await focusEditorEnd(cdp)
  await press(cdp, 'z', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Z undoes the agent’s 2nd edit (made while the diff tab covered the file)', A100)
  await press(cdp, 'z', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Z again undoes the agent’s 1st edit', A1)
  await expectDirty(cdp, 'the undone state is unsaved (differs from disk)', 'alpha.ts', true)
  await press(cdp, 's', { ctrl: true })
  await expectDisk('saving the undone state writes it', alpha, A1)

  console.log('\nS3 — the user SAVES while the agent’s write is waiting for approval')
  const MINE = `${A1}//mine`
  const A300 = 'export const alpha = 300'
  await focusEditorEnd(cdp)
  await typeText(cdp, '//mine')
  provider.script.push({ tool: 'write_file', args: { path: 'alpha.ts', content: `${A300}\n` } }, { text: 'Set alpha to 300.' })
  await sendToAgent(cdp, 'set alpha to 300')
  await waitFor(cdp, `Boolean(document.querySelector('.cdx-approve-inline__allow'))`, { label: 'approval card' })
  await focusEditorEnd(cdp)
  await press(cdp, 's', { ctrl: true })
  await expectDisk('the user’s save lands while the agent waits', alpha, MINE)
  await allowPending(cdp)
  await expectDisk('then the agent’s write lands', alpha, A300)
  await waitAgentIdle(cdp, provider)
  await clickEl(cdp, fileTab('alpha.ts'), 'tab alpha.ts')
  await expectEditor(cdp, 'the editor follows the agent’s newer write', A300)
  await expectDirty(cdp, 'and is clean (matches disk)', 'alpha.ts', false)
  await focusEditorEnd(cdp)
  await press(cdp, 'z', { ctrl: true })
  await expectEditor(cdp, 'one Ctrl+Z restores exactly the user’s saved text (the agent’s edit is its own undo step)', MINE)
  await press(cdp, 'y', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Y brings the agent’s version back', A300)
  await expectDirty(cdp, 'which is clean again', 'alpha.ts', false)
  check('no save so far asked for confirmation', dialogs.length === 0, JSON.stringify(dialogs))

  console.log('\nS4 — the agent writes the open file while the user has UNSAVED edits, then the user saves')
  const UNSAVED = `${A300}//unsaved`
  const A400 = 'export const alpha = 400'
  await focusEditorEnd(cdp)
  await typeText(cdp, '//unsaved')
  const toastMark = (await allToasts(cdp)).length
  provider.script.push({ tool: 'write_file', args: { path: 'alpha.ts', content: `${A400}\n` } }, { text: 'Set alpha to 400.' })
  await sendToAgent(cdp, 'set alpha to 400')
  await allowPending(cdp)
  await expectDisk('the agent’s write reached disk', alpha, A400)
  await waitAgentIdle(cdp, provider)
  const toasts4 = (await allToasts(cdp)).slice(toastMark)
  check('the user is told their unsaved edits were kept', toasts4.some((t) => /unsaved edits were kept/i.test(t)), JSON.stringify(toasts4))
  await clickEl(cdp, fileTab('alpha.ts'), 'tab alpha.ts')
  await expectEditor(cdp, 'the user’s unsaved text is still on screen', UNSAVED)
  await expectDirty(cdp, 'and still unsaved', 'alpha.ts', true)
  dialogs.length = 0
  await setDialogPolicy(cdp, 'dismiss')
  await focusEditorEnd(cdp)
  await press(cdp, 's', { ctrl: true })
  await sleep(800)
  check('Ctrl+S asks before overwriting the agent’s newer write', dialogs.length > 0, JSON.stringify(dialogs))
  const disk4 = readFileSync(alpha, 'utf8')
  check('declining keeps the agent’s version on disk', same(disk4, A400), `disk holds ${JSON.stringify(norm(disk4))}`)
  await expectDirty(cdp, 'and leaves the user’s edits open and unsaved', 'alpha.ts', true)
  await setDialogPolicy(cdp, 'accept')
  await press(cdp, 's', { ctrl: true })
  await expectDisk('accepting writes the user’s version', alpha, UNSAVED)
  await expectDirty(cdp, 'alpha is clean after the accepted overwrite', 'alpha.ts', false)
  await setDialogPolicy(cdp, 'dismiss')

  console.log('\nS5 — the agent edits a BACKGROUND tab; switching to it; undo')
  const B20 = 'export const beta = 20'
  provider.script.push({ tool: 'write_file', args: { path: 'beta.ts', content: `${B20}\n` } }, { text: 'Set beta to 20.' })
  await sendToAgent(cdp, 'set beta to 20')
  await allowPending(cdp)
  await expectDisk('the agent’s beta write reached disk', beta, B20)
  await waitAgentIdle(cdp, provider)
  await clickEl(cdp, fileTab('beta.ts'), 'tab beta.ts')
  await expectEditor(cdp, 'switching to beta shows the agent’s text', B20)
  await expectDirty(cdp, 'beta is clean', 'beta.ts', false)
  await focusEditorEnd(cdp)
  await press(cdp, 'z', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Z undoes the agent’s edit made while beta was in the background', B0)
  await press(cdp, 'y', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Y re-applies it', B20)

  console.log('\nS6 — the agent changes an open file through the SHELL (no write_file)')
  const SHELLED = UNSAVED.replace('300', '600')
  await clickEl(cdp, fileTab('alpha.ts'), 'tab alpha.ts')
  provider.script.push({ tool: 'run_command', args: { command: "sed -i 's/300/600/' alpha.ts" } }, { text: 'Patched with sed.' })
  await sendToAgent(cdp, 'patch alpha with sed')
  await allowPending(cdp)
  await expectDisk('the shell edit reached disk', alpha, SHELLED)
  await waitAgentIdle(cdp, provider)
  await clickEl(cdp, fileTab('alpha.ts'), 'tab alpha.ts')
  await expectEditor(cdp, 'the clean open tab picks up the shell’s change', SHELLED)
  await expectDirty(cdp, 'and stays clean', 'alpha.ts', false)
  await shot(cdp, 's6-after-shell-edit')
  dialogs.length = 0
  await focusEditorEnd(cdp)
  await press(cdp, 's', { ctrl: true })
  await sleep(800)
  const disk6 = readFileSync(alpha, 'utf8')
  check('a Ctrl+S after the shell edit never reverts it', same(disk6, SHELLED), `disk holds ${JSON.stringify(norm(disk6))}`)
  check('and asks nothing (there was nothing unsaved)', dialogs.length === 0, JSON.stringify(dialogs))
  await press(cdp, 'z', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Z walks back the shell’s change in the editor too', UNSAVED)
  await press(cdp, 'y', { ctrl: true })
  await expectEditor(cdp, 'Ctrl+Y re-applies it', SHELLED)
}

// ─── main ───────────────────────────────────────────────────────────────────
const dialogs = []
let dialogPolicy = 'dismiss'

async function main() {
  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
  const providerPort = await freePort()
  const cdpPort = await freePort()
  const provider = startMockProvider(providerPort)
  const { home, project } = seedHome(providerPort)
  console.log(`home: ${home}\nout:  ${OUT}`)

  const appLog = createWriteStream(join(OUT, 'app.log'))
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    // No session bus: no desktop notifications or keyring from the test app.
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent-codexa-e2e',
    ELECTRON_ENABLE_LOGGING: '1'
  }
  delete env.ELECTRON_RENDERER_URL
  const app = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${cdpPort}`, '--password-store=basic'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  app.stdout.pipe(appLog)
  app.stderr.pipe(appLog)

  let cdp
  const pageErrors = []
  try {
    cdp = await attach(cdpPort)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Runtime.addBinding', { name: '__e2eDialog' })
    cdp.on('Runtime.bindingCalled', (p) => {
      if (p.name === '__e2eDialog') dialogs.push(`confirm: ${p.payload}`)
    })
    cdp.on('Runtime.exceptionThrown', (p) =>
      pageErrors.push((p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? '').split('\n')[0])
    )
    cdp.on('Page.javascriptDialogOpening', (p) => {
      dialogs.push(`${p.type}: ${p.message}`)
      void cdp.send('Page.handleJavaScriptDialog', { accept: dialogPolicy === 'accept' })
    })
    await waitFor(cdp, `document.readyState === 'complete'`, { timeout: 30000 })
    await cdp.eval(RECORD_TOASTS)
    await cdp.eval(STUB_CONFIRM)
    await cdp.eval(`window.location.hash = '#/code'`)
    await waitFor(cdp, `Boolean(${treeRow('alpha.ts')})`, { timeout: 45000, label: 'project tree (alpha.ts)' })
    // The boot curtain covers the app (and swallows clicks) until the backend has
    // rehydrated; it fades out, so wait for it to be gone from the DOM entirely.
    await waitFor(cdp, `!document.querySelector('.cdx-boot')`, { timeout: 45000, label: 'boot overlay gone' })
    await sleep(500)
    await shot(cdp, 'boot-code-view')

    await scenarios(cdp, provider, project)
    await shot(cdp, 'final')
    check('no uncaught renderer exceptions', pageErrors.length === 0, pageErrors.slice(0, 6).join(' | '))
    const errorToasts = (await allToasts(cdp)).filter((t) => t.startsWith('error|'))
    check('no error toasts', errorToasts.length === 0, JSON.stringify(errorToasts.slice(0, 6)))
  } catch (err) {
    check('harness ran to completion', false, err instanceof Error ? err.message : String(err))
    if (pageErrors.length) console.log(`renderer exceptions so far: ${pageErrors.slice(0, 6).join(' | ')}`)
    if (cdp) await shot(cdp, 'failure').catch(() => {})
  } finally {
    cdp?.close()
    app.kill('SIGTERM')
    await Promise.race([new Promise((r) => app.once('exit', r)), sleep(8000)])
    if (app.exitCode === null) app.kill('SIGKILL')
    await provider.close()
    console.log(`\nprovider requests: ${provider.served.map((s) => s.step).join(', ')}`)
    if (!process.env.E2E_KEEP) rmSync(home, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed. Screenshots + app.log: ${OUT}`)
  process.exit(failed.length ? 1 : 0)
}

void main()
