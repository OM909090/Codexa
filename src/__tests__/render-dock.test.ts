import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Render-dock adoption guards. The agent's output surfaces (embedded browser,
 * whiteboard, live `render_document` artifacts, and ANY number of file viewers)
 * render in ONE shared tabbed dock (`RenderDock` + `useWorkspaceRenderDock`)
 * across EVERY workspace (`assistant`, `code`, `telegram`, `whatsapp`), so all
 * workspaces behave identically and auto-open rendered documents in the same
 * dedicated rendering area.
 */
function src(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
}

describe('RenderDock — tabbed multi-surface render area', () => {
  const dock = src('../renderer/main/views/RenderDock.tsx')

  it('hosts all four agent surface kinds (browser + whiteboard + artifact + file) behind tabs', () => {
    expect(dock).toMatch(/<BrowserView/)
    expect(dock).toMatch(/<WhiteboardPane/)
    expect(dock).toMatch(/<FileViewerPane/)
    expect(dock).toMatch(/<ArtifactPane/)
    // A tablist + per-tab close so surfaces can be switched and closed.
    expect(dock).toMatch(/role="tablist"/)
    expect(dock).toMatch(/closeTab/)
  })

  it('holds MULTIPLE files and artifacts at once (one dynamic tab per item, not a single slot)', () => {
    expect(dock).toMatch(/files:\s*OpenFile\[\]/)
    expect(dock).toMatch(/onCloseFile/)
    expect(dock).toMatch(/file:\$\{f\.path\}/)
    expect(dock).toMatch(/artifacts:\s*RenderArtifact\[\]/)
    expect(dock).toMatch(/onCloseArtifact/)
    expect(dock).toMatch(/artifact:\$\{a\.id\}/)
  })

  it('renders only the active surface (mount/unmount) so the native browser show/hide stays correct', () => {
    expect(dock).toMatch(/current === 'browser'/)
    expect(dock).toMatch(/current === 'whiteboard'/)
    expect(dock).toMatch(/current\.startsWith\('file:'\)/)
    expect(dock).toMatch(/currentFile/)
    expect(dock).toMatch(/current\.startsWith\('artifact:'\)/)
    expect(dock).toMatch(/currentArtifact/)
  })

  it('is scoped by workspace so one workspace dock never displaces another', () => {
    expect(dock).toMatch(/workspace:\s*WorkspaceId/)
    expect(dock).toMatch(/workspace=\{workspace\}/)
  })
})

describe('Every workspace adopts the shared RenderDock and useWorkspaceRenderDock', () => {
  const views: Array<[string, string]> = [
    ['assistant (Dashboard)', '../renderer/main/views/Dashboard.tsx'],
    ['code (CodeWorkspace)', '../renderer/main/views/CodeWorkspace.tsx'],
    ['telegram', '../renderer/main/views/TelegramView.tsx'],
    ['whatsapp', '../renderer/main/views/WhatsAppView.tsx']
  ]

  for (const [label, rel] of views) {
    it(`${label} mounts <RenderDock> via the shared useWorkspaceRenderDock hook`, () => {
      const code = src(rel)
      expect(code).toMatch(/useWorkspaceRenderDock\(/)
      expect(code).toMatch(/<RenderDock\b/)
      expect(code).toMatch(/whiteboard=\{whiteboardCtrl\}/)
      expect(code).toMatch(/browser=\{browserCtrl\}/)
      expect(code).toMatch(/files=\{fileTabs\.files\}/)
      expect(code).toMatch(/onCloseFile=\{fileTabs\.close\}/)
      expect(code).toMatch(/artifacts=\{artifacts\.artifacts\}/)
      expect(code).toMatch(/onCloseArtifact=\{artifacts\.close\}/)
      expect(code).toMatch(/focusTarget=\{renderDock\.focusTarget\}/)
    })
  }

  it('useWorkspaceRenderDock composes useFileTabs, useRenderArtifacts, and useAgentControl', () => {
    const hook = src('../renderer/main/hooks/useWorkspaceRenderDock.ts')
    expect(hook).toMatch(/useFileTabs\(/)
    expect(hook).toMatch(/useRenderArtifacts\(/)
    expect(hook).toMatch(/useAgentControl\(workspace,\s*'browser'\)/)
    expect(hook).toMatch(/useAgentControl\(workspace,\s*'whiteboard'\)/)
  })
})
