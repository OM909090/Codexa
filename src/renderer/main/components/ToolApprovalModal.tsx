import { AlertTriangle, ShieldCheck, Wrench } from 'lucide-react'
import type { ToolApprovalRequest } from '@shared/ipc'
import { Modal } from './Modal'
import { Button } from './Button'
import { previewToolInput } from '../lib/format'
import './ToolApprovalModal.css'

interface Props {
  request: ToolApprovalRequest | null
  onRespond: (approved: boolean) => void
}

export function ToolApprovalModal({ request, onRespond }: Props) {
  const open = request !== null
  return (
    <Modal
      open={open}
      onClose={() => onRespond(false)}
      size="md"
      title={
        <span className="cdx-approve__title">
          {request?.destructive ? (
            <AlertTriangle size={18} className="cdx-approve__title-icon danger" />
          ) : (
            <ShieldCheck size={18} className="cdx-approve__title-icon" />
          )}
          Tool approval required
        </span>
      }
      description={request?.destructive ? 'This action may modify your system.' : 'The agent wants to run a tool.'}
      footer={
        <>
          <Button variant="ghost" onClick={() => onRespond(false)}>
            Deny
          </Button>
          <Button variant={request?.destructive ? 'danger' : 'solid'} onClick={() => onRespond(true)}>
            {request?.destructive ? 'Allow anyway' : 'Allow'}
          </Button>
        </>
      }
    >
      {request && (
        <div className="cdx-approve">
          <div className="cdx-approve__row">
            <span className="cdx-approve__tool">
              <Wrench size={13} /> {request.toolName}
            </span>
            <span className="cdx-approve__ws">{request.workspace}</span>
            {request.destructive && <span className="cdx-approve__badge danger">Destructive</span>}
          </div>
          {request.reason && <p className="cdx-approve__reason">{request.reason}</p>}
          {request.toolInput && Object.keys(request.toolInput).length > 0 && (
            <pre className="cdx-approve__input">{previewToolInput(request.toolInput)}</pre>
          )}
        </div>
      )}
    </Modal>
  )
}
