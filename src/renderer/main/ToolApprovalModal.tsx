import { useEffect, useRef, useState, useCallback } from 'react'
import { motion } from 'framer-motion'
import { AlertTriangle, ShieldCheck, Zap } from 'lucide-react'
import type { ToolApprovalRequest } from '@shared/ipc'
import './tool-approval.css'

interface Props {
  request: ToolApprovalRequest
  onRespond: (approved: boolean) => void
}

export function ToolApprovalModal({ request, onRespond }: Props) {
  const allowRef = useRef<HTMLButtonElement>(null)
  const [alwaysAllow, setAlwaysAllow] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    allowRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onRespond(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onRespond])

  useEffect(() => {
    if (!panelRef.current) return
    const container = panelRef.current
    const focusable = container.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )
    const first = focusable[0]
    const last = focusable[focusable.length - 1]

    function handleTab(e: KeyboardEvent) {
      if (e.key !== 'Tab') return
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last?.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first?.focus()
      }
    }
    container.addEventListener('keydown', handleTab)
    return () => container.removeEventListener('keydown', handleTab)
  }, [])

  const handleApprove = useCallback(() => {
    onRespond(true)
  }, [onRespond])

  const handleDeny = useCallback(() => {
    onRespond(false)
  }, [onRespond])

  const inputStr = JSON.stringify(request.toolInput, null, 2)

  return (
    <motion.div
      className="ta-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      onClick={handleDeny}
      role="dialog"
      aria-modal="true"
      aria-label="Tool approval required"
    >
      <motion.div
        className="ta-panel"
        ref={panelRef}
        variants={{
          hidden: { opacity: 0, y: 24, scale: 0.97 },
          show: { opacity: 1, y: 0, scale: 1, transition: { type: 'spring', stiffness: 260, damping: 28 } },
          exit: { opacity: 0, y: 12, scale: 0.98, transition: { duration: 0.18 } },
        }}
        initial="hidden"
        animate="show"
        exit="exit"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ta-icon-wrap">
          {request.destructive ? (
            <AlertTriangle width={28} height={28} className="ta-icon-warn" />
          ) : (
            <Zap width={28} height={28} className="ta-icon-safe" />
          )}
        </div>

        <h2 className="ta-title">Tool Approval Required</h2>
        <p className="ta-reason">{request.reason}</p>

        <div className="ta-section">
          <div className="ta-section-label">Tool</div>
          <div className="ta-tool-info">
            <span className="ta-tool-name">{request.toolName}</span>
            <div className="ta-tool-meta">
              <span className={`ta-badge ${request.destructive ? 'ta-badge-danger' : 'ta-badge-safe'}`}>
                {request.destructive ? 'Destructive' : 'Non-destructive'}
              </span>
              <span className="ta-badge">{request.workspace}</span>
              <span className="ta-badge">{request.toolId}</span>
            </div>
          </div>
        </div>

        {Object.keys(request.toolInput).length > 0 && (
          <div className="ta-section">
            <div className="ta-section-label">Input</div>
            <div className="ta-code-wrap">
              <pre className="ta-code">
                {inputStr.length > 600 ? inputStr.slice(0, 600) + '\n…' : inputStr}
              </pre>
            </div>
          </div>
        )}

        <div className={`ta-banner ${request.destructive ? 'ta-banner-danger' : 'ta-banner-safe'}`}>
          {request.destructive ? (
            <><AlertTriangle width={14} height={14} /> This action is marked as DESTRUCTIVE</>
          ) : (
            <><ShieldCheck width={14} height={14} /> This action is safe to run</>
          )}
        </div>

        <label className="ta-always" onClick={(e) => e.stopPropagation()}>
          <div
            className={`ta-toggle ${alwaysAllow ? 'on' : ''}`}
            onClick={(e) => { e.stopPropagation(); setAlwaysAllow(!alwaysAllow) }}
            role="switch"
            aria-checked={alwaysAllow}
            tabIndex={0}
          />
          <span>Always allow this tool in this workspace</span>
        </label>

        <div className="ta-actions">
          <button className="ta-btn-deny" onClick={handleDeny}>Deny</button>
          <button className="ta-btn-allow" ref={allowRef} onClick={handleApprove}>Allow</button>
        </div>
      </motion.div>
    </motion.div>
  )
}
