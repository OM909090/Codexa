import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  artifactStreamAdvance,
  newArtifactStreamState,
  reconcileArtifactStream
} from '../main/agent/artifactStream'
import {
  createRenderArtifactStore,
  createFileTabsStore
} from '../renderer/main/lib/renderDockStore'
import type { OpenFile } from '../shared/types'

function readSrc(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
}

describe('artifactStream — live streaming + reordered JSON + non-streamed fallback', () => {
  it('updates kind and title when content streams before kind/title in JSON key order', () => {
    const st = newArtifactStreamState()
    const chunk1 = '{"content":"<h1>Hello'
    const steps1 = artifactStreamAdvance(st, chunk1)
    expect(steps1).toEqual([
      { kind: 'open', artifactKind: 'markdown', title: '' },
      { kind: 'delta', text: '<h1>Hello' }
    ])

    const chunk2 = chunk1 + '</h1>","kind":"html","title":"01 Login"}'
    const steps2 = artifactStreamAdvance(st, chunk2)
    expect(steps2).toEqual([
      { kind: 'open', artifactKind: 'html', title: '01 Login' },
      { kind: 'delta', text: '</h1>' }
    ])
  })

  it('reconcileArtifactStream opens, emits content, and closes for non-streamed tool inputs', () => {
    const st = newArtifactStreamState()
    const full = JSON.stringify({
      title: '01 Sammelan Login',
      kind: 'html',
      content: '<!doctype html><html><body>Login</body></html>'
    })
    const { steps, shouldClose } = reconcileArtifactStream(st, full)
    expect(shouldClose).toBe(true)
    expect(steps).toEqual([
      { kind: 'open', artifactKind: 'html', title: '01 Sammelan Login' },
      { kind: 'delta', text: '<!doctype html><html><body>Login</body></html>' }
    ])
  })

  it('reconcileArtifactStream syncs metadata if kind/title arrived after content closed', () => {
    const st = newArtifactStreamState()
    const part1 = '{"content":"<svg></svg>"'
    artifactStreamAdvance(st, part1)
    expect(st.opened).toBe(true)
    expect(st.openedKind).toBe('markdown')

    const full = '{"content":"<svg></svg>","kind":"svg","title":"Hero"}'
    const { steps, shouldClose } = reconcileArtifactStream(st, full)
    expect(shouldClose).toBe(true)
    expect(steps).toEqual([{ kind: 'open', artifactKind: 'svg', title: 'Hero' }])
  })
})

describe('Shared per-workspace RenderArtifactStore', () => {
  it('scopes artifacts strictly per workspace and persists across subscriber remounts', () => {
    const store = createRenderArtifactStore()

    store.dispatch({
      type: 'artifact_open',
      taskId: 't1',
      workspace: 'code',
      artifactId: 'art-1',
      kind: 'html',
      title: '01 Login'
    })
    store.dispatch({
      type: 'artifact_delta',
      taskId: 't1',
      workspace: 'code',
      artifactId: 'art-1',
      text: '<html><body>Hi</body></html>'
    })
    store.dispatch({
      type: 'artifact_close',
      taskId: 't1',
      workspace: 'code',
      artifactId: 'art-1'
    })

    const codeSnap = store.getSnapshot('code')
    const assistantSnap = store.getSnapshot('assistant')
    expect(codeSnap.artifacts).toHaveLength(1)
    expect(codeSnap.artifacts[0]).toEqual({
      id: 'art-1',
      kind: 'html',
      title: '01 Login',
      content: '<html><body>Hi</body></html>',
      done: true
    })
    expect(codeSnap.focusRequest?.tabId).toBe('artifact:art-1')
    expect(assistantSnap.artifacts).toHaveLength(0)
  })

  it('preserves streamed content when an in-progress artifact receives a metadata-refresh open event', () => {
    const store = createRenderArtifactStore()

    store.dispatch({
      type: 'artifact_open',
      taskId: 't1',
      workspace: 'code',
      artifactId: 'art-2',
      kind: 'markdown',
      title: ''
    })
    store.dispatch({
      type: 'artifact_delta',
      taskId: 't1',
      workspace: 'code',
      artifactId: 'art-2',
      text: '<h1>Draft'
    })
    // Reordered JSON metadata refresh while still streaming (done=false)
    store.dispatch({
      type: 'artifact_open',
      taskId: 't1',
      workspace: 'code',
      artifactId: 'art-2',
      kind: 'html',
      title: 'Sammelan Login'
    })
    store.dispatch({
      type: 'artifact_delta',
      taskId: 't1',
      workspace: 'code',
      artifactId: 'art-2',
      text: '</h1>'
    })

    const art = store.getSnapshot('code').artifacts[0]
    expect(art?.kind).toBe('html')
    expect(art?.title).toBe('Sammelan Login')
    expect(art?.content).toBe('<h1>Draft</h1>')
    expect(art?.done).toBe(false)
  })
})

describe('Shared per-workspace FileTabsStore', () => {
  it('bumps focusRequest even when re-previewing an already-open file', () => {
    const store = createFileTabsStore()
    const fileA: OpenFile = {
      workspace: 'code',
      path: '/proj/artifacts/01-login.html',
      name: '01-login.html',
      kind: 'html',
      dataUrl: 'data:text/html;base64,PGgxPkE8L2gxPg=='
    }
    const fileB: OpenFile = {
      workspace: 'code',
      path: '/proj/README.md',
      name: 'README.md',
      kind: 'markdown',
      text: '# Readme'
    }

    store.openFile(fileA, true)
    const n1 = store.getSnapshot('code').focusRequest?.nonce ?? 0
    store.openFile(fileB, true)
    const n2 = store.getSnapshot('code').focusRequest?.nonce ?? 0
    expect(n2).toBeGreaterThan(n1)
    expect(store.getSnapshot('code').focusRequest?.tabId).toBe('file:/proj/README.md')

    // Re-opening fileA refreshes in place AND bumps focus back to fileA
    store.openFile({ ...fileA, dataUrl: 'data:text/html;base64,PGgxPkIyPC9oMT4=' }, true)
    const snap = store.getSnapshot('code')
    expect(snap.files).toHaveLength(2)
    expect(snap.focusRequest?.tabId).toBe('file:/proj/artifacts/01-login.html')
    expect(snap.focusRequest!.nonce).toBeGreaterThan(n2)
  })
})

describe('Dedicated render area full-height CSS & CodeWorkspace header invariants', () => {
  it('maintains an unbroken 100%-height flex chain so HTML/PDF/SVG iframes never collapse to 150px', () => {
    const fileViewerCss = readSrc('../renderer/main/views/FileViewerPane.css')
    const renderDockCss = readSrc('../renderer/main/views/RenderDock.css')
    const codeCss = readSrc('../renderer/main/views/CodeWorkspace.css')

    // .cdx-fileview must fill its flex parent at 100% height
    expect(fileViewerCss).toMatch(/\.cdx-fileview\s*\{[^}]*height:\s*100%/s)
    // .cdx-fileview__pane must be a flex column so .cdx-fileview__frame stretches cleanly
    expect(fileViewerCss).toMatch(/\.cdx-fileview__pane\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/s)
    // .cdx-fileview__frame must grow to fill the pane
    expect(fileViewerCss).toMatch(/\.cdx-fileview__frame\s*\{[^}]*flex:\s*1 1 auto;[^}]*height:\s*100%/s)

    // .cdx-dock__body must be a flex column so children stretch to 100% height
    expect(renderDockCss).toMatch(/\.cdx-dock__body\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/s)

    // .cdx-code__editor must be a flex column so embedded RenderDock fills the center area
    expect(codeCss).toMatch(/\.cdx-code__editor\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/s)
  })

  it('CodeWorkspace shows Render Area title instead of falling through to "No file open"', () => {
    const code = readSrc('../renderer/main/views/CodeWorkspace.tsx')
    expect(code).toMatch(/activeTab === 'render'\s*\?\s*`Render Area/)
    expect(code).toMatch(/setActiveTab\('render'\)/)
  })
})
