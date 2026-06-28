import { useState, useEffect, useRef, useCallback } from 'react'
import { useLiveTasks } from '../../../useLiveTasks'
import { Sparkle, Eye, Close, Copy } from '../../../icons'

/**
 * Element Picker + Inspector Panel. When the user clicks "Pick on page",
 * they enter pick mode and can hover/click any element in the embedded
 * preview. The picked element's tag/classes/source-file-guess is shown
 * here, and a "Let AI fix this" text input pipes the description into the
 * agent with the selector + URL context attached.
 */

interface PickedElement {
  url: string
  selector: string
  tag: string
  classes: string
  text: string
  source?: string | null
  computed?: { [k: string]: string }
}

export function InspectorPanel() {
  const [pickMode, setPickMode] = useState(false)
  const [picked, setPicked] = useState<PickedElement | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string>('about:blank')
  const [draft, setDraft] = useState('')
  const { send } = useLiveTasks('code')
  const iframeRef = useRef<HTMLIFrameElement>(null)

  // Toggle pick mode: inject a small script into the iframe that highlights
  // the hovered element and reports back on click. (Real implementation also
  // talks to the BrowserTools playwright instance; this is the visual surface.)
  useEffect(() => {
    if (!pickMode || !iframeRef.current) return
    const iframe = iframeRef.current
    const onLoad = () => {
      try {
        const doc = iframe.contentDocument
        if (!doc) return
        let lastOverlay: HTMLDivElement | null = null
        const onMove = (e: MouseEvent) => {
          const target = e.target as HTMLElement
          if (!target || target === doc.body || target === doc.documentElement) return
          const r = target.getBoundingClientRect()
          if (lastOverlay) lastOverlay.remove()
          const ov = doc.createElement('div')
          ov.style.position = 'fixed'
          ov.style.left = r.left + 'px'
          ov.style.top = r.top + 'px'
          ov.style.width = r.width + 'px'
          ov.style.height = r.height + 'px'
          ov.style.background = 'rgba(95, 191, 199, 0.12)'
          ov.style.outline = '2px solid #5fbfc7'
          ov.style.pointerEvents = 'none'
          ov.style.zIndex = '2147483647'
          ov.style.borderRadius = '2px'
          doc.body.appendChild(ov)
          lastOverlay = ov
        }
        const buildSelector = (el: Element): string => {
          if (el.id) return `#${el.id}`
          const parts: string[] = []
          let n: Element | null = el
          for (let i = 0; i < 4 && n && n !== doc.body; i++) {
            let part = n.tagName.toLowerCase()
            if (n.className && typeof n.className === 'string') {
              part += '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.')
            }
            parts.unshift(part)
            n = n.parentElement
          }
          return parts.join(' > ')
        }
        const onClick = (e: MouseEvent) => {
          e.preventDefault()
          e.stopPropagation()
          const target = e.target as HTMLElement
          if (!target || target === doc.body) return
          const cs = doc.defaultView?.getComputedStyle(target) ?? null
          const computed: { [k: string]: string } = {}
          if (cs) {
            for (const k of ['color', 'backgroundColor', 'fontSize', 'padding', 'borderRadius', 'display']) {
              computed[k] = cs.getPropertyValue(k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()))
            }
          }
          setPicked({
            url: iframe.src || previewUrl,
            selector: buildSelector(target),
            tag: target.tagName.toLowerCase(),
            classes: typeof target.className === 'string' ? target.className.trim() : '',
            text: (target.textContent ?? '').trim().slice(0, 240),
            source: target.getAttribute('data-codexa-source'),
            computed
          })
          setPickMode(false)
          if (lastOverlay) { lastOverlay.remove(); lastOverlay = null }
          doc.removeEventListener('mousemove', onMove, true)
          doc.removeEventListener('click', onClick, true)
        }
        doc.addEventListener('mousemove', onMove, true)
        doc.addEventListener('click', onClick, true)
      } catch { /* cross-origin — can't pick */ }
    }
    iframe.addEventListener('load', onLoad)
    return () => iframe.removeEventListener('load', onLoad)
  }, [pickMode, previewUrl])

  const submit = useCallback(() => {
    if (!picked || !draft.trim()) return
    const intent = `On ${picked.url}, fix the <${picked.tag}> element at "${picked.selector}"` +
      (picked.text ? ` (text: "${picked.text.slice(0, 80)}")` : '') +
      `: ${draft.trim()}\n\n` +
      `If data-codexa-source is present (${picked.source ?? 'not set'}), edit that source file ` +
      `with apply_patch/edit_file. Otherwise search the project for the matching selector and edit it.`
    send(intent)
    setDraft('')
  }, [picked, draft, send])

  return (
    <div className="inspector-panel">
      <div className="inspector-toolbar">
        <label htmlFor="inspector-url" className="sr-only">Preview URL</label>
        <input
          id="inspector-url"
          className="inspector-url"
          value={previewUrl}
          onChange={(e) => setPreviewUrl(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') setPreviewUrl(previewUrl) }}
          placeholder="http://localhost:3000"
          spellCheck={false}
        />
        <button
          className={`inspector-pick ${pickMode ? 'active' : ''}`}
          onClick={() => setPickMode((v) => !v)}
          title="Click to pick an element on the page"
          aria-pressed={pickMode}
          aria-label={pickMode ? 'Picking element...' : 'Pick element'}
        >
          <Eye width={13} height={13} /> {pickMode ? 'Picking…' : 'Pick element'}
        </button>
      </div>

      <div className="inspector-preview">
        <iframe
          ref={iframeRef}
          src={previewUrl}
          sandbox="allow-scripts allow-same-origin allow-forms"
          title="preview"
        />
        {pickMode && <div className="inspector-pick-overlay">Click any element to inspect</div>}
      </div>

      {picked && (
        <div className="inspector-detail">
          <div className="inspector-detail-head">
            <code className="inspector-tag">&lt;{picked.tag}&gt;</code>
            {picked.classes && <span className="inspector-classes">.{picked.classes.split(/\s+/).slice(0, 3).join('.')}</span>}
            <button className="inspector-close" onClick={() => setPicked(null)} title="Clear">
              <Close width={12} height={12} />
            </button>
          </div>
          <div className="inspector-detail-meta">
            <div>
              <span className="lbl">selector:</span>
              <code>{picked.selector}</code>
              <button className="cp" onClick={() => navigator.clipboard.writeText(picked.selector)}>
                <Copy width={10} height={10} />
              </button>
            </div>
            {picked.source && (
              <div>
                <span className="lbl">source:</span>
                <code>{picked.source}</code>
              </div>
            )}
            {picked.text && (
              <div>
                <span className="lbl">text:</span>
                <span>{JSON.stringify(picked.text)}</span>
              </div>
            )}
            {picked.computed && Object.keys(picked.computed).length > 0 && (
              <div className="inspector-computed">
                {Object.entries(picked.computed).map(([k, v]) => (
                  <span key={k} className="cmp">
                    <span className="cmp-k">{k}</span>
                    <span className="cmp-v">{v}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="inspector-ai">
            <textarea
              className="inspector-draft"
              placeholder="Let AI fix this — e.g. 'make this button bigger and orange, add hover state'"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={2}
            />
            <button className="inspector-send" onClick={submit} disabled={!draft.trim() || !picked}>
              <Sparkle width={13} height={13} /> Fix it
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
