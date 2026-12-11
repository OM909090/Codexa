import { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Undo2 } from 'lucide-react'
import type { GitAttribution, GitChangeKind, GitOperation, GitWorkingFile, GitWorkingTree } from '@shared/gitTypes'
import type { GitRepoView } from '../../hooks/useGitRepo'
import { confirmDialog } from '../../lib/confirmDialog'
import { errorText } from '../../lib/format'
import { pushToast } from '../../components/Toast'

const LETTER: Record<GitChangeKind, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  typechange: 'T',
  unmerged: 'U'
}

function baseName(p: string): string {
  return p.split('/').pop() ?? p
}

function dirName(p: string): string {
  const parts = p.split('/')
  return parts.length > 1 ? parts.slice(0, -1).join('/') : ''
}

/** Who wrote the latest change to a path, when the app knows. */
function whoFor(path: string, attribution: GitAttribution[]): GitAttribution | undefined {
  let found: GitAttribution | undefined
  for (const a of attribution) if (a.path === path && (!found || a.at > found.at)) found = a
  return found
}

/** The three groups a working tree shows: conflicts, staged, unstaged + untracked. */
export function groupTree(tree: GitWorkingTree): {
  conflicts: GitWorkingFile[]
  staged: GitWorkingFile[]
  unstaged: GitWorkingFile[]
  untracked: GitWorkingFile[]
} {
  const conflicts = tree.files.filter((f) => f.conflict)
  const staged = tree.files.filter((f) => !f.conflict && f.index !== null && !f.untracked)
  const unstaged = tree.files.filter((f) => !f.conflict && !f.untracked && f.worktree !== null)
  const untracked = tree.files.filter((f) => f.untracked)
  return { conflicts, staged, unstaged, untracked }
}

export interface ChangeListProps {
  view: GitRepoView
  selected?: { path: string; staged: boolean } | null
  onSelect?: (path: string, staged: boolean) => void
}

/**
 * Changes grouped the way a Git owner thinks about them: conflicts first, then
 * what is staged, then what is not (modified and untracked). Each row's checkbox
 * stages or unstages that file; the discard icon throws away the unstaged edit
 * after an explicit confirmation.
 */
export function ChangeList({ view, selected, onSelect }: ChangeListProps) {
  const { tree, attribution, act } = view
  const groups = useMemo(() => groupTree(tree), [tree])
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const toggle = (k: string) => setCollapsed((c) => ({ ...c, [k]: !c[k] }))

  const safeAct = (op: GitOperation) => {
    void act(op).catch((err) => {
      pushToast(`Git operation failed: ${errorText(err, 'unknown error')}`, 'error')
    })
  }
  const stage = (paths: string[]) => safeAct({ op: 'stage', paths })
  const unstage = (paths: string[]) => safeAct({ op: 'unstage', paths })
  const discard = async (f: GitWorkingFile) => {
    const what = f.untracked ? 'Delete the new file' : 'Throw away the edits in'
    const confirmed = await confirmDialog(
      `${what} ${f.path}?\n\nThis cannot be undone. Your other changes are kept.`,
      { title: f.untracked ? 'Delete file?' : 'Discard changes?', confirmLabel: f.untracked ? 'Delete' : 'Discard' }
    )
    if (!confirmed) return
    safeAct({ op: 'discard', paths: [f.path], confirmed: true })
  }

  const group = (
    key: string,
    title: string,
    files: GitWorkingFile[],
    side: 'index' | 'worktree' | 'untracked' | 'conflict',
    bulk?: { label: string; run: () => void }
  ) => {
    if (files.length === 0) return null
    const isOpen = !collapsed[key]
    return (
      <section className="cdx-git__group" key={key}>
        <header className="cdx-git__group-head">
          <button type="button" className="cdx-git__group-toggle" onClick={() => toggle(key)} aria-expanded={isOpen}>
            {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            <span>{title}</span>
            <span className="cdx-git__group-count">{files.length}</span>
          </button>
          {bulk && (
            <button type="button" className="cdx-git__link" onClick={bulk.run}>
              {bulk.label}
            </button>
          )}
        </header>
        {isOpen && (
          <ul className="cdx-git__list">
            {files.map((f) => {
              const staged = side === 'index'
              const kind = side === 'index' ? f.index : side === 'worktree' ? f.worktree : null
              const letter = side === 'untracked' ? '?' : side === 'conflict' ? 'U' : kind ? LETTER[kind] : ''
              const added = staged ? f.stagedAdded : f.unstagedAdded
              const removed = staged ? f.stagedRemoved : f.unstagedRemoved
              const who = whoFor(f.path, attribution)
              const active = selected?.path === f.path && selected.staged === staged
              return (
                <li key={`${side}:${f.path}`} className={`cdx-git__file${active ? ' cdx-git__file--active' : ''}`}>
                  {side !== 'conflict' && (
                    <input
                      type="checkbox"
                      className="cdx-git__check"
                      checked={staged}
                      onChange={() => (staged ? unstage([f.path]) : stage([f.path]))}
                      aria-label={staged ? `Unstage ${f.path}` : `Stage ${f.path}`}
                      title={staged ? 'Unstage' : 'Stage'}
                    />
                  )}
                  <button
                    type="button"
                    className="cdx-git__file-main"
                    onClick={() => onSelect?.(f.path, staged)}
                    title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                  >
                    <span className={`cdx-git__badge cdx-git__badge--${side === 'conflict' ? 'conflict' : kind ?? 'untracked'}`}>{letter}</span>
                    <span className="cdx-git__name">{baseName(f.path)}</span>
                    <span className="cdx-git__dir">{dirName(f.path)}</span>
                  </button>
                  {who && (
                    <span className={`cdx-git__who cdx-git__who--${who.source}`} title={`Last written by ${who.label}`}>
                      {who.source === 'agent' ? who.label : 'You'}
                    </span>
                  )}
                  {(added > 0 || removed > 0) && (
                    <span className="cdx-git__counts">
                      <span className="cdx-git__add">+{added}</span>
                      <span className="cdx-git__del">−{removed}</span>
                    </span>
                  )}
                  {side !== 'conflict' && !staged && (
                    <button
                      type="button"
                      className="cdx-git__icon"
                      onClick={() => { void discard(f).catch((err) => pushToast(`Discard failed: ${errorText(err, 'unknown error')}`, 'error')) }}
                      title={f.untracked ? 'Delete this new file' : 'Discard this file’s edits'}
                      aria-label={`Discard changes in ${f.path}`}
                    >
                      <Undo2 size={12} />
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    )
  }

  const total = tree.files.length
  if (total === 0) {
    return <p className="cdx-git__empty">Working tree clean — nothing to commit.</p>
  }
  return (
    <div className="cdx-git__changes">
      {group('conflicts', 'Conflicts', groups.conflicts, 'conflict')}
      {group('staged', 'Staged changes', groups.staged, 'index', {
        label: 'Unstage all',
        run: () => safeAct({ op: 'unstage-all' })
      })}
      {group('unstaged', 'Changes', groups.unstaged, 'worktree', {
        label: 'Stage all',
        run: () => safeAct({ op: 'stage-all' })
      })}
      {group('untracked', 'Untracked', groups.untracked, 'untracked', {
        label: 'Stage all',
        run: () => safeAct({ op: 'stage-all' })
      })}
    </div>
  )
}

