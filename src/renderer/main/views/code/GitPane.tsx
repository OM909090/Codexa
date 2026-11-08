import { GitBranch, RefreshCw, RotateCcw, GitCompare } from 'lucide-react'
import { Button } from '../../components/Button'
import './GitPane.css'
export interface GitFileChange {
  path: string
  status: 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed' | 'copied' | 'typechange'
  staged: boolean
}
export interface GitPaneProps {
  branch: string
  clean: boolean
  files: GitFileChange[]
  onRefresh: () => void
  onRestoreAll: () => void
  onViewDiff: (path: string, status?: GitFileChange['status']) => void
  onRestoreFile: (file: GitFileChange) => void
}
const STATUS_STYLE: Record<GitFileChange['status'], string> = {
  modified: 'cdx-git__badge cdx-git__badge--modified',
  added: 'cdx-git__badge cdx-git__badge--added',
  deleted: 'cdx-git__badge cdx-git__badge--deleted',
  untracked: 'cdx-git__badge cdx-git__badge--untracked',
  renamed: 'cdx-git__badge cdx-git__badge--renamed',
  copied: 'cdx-git__badge cdx-git__badge--added',
  typechange: 'cdx-git__badge cdx-git__badge--modified'
}
/**
 * The Git tab: working tree changes against HEAD, with restore and diff.
 * Deliberately minimal for now — Phase 2 builds the real Source Control view.
 */
export function GitPane({
  branch,
  clean,
  files,
  onRefresh,
  onRestoreAll,
  onViewDiff,
  onRestoreFile
}: GitPaneProps) {
  return (
    <div className="cdx-git">
      <div className="cdx-git__head">
        <div className="cdx-git__head-left">
          <GitBranch size={16} className="cdx-git__branch-icon" />
          <span className="cdx-git__branch-name">Branch: {branch}</span>
          <span className="cdx-git__summary">
            ({clean ? 'clean working tree' : `${files.length} changed file${files.length === 1 ? '' : 's'}`})
          </span>
        </div>
        <div className="cdx-git__head-actions">
          <Button size="xs" variant="ghost" onClick={onRefresh}>
            <RefreshCw size={12} /> Refresh
          </Button>
          {!clean && (
            <Button size="xs" variant="outline" onClick={onRestoreAll}>
              <RotateCcw size={12} /> Restore All
            </Button>
          )}
        </div>
      </div>
      {clean ? (
        <div className="cdx-git__empty">No uncommitted changes in working tree.</div>
      ) : (
        <ul className="cdx-git__list">
          {files.map((f) => (
            <li key={f.path} className="cdx-git__row">
              <button
                type="button"
                className="cdx-git__row-main"
                onClick={() => onViewDiff(f.path, f.status)}
                title={`View diff of ${f.path}`}
              >
                <span className={STATUS_STYLE[f.status]}>{f.status.toUpperCase().slice(0, 1)}</span>
                <span className="cdx-git__path">{f.path}</span>
              </button>
              <div className="cdx-git__row-actions">
                <Button size="xs" variant="ghost" onClick={() => onViewDiff(f.path, f.status)}>
                  <GitCompare size={12} /> Diff
                </Button>
                <Button size="xs" variant="ghost" onClick={() => onRestoreFile(f)}>
                  <RotateCcw size={12} /> Restore
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
