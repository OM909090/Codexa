import { useEffect, useState } from 'react'
import { AlertTriangle, Download, ExternalLink, FileText, Loader2, Music, Video } from 'lucide-react'
import type { ChatMediaItem, WorkspaceId } from '@shared/types'
import { sanitizeHref } from '@shared/href'
import { codexa, hasBridge } from '../lib/api'
import { openImage } from '../lib/imageViewer'
import { formatBytes } from '../lib/format'
import { SafeMarkdown } from './SafeMarkdown'
import './MediaBubble.css'

/**
 * A MEDIA DECK — the images, videos, clips and files the agent POSTED into the
 * conversation.
 *
 * WHY A DECK AND NOT A COLUMN: one media bubble per tool call would stack six
 * full-width pictures down the transcript, each one huge, with the description
 * squeezed underneath. The media of one turn is therefore collected into ONE
 * deck: a responsive grid of tiles, each with its own caption and a link to
 * the source it came from. That is the shape a modern answer uses — the picture
 * and what it IS, side by side.
 *
 * WHY THE BYTES COME OVER IPC: the page may not load a third-party host (its
 * CSP allows only `data:`/`blob:`), and the renderer must not touch the disk.
 * So the bytes are read with the existing `file:read-media` IPC and drawn from
 * a Blob URL — which also means the app fetched and validated the media
 * (SSRF firewall, size cap, MIME sniffing) before it ever reached the chat.
 */
export function MediaDeck({ media, workspace }: { media: ChatMediaItem[]; workspace?: WorkspaceId }) {
  if (media.length === 0) return null
  return (
    <div className={`cdx-mediadeck cdx-mediadeck--${media.length > 1 ? 'grid' : 'single'}`}>
      {media.map((m) => (
        <MediaBubble key={m.id} media={m} workspace={workspace} />
      ))}
    </div>
  )
}

function MediaBubble({ media, workspace }: { media: ChatMediaItem; workspace?: WorkspaceId }) {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let objectUrl: string | null = null
    let alive = true
    setUrl(null)
    setError(null)
    if (!hasBridge || typeof codexa.readMediaFile !== 'function') {
      setError('media preview is not available')
      return
    }
    // `readMediaFile` takes the workspace's MEDIA kind; a plain file card is
    // drawn from its own metadata and never needs the bytes.
    if (media.kind === 'file') return
    void codexa
      .readMediaFile(media.path, media.kind)
      .then((res) => {
        if (!alive) return
        const bytes = new Uint8Array(res.bytes)
        const blob = new Blob([bytes.buffer], { type: res.mime || media.mime })
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(err instanceof Error ? err.message : 'could not read this media')
      })
    return () => {
      alive = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [media.path, media.kind, media.mime])

  const open = (): void => {
    if (url) openImage(url)
  }

  // The SOURCE link — where the picture came from. It is what turns a gallery
  // of images into references the owner can actually follow.
  //
  // It is MODEL-SUPPLIED text, so it goes through the same scheme gate as every
  // other link in the app (`@shared/href`). Without it, a `post_media` card
  // carrying `url: "javascript:…"` would execute in the privileged renderer —
  // which holds the `window.codexa` bridge — the moment the owner clicked
  // "source". An unsafe scheme renders as inert text instead of a link.
  const source = sanitizeHref(media.url)

  if (media.kind === 'file') {
    return (
      <figure className="cdx-mediabubble cdx-mediabubble--file">
        <div className="cdx-mediabubble__frow">
          <span className="cdx-mediabubble__ficon" aria-hidden>
            <FileText size={16} />
          </span>
          <span className="cdx-mediabubble__meta">
            <span className="cdx-mediabubble__name" title={media.path}>
              {media.name}
            </span>
            <span className="cdx-mediabubble__sub">
              {formatBytes(media.size)} · {media.source === 'remote' ? 'from the web' : 'from your files'}
            </span>
          </span>
          <button
            type="button"
            className="cdx-mediabubble__act"
            onClick={() => {
              if (!hasBridge) return
              // A file the agent POSTED lives in the workspace's own folder, so
              // the viewer can open it by its relative path. A file it merely
              // POINTED AT lives elsewhere — the file manager is the honest
              // action for that one.
              if (media.relPath) {
                void codexa
                  .openWorkspaceFile(workspace ?? 'assistant', media.relPath)
                  .catch(() => codexa.revealInFolder(media.path).catch(() => undefined))
                return
              }
              void codexa.revealInFolder(media.path).catch(() => undefined)
            }}
            aria-label={`Open ${media.name}`}
            title={media.relPath ? 'Open in the file viewer' : 'Reveal in File Manager'}
          >
            <Download size={13} />
          </button>
        </div>
        {media.caption ? <figcaption className="cdx-mediabubble__caption">{media.caption}</figcaption> : null}
      </figure>
    )
  }

  return (
    <figure className={`cdx-mediabubble cdx-mediabubble--${media.kind}`}>
      <div className="cdx-mediabubble__frame">
        {error ? (
          <div className="cdx-mediabubble__err">
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        ) : !url ? (
          <div className="cdx-mediabubble__loading">
            <Loader2 size={16} className="cdx-spin" />
          </div>
        ) : media.kind === 'image' ? (
          <button type="button" className="cdx-mediabubble__imgbtn" onClick={open} aria-label={`Open ${media.name} full screen`}>
            <img className="cdx-mediabubble__img" src={url} alt={media.caption ?? media.name} loading="lazy" />
          </button>
        ) : media.kind === 'video' ? (
          <video className="cdx-mediabubble__video" src={url} controls preload="metadata" playsInline />
        ) : (
          <div className="cdx-mediabubble__audio">
            <Music size={20} />
            <audio className="cdx-mediabubble__player" src={url} controls preload="metadata" />
          </div>
        )}
      </div>
      {(media.caption || source) && (
        <figcaption className="cdx-mediabubble__caption">
          {media.caption ? (
            // The caption is the agent's own description — rendered as Markdown
            // so it can carry a LINK to the page the picture came from.
            <SafeMarkdown className="cdx-mediabubble__captext">{media.caption}</SafeMarkdown>
          ) : null}
          {source ? (
            <a className="cdx-mediabubble__source" href={source} target="_blank" rel="noreferrer noopener" title={source}>
              source <ExternalLink size={10} aria-hidden />
            </a>
          ) : null}
          {media.kind === 'video' ? <Video size={11} aria-hidden /> : null}
          {media.kind === 'audio' ? <Music size={11} aria-hidden /> : null}
        </figcaption>
      )}
    </figure>
  )
}
