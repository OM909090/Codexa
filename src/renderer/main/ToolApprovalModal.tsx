import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import './ToolApprovalModal.css'

interface Props {
  /** Title of the tool requesting approval. */
  toolName: string
  /** ID for matching in the approval pipeline. */
  toolId: string
  /** Workspace / agent context. */
  workspace: string
  /** Whether the action is destructive (changes the modal styling). */
  destructive: boolean
  /** Human-readable reason. */
  reason: string
  /** Input payload preview (JSON.stringify'd by parent). */
  inputPreview: string
  /** User response. */
  onRespond: (approved: boolean, remember: boolean) => void
}

/**
 * ToolApprovalModal — clean flat modal for confirming destructive tool use.
 *
 * Layout:
 *   ┌──────────────────────────────────────────┐
 *   │ [icon] Tool Approval Required         [×]│
 *   │        {reason}                          │
 *   │                                          │
 *   │ Tool:  {toolName}                        │
 *   │        [destructive] [workspace] [id]    │
 *   │                                          │
 *   │ Input                                    │
 *   │ ┌──────────────────────────────────────┐ │
 *   │ │ {preview}                            │ │
 *   │ └──────────────────────────────────────┘ │
 *   │                                          │
 *   │ [ ] Always allow this tool               │
 *   │                                          │
 *   │           [Deny]    [Allow]              │
 *   └──────────────────────────────────────────┘
 */
export function ToolApprovalModal({
  toolName,
  toolId,
  workspace,
  destructive,
  reason,
  inputPreview,
  onRespond,
}: Props) {
  const [remember, setRemember] = useState(false)
  const allowRef = useRef<HTMLButtonElement>(null)

  // Focus the primary action on mount so Enter works immediately.
  useEffect(() => {
    allowRef.current?.focus()
  }, [])

  // Esc cancels (deny).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onRespond(false, remember)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onRespond, remember])

  return (
    <div
      className="approval"
      role="dialog"
      aria-modal="true"
      aria-labelledby="approval-title"
      onClick={(e) => {
        // click on backdrop = deny
        if (e.target === e.currentTarget) onRespond(false, remember)
      }}
    >
      <div className="approval__panel">
        {/* Header */}
        <div className="approval__header">
          <div className={`approval__icon ${destructive ? 'is-destructive' : ''}`}>
            ⚠
          </div>
          <div className="approval__header-text">
            <h2 id="approval-title" className="approval__title">
              Tool Approval Required
            </h2>
            <p className="approval__reason">{reason}</p>
          </div>
          <button
            className="approval__close"
            onClick={() => onRespond(false, remember)}
            aria-label="Cancel"
            type="button"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="approval__body">
          <div className="approval__field">
            <div className="approval__label">Tool</div>
            <div className="approval__tool-row">
              <code className="approval__tool-name">{toolName}</code>
              {destructive && (
                <span className="approval__badge approval__badge--destructive">
                  destructive
                </span>
              )}
              <span className="approval__badge">{workspace}</span>
              <span className="approval__badge">{toolId}</span>
            </div>
          </div>

          <div className="approval__field">
            <div className="approval__label">Input</div>
            <pre className="approval__code">{inputPreview}</pre>
          </div>
        </div>

        {/* Footer */}
        <div className="approval__footer">
          <label className="approval__remember">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span>Always allow this tool</span>
          </label>

          <div className="approval__actions">
            <button
              className="approval__btn approval__btn--deny"
              onClick={() => onRespond(false, remember)}
              type="button"
            >
              Deny
            </button>
            <button
              ref={allowRef}
              className="approval__btn approval__btn--allow"
              onClick={() => onRespond(true, remember)}
              type="button"
            >
              Allow
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}