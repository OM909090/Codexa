import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Render-dock adoption guards. The agent's output surfaces (embedded browser,
 * whiteboard, and ANY number of file viewers) render in ONE tabbed dock that
 * occupies the right-hand render slot of EVERY workspace, so multiple surfaces —
 * a `.tldr`, several PDFs/DOCX, images — can be open at once and switched/closed
 * like editor tabs. These source-level guards catch a regression that drops the
 * dock from a workspace, unwires a surface, or collapses the multi-file tabs
 * back to a single slot.
 */
function src(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
}

describe('RenderDock — tabbed multi-surface render area', () => {
  const dock = src('../renderer/main/views/RenderDock.tsx')

  it('hosts all three agent surface kinds (browser + whiteboard + file) behind tabs', () => {
    expect(dock).toMatch(/<BrowserView/)
    expect(dock).toMatch(/<WhiteboardPane/)
    expect(dock).toMatch(/<FileViewerPane/)
    // A tablist + per-tab close so surfaces can be switched and closed.
    expect(dock).toMatch(/role="tablist"/)
    expect(dock).toMatch(/closeTab/)
  })

  it('holds MULTIPLE files at once (one dynamic tab per open file, not a single slot)', () => {
    // The file list is an array prop, and each file becomes its own tab keyed by
    // path — this is what lets a .tldr + several PDFs/DOCX be open together.
    expect(dock).toMatch(/files:\s*OpenFile\[\]/)
    expect(dock).toMatch(/onCloseFile/)
    expect(dock).toMatch(/file:\$\{f\.path\}/)
  })

  it('renders only the active surface (mount/unmount) so the native browser show/hide stays correct', () => {
    // The body renders the current surface conditionally (not all mounted at
    // once) — matching the code workspace, which is what keeps the single native
    // WebContentsView browser visibility in sync.
    expect(dock).toMatch(/current === 'browser'/)
    expect(dock).toMatch(/current === 'whiteboard'/)
    // File tabs use a dynamic `file:<path>` id; the active one resolves to a
    // single OpenFile that is mounted on its own.
    expect(dock).toMatch(/current\.startsWith\('file:'\)/)
    expect(dock).toMatch(/currentFile/)
  })

  it('is scoped by workspace so one workspace dock never displaces another', () => {
    expect(dock).toMatch(/workspace:\s*WorkspaceId/)
    expect(dock).toMatch(/workspace=\{workspace\}/)
  })
})

describe('Every workspace adopts the render dock in its render slot', () => {
  const views: Array<[string, string]> = [
    ['assistant (Dashboard)', '../renderer/main/views/Dashboard.tsx'],
    ['telegram', '../renderer/main/views/TelegramView.tsx'],
    ['whatsapp', '../renderer/main/views/WhatsAppView.tsx']
  ]

  for (const [label, rel] of views) {
    it(`${label} mounts <RenderDock> with the multi-file tabs hook`, () => {
      const code = src(rel)
      expect(code).toMatch(/<RenderDock\b/)
      expect(code).toMatch(/whiteboard=\{whiteboardCtrl\}/)
      expect(code).toMatch(/browser=\{browserCtrl\}/)
      // Multi-file wiring: the array + per-file close, sourced from useFileTabs.
      expect(code).toMatch(/useFileTabs\(/)
      expect(code).toMatch(/files=\{fileTabs\.files\}/)
      expect(code).toMatch(/onCloseFile=\{fileTabs\.close\}/)
    })
  }

  it('the code workspace keeps its own tabbed editor with the whiteboard surface', () => {
    const code = src('../renderer/main/views/CodeWorkspace.tsx')
    expect(code).toMatch(/activeTab === 'whiteboard'/)
    expect(code).toMatch(/<WhiteboardPane/)
  })
})
