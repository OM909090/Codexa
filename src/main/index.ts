import { app, BrowserWindow, ipcMain, session } from 'electron'
import { createLogger } from '@shared/logger'
import { createBackend } from './bootstrap'
import { cleanupBrowser } from './agent/tools/builtin/BrowserTools'

const log = createLogger('codexa')

process.on('uncaughtException', (err) => {
  log.error('UNCAUGHT EXCEPTION (process):', err)
})
process.on('unhandledRejection', (reason) => {
  log.error('UNHANDLED REJECTION (process):', reason)
})

app.setName('codexa')

let ctx: Awaited<ReturnType<typeof createBackend>> | null = null
let bootstrapped = false

async function bootstrap(): Promise<void> {
  if (bootstrapped) return
  bootstrapped = true

  ctx = await createBackend()

  const { mainWindow, islandWindow, config } = ctx

  if (config.get().island.mode === 'persistent') {
    islandWindow?.once('ready-to-show', () => islandWindow?.showInactive())
  }

  mainWindow?.on('closed', () => {
    ctx = null
  })
  islandWindow?.on('closed', () => {
    if (ctx) ctx.islandWindow = null
  })
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    if (permission === 'media') callback(wc?.getURL()?.includes('island.html') ?? false)
    else callback(false)
  })
  session.defaultSession.setPermissionCheckHandler((wc, permission) => {
    if (permission === 'media') return wc?.getURL()?.includes('island.html') ?? false
    return false
  })

  bootstrap().catch((err) => { log.error('bootstrap failed:', err) })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      bootstrap().catch((err) => { log.error('bootstrap (activate) failed:', err) })
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    ctx?.terminalService.killAll()
    ctx?.db?.close()
    app.quit()
  }
})

app.on('before-quit', async () => {
  ipcMain.removeAllListeners()
  try {
    ctx?.telegramBot.stop()
    ctx?.voiceServerManager.stopAll()
    ctx?.terminalService.killAll()
  } catch (err) { log.error('cleanup failed:', err) }
  try { await cleanupBrowser() } catch (err) { log.error('browser cleanup failed:', err) }
  try { await ctx?.mcpClient.disconnectAll() } catch (err) { log.error('MCP disconnect failed:', err) }
  try { ctx?.db?.close() } catch (err) { log.error('db close failed:', err) }
})
