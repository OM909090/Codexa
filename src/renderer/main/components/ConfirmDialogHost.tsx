import { useEffect, useState } from 'react'
import { Modal } from './Modal'
import { Button } from './Button'
import {
  resolveConfirmDialog,
  subscribeConfirmDialog,
  type ConfirmDialogRequest
} from '../lib/confirmDialog'

/**
 * Root-mounted host for async `confirmDialog()` requests, backed by the
 * accessible Radix `<Modal>` component.
 */
export function ConfirmDialogHost() {
  const [req, setReq] = useState<ConfirmDialogRequest | null>(null)

  useEffect(() => subscribeConfirmDialog(setReq), [])

  const close = (confirmed: boolean) => {
    if (!req) return
    resolveConfirmDialog(req.id, confirmed)
  }

  return (
    <Modal
      open={req !== null}
      onClose={() => close(false)}
      title={req?.title ?? 'Confirm action'}
      size="sm"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={() => close(false)}>
            {req?.cancelLabel ?? 'Cancel'}
          </Button>
          <Button
            variant={req?.destructive === false ? 'solid' : 'danger'}
            size="sm"
            onClick={() => close(true)}
          >
            {req?.confirmLabel ?? 'Confirm'}
          </Button>
        </>
      }
    >
      <p style={{ whiteSpace: 'pre-line', margin: 0 }}>{req?.message ?? ''}</p>
    </Modal>
  )
}
