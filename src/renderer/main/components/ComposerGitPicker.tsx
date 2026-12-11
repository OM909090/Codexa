import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import { createPortal } from 'react-dom'
import {
  GitBranch,
  GitBranchPlus,
  GitFork,
  ChevronDown,
  Check,
  FolderGit2,
  Loader2,
  Search,
  AlertCircle,
  RefreshCw,
  X
} from 'lucide-react'
import type { GitBranches, GitWorktreeInfo } from '@shared/gitTypes'
import { swallow } from '@shared/swallow'
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap'
import { Tooltip } from './Tooltip'
import './ComposerGitPicker.css'

/**
 * The git target picker that lives in the code composer's left toolbar — the
 * user decides WHERE the session works before (or while) it starts.
 *
 * One button shows the current branch; the menu lists:
 *   • every local branch (current marked, ahead/behind badges)
 *   • every registered worktree (current root marked, path shown)
 *   • "New branch…" and "New worktree…" inline forms
 *
 * The worktree is the isolation unit: switching to one re-points the whole
 * Code workspace (file tree, terminals, agent cwd) at that checkout.
 */

export interface ComposerGitPickerProps {
  /** Absolute path of the folder the session currently works in. */
  root: string | null
  /** True while the repo data is being (re)loaded. */
  loading?: boolean
  /** Local + remote branches as reported by the backend. */
  branches: GitBranches | null
  /** Registered worktrees as reported by the backend. */
  worktrees: GitWorktreeInfo[] | null
  /** Current ahead/behind for the open root (for the trigger badge). */
  ahead?: number
  behind?: number
  /** Upstream label (for tooltips). */
  upstream?: string
  /** Switch the session to an existing local branch (same checkout). */
  onCheckoutBranch: (name: string) => void | Promise<void>
  /** Switch the session to a different worktree path (re-opens as project root). */
  onSwitchWorktree: (path: string) => void | Promise<void>
  /** Create a branch in the current checkout and switch to it. */
  onCreateBranch: (name: string) => void | Promise<void>
  /** Create a linked worktree + branch; `baseRef` defaults to HEAD. */
  onCreateWorktree: (name: string, baseRef?: string) => void | Promise<void>
  /** Force a reload of branches/worktrees (e.g. after an external git op). */
  onRefresh?: () => void | Promise<void>
  /** Busy while an action is in flight (disables the menu actions). */
  busy?: boolean
}

type CreateMode = 'none' | 'branch' | 'worktree'

function basename(p: string): string {
  const parts = p.replace(/[/\\]+$/, '').split(/[/\\]/)
  return parts[parts.length - 1] || p
}

export function ComposerGitPicker({
  root,
  loading = false,
  branches,
  worktrees,
  ahead = 0,
  behind = 0,
  upstream,
  onCheckoutBranch,
  onSwitchWorktree,
  onCreateBranch,
  onCreateWorktree,
  onRefresh,
  busy = false
}: ComposerGitPickerProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>(undefined)
  const [createMode, setCreateMode] = useState<CreateMode>('none')
  const [newName, setNewName] = useState('')
  const [baseRef, setBaseRef] = useState('')
  const [actionBusy, setActionBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)

  const activeBranch = branches?.local.find((b) => b.current)?.name ?? null

  /** Anchor the portaled menu above the trigger, clamped to the viewport. */
  const menuPosFor = useCallback((btn: HTMLButtonElement | null): CSSProperties | undefined => {
    if (!btn) return undefined
    const r = btn.getBoundingClientRect()
    const MENU_W = 320
    const maxH = Math.min(460, Math.max(220, window.innerHeight - 80))
    const isRightHalf = r.left + r.width / 2 > window.innerWidth / 2 || window.innerWidth - r.left < 340
    if (isRightHalf) {
      return {
        position: 'fixed',
        right: Math.max(8, window.innerWidth - r.right),
        left: 'auto',
        bottom: Math.max(8, window.innerHeight - r.top + 6),
        top: 'auto',
        width: Math.min(MENU_W, window.innerWidth - 16),
        maxHeight: maxH
      }
    }
    return {
      position: 'fixed',
      left: Math.max(8, Math.min(r.left, window.innerWidth - MENU_W - 8)),
      right: 'auto',
      bottom: Math.max(8, window.innerHeight - r.top + 6),
      top: 'auto',
      width: Math.min(MENU_W, window.innerWidth - 16),
      maxHeight: maxH
    }
  }, [])

  const toggle = useCallback(() => {
    setOpen((v) => {
      const next = !v
      if (next) {
        setMenuStyle(menuPosFor(btnRef.current))
        setQuery('')
        setCreateMode('none')
        setNewName('')
        setBaseRef('')
        setError(null)
      }
      return next
    })
  }, [menuPosFor])

  // Close on outside click / Escape / viewport change — same contract as the
  // model menu (scrolling INSIDE the menu must not close it).
  useEffect(() => {
    if (!open) return
    const close = (): void => setOpen(false)
    const onDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement | null
      if (!t?.closest('.cdx-gitpick') && !t?.closest('.cdx-gitpick__menu')) close()
    }
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (createMode !== 'none') {
          setCreateMode('none')
          setError(null)
        } else close()
      }
    }
    const onScroll = (e: Event): void => {
      const t = e.target as HTMLElement | null
      if (t?.closest?.('.cdx-gitpick__menu')) return
      close()
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, createMode])

  // Trap Tab inside the portaled menu and restore focus to trigger on close.
  useDialogFocusTrap(open, menuRef)

  // Focus the search box when the menu opens; focus the name box when a form opens.
  useLayoutEffect(() => {
    if (!open) return
    if (createMode !== 'none') nameRef.current?.focus()
    else searchRef.current?.focus()
  }, [open, createMode])

  const needle = query.trim().toLowerCase()
  const match = useCallback((s: string) => !needle || s.toLowerCase().includes(needle), [needle])

  const localBranches = (branches?.local ?? []).filter((b) => match(b.name))
  const remoteBranches = (branches?.remote ?? []).filter((b) => match(b.name)).slice(0, 8)
  const wt = (worktrees ?? []).filter((w) => match(w.branch || basename(w.path) || w.path) || match(w.path))

  const runAction = useCallback(
    async (key: string, fn: () => void | Promise<void>) => {
      if (actionBusy || busy) return
      setActionBusy(key)
      setError(null)
      try {
        await fn()
        setOpen(false)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setActionBusy(null)
      }
    },
    [actionBusy, busy]
  )

  const submitCreate = useCallback(async () => {
    const name = newName.trim()
    if (!name) {
      setError('Enter a branch name.')
      return
    }
    if (!/^[A-Za-z0-9._\-/]+$/.test(name) || name.includes('..') || name.startsWith('-') || name.startsWith('/')) {
      setError('Use letters, digits, “.”, “_”, “-”, “/” — no leading “-”, no “..”.')
      return
    }
    const existing = (branches?.local ?? []).some((b) => b.name === name)
    if (createMode === 'branch') {
      if (existing) {
        await runAction('branch', () => onCheckoutBranch(name))
        return
      }
      await runAction('branch', () => onCreateBranch(name))
      return
    }
    // worktree
    const ref = baseRef.trim()
    if (ref && (!/^[A-Za-z0-9._\-/]+$/.test(ref) || ref.includes('..') || ref.startsWith('-'))) {
      setError('Base ref may be a sha or branch-like name only.')
      return
    }
    await runAction('worktree', () => onCreateWorktree(name, ref || undefined))
  }, [newName, baseRef, createMode, branches, onCheckoutBranch, onCreateBranch, onCreateWorktree, runAction])

  const onCreateKey = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void submitCreate().catch((err) => {
        swallow(err, 'ui.git_picker_create_failed', { createMode })
        setError(err instanceof Error ? err.message : String(err))
      })
    }
  }

  const hasAheadBehind = ahead > 0 || behind > 0
  const tipLabel = root
    ? `${activeBranch ?? 'Detached HEAD'}${upstream ? ` · ${upstream}` : ''}${ahead ? ` · ↑${ahead}` : ''}${behind ? ` · ↓${behind}` : ''} — click to switch branch or worktree`
    : 'Open a folder to pick a branch'
  const triggerTitle = root
    ? `${activeBranch ? `Branch: ${activeBranch}` : 'Detached HEAD'}${upstream ? ` · upstream ${upstream}` : ''}${ahead ? ` · ↑${ahead}` : ''}${behind ? ` · ↓${behind}` : ''}\n${root}`
    : 'Not a git repository'

  return (
    <div className="cdx-gitpick">
      <Tooltip label={tipLabel}>
        <button
          ref={btnRef}
          type="button"
          className={`cdx-gitpick__btn${open ? ' is-open' : ''}${!root ? ' is-disabled' : ''}`}
          onClick={toggle}
          disabled={!root}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label="Select branch or worktree"
          title={triggerTitle}
        >
          {loading ? <Loader2 size={15} className="cdx-spin" /> : <GitBranch size={15} />}
          {hasAheadBehind && <span className="cdx-gitpick__trackdot" aria-hidden="true" title={`↑${ahead} ↓${behind}`} />}
          <ChevronDown size={11} className="cdx-gitpick__chev" />
        </button>
      </Tooltip>

      {open && createPortal(
        <div className="cdx-gitpick__menu" role="dialog" aria-modal="true" tabIndex={-1} aria-label="Branch and worktree picker" style={menuStyle} ref={menuRef}>
          <div className="cdx-gitpick__head">
            <div className="cdx-gitpick__search">
              <Search size={12} />
              <input
                ref={searchRef}
                type="text"
                spellCheck={false}
                autoComplete="off"
                placeholder="Filter branches and worktrees…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Filter branches and worktrees"
              />
              {query && (
                <button type="button" className="cdx-gitpick__clear" onClick={() => setQuery('')} aria-label="Clear filter">
                  <X size={12} />
                </button>
              )}
            </div>
            {onRefresh && (
              <button
                type="button"
                className="cdx-gitpick__iconbtn"
                onClick={() => {
                  void Promise.resolve(onRefresh()).catch((err) => {
                    swallow(err, 'ui.git_picker_refresh_failed')
                    setError(err instanceof Error ? err.message : String(err))
                  })
                }}
                title="Refresh branches and worktrees"
                aria-label="Refresh"
              >
                <RefreshCw size={12} />
              </button>
            )}
          </div>

          {error && (
            <div className="cdx-gitpick__error" role="alert">
              <AlertCircle size={12} />
              <span>{error}</span>
            </div>
          )}

          {createMode === 'none' ? (
            <div className="cdx-gitpick__lists">
              <div className="cdx-gitpick__section">
                <div className="cdx-gitpick__section-label">
                  <GitBranch size={10} />
                  <span>Branches</span>
                  <span className="cdx-gitpick__count">{localBranches.length}</span>
                </div>
                <ul className="cdx-gitpick__list">
                  {localBranches.length === 0 && <li className="cdx-gitpick__empty">No local branches{needle ? ' match' : ''}</li>}
                  {localBranches.map((b) => {
                    const current = b.current
                    const busyKey = `checkout:${b.name}`
                    return (
                      <li key={b.name}>
                        <button
                          type="button"
                          className={`cdx-gitpick__item${current ? ' is-current' : ''}`}
                          onClick={() => {
                            if (!current) {
                              void runAction(busyKey, async () => { await onCheckoutBranch(b.name) }).catch((err) => {
                                swallow(err, 'ui.git_picker_checkout_failed', { branch: b.name })
                                setError(err instanceof Error ? err.message : String(err))
                              })
                            }
                          }}
                          disabled={current || actionBusy !== null || busy}
                          title={current ? 'Current branch' : `Switch to ${b.name}`}
                        >
                          <span className="cdx-gitpick__item-main">
                            <span className="cdx-gitpick__dot" aria-hidden="true" />
                            <span className="cdx-gitpick__item-name">{b.name}</span>
                            {current && <span className="cdx-gitpick__badge">HEAD</span>}
                          </span>
                          <span className="cdx-gitpick__item-meta">
                            {b.ahead > 0 && <span className="cdx-gitpick__stat cdx-gitpick__stat--ahead">↑{b.ahead}</span>}
                            {b.behind > 0 && <span className="cdx-gitpick__stat cdx-gitpick__stat--behind">↓{b.behind}</span>}
                            {actionBusy === busyKey && <Loader2 size={12} className="cdx-spin" />}
                            {current && <Check size={12} className="cdx-gitpick__check" />}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>

              <div className="cdx-gitpick__section">
                <div className="cdx-gitpick__section-label">
                  <FolderGit2 size={10} />
                  <span>Worktrees</span>
                  <span className="cdx-gitpick__count">{wt.length}</span>
                </div>
                <ul className="cdx-gitpick__list">
                  {(!worktrees || worktrees.length === 0) && (
                    <li className="cdx-gitpick__empty">No linked worktrees — create one below</li>
                  )}
                  {wt.map((w) => {
                    const label = w.branch || 'detached HEAD'
                    const busyKey = `wt:${w.path}`
                    return (
                      <li key={w.path}>
                        <button
                          type="button"
                          className={`cdx-gitpick__item cdx-gitpick__item--worktree${w.current ? ' is-current' : ''}`}
                          onClick={() => {
                            if (!w.current) {
                              void runAction(busyKey, async () => { await onSwitchWorktree(w.path) }).catch((err) => {
                                swallow(err, 'ui.git_picker_worktree_failed', { path: w.path })
                                setError(err instanceof Error ? err.message : String(err))
                              })
                            }
                          }}
                          disabled={w.current || actionBusy !== null || busy || !w.exists}
                          title={`${w.path}${w.exists ? '' : ' (missing on disk)'}`}
                        >
                          <span className="cdx-gitpick__item-main">
                            <FolderGit2 size={12} className="cdx-gitpick__wt-icon" />
                            <span className="cdx-gitpick__item-stack">
                              <span className="cdx-gitpick__item-name">{label}</span>
                              <span className="cdx-gitpick__item-path">{basename(w.path)}</span>
                            </span>
                            {w.current && <span className="cdx-gitpick__badge">OPEN</span>}
                            {!w.exists && <span className="cdx-gitpick__badge cdx-gitpick__badge--warn">MISSING</span>}
                          </span>
                          <span className="cdx-gitpick__item-meta">
                            {actionBusy === busyKey && <Loader2 size={12} className="cdx-spin" />}
                            {w.current && <Check size={12} className="cdx-gitpick__check" />}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>

              {remoteBranches.length > 0 && (
                <div className="cdx-gitpick__section cdx-gitpick__section--remotes">
                  <div className="cdx-gitpick__section-label">
                    <span>Remotes</span>
                    <span className="cdx-gitpick__count">{remoteBranches.length}</span>
                  </div>
                  <ul className="cdx-gitpick__list">
                    {remoteBranches.map((b) => (
                      <li key={b.name}>
                        <div className="cdx-gitpick__item cdx-gitpick__item--static" title={b.name}>
                          <span className="cdx-gitpick__item-main">
                            <span className="cdx-gitpick__item-name cdx-gitpick__item-name--dim">{b.name}</span>
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <div className="cdx-gitpick__create">
              <div className="cdx-gitpick__create-title">
                {createMode === 'branch' ? <GitBranchPlus size={13} /> : <GitFork size={13} />}
                <span>{createMode === 'branch' ? 'New branch in this checkout' : 'New worktree + branch'}</span>
              </div>
              <label className="cdx-gitpick__field">
                <span className="cdx-gitpick__field-label">Branch name</span>
                <input
                  ref={nameRef}
                  type="text"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={createMode === 'branch' ? 'feature/my-change' : 'agent/my-task'}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={onCreateKey}
                  aria-label="New branch name"
                />
              </label>
              {createMode === 'worktree' && (
                <label className="cdx-gitpick__field">
                  <span className="cdx-gitpick__field-label">Base (optional — sha / branch, defaults to HEAD)</span>
                  <input
                    type="text"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="HEAD"
                    value={baseRef}
                    onChange={(e) => setBaseRef(e.target.value)}
                    onKeyDown={onCreateKey}
                    aria-label="Base ref"
                  />
                </label>
              )}
              <div className="cdx-gitpick__create-actions">
                <button type="button" className="cdx-gitpick__ghost" onClick={() => { setCreateMode('none'); setError(null) }}>
                  Back
                </button>
                <button
                  type="button"
                  className="cdx-gitpick__primary"
                  onClick={() => {
                    void submitCreate().catch((err) => {
                      swallow(err, 'ui.git_picker_create_failed', { createMode })
                      setError(err instanceof Error ? err.message : String(err))
                    })
                  }}
                  disabled={actionBusy !== null || busy}
                >
                  {actionBusy ? <Loader2 size={12} className="cdx-spin" /> : createMode === 'branch' ? <GitBranchPlus size={12} /> : <GitFork size={12} />}
                  <span>{createMode === 'branch' ? 'Create branch' : 'Create worktree'}</span>
                </button>
              </div>
            </div>
          )}

          {createMode === 'none' && (
            <div className="cdx-gitpick__footer">
              <button type="button" className="cdx-gitpick__foot-btn" onClick={() => { setCreateMode('branch'); setError(null) }}>
                <GitBranchPlus size={13} />
                <span>New branch…</span>
              </button>
              <button type="button" className="cdx-gitpick__foot-btn" onClick={() => { setCreateMode('worktree'); setError(null) }}>
                <GitFork size={13} />
                <span>New worktree…</span>
              </button>
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  )
}
