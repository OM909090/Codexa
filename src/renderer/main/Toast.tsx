import { useState, useEffect, useCallback, useRef } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Info, CheckCircle2, AlertTriangle, XCircle, X } from 'lucide-react'

export type ToastType = 'info' | 'success' | 'warning' | 'error'

export interface Toast {
  id: string
  type: ToastType
  message: string
  duration?: number
  action?: {
    label: string
    onClick: () => void
  }
}

interface ToastState {
  toasts: Toast[]
  add: (toast: Omit<Toast, 'id'>) => void
  remove: (id: string) => void
  pause: (id: string) => void
  resume: (id: string) => void
}

const listeners: Array<(toast: Omit<Toast, 'id'>) => void> = []
export function pushToast(toast: Omit<Toast, 'id'>) {
  listeners.forEach((l) => l(toast))
}

const MAX_TOASTS = 5

export function useToasts(): ToastState {
  const [toasts, setToasts] = useState<Toast[]>([])
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const paused = useRef<Set<string>>(new Set())

  const remove = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
    const t = timers.current.get(id)
    if (t) { clearTimeout(t); timers.current.delete(id) }
    paused.current.delete(id)
  }, [])

  const pause = useCallback((id: string) => {
    paused.current.add(id)
    const t = timers.current.get(id)
    if (t) { clearTimeout(t); timers.current.delete(id) }
  }, [])

  const resume = useCallback((id: string) => {
    if (!paused.current.has(id)) return
    paused.current.delete(id)
    setToasts((prev) => {
      const toast = prev.find((t) => t.id === id)
      if (!toast) return prev
      const dur = toast.duration ?? (toast.type === 'error' ? 6000 : 3500)
      timers.current.set(id, setTimeout(() => remove(id), dur))
      return prev
    })
  }, [remove])

  const add = useCallback((toast: Omit<Toast, 'id'>) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    setToasts((prev) => {
      const next = [...prev, { ...toast, id }]
      return next.length > MAX_TOASTS ? next.slice(-MAX_TOASTS) : next
    })
    const dur = toast.duration ?? (toast.type === 'error' ? 6000 : 3500)
    timers.current.set(id, setTimeout(() => remove(id), dur))
  }, [remove])

  useEffect(() => {
    listeners.push(add)
    return () => {
      const idx = listeners.indexOf(add)
      if (idx >= 0) listeners.splice(idx, 1)
    }
  }, [add])

  return { toasts, add, remove, pause, resume }
}

const TYPE_ICONS: Record<ToastType, typeof Info> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: XCircle,
}

interface ToastContainerProps {
  toasts: Toast[]
  onRemove: (id: string) => void
  onPause?: (id: string) => void
  onResume?: (id: string) => void
}

export function ToastContainer({ toasts, onRemove, onPause, onResume }: ToastContainerProps) {
  if (toasts.length === 0) return null
  return (
    <div className="t-container" aria-live="polite" aria-atomic="false">
      <AnimatePresence mode="popLayout">
        {toasts.map((t) => {
          const Icon = TYPE_ICONS[t.type]
          const dur = t.duration ?? (t.type === 'error' ? 6000 : 3500)
          return (
            <motion.div
              key={t.id}
              className={`t-toast t-toast-${t.type}`}
              role={t.type === 'error' || t.type === 'warning' ? 'alert' : 'status'}
              initial={{ opacity: 0, x: 24, scale: 0.96 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={{ opacity: 0, x: 24, scale: 0.96 }}
              transition={{ type: 'spring', stiffness: 300, damping: 28 }}
              layout
              onMouseEnter={() => onPause?.(t.id)}
              onMouseLeave={() => onResume?.(t.id)}
            >
              <span className={`t-icon t-icon-${t.type}`}>
                <Icon width={14} height={14} />
              </span>
              <span className="t-msg">{t.message}</span>
              {t.action && (
                <button className="t-action" onClick={t.action.onClick}>
                  {t.action.label}
                </button>
              )}
              <button className="t-close" onClick={() => onRemove(t.id)} aria-label="Dismiss">
                <X width={14} height={14} />
              </button>
              <div className="t-progress">
                <div
                  className="t-progress-bar"
                  style={{ '--t-duration': `${dur}ms` } as React.CSSProperties}
                />
              </div>
            </motion.div>
          )
        })}
      </AnimatePresence>
    </div>
  )
}
