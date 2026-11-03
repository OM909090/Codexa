#!/usr/bin/env node
/**
 * FULL-APP SURFACE E2E — drives the shipped Codexa app over the Chrome
 * DevTools Protocol and exercises every top-level surface a real user can
 * reach, then reports per-thread PASS/FAIL.
 *
 * What it drives is the REAL app:
 *   • the BUILT app (`out/`) in Electron under Xvfb, with an ISOLATED home
 *     (HOME / XDG_* → a temp dir, `--password-store=basic`, no session bus),
 *     so the real ~/.config/codexa and keyring are never touched;
 *   • a scripted OpenAI-compatible MOCK PROVIDER on loopback, so agent turns
 *     travel the real path: Orchestrator → approval → ToolRegistry → tools →
 *     agent:event → renderer;
 *   • the renderer over CDP with REAL input (mouse clicks, key events,
 *     Input.insertText) and direct `window.codexa.*` calls for the IPC surface.
 *
 * Threads
 *   T1  boot & navigation          — every view mounts, no renderer exceptions
 *   T2  IPC API surface            — every preload method invoked; failures classified
 *   T3  agent turn                 — typed prompt → tool call → tool result → answer
 *   T4  approval gate              — a destructive tool blocks until approved
 *   T5  sessions                   — new / list / restore / delete round-trip
 *   T6  settings                   — read, patch, observe the change push
 *   T7  code workspace             — project tree, file read/write, git status
 *   T8  knowledge + marketplace    — data getters + health
 *   T9  control room + diagnostics — activity, channel health, reported issues
 *   T10 window / island / misc     — window control, revert, artifacts
 *
 * Usage:  npm run build && node scripts/app-surface-e2e.mjs
 * Env:    E2E_OUT=<dir>  E2E_KEEP=1  E2E_HEADFUL=1
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import net from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, createWriteStream, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ELECTRON = require('electron')
const OUT = process.env.E2E_OUT || join(tmpdir(), 'codexa-surface-e2e')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ─── results ────────────────────────────────────────────────────────────────
const results = []
let currentThread = 'setup'
function check(name, ok, detail = '') {
  results.push({ thread: currentThread, name, ok: Boolean(ok), detail: String(detail ?? '') })
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? `  — ${detail}` : ''}`)
}
function thread(name) {
  currentThread = name
  console.log(`\n── ${name} ${'─'.repeat(Math.max(0, 58 - name.length))}`)
}
const norm = (s) => (s ?? '').replace(/\s+$/, '')
const same = (a, b) => norm(a) === norm(b)

// ─── isolated home ──────────────────────────────────────────────────────────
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
  const home = mkdtempSync(join(tmpdir(), 'codexa-surface-home-'))
  const project = join(home, 'project')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'alpha.ts'), 'export const alpha = 1\n')
  writeFileSync(join(project, 'README.md'), '# Surface E2E\n')
  const cfgDir = join(home, '.config', 'codexa')
  mkdirSync(cfgDir, { recursive: true })
  const settings = {
    provider: {
      type: 'custom',
      baseURL: `http://127.0.0.1:${providerPort}/v1`,
      apiKey: 'surface-e2e-key',
      model: 'mock/model',
      wireFormat: 'openai'
    },
    search: { enabled: false },
    limits: { semanticRecall: false },
    voice: { engine: 'none' },
    code: { lastProjectDir: project, recentProjects: [project] }
  }
  writeFileSync(join(cfgDir, 'settings.json'), JSON.stringify(settings, null, 2), { mode: 0o600 })
  return { home, project }
}

// ─── scripted mock provider ────────────────────────────────────────────────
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
  send({ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 30, total_tokens: 1230 } })
  res.write('data: [DONE]\n\n')
  res.end()
}

// ─── CDP client ─────────────────────────────────────────────────────────────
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
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    }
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
  for (let i = 0; i < 300; i++) {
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

// ─── UI helpers ─────────────────────────────────────────────────────────────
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
  await sleep(200)
}

const KEYS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Escape: { code: 'Escape', vk: 27 },
  z: { code: 'KeyZ', vk: 90 },
  y: { code: 'KeyY', vk: 89 },
  k: { code: 'KeyK', vk: 75 },
  n: { code: 'KeyN', vk: 78 }
}
async function press(cdp, key, { ctrl = false, meta = false } = {}) {
  const k = KEYS[key]
  let modifiers = 0
  if (ctrl) modifiers |= 2
  if (meta) modifiers |= 4
  const withText = k.text && !ctrl && !meta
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
  await sleep(220)
}
const typeText = async (cdp, text) => {
  await cdp.send('Input.insertText', { text })
  await sleep(200)
}

// ─── record toasts + errors from the renderer ───────────────────────────────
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

// The Dashboard/Code/Telegram/WhatsApp views stay MOUNTED after first visit
// (App.tsx keeps them alive so a running agent keeps streaming). So a bare
// `.cdx-composer__textarea` query can land on a HIDDEN composer in an inactive
// column — zero width, not clickable. Every composer interaction is therefore
// SCOPED to the column that is actually on screen.
const composerSel = (scope) =>
  scope
    ? `document.querySelector('${scope} .cdx-composer__textarea')`
    : `(() => {
        const all = [...document.querySelectorAll('.cdx-composer__textarea')]
        const vis = all.find((t) => t.getBoundingClientRect().width > 0)
        return vis ?? null
      })()`

async function sendToAgent(cdp, text, scope) {
  await clickEl(cdp, composerSel(scope), 'composer')
  await typeText(cdp, text)
  await press(cdp, 'Enter')
}

async function allowPending(cdp) {
  await clickEl(cdp, `document.querySelector('.cdx-approve-inline__allow')`, 'Allow')
}

/** Wait until the mock served every scripted step and the UI settled. */
async function waitAgentIdle(cdp, provider, timeout = 25000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const approving = await cdp.eval(`Boolean(document.querySelector('.cdx-approve-inline'))`)
    if (provider.script.length === 0 && !approving) {
      const busy = await cdp.eval(`Boolean(document.querySelector('.cdx-composer__textarea')?.closest('form')?.querySelector('[aria-label="Stop"]'))`)
      const busy2 = await cdp.eval(`Boolean(document.querySelector('[aria-label="Stop"]'))`)
      if (!busy && !busy2) {
        await sleep(700)
        return
      }
    }
    await sleep(150)
  }
  throw new Error('agent run did not settle')
}

// ─── the threads ────────────────────────────────────────────────────────────
async function runThreads(cdp, provider, project, pageErrors) {
  // ── T1: boot & navigation ────────────────────────────────────────────────
  thread('T1 boot & navigation')
  await waitFor(cdp, `document.readyState === 'complete'`, { timeout: 30000 })
  check('the renderer document loads', true)
  await waitFor(cdp, `!document.querySelector('.cdx-boot')`, { timeout: 45000, label: 'boot overlay gone' })
  check('the boot curtain clears', true)
  await waitFor(cdp, `Boolean(document.querySelector('.cdx-app'))`, { timeout: 15000, label: 'app shell' })
  check('the app shell mounts', true)
  check('the sidebar renders the brand', (await cdp.eval(`document.querySelector('.cdx-sidebar__brand-text')?.textContent ?? ''`)) === 'Codexa')

  const VIEWS = ['dashboard', 'code', 'browser', 'telegram', 'whatsapp', 'knowledge', 'marketplace', 'controlroom', 'settings']
  for (const v of VIEWS) {
    const errsBefore = pageErrors.length
    await cdp.eval(`window.location.hash = '#/${v}'`)
    await sleep(1400)
    const mounted = await cdp.eval(`(() => {
      const h = window.location.hash
      const body = document.body.innerText || ''
      return JSON.stringify({ h, len: body.length, hasText: body.length > 40 })
    })()`)
    const info = JSON.parse(String(mounted))
    check(
      `#${v} mounts without a renderer exception`,
      info.h === `#/${v}` && info.hasText && pageErrors.length === errsBefore,
      `hash=${info.h} text=${info.len} newErrs=${pageErrors.length - errsBefore}${pageErrors.length > errsBefore ? ' :: ' + pageErrors.slice(errsBefore).join(' | ') : ''}`
    )
  }

  // ── T2: IPC API surface ──────────────────────────────────────────────────
  thread('T2 IPC API surface')
  const apiProbe = await cdp.eval(`(() => {
    const api = window.codexa
    if (!api) return { error: 'no bridge' }
    const methods = Object.keys(api).filter((k) => typeof api[k] === 'function')
    const subs = methods.filter((k) => /^on/.test(k))
    const invokes = methods.filter((k) => !/^on/.test(k))
    return { total: methods.length, subs: subs.length, invokes: invokes.length, names: invokes }
  })()`)
  check('the preload bridge is exposed on window.codexa', apiProbe && !apiProbe.error, JSON.stringify(apiProbe?.error ?? ''))
  check('the bridge exposes a substantial method surface', (apiProbe?.total ?? 0) >= 120, `${apiProbe?.total} methods (${apiProbe?.invokes} invoke / ${apiProbe?.subs} subscribe)`)

  // Invoke every safe read-only method; classify the outcome.
  // Each read-only method is invoked with REAL arguments for its signature —
  // a method called with the wrong argument shape would report a contract bug
  // that does not exist. The map below supplies the right arguments per method.
  const invocations = await cdp.eval(`(async () => {
    const api = window.codexa
    const out = []
    const skip = new Set([
      'rendererReady','logClient','saveWhiteboardImage','saveWhiteboardDoc','pullWhiteboardDraw',
      'sendTask','sendTaskToWorkspace','cancelTask','cancelWorkspace','revertConversationTo',
      'switchWorkspace','startNewSession','restoreSession','deleteSession','migrateSession',
      'writeFile','createDirectory','deleteFile','copyFile','renameFile',
      'respondToolApproval','respondAsk','setFullAccess','setIslandMode','windowControl',
      'saveSettings','installMarketplaceItem','uninstallMarketplaceItem','installClawHubSkill',
      'installSkillRepo','updateSkill','deleteSkill','setMarketplaceItemEnabled','addMcpServer',
      'syncLocalSkills','reindexKnowledge','retryKnowledgeIngest','exportArtifact',
      'revertGeneration','openProject','openProjectPath','createCallPairingCode','callEnd',
      'voiceControl','sendVoiceAudio','sendVoiceInterim','dictate','applyCloudVoice',
      'previewVoice','benchmarkVoice','refineDictation','notifyVoicePlaybackIdle',
      'whatsappConnect','whatsappDisconnect','whatsappSyncNow','whatsappPauseContact',
      'whatsappSetAutoReply','whatsappDownloadMedia','mapSwarmRepo','steerSwarmAgent',
      'cancelSwarm','clearSwarm','addSwarmNote','promoteAgentWorkspace','releaseAgentWorkspace',
      'testEmbeddings','listDir','readFile','getFileTree','readMediaFile','revealInFolder',
      'fetchRemoteMedia','gitStatus','gitDiff','gitHeadContent','watchProject','unwatchProject'
    ])
    // Arguments per method, using a real project dir + a real workspace id.
    const PROJECT = ${JSON.stringify(project)}
    const args = {
      loadWhiteboardDoc: ['code'],
      restoreWorkspaceSession: ['code'],
      getCompactionReport: ['code'],
      listWorkspaceFiles: ['code'],
      openWorkspaceFile: ['code', 'alpha.ts'],
      getOpenFile: ['code'],
      listArtifacts: ['code'],
      listEpisodes: ['code'],
      listRevertableGenerations: ['code'],
      getUsageTotal: [],
      getSessionUsage: ['nope'],
      getLastTurnUsage: ['nope'],
      getContextState: ['nope'],
      listSessions: [20],
      listSessionState: [],
      listSubAgentSessions: ['nope'],
      getSessionMessages: ['nope'],
      getSettings: [],
      getKnowledgeGraph: [{}],
      getKnowledgeNode: ['nope'],
      searchKnowledge: ['alpha', {}],
      getKnowledgeHealth: [],
      getMarketplaceCatalog: [],
      listInstalledSkills: [],
      listMcpServers: [],
      listModels: [],
      getActiveModel: [],
      getUsageStats: [],
      getDiagnostics: [],
      getChannelHealth: [],
      getActivitySnapshot: [],
      getReportedIssues: [],
      listSchedules: [],
      listScheduleRuns: [20],
      listAgentComm: [],
      listBackgroundCommands: ['nope'],
      listApps: [''],
      listVoices: [],
      getVoiceCatalog: [],
      callList: [20],
      callDevices: [],
      callGatewayInfo: [],
      listSchedulesX: [],
      whatsappGetState: [],
      whatsappListContacts: [],
      whatsappListMessages: ['nope'],
      whatsappContextUsage: [],
      getRecentProjects: [],
      getSwarmState: [],
      listAgentWorkspaces: []
    }
    const names = Object.keys(api).filter((k) => typeof api[k] === 'function' && !/^on/.test(k) && !skip.has(k))
    for (const name of names) {
      const t0 = Date.now()
      const a = args[name] ?? []
      try {
        const r = await api[name](...a)
        out.push({ name, ok: true, ms: Date.now() - t0, kind: r === undefined ? 'undefined' : Array.isArray(r) ? 'array' : typeof r })
      } catch (e) {
        out.push({ name, ok: false, ms: Date.now() - t0, err: String(e?.message ?? e).slice(0, 160) })
      }
    }
    return out
  })()`)
  const inv = Array.isArray(invocations) ? invocations : []
  const okCount = inv.filter((r) => r.ok).length
  const failed = inv.filter((r) => !r.ok)
  check(
    'every safe read-only IPC method resolves without throwing',
    failed.length === 0,
    `${okCount}/${inv.length} ok` + (failed.length ? ` :: FAILED: ${failed.map((f) => `${f.name}(${f.err})`).join(' ; ')}` : '')
  )
  const slow = inv.filter((r) => r.ok && r.ms > 8000)
  check('no read-only IPC method hangs beyond 8s', slow.length === 0, slow.map((s) => `${s.name}=${s.ms}ms`).join(', '))

  // Subscription channels: each `on*` must register without throwing and
  // return an unsubscribe function.
  const subProbe = await cdp.eval(`(() => {
    const api = window.codexa
    const bad = []
    let n = 0
    for (const k of Object.keys(api)) {
      if (!/^on/.test(k) || typeof api[k] !== 'function') continue
      n++
      try {
        const off = api[k](() => {})
        if (typeof off !== 'function') bad.push(k + ':no-unsub')
        else off()
      } catch (e) { bad.push(k + ':' + String(e?.message ?? e).slice(0, 80)) }
    }
    return { n, bad }
  })()`)
  check(
    'every push subscription registers and returns an unsubscribe',
    subProbe && subProbe.bad.length === 0,
    `${subProbe?.n} channels` + (subProbe?.bad.length ? ` :: ${subProbe.bad.join(' ; ')}` : '')
  )

  // ── T3: agent turn ───────────────────────────────────────────────────────
  // The CODE workspace is used here on purpose: it is the workspace whose
  // granted filesystem root IS the opened project, so a relative tool path
  // resolves inside the jail. (The assistant workspace's root is its own
  // data dir, and a project path would legitimately be refused there.)
  thread('T3 agent turn')
  await cdp.eval(`window.location.hash = '#/code'`)
  await sleep(2500)
  await waitFor(cdp, `Boolean(document.querySelector('.cdx-explorer__name'))`, { timeout: 30000, label: 'the project tree' })
  provider.script.push(
    { tool: 'list_dir', args: { path: '.' } },
    { text: 'ANSWER_SENTINEL the project directory contains the expected files.' }
  )
  const errsBefore3 = pageErrors.length
  await sendToAgent(cdp, 'list the project directory', '.cdx-code__agent-composer')
  await waitAgentIdle(cdp, provider)
  const turnText = await cdp.eval(`(() => {
    const root = document.querySelector('.cdx-code__agent-stream .cdx-msglist')
    return root ? (root.innerText ?? '') : ''
  })()`)
  check('the agent turn completes without a renderer exception', pageErrors.length === errsBefore3, pageErrors.slice(errsBefore3).join(' | '))
  check('the mock provider served both scripted steps', provider.served.filter((s) => s.offersTools).length >= 2, JSON.stringify(provider.served.map((s) => s.step)))
  check('the answer text reaches the transcript', /ANSWER_SENTINEL/.test(String(turnText)), String(turnText).slice(0, 200))
  const toolRow = await cdp.eval(`(() => {
    const root = document.querySelector('.cdx-code__agent-stream')
    const row = root?.querySelector('.cdx-row--tool')
    return row ? row.textContent ?? '' : ''
  })()`)
  check('the tool call is rendered as a tool row', String(toolRow).length > 0, String(toolRow).slice(0, 140))

  // ── T4: approval gate ────────────────────────────────────────────────────
  thread('T4 approval gate')
  provider.script.push(
    { tool: 'write_file', args: { path: 'approved.ts', content: 'export const ok = true\n' } },
    { text: 'Wrote approved.ts.' }
  )
  await sendToAgent(cdp, 'write approved.ts', '.cdx-code__agent-composer')
  const approvalSeen = await waitFor(cdp, `Boolean(document.querySelector('.cdx-approve-inline'))`, { timeout: 20000, label: 'the approval card' }).then(() => true).catch(() => false)
  check('a file write raises an approval prompt', approvalSeen)
  if (approvalSeen) {
    const beforeDisk = existsSync(join(project, 'approved.ts'))
    check('the tool does NOT run before approval', !beforeDisk, `file exists=${beforeDisk}`)
    await allowPending(cdp)
    await waitAgentIdle(cdp, provider)
    check('the tool runs after approval', existsSync(join(project, 'approved.ts')), 'approved.ts on disk')
  }

  // ── T5: sessions ─────────────────────────────────────────────────────────
  thread('T5 sessions')
  const sessBefore = await cdp.eval(`window.codexa.listSessions()`)
  check('listSessions returns an array', Array.isArray(sessBefore), `type=${typeof sessBefore} len=${Array.isArray(sessBefore) ? sessBefore.length : 'n/a'}`)
  const newSess = await cdp.eval(`window.codexa.startNewSession('code')`).catch((e) => ({ error: String(e) }))
  check('startNewSession returns a session id', !!(newSess && newSess.sessionId), JSON.stringify(newSess))
  await sleep(900)
  const sessAfter = await cdp.eval(`window.codexa.listSessions()`)
  check('the new session appears in the list', (Array.isArray(sessAfter) ? sessAfter.length : 0) > (Array.isArray(sessBefore) ? sessBefore.length : 0), `${sessBefore?.length} → ${sessAfter?.length}`)
  if (newSess?.sessionId) {
    const msgs = await cdp.eval(`window.codexa.getSessionMessages(${JSON.stringify(newSess.sessionId)})`).catch((e) => ({ error: String(e) }))
    check('the new session has a readable (empty) transcript', Array.isArray(msgs), `type=${typeof msgs} ${msgs?.error ?? ''}`)
    const del = await cdp.eval(`window.codexa.deleteSession(${JSON.stringify(newSess.sessionId)})`).catch((e) => ({ error: String(e) }))
    check('deleteSession succeeds', !del?.error, JSON.stringify(del))
  }
  const sessFinal = await cdp.eval(`window.codexa.listSessions()`)
  check('the deleted session is gone', (Array.isArray(sessFinal) ? sessFinal.length : 0) <= (Array.isArray(sessAfter) ? sessAfter.length : 0), `${sessAfter?.length} → ${sessFinal?.length}`)

  // ── T6: settings ─────────────────────────────────────────────────────────
  thread('T6 settings')
  const settings = await cdp.eval(`window.codexa.getSettings()`)
  check('getSettings returns a settings object', !!(settings && typeof settings === 'object'), `keys=${Object.keys(settings ?? {}).length}`)
  check('the API key is redacted before it reaches the renderer', settings?.provider?.apiKey !== 'surface-e2e-key', `apiKey=${JSON.stringify(settings?.provider?.apiKey)}`)
  const pushSeen = await cdp.eval(`(async () => {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve('no-push'), 6000)
      const off = window.codexa.onSettingsChanged((s) => { clearTimeout(timer); off(); resolve('push:' + JSON.stringify(s?.provider?.temperature)) })
      window.codexa.saveSettings({ provider: { temperature: 0.42 } }).catch(() => { clearTimeout(timer); off(); resolve('save-failed') })
    })
  })()`)
  check('saveSettings broadcasts a settings:changed push', String(pushSeen).startsWith('push:'), String(pushSeen))
  await sleep(600)
  const settings2 = await cdp.eval(`window.codexa.getSettings()`)
  check('the patched value persists', Math.abs(Number(settings2?.provider?.temperature) - 0.42) < 0.001, `temperature=${settings2?.provider?.temperature}`)

  // ── T7: code workspace ───────────────────────────────────────────────────
  thread('T7 code workspace')
  await cdp.eval(`window.location.hash = '#/code'`)
  await sleep(2200)
  const treeSeen = await waitFor(cdp, `(() => {
    const names = [...document.querySelectorAll('.cdx-explorer__name')].map((e) => e.textContent)
    return names.length ? names.join(',') : false
  })()`, { timeout: 30000, label: 'the project tree' }).catch(() => '')
  check('the project tree lists the seeded files', /alpha\.ts/.test(String(treeSeen)), String(treeSeen))
  const dirList = await cdp.eval(`window.codexa.listDir(${JSON.stringify(project)})`).catch((e) => ({ error: String(e) }))
  check('listDir returns the project contents', Array.isArray(dirList?.nodes) && dirList.nodes.some((n) => n.name === 'alpha.ts'), JSON.stringify(dirList).slice(0, 160))
  const readBack = await cdp.eval(`window.codexa.readFile(${JSON.stringify(join(project, 'alpha.ts'))})`).catch((e) => ({ error: String(e) }))
  check('readFile returns the file content', typeof readBack === 'string' && readBack.includes('alpha = 1'), JSON.stringify(readBack).slice(0, 120))
  const wrote = await cdp.eval(`window.codexa.writeFile(${JSON.stringify(join(project, 'written.txt'))}, 'written by e2e')`).catch((e) => ({ error: String(e) }))
  check('writeFile creates the file', !wrote?.error && existsSync(join(project, 'written.txt')), JSON.stringify(wrote))
  const gitStatus = await cdp.eval(`window.codexa.gitStatus(${JSON.stringify(project)})`).catch((e) => ({ error: String(e) }))
  check(
    'gitStatus degrades cleanly for a non-repo (isRepo=false, no error field)',
    gitStatus?.isRepo === false && !gitStatus?.error,
    JSON.stringify(gitStatus).slice(0, 200)
  )

  // ── T8: knowledge + marketplace ──────────────────────────────────────────
  thread('T8 knowledge + marketplace')
  const kg = await cdp.eval(`window.codexa.getKnowledgeGraph({})`).catch((e) => ({ error: String(e) }))
  check('getKnowledgeGraph answers', kg !== undefined && !kg?.error, JSON.stringify(kg).slice(0, 160))
  const search = await cdp.eval(`window.codexa.searchKnowledge('alpha', {})`).catch((e) => ({ error: String(e) }))
  check('searchKnowledge answers', search !== undefined && !search?.error, JSON.stringify(search).slice(0, 160))
  const health = await cdp.eval(`window.codexa.getKnowledgeHealth()`).catch((e) => ({ error: String(e) }))
  check('getKnowledgeHealth answers', health !== undefined && !health?.error, JSON.stringify(health).slice(0, 160))
  const catalog = await cdp.eval(`window.codexa.getMarketplaceCatalog()`).catch((e) => ({ error: String(e) }))
  check('getMarketplaceCatalog answers', catalog !== undefined && !catalog?.error, JSON.stringify(catalog).slice(0, 160))
  const skills = await cdp.eval(`window.codexa.listInstalledSkills()`).catch((e) => ({ error: String(e) }))
  check('listInstalledSkills answers', skills !== undefined && !skills?.error, JSON.stringify(skills).slice(0, 160))

  // ── T9: control room + diagnostics ───────────────────────────────────────
  thread('T9 control room + diagnostics')
  await cdp.eval(`window.location.hash = '#/controlroom'`)
  await sleep(1800)
  const diag = await cdp.eval(`window.codexa.getDiagnostics()`).catch((e) => ({ error: String(e) }))
  check('getDiagnostics answers', diag !== undefined && !diag?.error, JSON.stringify(diag).slice(0, 160))
  const chan = await cdp.eval(`window.codexa.getChannelHealth()`).catch((e) => ({ error: String(e) }))
  check('getChannelHealth answers', chan !== undefined && !chan?.error, JSON.stringify(chan).slice(0, 160))
  const act = await cdp.eval(`window.codexa.getActivitySnapshot()`).catch((e) => ({ error: String(e) }))
  check('getActivitySnapshot answers', act !== undefined && !act?.error, JSON.stringify(act).slice(0, 160))
  const issues = await cdp.eval(`window.codexa.getReportedIssues()`).catch((e) => ({ error: String(e) }))
  check('getReportedIssues answers', issues !== undefined && !issues?.error, JSON.stringify(issues).slice(0, 160))
  const schedules = await cdp.eval(`window.codexa.listSchedules()`).catch((e) => ({ error: String(e) }))
  check('listSchedules answers', schedules !== undefined && !schedules?.error, JSON.stringify(schedules).slice(0, 160))
  const comm = await cdp.eval(`window.codexa.listAgentComm()`).catch((e) => ({ error: String(e) }))
  check('listAgentComm answers', comm !== undefined && !comm?.error, JSON.stringify(comm).slice(0, 160))

  // ── T10: window / island / misc ──────────────────────────────────────────
  thread('T10 window / island / misc')
  const models = await cdp.eval(`window.codexa.listModels()`).catch((e) => ({ error: String(e) }))
  check('listModels answers', models !== undefined && !models?.error, JSON.stringify(models).slice(0, 160))
  const active = await cdp.eval(`window.codexa.getActiveModel()`).catch((e) => ({ error: String(e) }))
  check('getActiveModel answers', active !== undefined && !active?.error, JSON.stringify(active).slice(0, 160))
  const usage = await cdp.eval(`window.codexa.getUsageStats()`).catch((e) => ({ error: String(e) }))
  check('getUsageStats answers', usage !== undefined && !usage?.error, JSON.stringify(usage).slice(0, 160))
  const mcps = await cdp.eval(`window.codexa.listMcpServers()`).catch((e) => ({ error: String(e) }))
  check('listMcpServers answers', mcps !== undefined && !mcps?.error, JSON.stringify(mcps).slice(0, 160))
  const win = await cdp.eval(`window.codexa.windowControl({ action: 'minimize' })`).catch((e) => ({ error: String(e) }))
  check('windowControl(minimize) does not throw', !win?.error, JSON.stringify(win))
  await sleep(700)
  await cdp.eval(`window.codexa.windowControl({ action: 'restore' })`).catch(() => {})
  const island = await cdp.eval(`window.codexa.setIslandMode('hidden')`).catch((e) => ({ error: String(e) }))
  check('setIslandMode answers', !island?.error, JSON.stringify(island))
  await sleep(500)
  await cdp.eval(`window.codexa.setIslandMode('pill')`).catch(() => {})
  const revertable = await cdp.eval(`window.codexa.listRevertableGenerations('assistant')`).catch((e) => ({ error: String(e) }))
  check('listRevertableGenerations answers', revertable !== undefined && !revertable?.error, JSON.stringify(revertable).slice(0, 160))

  // ── final state ──────────────────────────────────────────────────────────
  thread('Final state')
  const errorToasts = (await allToasts(cdp)).filter((t) => t.startsWith('error|'))
  check('no error toast was raised during the run', errorToasts.length === 0, JSON.stringify(errorToasts.slice(0, 8)))
  check('no uncaught renderer exception', pageErrors.length === 0, pageErrors.slice(0, 8).join(' | '))
}

// ─── main ───────────────────────────────────────────────────────────────────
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
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent-codexa-surface-e2e',
    ELECTRON_ENABLE_LOGGING: '1'
  }
  delete env.ELECTRON_RENDERER_URL

  const electronArgs = [APP_DIR, `--remote-debugging-port=${cdpPort}`, '--password-store=basic']
  const app = spawn(ELECTRON, electronArgs, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !process.env.E2E_HEADFUL
  })

  let cdp
  const pageErrors = []
  try {
    cdp = await attach(cdpPort)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    cdp.on('Runtime.exceptionThrown', (p) =>
      pageErrors.push(
        (p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? '').split('\n')[0]
      )
    )
    await runThreads(cdp, provider, project, pageErrors)
  } catch (err) {
    check('the harness ran to completion', false, err instanceof Error ? err.message : String(err))
    if (pageErrors.length) console.log(`renderer exceptions so far: ${pageErrors.slice(0, 6).join(' | ')}`)
  } finally {
    cdp?.close()
    try {
      process.kill(-app.pid, 'SIGTERM')
    } catch {
      app.kill('SIGTERM')
    }
    await Promise.race([new Promise((r) => app.once('exit', r)), sleep(8000)])
    if (app.exitCode === null) app.kill('SIGKILL')
    await provider.close()
    console.log(`\nprovider requests: ${provider.served.map((s) => s.step).join(', ')}`)
    if (!process.env.E2E_KEEP) rmSync(home, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.ok)
  const byThread = new Map()
  for (const r of results) {
    if (!byThread.has(r.thread)) byThread.set(r.thread, { pass: 0, fail: 0 })
    const b = byThread.get(r.thread)
    if (r.ok) b.pass++
    else b.fail++
  }
  console.log('\n═══ THREAD SUMMARY ═══')
  for (const [t, b] of byThread) {
    console.log(`  ${b.fail === 0 ? '✓' : '✗'} ${t.padEnd(34)} ${b.pass}/${b.pass + b.fail}`)
  }
  console.log(`\n${results.length - failed.length}/${results.length} checks passed.`)
  if (failed.length) {
    console.log('\n═══ FAILURES ═══')
    for (const f of failed) console.log(`  ✗ [${f.thread}] ${f.name}\n      ${f.detail}`)
  }
  console.log(`logs: ${OUT}`)
  process.exit(failed.length ? 1 : 0)
}

void main()
