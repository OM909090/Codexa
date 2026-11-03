import { useEffect, useState } from 'react'
import { AlertTriangle, ExternalLink, Image as ImageIcon, Loader2, Music, Video } from 'lucide-react'
import { mimeForPath, type MediaKind } from '@shared/fileKind'
import { codexa, hasBridge } from '../lib/api'
import { basename, errorText, formatBytes } from '../lib/format'
import { Button } from './Button'
import './MediaPreview.css'

/**
 * PREVIEW for a media file (image / video / audio).
 *
 * Opening one of these in the text editor showed raw bytes: a PNG came up as
 * mojibake, an MP4 as a wall of nulls, and a large file could hang the
 * editor. The bytes are fetched over IPC instead and rendered from a Blob
 * URL — the renderer cannot touch the disk itself, and a `file://` URL would
 * break the app's origin policy under the dev server.
 *
 * The Blob URL is revoked when the file changes or the preview unmounts, so a
 * long session does not accumulate the whole project's media in memory.
 */
export function MediaPreview({
  path,
  kind,
  onReveal
}: {
  path: string
  kind: MediaKind
  onReveal?: (path: string) => void
}) {
  const [url, setUrl] = useState<string | null>(null)
  const [size, setSize] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let objectUrl: string | null = null
    let alive = true
    setUrl(null)
    setSize(null)
    setError(null)
    if (!hasBridge || typeof codexa.readMediaFile !== 'function') {
      setError('media preview is not available')
      return
    }
    void codexa
      .readMediaFile(path, kind)
      .then((res) => {
        if (!alive) return
        // Copy into a fresh buffer: the IPC payload is a view over a
        // transferable buffer, and Blob needs a plain ArrayBuffer.
        const bytes = new Uint8Array(res.bytes)
        const blob = new Blob([bytes.buffer], { type: res.mime || mimeForPath(path, kind) })
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
        setSize(res.size)
      })
      .catch((err) => {
        if (!alive) return
        setError(errorText(err, 'could not read this file'))
      })
    return () => {
      alive = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [path, kind])

  const Icon = kind === 'image' ? ImageIcon : kind === 'video' ? Video : Music

  if (error) {
    return (
      <div className="cdx-media cdx-media--error">
        <AlertTriangle size={26} />
        <p className="cdx-media__title">{basename(path)}</p>
        <p className="cdx-media__note">{error}</p>
        {onReveal && (
          <Button size="sm" variant="outline" leading={<ExternalLink size={13} />} onClick={() => onReveal(path)}>
            Reveal in File Manager
          </Button>
        )}
      </div>
    )
  }

  if (!url) {
    return (
      <div className="cdx-media cdx-media--loading">
        <Loader2 size={22} className="cdx-spin" />
        <p className="cdx-media__note">Loading {basename(path)}…</p>
      </div>
    )
  }

  return (
    <div className={`cdx-media cdx-media--${kind}`}>
      <div className="cdx-media__bar">
        <Icon size={13} />
        <span className="cdx-media__name" title={path}>
          {basename(path)}
        </span>
        {size !== null && <span className="cdx-media__size">{formatBytes(size)}</span>}
        {onReveal && (
          <Button size="xs" variant="ghost" iconOnly onClick={() => onReveal(path)} aria-label="Reveal in File Manager" title="Reveal in File Manager">
            <ExternalLink size={13} />
          </Button>
        )}
      </div>
      <div className="cdx-media__stage">
        {kind === 'image' && <img className="cdx-media__img" src={url} alt={basename(path)} />}
        {kind === 'video' && <video className="cdx-media__video" src={url} controls />}
        {kind === 'audio' && (
          <div className="cdx-media__audio">
            <Music size={28} />
            <audio className="cdx-media__player" src={url} controls />
          </div>
        )}
      </div>
    </div>
  )
}
