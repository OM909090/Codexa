import { useState, type KeyboardEvent } from 'react'
import { codexa, hasBridge } from '../../lib/api'
import { confirmDialog } from '../../lib/confirmDialog'
import { errorText } from '../../lib/format'
import { Button } from '../../components/Button'
import { pushToast } from '../../components/Toast'
import type { GitRepoView } from '../../hooks/useGitRepo'
import './git.css'

export interface CommitComposerProps {
  view: GitRepoView
  /** Called with the new commit's SHA after a commit lands. */
  onCommitted?: (sha: string) => void
}

export interface CommitBlockInput {
  hasHead: boolean
  amend: boolean
  message: string
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
}

/** Why a commit cannot be made right now, or null when it can. Shown to the owner, never silent. */
export function commitBlockReason(input: CommitBlockInput): string | null {
  if (input.conflicted > 0) return 'Resolve the conflicted files first, then stage them.'
  if (input.amend) return input.hasHead ? null : 'There is no commit to amend yet.'
  if (input.staged + input.unstaged + input.untracked === 0) return 'Nothing to commit. The working tree is clean.'
  if (!input.message.trim()) return 'Write a commit message to commit.'
  return null
}

/**
 * The commit box. With nothing staged it commits everything: "Stage all & commit"
 * runs `stage-all`, then `commit`. Amending a commit that is already pushed asks the
 * owner first, because the rewritten SHA diverges from collaborators' history.
 */
export function CommitComposer({ view, onCommitted }: CommitComposerProps) {
  const { state, act } = view
  const [message, setMessage] = useState('')
  const [amend, setAmend] = useState(false)
  const [busy, setBusy] = useState(false)

  if (!state || !state.isRepo) return null

  const changes = state.changes
  const hasHead = Boolean(state.headSha) && !state.unborn
  const reason = commitBlockReason({
    hasHead,
    amend,
    message,
    staged: changes.staged,
    unstaged: changes.unstaged,
    untracked: changes.untracked,
    conflicted: changes.conflicted
  })
  const stagesFirst = !amend && changes.staged === 0 && changes.unstaged + changes.untracked > 0
  const label = amend ? 'Amend commit' : stagesFirst ? 'Stage all & commit' : 'Commit'

  // Turning amend on pre-fills the message with the commit being rewritten, so the
  // owner edits it instead of retyping it. Text the owner already wrote is kept.
  const toggleAmend = async (on: boolean): Promise<void> => {
    setAmend(on)
    if (!on || !hasBridge || !state.headSha) return
    try {
      const d = await codexa.gitCommitDetails(state.root, state.headSha)
      if (!d) return
      const text = d.body ? `${d.subject}\n\n${d.body}` : d.subject
      setMessage((cur) => (cur.trim() ? cur : text))
    } catch {
      // Leave the box as it is; the owner can type the message.
    }
  }

  const commit = async (): Promise<void> => {
    if (busy || reason) return
    setBusy(true)
    try {
      if (stagesFirst) {
        const staged = await act({ op: 'stage-all' }, { quiet: true })
        if (!staged.ok) return
      }
      const text = message.trim()
      let res = await act({ op: 'commit', message: text, amend })
      if (!res.ok && res.code === 'needs_confirmation') {
        const confirmed = await confirmDialog(`${res.message}\n\nAmend anyway?`, {
          title: 'Amend pushed commit?',
          confirmLabel: 'Amend'
        })
        if (!confirmed) return
        res = await act({ op: 'commit', message: text, amend: true, confirmed: true })
      }
      if (res.ok) {
        setMessage('')
        setAmend(false)
        onCommitted?.(res.commit ?? '')
      }
    } catch (err) {
      pushToast(`Commit failed: ${errorText(err, 'unknown error')}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      void commit().catch((err) => pushToast(`Commit failed: ${errorText(err, 'unknown error')}`, 'error'))
    }
  }

  return (
    <div className="cdx-git__commit">
      <textarea
        className="cdx-git__commit-input"
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={onKey}
        placeholder={amend ? 'Commit message (empty keeps the current one)' : 'Commit message — Ctrl+Enter to commit'}
        aria-label="Commit message"
        rows={3}
        spellCheck
      />
      <div className="cdx-git__commit-row">
        <label className="cdx-git__check-label">
          <input
            type="checkbox"
            checked={amend}
            disabled={!hasHead}
            onChange={(e) => { void toggleAmend(e.target.checked).catch(() => undefined) }}
          />
          Amend last commit
        </label>
        <div className="cdx-git__commit-actions">
          <Button
            size="xs"
            variant="solid"
            disabled={busy || reason !== null}
            title={reason ?? (stagesFirst ? 'Stages every change, then commits' : 'Commit the staged changes')}
            onClick={() => { void commit().catch((err) => pushToast(`Commit failed: ${errorText(err, 'unknown error')}`, 'error')) }}
          >
            {busy ? 'Working…' : label}
          </Button>
        </div>
      </div>
      {reason && <p className="cdx-git__reason">{reason}</p>}
      {state.detached && (
        <p className="cdx-git__hint">
          Detached HEAD: new commits belong to no branch. Create a branch before committing to keep them.
        </p>
      )}
    </div>
  )
}
