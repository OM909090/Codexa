import { app, BrowserWindow, ipcMain, dialog, desktopCapturer } from 'electron'
import path from 'path'
import fs from 'fs'
import { llmGateway } from '../llm/LLMGateway'
import { sessionManager } from '../session/SessionManager'
import { chatRunner } from '../llm/ChatRunner'
import { providerConfigStore } from '../llm/ProviderConfigStore'
import { EditorBridge } from '../agent/editor/EditorBridge'
import { browserStream, desktopStream } from '../agent/streaming/StreamServer'
import { AUTH_PROVIDERS, getAuthProviderInfo } from '../llm/auth/AuthProviders'
import { OAuthHandler } from '../llm/auth/OAuthHandler'
import { setActiveWebview } from './webviewManager'

const isDev = !app.isPackaged

// __dirname differs between dev and packaged builds:
// - dev: <repo>/dist/main/main
// - packaged: <resources>/app.asar/dist/main/main
// In the packaged case we must walk up to app.asar itself before appending
// dist/preload/..., otherwise we incorrectly resolve app.asar/dist/dist/... and
// the executable starts without a valid preload script.
const appRoot = path.resolve(__dirname, '..', '..', '..')

const rendererDist = isDev
  ? path.join(appRoot, 'dist', 'renderer')
  : path.join(process.resourcesPath, 'renderer')

const preloadPath = isDev
  ? path.join(appRoot, 'dist', 'preload', 'preload', 'index.js')
  : path.join(appRoot, 'dist', 'preload', 'preload', 'index.bundled.js')

let mainWindow: BrowserWindow | null = null
let editorBridge: EditorBridge | null = null
let oauthHandler: OAuthHandler | null = null
const fileWatchers = new Map<string, fs.FSWatcher>()

async function bootstrap(): Promise<void> {
  try {
    await providerConfigStore.load()
    await providerConfigStore.rehydrateGateway()
  } catch (err) {
    console.error('Provider config load failed (non-fatal):', err)
  }
  try {
    await sessionManager.loadAllFromDB(new Map())
  } catch (err) {
    console.error('Session load failed (non-fatal):', err)
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    title: 'Antigravity',
    backgroundColor: '#141414',
    autoHideMenuBar: process.platform === 'linux' || process.platform === 'darwin',
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
  })

  mainWindow.webContents.on('did-attach-webview', (_event, webviewWebContents) => {
    setActiveWebview(webviewWebContents)
  })

  // Fallback: if the renderer explicitly tells us a webview is ready, try to
  // grab its WebContents from the sender's embedded webviews.  This covers the
  // case where did-attach-webview fires before the BrowserAgentPanel mounts or
  // the webview is recreated after a tab-switch.
  ipcMain.handle('webview:dom-ready', (event) => {
    try {
      // The sender is the renderer; ask it for the list of its webview
      // web-contents-ids.  We cannot get the WebContents directly here, but
      // we can listen for the next did-attach-webview which should fire
      // shortly after the renderer attaches the element.
      // As a safety net, re-check all existing webContents for webview-type
      // entries.
      const allWebContents = require('electron').webContents.getAllWebContents()
      for (const wc of allWebContents) {
        if (wc.getType() === 'webview') {
          setActiveWebview(wc)
          break
        }
      }
    } catch { /* ignore */ }
    return { success: true }
  })

  const devPort = process.env.VITE_DEV_PORT || '5173'

  if (isDev) {
    mainWindow.loadURL(`http://localhost:${devPort}`)
    // mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadFile(path.join(rendererDist, 'index.html'))
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.on('closed', () => {
    editorBridge?.dispose()
    editorBridge = null
    browserStream.detach()
    desktopStream.detach()
    mainWindow = null
    for (const watcher of fileWatchers.values()) {
      watcher.close()
    }
    fileWatchers.clear()
  })

  const anthropicConfig = providerConfigStore.get('anthropic')
  const apiKey = anthropicConfig?.apiKey ?? process.env.ANTHROPIC_API_KEY ?? ''
  editorBridge = new EditorBridge(mainWindow, apiKey, sessionManager)

  browserStream.attach(mainWindow, 'browser')
  desktopStream.attach(mainWindow, 'desktop')

  registerShortcuts()
}

function registerShortcuts(): void {
  if (!mainWindow) return

  mainWindow.webContents.on('before-input-event', (_event, input) => {
    if (input.control && input.shift && input.key === 'L') {
      mainWindow?.webContents.send('shortcut:new_agent')
    }
    if (input.control && input.key === 'j') {
      mainWindow?.webContents.send('shortcut:toggle_terminal')
    }
    if (input.control && input.key === 'p') {
      mainWindow?.webContents.send('shortcut:search_files')
    }
    if (input.control && input.shift && input.key === 'B') {
      mainWindow?.webContents.send('shortcut:open_browser')
    }
    if (input.control && input.alt && input.key === 'e') {
      mainWindow?.webContents.send('shortcut:maximize_chat')
    }
    if (input.control && input.alt && input.key === 'a') {
      mainWindow?.webContents.send('shortcut:add_repo')
    }
  })
}

app.whenReady().then(async () => {
  await bootstrap()
  createWindow()
})

app.on('window-all-closed', () => {
  sessionManager.close()
  for (const watcher of fileWatchers.values()) {
    watcher.close()
  }
  fileWatchers.clear()
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})

// ─── APP-WIDE IPC ────────────────────────────────────────────────────────────

ipcMain.handle('app:log_error', async (_, payload: { message: string; stack?: string; componentStack?: string }) => {
  // Centralized log sink — structured so future telemetry / Sentry integration
  // can pick this up without touching call sites.
  console.error('[renderer-error]', {
    message: payload?.message,
    stack: payload?.stack,
    componentStack: payload?.componentStack,
    ts: new Date().toISOString(),
  })
  return { success: true }
})

// ─── Shared file tree builder ────────────────────────────────────────────────

import { buildFileTree } from '../utils/tree'

// ─── FILE IPC HANDLERS ──────────────────────────────────────────────────────

ipcMain.handle('file:read', async (_, filePath: string) => {
  try {
    const content = await fs.promises.readFile(filePath, 'utf-8')
    return { success: true, data: content }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('file:write', async (_, { path: filePath, content }: { path: string; content: string }) => {
  try {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
    await fs.promises.writeFile(filePath, content, 'utf-8')
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('file:list', async (_, rootPath: string) => {
  try {
    const tree = await buildFileTree(rootPath, rootPath, 0, { maxDepth: 4 })
    return { success: true, data: tree }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('file:watch:start', async (_, rootPath: string) => {
  if (fileWatchers.has(rootPath)) return { success: true }
  try {
    const watcher = fs.watch(rootPath, { recursive: true }, (eventType, filename) => {
      if (filename && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('file:watch:event', { event: eventType, path: path.join(rootPath, filename) })
      }
    })
    fileWatchers.set(rootPath, watcher)
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('file:watch:stop', async (_, rootPath: string) => {
  const watcher = fileWatchers.get(rootPath)
  if (watcher) {
    watcher.close()
    fileWatchers.delete(rootPath)
  }
  return { success: true }
})

ipcMain.handle('project:open', async () => {
  if (!mainWindow) return { success: false, error: 'No window' }
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] })
  if (result.canceled || !result.filePaths.length) return { success: false, error: 'Cancelled' }
  const projectPath = result.filePaths[0]
  try {
    const tree = await buildFileTree(projectPath, projectPath, 0, { maxDepth: 4 })
    if (!fileWatchers.has(projectPath)) {
      try {
        const watcher = fs.watch(projectPath, { recursive: true }, (eventType, filename) => {
          if (filename && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('file:watch:event', {
              event: eventType,
              path: path.join(projectPath, filename),
            })
          }
        })
        fileWatchers.set(projectPath, watcher)
      } catch (e) {
        console.error('Failed to start file watcher:', e)
      }
    }
    return {
      success: true,
      data: {
        path: projectPath,
        name: path.basename(projectPath),
        tree,
      },
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

// ─── AGENT IPC ───────────────────────────────────────────────────────────────

ipcMain.handle('set-api-key', async (_, apiKey: string) => {
  editorBridge?.setApiKey(apiKey)
  return { success: true }
})

ipcMain.handle('get-agent-status', async () => {
  if (!editorBridge) return { success: false, error: 'Bridge not initialized' }
  return { success: true, data: editorBridge.getStatus() }
})

// ─── CHAT STREAMING ─────────────────────────────────────────────────────────

ipcMain.handle('chat:stream', async (event, payload: {
  sessionId: string
  model: any
  thinkingLevel: any
  text: string
  userMessageId?: string
  systemPrompt?: string
  workingMode?: 'chat' | 'plan' | 'agent' | 'autopilot'
}) => {
  try {
    if (!mainWindow) return { success: false, error: 'No window' }
    const sender = event.sender

    const userMsg = {
      id: payload.userMessageId ?? crypto.randomUUID(),
      role: 'user' as const,
      content: [{ type: 'text' as const, text: payload.text }],
      rawText: payload.text,
      timestamp: Date.now(),
    }
    await sessionManager.addMessage(payload.sessionId, userMsg)

    if (!sender.isDestroyed()) {
      sender.send('chat:stream:event', { type: 'user_message', message: userMsg })
    }

    await chatRunner.run(
      {
        sessionId: payload.sessionId,
        model: payload.model,
        thinkingLevel: payload.thinkingLevel,
        text: payload.text,
        systemPrompt: payload.systemPrompt,
        workingMode: payload.workingMode ?? 'chat',
      },
      (streamEvent) => {
        if (sender.isDestroyed()) return
        sender.send('chat:stream:event', streamEvent)
      },
    )
    return { success: true }
  } catch (err: any) {
    return { success: false, error: err?.message ?? String(err) }
  }
})

// ─── SESSION IPC ─────────────────────────────────────────────────────────────

ipcMain.handle('session:delete', async (_, { sessionId }: { sessionId: string }) => {
  try {
    sessionManager.deleteSession(sessionId)
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('session:rename', async (_, { sessionId, title }: { sessionId: string; title: string }) => {
  try {
    const session = sessionManager.getSession(sessionId)
    if (!session) return { success: false, error: 'Session not found' }
    sessionManager.renameSession(sessionId, title)
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

// ─── PROVIDER IPC ───────────────────────────────────────────────────────────

ipcMain.handle('provider:add', async (_, config: { type: string; apiKey?: string; baseUrl?: string; authMethod?: string; oauthAccessToken?: string }) => {
  try {
    const provider = llmGateway.addProvider(config as any)
    providerConfigStore.set(config.type as any, config as any)
    await providerConfigStore.save()
    return { success: true, data: { type: provider.type } }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('provider:remove', async (_, type: string) => {
  try {
    providerConfigStore.remove(type as any)
    await providerConfigStore.save()
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('provider:list', async () => {
  return { success: true, data: providerConfigStore.getAll() }
})

ipcMain.handle('provider:validate', async (_, type: string, baseUrl?: string) => {
  try {
    const valid = await llmGateway.validateProvider(type as any, baseUrl)
    return { success: true, data: { valid } }
  } catch (e: any) {
    return { success: true, data: { valid: false, error: e.message } }
  }
})

ipcMain.handle('provider:listModels', async (_, type: string, baseUrl?: string) => {
  try {
    const models = await llmGateway.getModelsForProvider(type as any, baseUrl)
    return { success: true, data: models }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('provider:allModels', async () => {
  try {
    const results = await llmGateway.getAllModels()
    const allModels = results.flatMap((r) => r.models)
    return { success: true, data: allModels }
  } catch (e: any) {
    return { success: false, error: e.message, data: [] }
  }
})

ipcMain.handle('session:create', async (_, opts: any) => {
  try {
    let model = opts?.model
    if (!model) {
      const allResults = await llmGateway.getAllModels()
      model = allResults.flatMap((r) => r.models)[0]
    }
    if (!model) {
      return { success: false, error: 'No models available — add a provider first' }
    }
    const session = sessionManager.createSession(
      model,
      opts?.thinkingLevel ?? 'default',
      opts?.title,
      opts?.systemPrompt,
      opts?.projectRoot,
    )
    return { success: true, data: session }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('session:list', async () => {
  return { success: true, data: sessionManager.listSessions() }
})

ipcMain.handle('session:switchModel', async (_, sessionId: string, model: any, thinkingLevel?: string) => {
  try {
    sessionManager.switchModel(sessionId, model, thinkingLevel as any)
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('session:switchThinkingLevel', async (_, sessionId: string, level: string) => {
  try {
    sessionManager.switchThinkingLevel(sessionId, level as any)
    return { success: true }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('session:contextState', async (_, sessionId: string) => {
  try {
    const win = sessionManager.getContextWindow(sessionId)
    if (!win) return { success: false, error: 'Session not found' }
    return { success: true, data: win.getState() }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('provider:authInfo', async () => {
  return { success: true, data: AUTH_PROVIDERS }
})

ipcMain.handle('provider:startOAuth', async (_, type: string) => {
  try {
    const info = getAuthProviderInfo(type as any)
    if (!info.supportsOAuth) {
      return { success: false, error: `${info.label} does not support OAuth` }
    }
    oauthHandler = new OAuthHandler()
    const result = await oauthHandler.startOAuthFlow(info)
    oauthHandler = null
    if (result.success && result.accessToken) {
      providerConfigStore.set(type as any, { type: type as any, authMethod: 'oauth', oauthAccessToken: result.accessToken })
      await providerConfigStore.save()
    }
    return { success: result.success, data: result }
  } catch (e: any) {
    oauthHandler = null
    return { success: false, error: e.message }
  }
})

ipcMain.handle('provider:cancelOAuth', async () => {
  oauthHandler?.cancelFlow()
  oauthHandler = null
  return { success: true }
})

// ─── PLAN IPC (registered by EditorBridge; main is the entry point only) ────
// The plan:* channels are registered by EditorBridge (the agent system owner).
// We re-expose them under the same channel names from main so renderer
// callers using the bare `agent:plan_*` channel string resolve correctly.
// IPC handlers in ipcMain are de-duplicated by channel, so registration
// from both sides would error. The authoritative registration lives in
// EditorBridge.registerIPC(). The channels exposed there are:
//   agent:plan_create, agent:plan_get, agent:plan_list, agent:plan_execute_step
//   agent:todo_list_get, agent:todo_list_clear

// ─── WINDOW CONTROL IPC ──────────────────────────────────────────────────────

ipcMain.handle('window:control', async (_, { action }: { action: 'minimize' | 'maximize' | 'close' | 'isMaximized' }) => {
  try {
    if (!mainWindow) return { success: false, error: 'No window' }
    switch (action) {
      case 'minimize':
        mainWindow.minimize()
        return { success: true }
      case 'maximize':
        if (mainWindow.isMaximized()) mainWindow.unmaximize()
        else mainWindow.maximize()
        return { success: true, data: { maximized: mainWindow.isMaximized() } }
      case 'close':
        mainWindow.close()
        return { success: true }
      case 'isMaximized':
        return { success: true, data: { maximized: mainWindow.isMaximized() } }
      default:
        return { success: false, error: 'Unknown action' }
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})

// ─── TERMINAL IPC ───────────────────────────────────────────────────────────

ipcMain.handle('terminal:run', async (_, { command, cwd, timeoutMs }: { command: string; cwd: string; timeoutMs?: number }) => {
  try {
    // Use eval to bypass TypeScript's module transformation.
    // TypeScript compiles import() to require() when module is commonjs,
    // but execa v9 is ESM-only and cannot be required().
    // eslint-disable-next-line no-eval
    const { execa } = await (0, eval)('import("execa")')
    const { stdout, stderr, exitCode, all } = await execa(command, {
      shell: true,
      cwd: cwd || process.cwd(),
      timeout: timeoutMs ?? 30_000,
      all: true,
      reject: false,
    })
    return {
      success: true,
      data: {
        exitCode: exitCode ?? 0,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        all: all ?? '',
      },
    }
  } catch (e: any) {
    return {
      success: false,
      error: e.message,
      data: { exitCode: -1, stdout: '', stderr: e.message, all: e.message },
    }
  }
})

// ─── AGENT QUESTION IPC ────────────────────────────────────────────────────

const pendingQuestions = new Map<string, (answer: string) => void>()

ipcMain.handle('agent:ask_question', async (_event, question: string, options?: string[]) => {
  const wins = BrowserWindow.getAllWindows()
  const requestId = crypto.randomUUID()
  return new Promise<string>((resolve) => {
    pendingQuestions.set(requestId, resolve)
    wins.forEach((win) => {
      win.webContents.send('agent:question_asked', { requestId, question, options })
    })
  })
})

ipcMain.on('agent:question_answered', (_event, payload: { requestId?: string; answer: string }) => {
  const id = payload?.requestId
  const resolve = id ? pendingQuestions.get(id) : undefined
  if (resolve) {
    pendingQuestions.delete(id!)
    resolve(payload.answer)
  } else {
    // backward-compat: resolve the first pending
    const first = pendingQuestions.entries().next().value
    if (first) {
      pendingQuestions.delete(first[0])
      first[1](payload?.answer ?? '')
    }
  }
})

ipcMain.handle('desktop:get-sources', async () => {
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen'] })
    return {
      success: true,
      data: sources.map((s) => ({
        id: s.id,
        name: s.name,
      })),
    }
  } catch (e: any) {
    return { success: false, error: e.message }
  }
})
