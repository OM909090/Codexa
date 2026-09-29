import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { sanitizeHref, sanitizeImageSrc } from '@shared/href'
import './SafeMarkdown.css'

/**
 * The ONE Markdown renderer for model- and file-authored content.
 *
 * WHY IT EXISTS: five surfaces rendered untrusted Markdown with their own
 * ad-hoc configuration — `MessageList.Markdown`, `ArtifactPane`,
 * `AgentInspector` (twice), `FileViewerPane` and `WebSearchActivity`. Three of
 * them passed `href` straight into an `<a>`; two used a bare `<ReactMarkdown>`
 * with no link handling at all. In Electron, a renderer-side `javascript:` URL
 * executes with the page's privileges, and this page holds the `window.codexa`
 * IPC bridge — so one crafted link in a tool result, a retrieved web page, a
 * shared swarm document or a previewed file was a full bridge takeover.
 *
 * The backend already strips `javascript:` from STORED markdown (there is a
 * regression test pinning it), which is exactly why this was easy to miss: the
 * dangerous content is the kind that never goes through the store — streaming
 * deltas, tool-result panes, file previews, search hits.
 *
 * Two independent layers, because one of them will eventually be edited:
 *   1. `urlTransform` — react-markdown's own hook, applied to every URL in the
 *      document (links AND images) before any component sees it;
 *   2. the `a`/`img` components below, which re-check and degrade to inert text
 *      or a placeholder rather than rendering a dangerous node.
 *
 * Navigation itself is safe by construction at the main-process level:
 * `lockdown.ts` intercepts `will-navigate` for any non-app URL and hands it to
 * `shell.openExternal`, so an allowed `https:` link opens in the user's browser
 * and never replaces the app window. That interception does NOT happen for
 * `javascript:`, which is the whole reason the scheme filter has to live here.
 */

/** Applied to every URL in the document, before components render. */
function urlTransform(url: string, key: string): string {
  // `key` is the attribute name: 'href' for links, 'src' for images.
  const safe = key === 'src' ? sanitizeImageSrc(url) : sanitizeHref(url)
  // Returning '' makes react-markdown drop the attribute entirely.
  return safe ?? ''
}

const components: Components = {
  a: ({ href, children, ...rest }) => {
    const safe = sanitizeHref(href)
    if (!safe) {
      // Inert. The link TEXT is preserved so the user still sees what the model
      // wrote (and can judge it) — it just is not clickable.
      return (
        <span className="cdx-md__deadlink" title="Link removed: unsupported or unsafe URL scheme">
          {children}
        </span>
      )
    }
    return (
      // `target=_blank` + `noreferrer noopener` states the intent explicitly and
      // keeps the behaviour identical whether or not the main-process
      // `will-navigate` interception is in place.
      <a {...rest} href={safe} title={safe} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    )
  },
  img: ({ src, alt, ...rest }) => {
    const safe = sanitizeImageSrc(src)
    if (!safe) {
      return <span className="cdx-md__deadimg" title="Image removed: unsupported or unsafe source">{alt || '[image]'}</span>
    }
    return (
      // `loading=lazy` + `referrerPolicy=no-referrer`: a remote image in model
      // output is a tracking pixel that reports when the owner read the message
      // and from which page. Lazy loading also stops a long transcript from
      // firing hundreds of requests at once.
      <img
        {...rest}
        src={safe}
        alt={alt ?? ''}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        className="cdx-md__img"
      />
    )
  }
}

export interface SafeMarkdownProps {
  children: string
  /** Extra class on the wrapper so each surface keeps its own typography. */
  className?: string
}

/** Render untrusted Markdown with link + image hardening. */
export function SafeMarkdown({ children, className }: SafeMarkdownProps) {
  return (
    <div className={className}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={urlTransform} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  )
}
