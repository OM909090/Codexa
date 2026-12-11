import { useCallback, useEffect, useRef, useState } from 'react'
import type { GitAttribution, GitOpResult, GitOperation, GitRepoState, GitWorkingTree } from '@shared/gitTypes'
import { codexa, hasBridge } from '../lib/api'
import { pushToast } from '../components/Toast'
import { swallow } from '@shared/swallow'

export interface GitRepoView {
  state: GitRepoState | null
  tree: GitWorkingTree
  /** Who wrote each changed path, when that is known (agent / you). */
  attribution: GitAttribution[]
  loading: boolean
  refresh: () => Promise<void>
  /**
   * Run one mutating operation through the main process. A success or failure is
   * toasted, and the view re-reads the repository. A `needs_confirmation` result is
   * NOT toasted: the caller asks the owner and retries with `confirmed: true`.
   */
  act: (op: GitOperation, opts?: { quiet?: boolean }) => Promise<GitOpResult>
}

const EMPTY_TREE: GitWorkingTree = { isRepo: false, files: [] }

/**
 * The one live view of a repository. Every Git surface (the sidebar, the
 * workspace tab, the composer) uses this hook, so they cannot disagree. It is
 * refreshed by the main process's watcher — there is no polling.
 */
export function useGitRepo(root: string | null, opts: { onChanged?: () => void } = {}): GitRepoView {
  const [state, setState] = useState<GitRepoState | null>(null)
  const [tree, setTree] = useState<GitWorkingTree>(EMPTY_TREE)
  const [attribution, setAttribution] = useState<GitAttribution[]>([])
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)
  const onChangedRef = useRef(opts.onChanged)
  onChangedRef.current = opts.onChanged

  const refresh = useCallback(async (): Promise<void> => {
    if (!hasBridge || !root) {
      setState(null)
      setTree(EMPTY_TREE)
      setAttribution([])
      return
    }
    const id = ++seq.current
    setLoading(true)
    try {
      const [st, wt, attr] = await Promise.all([
        codexa.gitRepoState(root),
        codexa.gitWorkingTree(root),
        codexa.gitAttribution(root).catch(() => [] as GitAttribution[])
      ])
      if (id !== seq.current) return
      setState(st)
      setTree(wt)
      setAttribution(attr)
    } catch (err) {
      swallow(err, 'ui.git_repo_refresh_failed', { root }, 'warn')
      if (id === seq.current) setState(null)
    } finally {
      if (id === seq.current) setLoading(false)
    }
  }, [root])

  useEffect(() => {
    void refresh().catch((err) => swallow(err, 'ui.git_repo_refresh_failed', { root }, 'warn'))
  }, [refresh, root])

  // Live: the watcher names the repository that moved; a burst becomes one refresh.
  useEffect(() => {
    if (!hasBridge || !root) return
    let alive = true
    let top: string | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = codexa.onGitChanged((e) => {
      if (!top || e.root !== top) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        void refresh().catch((err) => swallow(err, 'ui.git_repo_watch_refresh_failed', { root }, 'warn'))
      }, 120)
    })
    void codexa
      .gitWatch(root)
      .then((t) => {
        if (alive) top = t
      })
      .catch((err) => swallow(err, 'ui.git_watch_failed', { root }, 'warn'))
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      off()
      void codexa.gitUnwatch(root).catch((err) => swallow(err, 'ui.git_unwatch_failed', { root }, 'warn'))
    }
  }, [root, refresh])

  const act = useCallback(
    async (op: GitOperation, o?: { quiet?: boolean }): Promise<GitOpResult> => {
      if (!hasBridge || !root) return { ok: false, code: 'not_repo', message: 'No repository is open.' }
      // An IPC failure is a failed operation, not an unhandled rejection: it is toasted below
      // like any other failure, and the view still re-reads the repository.
      let res: GitOpResult
      try {
        res = await codexa.gitOp(root, op)
      } catch (err) {
        res = { ok: false, code: 'unknown', message: `Git could not run that operation: ${err instanceof Error ? err.message : String(err)}` }
      }
      if (!res.ok) {
        if (res.code !== 'needs_confirmation') pushToast(res.message, 'error', 7000)
      } else if (!o?.quiet && res.message) {
        pushToast(res.message, 'success', 2200)
      }
      await refresh()
      if (res.ok) onChangedRef.current?.()
      return res
    },
    [root, refresh]
  )

  return { state, tree, attribution, loading, refresh, act }
}
