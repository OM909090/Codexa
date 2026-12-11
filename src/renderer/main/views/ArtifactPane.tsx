import { useEffect, useRef, useState } from 'react'
import { Sparkles, X } from 'lucide-react'
import DOMPurify from 'dompurify'
import { SafeMarkdown } from '../components/SafeMarkdown'
import type { WorkspaceId } from '@shared/types'
import type { RenderArtifact } from '../hooks/useRenderArtifacts'
import { codexa } from '../lib/api'
import { pushToast } from '../components/Toast'
import { PaneClip } from '../components/PaneClip'
import './FileViewerPane.css'

/**
 * Live viewer for an agent artifact streamed Canvas-style (see useArtifacts).
 * Renders by kind, re-rendering on every delta so the document/diagram builds
 * up as the model types it:
 *   • markdown → react-markdown (raw HTML disabled — safe)
 *   • html     → sandboxed <iframe srcDoc> (sandbox="" → NO script execution)
 *   • svg      → sandboxed <iframe srcDoc> centered
 *   • mermaid  → rendered to SVG (mermaid, lazy-loaded) shown in a sandboxed
 *               iframe; falls back to the source while the diagram streams in
 *   • code     → <pre><code>
 * Reuses the file-viewer styles for a consistent dock surface.
 */
export function ArtifactPane({
  artifact,
  onClose,
  workspace
}: {
  artifact: RenderArtifact
  onClose: () => void
  workspace: WorkspaceId
}) {
  const paneRef = useRef<HTMLDivElement>(null)
  const doExport = (format: 'pdf' | 'docx'): void => {
    void codexa
      .exportArtifact({
        workspace,
        title: artifact.title || 'artifact',
        kind: artifact.kind,
        content: artifact.content,
        format
      })
      .then((r) =>
        pushToast(r.ok ? `Exported ${r.path}` : `Export failed: ${r.error ?? 'unknown error'}`, r.ok ? 'success' : 'error')
      )
      .catch((e: unknown) => pushToast(`Export failed: ${e instanceof Error ? e.message : String(e)}`, 'error'))
  }
  return (
    <section className="cdx-fileview">
      <div className="cdx-fileview__banner">
        <Sparkles size={13} />
        <span className="cdx-fileview__name" title={artifact.title}>{artifact.title || 'Document'}</span>
        <span className="cdx-fileview__kind">{artifact.done ? artifact.kind : `${artifact.kind} · live`}</span>
        <PaneClip
          targetRef={paneRef}
          workspace={workspace}
          contextLabel={`the ${artifact.kind} "${artifact.title || 'artifact'}"`}
        />
        <button className="cdx-fileview__act" onClick={() => doExport('pdf')} title="Export to PDF">PDF</button>
        <button className="cdx-fileview__act" onClick={() => doExport('docx')} title="Export to Word (.docx)">DOCX</button>
        <button className="cdx-fileview__close" onClick={onClose} aria-label="Close artifact" title="Close">
          <X size={13} />
        </button>
      </div>
      <div className="cdx-fileview__pane" ref={paneRef}>
        <ArtifactBody artifact={artifact} />
      </div>
    </section>
  )
}

function ArtifactBody({ artifact }: { artifact: RenderArtifact }) {
  const { kind, content, title } = artifact
  switch (kind) {
    case 'html':
      return <iframe className="cdx-fileview__frame" sandbox="" srcDoc={content} title={title || 'HTML'} />
    case 'svg':
      return <iframe className="cdx-fileview__frame" sandbox="" srcDoc={svgDoc(content)} title={title || 'SVG'} />
    case 'mermaid':
      return <MermaidView code={content} done={artifact.done} />
    case 'code':
      return (
        <pre className="cdx-fileview__text">
          <code>{content}</code>
        </pre>
      )
    case 'markdown':
    default:
      return (
        // Through SafeMarkdown: an artifact is model-authored, so its links and
        // images need the same scheme allowlist as a chat reply. The bare
        // <ReactMarkdown> here had no link handling at all.
        <SafeMarkdown className="cdx-fileview__doc">{content}</SafeMarkdown>
      )
  }
}

/** Lazy-load mermaid once (heavy dep → its own code-split chunk) and init it in
 *  strict mode (sanitizes labels, no click handlers, no HTML labels). */
/** The slice of mermaid's API we use (structural, so no static import + no
 *  `import()` type annotation — the real dynamic import stays code-split). */
interface MermaidApi {
  initialize(cfg: Record<string, unknown>): void
  render(id: string, text: string): Promise<{ svg: string }>
}
let mermaidReady: Promise<MermaidApi> | null = null
function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidReady) {
    mermaidReady = import('mermaid')
      .then(({ default: mermaid }) => {
        // 'default' (dark-on-light) is legible on the pane's light diagram
        // surface; 'dark' produced light strokes that vanished on white.
        // htmlLabels: false keeps Mermaid labels inside pure SVG <text>
        // elements so <foreignObject> does not need to be allowlisted.
        mermaid.initialize({
          startOnLoad: false,
          theme: 'default',
          securityLevel: 'strict',
          flowchart: { htmlLabels: false }
        })
        return mermaid
      })
      .catch((err) => {
        mermaidReady = null
        throw err
      })
  }
  return mermaidReady
}

/**
 * Render a mermaid diagram live. While the source streams in it is syntactically
 * incomplete, so we DEBOUNCE (render shortly after the last delta, immediately
 * once `done`) and show the raw source until a valid diagram parses — then the
 * rendered SVG replaces it. The SVG is injected INLINE (mermaid strict-mode
 * output is sanitized — no scripts/handlers): inline always paints and inherits
 * the pane's sizing, unlike a sandboxed srcdoc iframe which came up blank under
 * the app CSP / washed out on a mismatched theme (the earlier blank-diagram bug).
 */
function MermaidView({ code, done }: { code: string; done: boolean }) {
  const [svg, setSvg] = useState('')
  const [failed, setFailed] = useState(false)
  const hostRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let cancelled = false
    const src = code.trim()
    if (!src) {
      setSvg('')
      setFailed(false)
      return
    }
    const timer = setTimeout(
      () => {
        void (async () => {
          try {
            const mermaid = await loadMermaid()
            const id = `mmd-${Math.random().toString(36).slice(2)}`
            const out = await mermaid.render(id, src)
            if (!cancelled) {
              setSvg(out.svg)
              setFailed(false)
            }
          } catch {
            if (!cancelled) {
              setSvg('')
              setFailed(true) // partial/invalid → keep showing the source
            }
          }
        })()
      },
      done ? 0 : 300
    )
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [code, done])

  // Inject the rendered SVG inline once ready, and always clear stale SVG DOM
  // nodes on unmount, empty input, or transition to error state.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    if (!failed && svg) {
      host.innerHTML = sanitizeSvg(svg)
    } else {
      host.innerHTML = ''
    }
    return () => {
      host.innerHTML = ''
    }
  }, [svg, failed])

  if (!svg || failed) {
    return (
      <pre className="cdx-fileview__text">
        <code>{code}</code>
      </pre>
    )
  }
  return <div ref={hostRef} className="cdx-artifact__mermaid" />
}

/**
 * Sanitize a mermaid-rendered SVG before it touches the DOM.
 * Strip script handlers, foreignObject HTML escapes, links, and embedded
 * active elements while keeping Mermaid's pure SVG paint profile.
 */
function sanitizeSvg(svg: string): string {
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'a', 'foreignObject'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'xlink:href', 'href']
  })
}

/** Center an SVG in a minimal white document for the sandboxed iframe. The
 *  iframe runs with `sandbox=""` (no scripts) AND the same sanitized SVG —
 *  defense in depth rather than trusting either layer alone. */
function svgDoc(svg: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;display:flex;align-items:center;justify-content:center;background:#fff;}
    svg{max-width:100%;max-height:100%;}
  </style></head><body>${sanitizeSvg(svg)}</body></html>`
}
