import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { CheckCircle2, AlertTriangle, XCircle, Info, X } from 'lucide-react'
import { SPRING_SNAPPY, TRANSITION_FAST } from '../lib/motion'
import './Toast.css'

export type ToastType = 'success' | 'error' | 'warning' | 'info'

export interface ToastItem {
  id: number
  type: ToastType
  message: string
  duration: number
}

export interface NotificationHistoryItem {
  id: number
  type: ToastType
  message: string
  timestamp: number
  read: boolean
}

type Listener = (toasts: ToastItem[]) => void

let toasts: ToastItem[] = []
let history: NotificationHistoryItem[] = []
let nextId = 1
const listeners = new Set<Listener>()
const historyListeners = new Set<() => void>()
/** Pending auto-dismiss timers, keyed by toast id, so a manual dismiss can
 *  cancel the scheduled one instead of leaving it to fire (and re-emit) later. */
const timers = new Map<number, number>()

function emit() {
  for (const l of listeners) l([...toasts])
}

function emitHistory() {
  for (const l of historyListeners) l()
}

/** Push a toast from anywhere in the renderer. When `silent` is true, it only records into the Notification Center without popping up on screen. */
export function pushToast(message: string, type: ToastType = 'info', duration = 4000, silent = false) {
  const item: ToastItem = { id: nextId++, type, message, duration }

  const histItem: NotificationHistoryItem = {
    id: item.id,
    type,
    message,
    timestamp: Date.now(),
    read: false
  }
  history = [histItem, ...history].slice(0, 50)
  emitHistory()

  if (!silent) {
    toasts = [...toasts, item]
    emit()

    if (duration > 0) {
      const timer = window.setTimeout(() => dismissToast(item.id), duration)
      timers.set(item.id, timer)
    }
  }

  return item.id
}

/** Record a notification in the Notification Center history only (no screen popup). */
export function pushNotification(message: string, type: ToastType = 'info'): number {
  return pushToast(message, type, 0, true)
}

export function dismissToast(id: number) {
  const timer = timers.get(id)
  if (timer !== undefined) {
    window.clearTimeout(timer)
    timers.delete(id)
  }
  toasts = toasts.filter((t) => t.id !== id)
  emit()
}

export function useNotificationHistory() {
  const [items, setItems] = useState<NotificationHistoryItem[]>([...history])

  useEffect(() => {
    const l = () => setItems([...history])
    historyListeners.add(l)
    return () => {
      historyListeners.delete(l)
    }
  }, [])

  const unreadCount = items.filter((i) => !i.read).length
  const markAllRead = () => {
    history = history.map((i) => ({ ...i, read: true }))
    emitHistory()
  }
  const clearAll = () => {
    history = []
    emitHistory()
  }

  return { history: items, unreadCount, markAllRead, clearAll }
}

const ICONS = {
  success: CheckCircle2,
  error: XCircle,
  warning: AlertTriangle,
  info: Info
} as const

/** Max toasts shown at once — kept small so a burst never covers the UI. */
const MAX_VISIBLE_TOASTS = 2

export function ToastContainer() {
  const [items, setItems] = useState<ToastItem[]>([])

  useEffect(() => {
    const l: Listener = setItems
    listeners.add(l)
    setItems([...toasts])
    return () => {
      listeners.delete(l)
    }
  }, [])

  // Show only the most recent N (newest at the bottom, nearest the corner).
  const visible = items.slice(-MAX_VISIBLE_TOASTS)

  return (
    <div className="cdx-toasts" role="region" aria-label="Notifications" aria-live="polite">
      <AnimatePresence>
        {visible.map((t) => {
          const Icon = ICONS[t.type]
          return (
            <motion.div
              key={t.id}
              className={`cdx-toast cdx-toast--${t.type}`}
              initial={{ opacity: 0, x: 24, scale: 0.96 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={{ opacity: 0, x: 24, scale: 0.96, transition: TRANSITION_FAST }}
              transition={SPRING_SNAPPY}
              layout
            >
              <span className="cdx-toast__icon">
                <Icon size={16} />
              </span>
              <span className="cdx-toast__msg">{t.message}</span>
              <button className="cdx-toast__close" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
                <X size={13} />
              </button>
              {t.duration > 0 && (
                <motion.div
                  className="cdx-toast__progress"
                  initial={{ scaleX: 1 }}
                  animate={{ scaleX: 0 }}
                  transition={{ duration: t.duration / 1000, ease: 'linear' }}
                />
              )}
            </motion.div>
          )
        })}
      </AnimatePresence>
    </div>
  )
}
