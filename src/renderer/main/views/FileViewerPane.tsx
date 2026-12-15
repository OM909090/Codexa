import { useEffect, useMemo, useRef, useState } from 'react'
import { Pencil, X, Copy, Check, Code2 } from 'lucide-react'
import { FileTypeIcon } from '../components/FileTypeIcon'
import type { OpenFile, WorkspaceId } from '@shared/types'
import { PaneClip } from '../components/PaneClip'
import { SafeMarkdown } from '../components/SafeMarkdown'
import { ImageMarkerModal } from '../components/ImageMarkerModal'
import { composerSeed } from '../lib/composerSeed'
import { pushToast } from '../components/Toast'
import './FileViewerPane.css'

/**
 * Right-docked viewer for a file the agent created/opened (surface:'files'),
 * mirroring AgentBrowserPane. Renders by kind:
 *   • pdf   → Chromium's built-in PDF viewer in a data: <iframe>
 *   • image → <img> (data:) — with the SAME annotator the composer uses, so
 *              an image opened here can be marked up too
 *   • html  → sandboxed data: <iframe>
 *   • docx  → sandboxed srcdoc <iframe> (mammoth-converted HTML, restyled)
 *   • markdown → react-markdown
 *   • text/other → <pre>
 * CSP allows frame-src data:/blob:; the html/docx iframes are `sandbox`ed so
 * no script in the content can run.
 */
export function FileViewerPane({
  file,
  onClose,
  workspace
}: {
  file: OpenFile
  onClose: () => void
  workspace: WorkspaceId
}) {
  const paneRef = useRef<HTMLDivElement>(null)
  // The annotated copy of the image (the viewer's own copy — the file on disk
  // is never modified).
  const [marked, setMarked] = useState<string | null>(null)
  const [marking, setMarking] = useState(false)
  useEffect(() => {
    setMarked(null)
    setMarking(false)
  }, [file.path, file.dataUrl])
  const imageUrl = marked ?? file.dataUrl

  return (
    <section className="cdx-fileview">
      <div className="cdx-fileview__banner">
        <FileTypeIcon name={file.name} size={13} />
        <span className="cdx-fileview__name" title={file.path}>{file.name}</span>
        <span className="cdx-fileview__kind">{file.kind}</span>
        <PaneClip targetRef={paneRef} workspace={workspace} contextLabel={`the file ${file.name}`} />
        <button className="cdx-fileview__close" onClick={onClose} aria-label="Close file" title="Close">
          <X size={13} />
        </button>
      </div>
      <div className="cdx-fileview__pane" ref={paneRef}>
        <FileBody file={file} imageUrl={imageUrl} onMarkUp={imageUrl ? () => setMarking(true) : undefined} />
      </div>
      {marking && imageUrl && (
        <ImageMarkerModal
          src={imageUrl}
          name={file.name}
          onClose={() => setMarking(false)}
          onSave={(dataUrl) => {
            setMarked(dataUrl)
            setMarking(false)
            // Also send the marked copy to this workspace's chat composer
            // (append — draft untouched), so marking in any viewer works the
            // same as marking a chat attachment. The file on disk is unchanged.
            composerSeed.emit({ workspace, text: '', images: [dataUrl], appendImages: true })
            pushToast('Marked image attached to the chat composer', 'success', 3000)
          }}
        />
      )}
    </section>
  )
}

function FileBody({
  file,
  imageUrl,
  onMarkUp
}: {
  file: OpenFile
  imageUrl?: string
  onMarkUp?: () => void
}) {
  switch (file.kind) {
    case 'pdf':
      return file.dataUrl ? <PdfFrame file={file} /> : <Fallback file={file} />
    case 'image':
      return imageUrl ? (
        <div className="cdx-fileview__imgwrap">
          <img className="cdx-fileview__img" src={imageUrl} alt={file.name} />
          {onMarkUp && (
            <button type="button" className="cdx-fileview__mark" onClick={onMarkUp} title="Mark up this image">
              <Pencil size={13} /> Mark up
            </button>
          )}
        </div>
      ) : (
        <Fallback file={file} />
      )
    case 'html':
      return file.dataUrl ? (
        <iframe className="cdx-fileview__frame" src={file.dataUrl} sandbox="" title={file.name} />
      ) : (
        <Fallback file={file} />
      )
    case 'audio':
      return file.dataUrl ? (
        <div className="cdx-fileview__media">
          <audio className="cdx-fileview__audio" src={file.dataUrl} controls />
        </div>
      ) : (
        <Fallback file={file} />
      )
    case 'video':
      return file.dataUrl ? (
        <div className="cdx-fileview__media">
          <video className="cdx-fileview__video" src={file.dataUrl} controls />
        </div>
      ) : (
        <Fallback file={file} />
      )
    case 'docx':
      return <iframe className="cdx-fileview__frame" sandbox="" srcDoc={wrapDocHtml(file.html ?? '')} title={file.name} />
    case 'code':
      return <CodeBody file={file} />
    case 'markdown':
      return (
        // Hardened renderer: this Markdown is FILE content — it can be a file the
        // agent just wrote from a web page, or one a contact sent. A bare
        // <ReactMarkdown> passed `javascript:` hrefs straight through into a page
        // that holds the IPC bridge.
        <SafeMarkdown className="cdx-fileview__doc">{file.text ?? ''}</SafeMarkdown>
      )
    default:
      return <pre className="cdx-fileview__text">{file.text ?? '(empty)'}</pre>
  }
}

/**
 * Chromium's built-in PDF viewer does NOT render a `data:application/pdf`
 * iframe (the PDFium plugin isn't invoked for data URIs), so a data-URL PDF
 * shows BLANK. Decode the base64 payload to a Blob + object URL, which the
 * viewer renders reliably. The object URL is revoked on unmount / file change.
 */
function PdfFrame({ file }: { file: OpenFile }) {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const du = file.dataUrl
    if (!du) {
      setUrl(null)
      setError(null)
      return
    }
    let cancelled = false
    let obj: string | null = null
    setError(null)

    const load = async (): Promise<void> => {
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(du)
      if (m) {
        const declaredMime = (m[1] ?? '').trim().toLowerCase()
        if (declaredMime !== 'application/pdf') {
          if (!cancelled) {
            setUrl(null)
            setError(`Blocked PDF preview with unexpected MIME type: ${declaredMime || 'unknown'}`)
          }
          return
        }
        // Decode asynchronously via fetch() on the data URL so multi-MB PDFs
        // don't block the UI thread with synchronous atob/Uint8Array loops.
        const resp = await fetch(du)
        const buf = await resp.arrayBuffer()
        if (cancelled) return
        obj = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }))
        setUrl(obj)
        return
      }
      if (/^blob:/i.test(du)) {
        const resp = await fetch(du)
        const rawBlob = await resp.blob()
        if (cancelled) return
        if (rawBlob.type && rawBlob.type.toLowerCase() !== 'application/pdf') {
          setUrl(null)
          setError(`Blocked PDF preview with unexpected MIME type: ${rawBlob.type}`)
          return
        }
        obj = URL.createObjectURL(new Blob([rawBlob], { type: 'application/pdf' }))
        setUrl(obj)
        return
      }
      if (!cancelled) {
        setUrl(null)
        setError('Unsupported PDF URL scheme.')
      }
    }

    void load().catch(() => {
      if (!cancelled) {
        setUrl(null)
        setError(`Failed to decode PDF preview for ${file.name}.`)
      }
    })

    return () => {
      cancelled = true
      if (obj) URL.revokeObjectURL(obj)
    }
  }, [file.dataUrl, file.name])

  if (error) return <pre className="cdx-fileview__text">{error}</pre>
  if (!url) return <pre className="cdx-fileview__text">Loading PDF…</pre>
  return <iframe className="cdx-fileview__frame" src={url} sandbox="" title={file.name} />
}

/** Shown when a payload couldn't be inlined (e.g. too large) — text or a note. */
function Fallback({ file }: { file: OpenFile }) {
  return <pre className="cdx-fileview__text">{file.text ?? `Cannot preview ${file.name}.`}</pre>
}

/** Wrap mammoth's docx HTML in a minimal, readable document for the iframe. */
function wrapDocHtml(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#1a1a1a;background:#fff;line-height:1.6;margin:32px;font-size:14px;}
    h1,h2,h3{line-height:1.25;} img{max-width:100%;} table{border-collapse:collapse;} td,th{border:1px solid #ddd;padding:6px 10px;}
  </style></head><body>${body}</body></html>`
}

/** Rich code viewer for source files with line numbers and copy affordance. */
function CodeBody({ file }: { file: OpenFile }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const code = file.text ?? ''
  const lines = useMemo(() => code.split('\n'), [code])
  const ext = file.name.includes('.') ? file.name.split('.').pop()?.toUpperCase() : 'CODE'

  const copyCode = () => {
    if (!navigator.clipboard?.writeText) {
      setCopyState('failed')
      setTimeout(() => setCopyState('idle'), 1800)
      return
    }
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        setCopyState('copied')
        setTimeout(() => setCopyState('idle'), 1800)
      })
      .catch(() => {
        setCopyState('failed')
        setTimeout(() => setCopyState('idle'), 1800)
      })
  }

  return (
    <div className="cdx-fileview__code-container">
      <div className="cdx-fileview__code-bar">
        <div className="cdx-fileview__code-meta">
          <Code2 size={13} className="cdx-fileview__code-icon" />
          <span className="cdx-fileview__code-ext">{ext}</span>
          <span className="cdx-fileview__code-lines">{lines.length} lines</span>
        </div>
        <button
          type="button"
          className="cdx-fileview__code-copy"
          onClick={copyCode}
          title="Copy full code"
        >
          {copyState === 'copied' ? <Check size={12} /> : <Copy size={12} />}
          <span>{copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy'}</span>
        </button>
      </div>
      <div className="cdx-fileview__code-scroll">
        <table className="cdx-fileview__code-table">
          <tbody>
            {lines.map((line, idx) => (
              <tr key={idx} className="cdx-fileview__code-row">
                <td className="cdx-fileview__line-num">{idx + 1}</td>
                <td className="cdx-fileview__code-content">{line || ' '}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

