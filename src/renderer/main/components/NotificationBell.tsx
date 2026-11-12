import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Bell, CheckCircle2, AlertTriangle, XCircle, Info, Trash2 } from 'lucide-react'
import { useNotificationHistory, type ToastType } from './Toast'
import { Tooltip } from './Tooltip'
import './NotificationBell.css'

const ICONS: Record<ToastType, typeof Info> = {
  success: CheckCircle2,
  error: XCircle,
  warning: AlertTriangle,
  info: Info
}

function timeAgo(ms: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (sec < 60) return `${sec}s ago`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  return `${hr}h ago`
}

export function NotificationBell() {
  const [open, setOpen] = useState(false)
  const { history, unreadCount, markAllRead, clearAll } = useNotificationHistory()
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuPos, setMenuPos] = useState<CSSProperties | undefined>(undefined)

  const calcPos = useCallback((): CSSProperties | undefined => {
    if (!btnRef.current) return undefined
    const r = btnRef.current.getBoundingClientRect()
    return {
      top: Math.max(8, r.bottom + 6),
      right: Math.max(8, window.innerWidth - r.right)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setMenuPos(calcPos())
    const onDown = (e: MouseEvent) => {
      if (
        btnRef.current && !btnRef.current.contains(e.target as Node) &&
        menuRef.current && !menuRef.current.contains(e.target as Node)
      ) {
        setOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    const onResize = () => setMenuPos(calcPos())
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
    }
  }, [open, calcPos])

  const toggle = () => {
    setOpen((v) => {
      const next = !v
      if (next) markAllRead()
      return next
    })
  }

  return (
    <div className="cdx-notif">
      <Tooltip label={unreadCount > 0 ? `${unreadCount} unread notification${unreadCount === 1 ? '' : 's'}` : 'Notifications'}>
        <button
          ref={btnRef}
          type="button"
          className={`cdx-titlebar__btn cdx-notif__btn${open ? ' active' : ''}`}
          onClick={toggle}
          aria-label="Notifications"
          aria-expanded={open}
        >
          <Bell size={14} />
          {unreadCount > 0 && (
            <span className="cdx-notif__badge" aria-label={`${unreadCount} unread`}>
              {unreadCount > 9 ? '9+' : unreadCount}
            </span>
          )}
        </button>
      </Tooltip>

      {open && createPortal(
        <div className="cdx-notif__menu" role="dialog" aria-label="Notifications" style={menuPos} ref={menuRef}>
          <div className="cdx-notif__head">
            <span className="cdx-notif__title">Notifications</span>
            {history.length > 0 && (
              <button
                type="button"
                className="cdx-notif__clear-btn"
                onClick={clearAll}
                title="Clear all notifications"
              >
                <Trash2 size={11} /> Clear all
              </button>
            )}
          </div>
          <div className="cdx-notif__list">
            {history.length === 0 ? (
              <div className="cdx-notif__empty">No notifications yet</div>
            ) : (
              history.map((item) => {
                const Icon = ICONS[item.type]
                return (
                  <div key={item.id} className={`cdx-notif__item cdx-notif__item--${item.type}`}>
                    <span className="cdx-notif__item-icon">
                      <Icon size={14} />
                    </span>
                    <div className="cdx-notif__item-body">
                      <p className="cdx-notif__item-msg">{item.message}</p>
                      <span className="cdx-notif__item-time">{timeAgo(item.timestamp)}</span>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}
