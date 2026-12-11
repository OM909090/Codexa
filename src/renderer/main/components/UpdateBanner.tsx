import { useEffect, useState, type ReactElement } from 'react'
import { codexa, hasBridge } from '../lib/api'
import type { UpdateInfo } from '@shared/ipc'
import { sanitizeHref } from '@shared/href'
import './UpdateBanner.css'

/**
 * A slim, dismissible "update available" bar. It subscribes to the main-process
 * update-detection signal (`onUpdateAvailable`, emitted after each launch check
 * against the configured web feed) and shows the new version + a Download action
 * that opens the hosted build in the system browser. Fixed-position overlay so it
 * never disturbs the app layout; renders nothing until an update is detected, and
 * stays hidden once dismissed for that version.
 */
export function UpdateBanner(): ReactElement | null {
  const [info, setInfo] = useState<UpdateInfo | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(null)

  useEffect(() => {
    if (!hasBridge) return
    return codexa.onUpdateAvailable((i) => setInfo(i.available ? i : null))
  }, [])

  if (!info || !info.available) return null
  const dismissKey = info.latestVersion || info.downloadUrl || info.url || 'dismissed'
  if (dismissed && dismissed === dismissKey) return null

  // The update feed is REMOTE and operator-controlled, so the URL it hands us
  // is untrusted input. Gate it with the scheme allowlist (`@shared/href`) and
  // render a safe anchor (`rel="noreferrer noopener"`) instead of `window.open`
  // so Electron's external-URL handler intercepts it cleanly and iframes aren't
  // blocked.
  const link = sanitizeHref(info.downloadUrl || info.url)

  return (
    <div className="cdx-update-banner" role="status" aria-live="polite">
      <span className="cdx-update-banner__dot" aria-hidden="true" />
      <span className="cdx-update-banner__text">
        Update available — <strong>v{info.latestVersion || 'new'}</strong>
        <span className="cdx-update-banner__cur"> (you have v{info.currentVersion})</span>
        {info.notes ? <span className="cdx-update-banner__notes"> · {info.notes}</span> : null}
      </span>
      {link ? (
        <a
          href={link}
          target="_blank"
          rel="noreferrer noopener"
          className="cdx-update-banner__cta"
        >
          Download
        </a>
      ) : null}
      <button
        type="button"
        className="cdx-update-banner__close"
        aria-label="Dismiss update notice"
        onClick={() => setDismissed(dismissKey)}
      >
        ×
      </button>
    </div>
  )
}
