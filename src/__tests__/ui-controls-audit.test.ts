import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { errorText } from '../renderer/main/lib/format'
import { describeEmbedder } from '../renderer/main/lib/knowledgeHealth'
import { UpdateService } from '../main/services/UpdateService'
import { EventBus } from '../main/core/EventBus'
import { defaultSettings } from '@shared/settings'
import type { IConfigService } from '../main/contracts'

/**
 * UI audit (#12): controls that looked like they worked but did nothing, did
 * the wrong thing, or failed without a word.
 *
 * The renderer runs under a node test environment here (no jsdom), so — like
 * ui-preservation.test.ts — the React wiring is pinned by asserting against the
 * SOURCE, while the pieces that are plain modules are tested by behaviour.
 */

const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const count = (text: string, needle: string): number => text.split(needle).length - 1
const HOUR = 3_600_000

describe('errorText — the real reason in a toast', () => {
  it("strips Electron's IPC envelope down to the main-process message", () => {
    const err = new Error("Error invoking remote method 'whatsapp:disconnect': Error: rate limited: whatsapp:disconnect")
    expect(errorText(err, 'fallback')).toBe('rate limited: whatsapp:disconnect')
  })
  it('uses the fallback when there is no message', () => {
    expect(errorText(new Error(''), 'fallback')).toBe('fallback')
    expect(errorText(undefined, 'fallback')).toBe('fallback')
    expect(errorText('plain string', 'fallback')).toBe('plain string')
  })
})

describe('knowledge health — no pointer to a removed Settings tab', () => {
  it('names the real key when semantic recall is off', () => {
    const line = describeEmbedder(undefined)
    expect(line.detail).toContain('limits.semanticRecall')
    expect(line.detail).not.toMatch(/Settings\s*→\s*Limits/)
  })
})

describe('UpdateService — the re-check interval follows Settings without a restart', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('re-arms on reconfigure (shorter, unchanged, off) and ignores changes before start()', async () => {
    vi.useFakeTimers()
    const base = defaultSettings()
    const updates = {
      ...base.updates,
      feedUrl: 'https://updates.example.com/latest.json',
      checkOnLaunch: false,
      intervalHours: 6
    }
    const config = { get: () => ({ ...base, updates }) } as unknown as IConfigService
    let fetches = 0
    const svc = new UpdateService({
      config,
      bus: new EventBus(),
      currentVersion: '0.1.0',
      fetchFn: async () => {
        fetches++
        return { status: 200, body: '{}' }
      },
      now: () => 0
    })

    // Boot has not armed it yet: a settings change must not start checking.
    svc.reconfigure()
    await vi.advanceTimersByTimeAsync(7 * HOUR)
    expect(fetches).toBe(0)

    svc.start()
    await vi.advanceTimersByTimeAsync(5 * HOUR)
    // An unrelated settings change (same interval) must not restart the clock.
    svc.reconfigure()
    await vi.advanceTimersByTimeAsync(1 * HOUR)
    expect(fetches).toBe(1)

    // Shorter interval takes effect now — not after the old 6h period.
    updates.intervalHours = 1
    svc.reconfigure()
    await vi.advanceTimersByTimeAsync(1 * HOUR)
    expect(fetches).toBe(2)

    // 0 = launch-only: periodic checks stop.
    updates.intervalHours = 0
    svc.reconfigure()
    await vi.advanceTimersByTimeAsync(24 * HOUR)
    expect(fetches).toBe(2)

    svc.stop()
    // After disposal a settings change must not re-arm it.
    updates.intervalHours = 1
    svc.reconfigure()
    await vi.advanceTimersByTimeAsync(3 * HOUR)
    expect(fetches).toBe(2)
  })

  it('is wired to settings:changed in the backend', () => {
    expect(src('../main/backend/createBackend.ts')).toMatch(
      /bus\.on\('settings:changed', \(\) => updateService\.reconfigure\(\)\)/
    )
  })
})

describe('Code editor — one model per file, no cross-file text', () => {
  const code = src('../renderer/main/views/CodeWorkspace.tsx')

  it('gives every file its own Monaco model and keeps it across tab switches', () => {
    expect(code).toMatch(/path=\{editorModelPath\(activePath\)\}/)
    expect(code).toMatch(/\bkeepCurrentModel\b/)
  })

  it('keys models with Uri.file so distinct paths cannot share one', () => {
    const setup = src('../renderer/main/lib/monacoSetup.ts')
    expect(setup).toMatch(/monaco\.Uri\.file\(fsPath\)\.toString\(\)/)
    expect(setup).toMatch(/export function disposeEditorModel/)
  })

  it('changes the active path and its text together (never in separate renders)', () => {
    // Only showDoc and clearDoc may move the active path.
    expect(count(code, 'setActivePath(')).toBe(2)
    // The open-tab list has one writer, which also updates the ref async code reads.
    expect(count(code, 'setOpenFiles(')).toBe(1)
    // closeFile no longer calls openFile from inside a state updater.
    expect(code).not.toMatch(/setActivePath\(\(cur\) =>/)
  })

  it('pushes outside text into the file MODEL as one undoable step, on screen or not', () => {
    // Through the model, not the editor: the editor is unmounted whenever another
    // tab (the agent's diff) covers the file, and the old fallback — dispose the
    // model and rebuild it — threw away the undo history of every agent edit.
    expect(code).toMatch(/replaceModelText\(path, text\)/)
    expect(code).toMatch(/if \(externalEditRef\.current \|\| !activePath\) return/)
    const setup = src('../renderer/main/lib/monacoSetup.ts')
    expect(setup).toMatch(/model\.pushStackElement\(\)\s*\n\s*model\.pushEditOperations/)
  })

  it('judges unsaved against the disk base, and never saves over a newer disk version unasked', () => {
    // A save re-reads disk first (saveAction) instead of writing blind.
    const save = code.slice(code.indexOf('const saveOneFile = useCallback'), code.indexOf('// Root element'))
    expect(save).toMatch(/saveAction\(buf, onDisk\)/)
    expect(save.indexOf('codexa.readFile(path)')).toBeLessThan(save.indexOf('codexa.writeFile(path, text)'))
    expect(save).toMatch(/confirmDialog\(|window\.confirm\(/)
    // Shell commands change files without write_file: their results re-check the
    // open tabs against disk.
    expect(code).toMatch(/e\.name === 'run_command'/)
    expect(code).toMatch(/scheduleReconcile\(openFilesRef\.current\)/)
  })

  it('keeps diff models alive until their widget is gone', () => {
    // The DiffEditor now renders inside DiffPane; the models are kept (and
    // released by the pane on unmount). The audit points at the extracted file.
    const pane = src('../renderer/main/views/code/DiffPane.tsx')
    expect(pane).toMatch(/keepCurrentOriginalModel/)
    expect(pane).toMatch(/keepCurrentModifiedModel/)
    expect(pane).toMatch(/<DiffEditor[\s\S]*?key=\{diffId\}/)
    // onDidUpdateDiff must dispose via useEffect — onMount returns are ignored
    // by @monaco-editor/react and leaked into "A UI error occurred." toasts.
    expect(pane).toMatch(/onDidUpdateDiff/)
    expect(pane).toMatch(/subRef\.current\?\.dispose\(\)/)
    expect(pane).toMatch(/aliveRef/)
    // Detach before disposing: React 19 unmounts this parent effect before the
    // child widget, and Monaco's onWillDispose handler otherwise reports a
    // BugIndicatingError → "A UI error occurred." toast on every diff swap.
    expect(pane).toMatch(/editorRef\.current\?\.setModel\(null\)/)
    expect(pane).toMatch(/includes\('\\0'\)/)
    expect(code).toMatch(/<DiffPane/)
    // Binary files are refused before reaching Monaco — the code-workspace
    // pane has its own guard, and the Git views reject binary HEAD/disk sides.
    expect(pane).toMatch(/looks binary/)
    expect(src('../renderer/main/views/git/GitSideTabs.tsx')).toMatch(/sides\.binary/)
    expect(src('../renderer/main/views/git/GitGraphTab.tsx')).toMatch(/sides\.binary/)
  })

  it('asks before a project switch discards unsaved edits, before the backend switches', () => {
    const openProject = code.slice(code.indexOf('const openProject = useCallback'), code.indexOf('const reopenProject'))
    expect(openProject.indexOf('confirmDiscardEdits()')).toBeGreaterThan(-1)
    expect(openProject.indexOf('confirmDiscardEdits()')).toBeLessThan(openProject.indexOf('codexa.openProject()'))
    const reopen = code.slice(code.indexOf('const reopenProject'), code.indexOf('// Restore the last-opened project'))
    expect(reopen).toMatch(/if \(dir === rootRef\.current\)/)
    expect(reopen.indexOf('confirmDiscardEdits()')).toBeLessThan(reopen.indexOf('codexa.openProjectPath('))
  })

  it('saves from the buffer, rebases on what was written, and serializes saves per file', () => {
    const save = code.slice(code.indexOf('const saveOneFile = useCallback'), code.indexOf('// Root element'))
    expect(save).toMatch(/saveChainRef\.current\.get\(path\)/)
    // The written text becomes the buffer's base; keystrokes typed while the
    // write was in flight differ from it, so they stay unsaved.
    expect(save).toMatch(/buffersRef\.current\.set\(path, \{ text: now\.text, disk: text \}\)/)
  })

  it('keeps the file tree fresh: a refresh affordance and a re-read when a run ends', () => {
    // The tree lives in its own component now, so the refresh affordance moved
    // with it: a "Refresh tree" item in the explorer's context menu, plus the
    // empty-state CTA. The test used to pin an `aria-label` on a button that
    // the refactor removed, which left the suite red while the behaviour was
    // intact.
    const explorer = src('../renderer/main/components/Explorer/Explorer.tsx')
    expect(explorer).toMatch(/Refresh tree/)
    // …and the tree is re-read when a run ends (shell commands and generators
    // create files without a write_file call), with the open tabs re-checked
    // against disk.
    const at = code.indexOf("} else if (e.type === 'done') {")
    expect(at).toBeGreaterThan(-1)
    const done = code.slice(at, at + 600)
    expect(done).toMatch(/refreshTree\(\)/)
    // …and re-checks the open tabs against disk: a command may have changed them.
    expect(done).toMatch(/scheduleReconcile\(openFilesRef\.current\)/)
  })

  it('only handles Ctrl+S while the Code view is on screen', () => {
    expect(code).toMatch(/getClientRects\(\)\.length === 0\) return/)
  })
})

describe('Settings — controls that did nothing or saved the wrong thing', () => {
  const settings = src('../renderer/main/views/Settings.tsx')

  it('drops the dead "Allow shell commands" toggle and describes Cua Driver', () => {
    expect(settings).not.toMatch(/computerUse: \{ enableShell/)
    expect(settings).not.toMatch(/computer-use-linux/)
    expect(settings).toMatch(/mcp__cua-driver__\*/)
    expect(settings).toMatch(/curl -fsSL https:\/\/cua\.ai\/driver\/install\.sh \| bash/)
  })

  it('edits every credential through SecretField (never the redacted value as text)', () => {
    expect(count(settings, '<SecretField')).toBeGreaterThanOrEqual(3)
    expect(settings).not.toMatch(/value=\{cloud\.token\}/)
    // The draft empties once the save lands.
    expect(settings).toMatch(/if \(ok\) setDraft\(\(d\) => \(d\.trim\(\) === v \? '' : d\)\)/)
  })

  it('treats an emptied number box as "no value", not 0', () => {
    expect(settings).toMatch(/draft\.trim\(\) === '' \? Number\.NaN : Number\(draft\)/)
    expect(settings).not.toMatch(/Number\.parseInt\(v, 10\)/)
  })

  it('saves sliders and the accent once per gesture, not per step', () => {
    expect(settings).not.toMatch(/onChange=\{\(e\) => commit\(\{ voice: \{ rate:/)
    expect(settings).not.toMatch(/onChange=\{\(e\) => commit\(\{ voice: \{ piperNoise:/)
    expect(settings).not.toMatch(/onChange=\{\(e\) => commit\(\{ voice: \{ cloud: \{ (exaggeration|cfgWeight):/)
    expect(settings).not.toMatch(/onChange=\{\(e\) => commit\(\{ appearance: \{ accent:/)
  })

  it('reports why a save failed and lets fields revert', () => {
    expect(settings).toMatch(/const commit = async \(patch: Parameters<typeof save>\[0\]\): Promise<boolean>/)
    expect(settings).toMatch(/Couldn't save settings: \$\{errorText\(err/)
  })

  it('names the Auto model instead of a blank About card', () => {
    expect(settings).toMatch(/settings\.provider\.model \|\| 'Auto \(provider default\)'/)
  })
})

describe('Workspace controls report failure instead of pretending', () => {
  it('WhatsApp unlink confirms, waits for the bridge, and reports a refusal', () => {
    const view = src('../renderer/main/views/WhatsAppView.tsx')
    const unlink = view.slice(view.indexOf('const handleUnlink'), view.indexOf('const changeAutoReply'))
    expect(unlink).toMatch(/confirmDialog\(|window\.confirm\(/)
    expect(unlink).toMatch(/await disconnect\(\)/)
    expect(unlink).toMatch(/Couldn't unlink WhatsApp/)
    const hook = src('../renderer/main/hooks/useWhatsApp.ts')
    expect(hook).toMatch(/if \(hasBridge\) await codexa\.whatsappDisconnect\(\)/)
  })


  it('the Control Room never shows a green 0 for diagnostics it could not read', () => {
    const cr = src('../renderer/main/views/ControlRoomView.tsx')
    expect(cr).toMatch(/failed: diagFailed/)
    expect(cr).toMatch(/<PanelUnavailable what="the error log" \/>/)
    expect(src('../renderer/main/hooks/useDiagnostics.ts')).toMatch(/if \(alive\(\)\) setFailed\(true\)/)
  })

  it('the full-access toggle reverts when the backend refuses it', () => {
    const hook = src('../renderer/main/hooks/useFullAccess.ts')
    expect(hook).toMatch(/persist\(workspace, !next\)/)
  })

  it('MCP cards wait per card and confirm an uninstall', () => {
    const mkt = src('../renderer/main/views/MarketplaceView.tsx')
    expect(mkt).toMatch(/busy=\{busyIds\.has\(it\.id\)\}/)
    // Uninstall confirms through the shared Modal now, not window.confirm
    // (the ui-batches-1-3 suite pins the Modal pattern for destructive
    // actions); the title names the server being removed.
    expect(mkt).toContain('Uninstall “${item.name}”?')
    expect(mkt).not.toMatch(/'content creation'/)
  })

  it('unreadable attachments are reported, not silently dropped', () => {
    expect(src('../renderer/main/components/Composer.tsx')).toMatch(/Couldn't read \$\{what\}/)
  })
})

describe('App shell', () => {
  const app = src('../renderer/main/App.tsx')

  it('honours the in-app reduced-motion setting for framer-motion', () => {
    expect(app).toMatch(/reducedMotion=\{settings\?\.appearance\.reducedMotion \? 'always' : 'user'\}/)
  })

  it('"Search the web" seeds a composer instead of sending half a sentence', () => {
    expect(app).not.toMatch(/sendFreeText\('Search the web for '\)/)
    expect(app).toMatch(/composerSeed\.emit\(\{ workspace: target, text: 'Search the web for ' \}\)/)
  })

  it('marks the shown session in the sidebar and guards ⌘N against repeats', () => {
    expect(app).toMatch(/activeSessionId=\{activeSessionId\}/)
    expect(app).toMatch(/newTaskInFlight\.current/)
  })

  it('opens a knowledge source session in its own workspace view', () => {
    expect(app).toMatch(/<KnowledgeView onRestoreSession=\{restoreSession\} \/>/)
  })
})
