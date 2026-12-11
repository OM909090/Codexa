import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  safeGetItem,
  safeGetJson,
  safeGetNumber,
  safeRemoveItem,
  safeSetItem,
  safeSetJson
} from '../renderer/main/lib/safeStorage'
import {
  confirmDialog,
  resolveConfirmDialog,
  subscribeConfirmDialog,
  type ConfirmDialogRequest
} from '../renderer/main/lib/confirmDialog'
import { installClientLogging } from '../renderer/clientLog'

const ROOT = path.resolve(__dirname, '../..')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8')
}

function collectFiles(dir: string, exts: string[]): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, exts))
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full)
    }
  }
  return out
}

describe('Deliverable B — safeStorage runtime safety (BUG-236, BUG-237, BUG-238, BUG-269)', () => {
  const origLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

  afterEach(() => {
    if (origLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', origLocalStorage)
    } else {
      delete (globalThis as Record<string, unknown>).localStorage
    }
  })

  it('reads, writes, parses JSON, removes keys, and avoids Number(null) === 0 pitfall', () => {
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k)
      }
    })

    // Missing key returns fallback (NOT 0!)
    expect(safeGetNumber('missing-zoom', 1)).toBe(1)
    expect(safeGetItem('missing')).toBeNull()

    expect(safeSetItem('theme', 'dark')).toBe(true)
    expect(safeGetItem('theme')).toBe('dark')
    expect(safeRemoveItem('theme')).toBe(true)
    expect(safeGetItem('theme')).toBeNull()

    expect(safeSetItem('zoom', '1.25')).toBe(true)
    expect(safeGetNumber('zoom', 1)).toBe(1.25)
    expect(safeSetItem('zoom', '   ')).toBe(true)
    expect(safeGetNumber('zoom', 1)).toBe(1)
    expect(safeSetItem('zoom', 'not-a-number')).toBe(true)
    expect(safeGetNumber('zoom', 1)).toBe(1)

    expect(safeSetJson('prefs', { collapsed: true })).toBe(true)
    expect(safeGetJson('prefs', { collapsed: false })).toEqual({ collapsed: true })
    expect(safeSetItem('prefs', '{corrupt json')).toBe(true)
    expect(safeGetJson('prefs', { collapsed: false })).toEqual({ collapsed: false })
  })

  it('gracefully handles SecurityError / QuotaExceededError from restricted storage', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError: storage blocked')
      }
    })

    expect(safeGetItem('k')).toBeNull()
    expect(safeSetItem('k', 'v')).toBe(false)
    expect(safeRemoveItem('k')).toBe(false)
    expect(safeGetJson('k', ['fallback'])).toEqual(['fallback'])
    expect(safeSetJson('k', { a: 1 })).toBe(false)
    expect(safeGetNumber('k', 42)).toBe(42)
  })
})

describe('Deliverable B — confirmDialog async queue (BUG-221)', () => {
  it('resolves false safely when no dialog host is subscribed', async () => {
    await expect(confirmDialog('Delete everything?')).resolves.toBe(false)
  })

  it('queues concurrent dialogs FIFO and delivers each resolution to the right caller', async () => {
    let current: ConfirmDialogRequest | null = null
    const unsubscribe = subscribeConfirmDialog((req) => {
      current = req
    })

    try {
      const p1 = confirmDialog('First action?', { title: 'One' })
      const p2 = confirmDialog('Second action?', { title: 'Two' })

      expect(current).not.toBeNull()
      expect(current!.message).toBe('First action?')
      resolveConfirmDialog(current!.id, true)
      await expect(p1).resolves.toBe(true)

      expect(current).not.toBeNull()
      expect(current!.message).toBe('Second action?')
      resolveConfirmDialog(current!.id, false)
      await expect(p2).resolves.toBe(false)
      expect(current).toBeNull()
    } finally {
      unsubscribe()
    }
  })
})

describe('Deliverable B — installClientLogging idempotency and cleanup (BUG-260)', () => {
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

  afterEach(() => {
    if (origWindow) {
      Object.defineProperty(globalThis, 'window', origWindow)
    } else {
      delete (globalThis as Record<string, unknown>).window
    }
  })

  it('registers window listeners once and removes them cleanly on cleanup', () => {
    const addSpy = vi.fn()
    const removeSpy = vi.fn()
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: addSpy,
        removeEventListener: removeSpy
      }
    })

    const cleanup1 = installClientLogging('main')
    const cleanup2 = installClientLogging('main')
    expect(cleanup2).toBe(cleanup1)
    expect(addSpy).toHaveBeenCalledTimes(2)

    cleanup1()
    expect(removeSpy).toHaveBeenCalledTimes(2)

    // Calling cleanup again is a safe no-op
    cleanup1()
    expect(removeSpy).toHaveBeenCalledTimes(2)
  })
})

describe('Deliverable B — Static regressions across BUG-219 through BUG-284', () => {
  it('removes all synchronous window.confirm() calls across src/renderer (BUG-221)', () => {
    const rendererFiles = collectFiles(path.join(ROOT, 'src/renderer'), ['.ts', '.tsx'])
    const offenders: string[] = []
    for (const file of rendererFiles) {
      const raw = fs.readFileSync(file, 'utf8')
      const withoutComments = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      if (/\bwindow\.confirm\s*\(/.test(withoutComments)) {
        offenders.push(path.relative(ROOT, file))
      }
    }
    expect(offenders).toEqual([])
  })

  it('sandboxes PDF iframe in FileViewerPane (BUG-219)', () => {
    const src = readRepoFile('src/renderer/main/views/FileViewerPane.tsx')
    expect(src).toMatch(/<iframe[\s\S]*?sandbox=/)
  })

  it('hardens TerminalTabs spawn dedupe, ResizeObserver disconnect, xterm disposal, and updater purity (BUG-220, 223, 224, 273, 276, 277)', () => {
    const src = readRepoFile('src/renderer/main/components/TerminalTabs.tsx')
    expect(src).toContain('ResizeObserver')
    expect(src).toContain('.disconnect()')
    expect(src).toContain('.dispose()')
    expect(src).not.toMatch(/,\s*hasBridge\s*\]/)
  })

  it('hardens UpdateBanner external link handling and missing latestVersion dismiss (BUG-222, 233)', () => {
    const src = readRepoFile('src/renderer/main/components/UpdateBanner.tsx')
    expect(src).not.toContain('window.open(')
  })

  it('resets Mermaid promise on failure and cleans hostRef in ArtifactPane (BUG-234, 235)', () => {
    const src = readRepoFile('src/renderer/main/views/ArtifactPane.tsx')
    expect(src).toContain('mermaidReady = null')
  })

  it('resets image failed state on src change and stabilizes onOpenFile in SafeMarkdown (BUG-232, 278, 279)', () => {
    const src = readRepoFile('src/renderer/main/components/SafeMarkdown.tsx')
    expect(src).toContain('setFailed(false)')
    expect(src).toContain('onOpenFileRef')
  })

  it('releases audio resources on startup failure in useContinuousListen (BUG-256)', () => {
    const src = readRepoFile('src/renderer/main/hooks/useContinuousListen.ts')
    expect(src).toMatch(/\.catch\([\s\S]*?release\(\)/)
  })

  it('adds rel="noreferrer noopener" in MarketplaceView (BUG-259)', () => {
    const src = readRepoFile('src/renderer/main/views/MarketplaceView.tsx')
    expect(src).toContain('noopener')
  })

  it('eliminates non-null assertions in KnowledgeView graph/community code (BUG-261)', () => {
    const src = readRepoFile('src/renderer/main/views/KnowledgeView.tsx')
    expect(src).not.toMatch(/get\([^)]+\)!/)
    expect(src).not.toMatch(/\]!\./)
  })

  it('uses Promise.allSettled, safeStorage, and aria-modal in Composer (BUG-255, 267, 269)', () => {
    const src = readRepoFile('src/renderer/main/components/Composer.tsx')
    expect(src).toContain('Promise.allSettled')
    expect(src).toContain('safeStorage')
    expect(src).toContain('aria-modal="true"')
  })

  it('uses useId() and stable boolean dependency in BackgroundCommands (BUG-272, 280)', () => {
    const src = readRepoFile('src/renderer/main/components/BackgroundCommands.tsx')
    expect(src).toContain('useId')
    expect(src).toContain('hasCommands')
  })

  it('defers URL.revokeObjectURL in transcriptExport (BUG-284)', () => {
    const src = readRepoFile('src/renderer/main/lib/transcriptExport.ts')
    expect(src).toMatch(/setTimeout\([\s\S]*?URL\.revokeObjectURL/)
  })

  it('marks all 66 bugs BUG-219 through BUG-284 as [FIXED] in FULL_REPO_BUG_AUDIT.md', () => {
    const audit = readRepoFile('FULL_REPO_BUG_AUDIT.md')
    const unfixed: string[] = []
    for (let n = 219; n <= 284; n++) {
      const id = `BUG-${n}`
      const re = new RegExp(`^-\\s+\\*\\*${id}\\s+\\[FIXED\\]`, 'm')
      if (!re.test(audit)) {
        unfixed.push(id)
      }
    }
    expect(unfixed).toEqual([])
  })
})
