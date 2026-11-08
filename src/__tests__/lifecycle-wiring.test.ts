import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const createBackendSource = readFileSync(new URL('../main/backend/createBackend.ts', import.meta.url), 'utf8')
const ipcSource = readFileSync(new URL('../main/backend/ipc.ts', import.meta.url), 'utf8')
const indexSource = readFileSync(new URL('../main/index.ts', import.meta.url), 'utf8')

const expectInOrder = (source: string, needles: string[]): void => {
  let previous = -1
  for (const needle of needles) {
    const position = source.indexOf(needle)
    expect(position, `missing lifecycle wiring: ${needle}`).toBeGreaterThan(previous)
    previous = position
  }
}

describe('composition-root lifecycle wiring', () => {
  it('registers database ownership atomically before constructing any database consumer', () => {
    expectInOrder(createBackendSource, [
      "container.registerDisposable('bus'",
      'registerDatabaseOwnership(container, db)',
      'new ProviderService(config)'
    ])
    expect(createBackendSource).not.toContain("container.registerDisposable('db'")
  })

  it('owns teardown-capable services as soon as each service is registered', () => {
    const registrationBoundaries = [
      [
        'const searchEngine = container.register(KEYS.searchEngine',
        "container.registerDisposable('search'",
        'const extractEngine = container.register(KEYS.extractEngine',
        "container.registerDisposable('extract'",
        'const updateService ='
      ],
      ['const knowledge = container.register(', "container.registerDisposable('knowledge'", 'const episodes ='],
      ['const episodes = container.register(', "container.registerDisposable('episodes'", 'const recipes ='],
      ['const mcp = container.register(KEYS.mcp', "container.registerDisposable('mcp'", '// Marketplace:'],
      ['const voice = container.register(KEYS.voice', "container.registerDisposable('voice'", '// Fully-offline'],
      ['const terminal = container.register(KEYS.terminal', "container.registerDisposable('terminal'", 'const telegram ='],
      ['const telegram = container.register(KEYS.telegram', "container.registerDisposable('telegram'", "bus.on('settings:changed', () => { void telegram.reconfigure() })"],
      ['const whatsapp = container.register(', "container.registerDisposable('whatsapp'", 'const fileTransfer ='],
      ['const fanout = container.register(KEYS.fanout', "container.registerDisposable('fanout'", 'fanout.start()']
    ]

    for (const boundary of registrationBoundaries) expectInOrder(createBackendSource, boundary)
    expect(createBackendSource).not.toContain('registerCleanup(container')
  })

  it('registers each window disposer before creating the next fallible resource', () => {
    expectInOrder(createBackendSource, [
      'const mainWindow = createMainWindow()',
      "container.registerDisposable('window.main'",
      'const islandWindow = createIslandWindow()',
      "container.registerDisposable('window.island'",
      'registerIpc(container)'
    ])
  })

  it('registers IPC rollback before the first handler can be installed', () => {
    expectInOrder(ipcSource, ["c.registerDisposable('ipc-handlers'", 'const handle: typeof ipcMain.handle'])
  })

  it('keeps swarm teardown ordered before IPC (or deletes both)', () => {
    // The swarm was removed on this branch (audit branch). When swarm wiring is
    // present it must register immediately before registerIpc with the
    // quiescence drain; when absent, neither stray references nor a half-wired
    // cancel may exist.
    const present = createBackendSource.includes("registerDisposable(KEYS.swarm")
    if (!present) {
      expect(createBackendSource).not.toContain("registerDisposable('swarm'")
      expect(createBackendSource).not.toContain("registerDisposable(KEYS.swarm")
      return
    }
    const registration = 'container.registerDisposable(KEYS.swarm, () => swarm.cancelAndDrain())'
    expect(createBackendSource.match(/registerDisposable\(KEYS\.swarm/g)).toHaveLength(1)
    expectInOrder(createBackendSource, ["container.registerDisposable('agent.control'", registration, 'registerIpc(container)'])
    expect(createBackendSource).toMatch(
      /container\.registerDisposable\(KEYS\.swarm, \(\) => swarm\.cancelAndDrain\(\)\)\s*registerIpc\(container\)/
    )
    expect(createBackendSource).not.toContain('container.registerDisposable(KEYS.swarm, () => swarm.cancel())')
  })
})

describe('main-process lifecycle wiring', () => {
  it('keeps explicit ownership of in-progress composition and guards publication during shutdown', () => {
    expectInOrder(indexSource, [
      'if (processLifecycle.isShuttingDown || ctx) return',
      'const container = new Container()',
      'if (!processLifecycle.setContainer(container)) {',
      'await container.dispose()',
      'const nextCtx = await createBackend(container)',
      'if (processLifecycle.isShuttingDown) return',
      'ctx = nextCtx',
      "ctx.mainWindow.on('closed'"
    ])
  })

  it('routes every before-quit event and every startup failure through the coordinator', () => {
    expect(indexSource).toContain('processLifecycle.handleBeforeQuit(e)')
    expect(indexSource).toContain("fatalBoot(err, 'startup')")
    expect(indexSource).toContain("fatalBoot(err, 'activate')")
    expect(indexSource).toContain("fatalBoot(err, 'whenReady')")
    expect(indexSource).toContain('await processLifecycle.shutdown(1)')
  })
})


describe('unified ingestion wiring (createBackend)', () => {
  it('does not double-archive whatsapp turns — the bridge archives them with JID scope', () => {
    // A WhatsApp turn must land in ukg_sources exactly once: via
    // WhatsAppBridge.archiveToUnifiedStore (contact/group JID + attribution).
    // The session hook may archive assistant/code/telegram only. A regression
    // here re-opens unbounded duplicate rows for every WhatsApp message.
    const block = createBackendSource.slice(
      createBackendSource.indexOf('session.onPersistedTurn = '),
      createBackendSource.indexOf('// `knowledge` is registered above')
    )
    expect(block).toContain("if (ws === 'whatsapp') return")
    expect(block).not.toContain('const workspace = ws ?? \'whatsapp\'')
  })
})
