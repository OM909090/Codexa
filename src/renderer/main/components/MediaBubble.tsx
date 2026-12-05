import { useEffect, useState } from 'react'
import { AlertTriangle, Download, ExternalLink, Eye, FolderOpen, Loader2, Music } from 'lucide-react'
import { FileTypeIcon } from './FileTypeIcon'
import type { ChatMediaItem, WorkspaceId } from '@shared/types'
import { sanitizeHref } from '@shared/href'
import { codexa, hasBridge } from '../lib/api'
import { openImage } from '../lib/imageViewer'
import { formatBytes } from '../lib/format'
import { SafeMarkdown } from './SafeMarkdown'
import './MediaBubble.css'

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

  const openInRightViewer = (): void => {
    if (!hasBridge) return
    const target = media.path || media.relPath || media.name
    if (!target) return
    void codexa
      .openWorkspaceFile(workspace ?? 'assistant', target)
      .then((opened: unknown) => {
        if (opened === false && media.relPath && media.relPath !== target) {
          return codexa.openWorkspaceFile(workspace ?? 'assistant', media.relPath)
        }
        return opened
      })
      .catch(() => {
        if (media.path) void codexa.revealInFolder(media.path).catch(() => undefined)
      })
  }

  const open = (): void => {
    if (url) openImage(url)
  }

  const source = sanitizeHref(media.url)
  let sourceHost = source
  if (source) {
    try {
      sourceHost = new URL(source).hostname.replace(/^www\./, '')
    } catch {
      sourceHost = source
    }
  }

  if (media.kind === 'file') {
    return (
      <figure className="cdx-mediabubble cdx-mediabubble--file">
        <div
          className="cdx-mediabubble__frow"
          role="button"
          tabIndex={0}
          onClick={openInRightViewer}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              openInRightViewer()
            }
          }}
          title={`Click to preview ${media.name} in right-side viewer`}
        >
          <span className="cdx-mediabubble__ficon" aria-hidden>
            <FileTypeIcon name={media.name} size={17} />
          </span>
          <span className="cdx-mediabubble__meta">
            <span className="cdx-mediabubble__name" title={media.path}>
              {media.name}
            </span>
            <span className="cdx-mediabubble__sub">
              {formatBytes(media.size)} · Click to preview
            </span>
          </span>
          <span className="cdx-mediabubble__actions">
            <button
              type="button"
              className="cdx-mediabubble__act cdx-mediabubble__act--primary"
              onClick={(e) => {
                e.stopPropagation()
                openInRightViewer()
              }}
              aria-label={`Preview ${media.name} in right-side viewer`}
              title="Open in right-side viewer"
            >
              <Eye size={13} />
              <span>Preview</span>
            </button>
            {media.path ? (
              <button
                type="button"
                className="cdx-mediabubble__act"
                onClick={(e) => {
                  e.stopPropagation()
                  if (hasBridge) void codexa.revealInFolder(media.path).catch(() => undefined)
                }}
                aria-label={`Reveal ${media.name} in file manager`}
                title="Reveal in folder"
              >
                <FolderOpen size={13} />
              </button>
            ) : null}
          </span>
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
      {(media.size > 0 || url) && (
        <div className="cdx-mediabubble__meta-row">
          {media.size > 0 && <span className="cdx-mediabubble__size">{formatBytes(media.size)}</span>}
          {url && (
            <a
              className="cdx-mediabubble__download"
              href={url}
              download={media.name || 'media'}
              aria-label={`Download ${media.name}`}
              title="Download a copy"
            >
              <Download size={12} />
              <span>Download</span>
            </a>
          )}
        </div>
      )}
      {(media.caption || source) && (
        <figcaption className="cdx-mediabubble__caption">
          {media.caption ? (
            <div className="cdx-mediabubble__captext">
              <SafeMarkdown className="cdx-mediabubble__captext">{media.caption}</SafeMarkdown>
            </div>
          ) : null}
          {source ? (
            <a className="cdx-mediabubble__source" href={source} target="_blank" rel="noreferrer noopener" title={source}>
              <ExternalLink size={11} aria-hidden />
              <span className="cdx-mediabubble__source-host">{sourceHost}</span>
              <span className="cdx-mediabubble__source-label">source</span>
            </a>
          ) : null}
        </figcaption>
      )}
    </figure>
  )
}
