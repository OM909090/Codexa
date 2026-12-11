import { memo, useState } from 'react'
import { FileCode2, Files, GitCompareArrows, Loader2, Undo2 } from 'lucide-react'
import type { TimelineItem } from '../hooks/useAgentStream'
import { previewToolInput, describeTool, basename } from '../lib/format'
import { openImage } from '../lib/imageViewer'
import { codexa } from '../lib/api'
import { pushToast } from './Toast'

/**
 * TOOL-CALL CARD (probe 6) — the visible card for EVERY read/edit/write tool
 * invocation: tool, inputs, file set, status, output summary, evidence link.
 *
 * This is the long-term home of the timeline's tool card (moved here from
 * `MessageList`, which re-exports it so existing importers keep working).
 * One component renders every tool row in the main chat timeline, so a card
 * can never drift between surfaces.
 *
 * Batch coverage: a multi-file `read_file` (`paths`) lists EVERY filename; a
 * batched `edit_many` (`edits: [{path,…}]`) lists every edited file the same
 * way — so a multi-file review shows its whole file set, never a raw blob.
 */

/** File tools whose target should open in the code editor when clicked. */
export const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'edit_many', 'apply_patch', 'create_file'])

/** The directory portion of a path (everything before the basename), rendered
 *  dimmed beside each filename in a multi-file card. '' for a bare name. */
function dirOf(p: string): string {
  const parts = String(p).split(/[\\/]/).filter(Boolean)
  return parts.length > 1 ? parts.slice(0, -1).join('/') : ''
}

/** Every file an `edit_many` batch touches, in order, de-duplicated. */
function batchEditPaths(input: Record<string, unknown>): string[] {
  if (!Array.isArray(input.edits)) return []
  const out: string[] = []
  for (const e of input.edits as unknown[]) {
    const p = (e as Record<string, unknown> | null)?.['path']
    if (typeof p === 'string' && p.trim() && !out.includes(p)) out.push(p)
  }
  return out
}

export const ToolCard = memo(function ToolCard({
  item,
  onOpenFile,
  onShowDiff,
  taskId
}: {
  item: Extract<TimelineItem, { kind: 'tool' }>
  /**
   * Open the file the tool touched. The line (when known) is where the change
   * is, so the editor lands on it.
   */
  onOpenFile?: (path: string, line?: number, taskId?: string) => void
  /**
   * Open the REAL change behind a +N / -M badge. The tool id travels with the
   * request: the SAME file can be edited several times in one session, and
   * each edit has its own before/after — looking the change up by path alone
   * opens the FIRST edit of that file.
   */
  onShowDiff?: (path: string, toolId?: string, taskId?: string) => void
  taskId?: string
}) {
  const [open, setOpen] = useState(false)
  const [reverting, setReverting] = useState(false)
  const [reverted, setReverted] = useState(false)
  const safeName = typeof item?.name === 'string' ? item.name : ''
  const safeInput: Record<string, unknown> =
    item?.input && typeof item.input === 'object' ? item.input : {}
  const safeDiffs = Array.isArray(item?.diffs) ? item.diffs : []
  const pending = item.result === undefined
  // A pre-formatted label wins when present; otherwise derive from name + input.
  const { verb, target } = item.label ?? describeTool(safeName, safeInput)
  const hasDetail = Object.keys(safeInput).length > 0 || item.result !== undefined || (item.images?.length ?? 0) > 0
  // A batch `read_file` carries a `paths` array — surface EVERY filename in the
  // expanded card (a list, not a raw JSON blob) so a multi-file read is legible.
  const readPaths =
    safeName === 'read_file' && Array.isArray(safeInput.paths)
      ? (safeInput.paths as unknown[]).filter((p): p is string => typeof p === 'string')
      : []
  const isMultiRead = readPaths.length > 1
  // A batched `edit_many` carries `edits: [{path,…}]` — same treatment: every
  // edited file listed, so the review shows the whole batch file set.
  const editPaths = safeName === 'edit_many' ? batchEditPaths(safeInput) : []
  const isMultiEdit = editPaths.length > 1
  const isMultiFile = isMultiRead || isMultiEdit
  const multiPaths = isMultiRead ? readPaths : editPaths
  const filePath = FILE_TOOLS.has(safeName) && typeof safeInput.path === 'string' ? safeInput.path : null
  const canOpen = Boolean(filePath && onOpenFile)
  // The line this tool changed — opening the file lands on it, so the owner
  // sees the edit instead of the top of the file.
  const changedLine = filePath ? safeDiffs.find((d) => d.path === filePath)?.line : undefined
  // A write/edit produced line diffs — mark the row with a diff glyph so the
  // change (and the +N/−M it made) is obvious at a glance and one click opens it.
  const hasDiff = safeDiffs.length > 0
  // ONE file → its counts sit right after the name. SEVERAL files (a batch
  // edit) → the row carries the TOTAL, and each file in the expanded list
  // carries its own counts (clicking one opens that file's change).
  const totalAdded = safeDiffs.reduce((n, d) => n + d.added, 0)
  const totalRemoved = safeDiffs.reduce((n, d) => n + d.removed, 0)

  const canRevertFile = Boolean(filePath && taskId && (safeName === 'edit_file' || safeName === 'write_file' || safeName === 'edit_many'))

  const handleRevertSingleFile = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!taskId || !filePath || reverting) return
    setReverting(true)
    try {
      const res = await codexa.revertGeneration(taskId, { file: filePath })
      if (res.ok) {
        setReverted(true)
        pushToast(`Reverted changes to ${basename(filePath)}`, 'info')
      } else {
        pushToast(res.message || 'File revert failed', 'error')
      }
    } catch (err) {
      pushToast(`Revert failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      setReverting(false)
    }
  }

  return (
    <div className={`cdx-row cdx-row--tool ${item.isError ? 'error' : ''} ${canOpen ? 'cdx-row--openable' : ''}`}>
      <button
        className="cdx-row__line"
        onClick={() => {
          if (filePath && onOpenFile) onOpenFile(filePath, changedLine, taskId)
          if (hasDetail) setOpen((v) => !v)
        }}
        aria-expanded={open}
        data-nodetail={!hasDetail && !canOpen}
        title={canOpen ? (hasDiff ? 'Open the changed file' : 'Open in editor') : undefined}
      >
        {pending && <Loader2 size={12} className="cdx-spin cdx-row__spin" />}
        {!pending && isMultiFile && <Files size={12} className="cdx-row__fileicon" />}
        {!pending && !isMultiFile && hasDiff && <GitCompareArrows size={12} className="cdx-row__difficon" />}
        {!pending && !isMultiFile && !hasDiff && canOpen && <FileCode2 size={12} className="cdx-row__fileicon" />}
        <span className="cdx-row__verb">{verb}</span>
        {target && <span className="cdx-row__target">{target}</span>}
        {safeDiffs.length > 0 &&
          (safeDiffs.length === 1 ? (
            <DiffBadge
              added={safeDiffs[0]?.added ?? 0}
              removed={safeDiffs[0]?.removed ?? 0}
              path={safeDiffs[0]?.path ?? ''}
              toolId={item.toolId}
              onShowDiff={onShowDiff}
              taskId={taskId}
            />
          ) : (
            // A batch: the row carries the total, each file carries its own.
            <DiffBadge added={totalAdded} removed={totalRemoved} path="" toolId={item.toolId} onShowDiff={onShowDiff} taskId={taskId} />
          ))}
        {canRevertFile && !pending && (
          <span
            role="button"
            className="cdx-row__revert-badge"
            style={{
              marginLeft: 'auto',
              fontSize: 10,
              padding: '2px 6px',
              borderRadius: 4,
              background: reverted ? 'rgba(34, 197, 94, 0.2)' : 'rgba(255, 255, 255, 0.08)',
              color: reverted ? '#22c55e' : 'var(--cdx-text-muted)',
              cursor: reverted ? 'default' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3
            }}
            onClick={(e) => {
              e.stopPropagation()
              if (!reverted) void handleRevertSingleFile(e)
            }}
            title={reverted ? 'Reverted' : `Restore ${basename(filePath ?? '')} to previous state`}
          >
            {reverting ? <Loader2 size={10} className="cdx-spin" /> : <Undo2 size={10} />}
            <span>{reverting ? 'Reverting…' : reverted ? 'Reverted' : 'Revert file'}</span>
          </span>
        )}
      </button>
      {open && (
        <div className="cdx-row__detail">
          {isMultiFile ? (
            <ul className="cdx-row__files">
              {multiPaths.map((p, i) => {
                // Each file in a batch carries ITS OWN counts — clicking one
                // opens that file's change.
                const d = safeDiffs.find((x) => x.path === p)
                return (
                  <li key={`${p}-${i}`} className="cdx-row__file">
                    <FileCode2 size={11} className="cdx-row__file-ic" />
                    <span className="cdx-row__file-name">{basename(p)}</span>
                    {dirOf(p) && <span className="cdx-row__file-dir">{dirOf(p)}</span>}
                    {d && (
                      <DiffBadge
                        added={d.added}
                        removed={d.removed}
                        path={d.path}
                        toolId={item.toolId}
                        onShowDiff={onShowDiff}
                        taskId={taskId}
                      />
                    )}
                  </li>
                )
              })}
            </ul>
          ) : (
            Object.keys(safeInput).length > 0 && (
              <pre className="cdx-row__code">{previewToolInput(safeInput)}</pre>
            )
          )}
          {item.result !== undefined && item.result !== '' && (
            <pre className="cdx-row__result">{item.result}</pre>
          )}
          {item.images && item.images.length > 0 && (
            <div className="cdx-row__images">
              {item.images.map((src, i) => (
                <img
                  key={`${src.slice(0, 48)}-${i}`}
                  src={src}
                  alt={`Tool output ${i + 1}`}
                  title="Click to view"
                  onClick={() => openImage(src)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
})

/**
 * The `+N / -M` badge. It is a BUTTON: clicking it opens the REAL change (the
 * code workspace's diff view), so the owner sees WHAT changed instead of only
 * how much.
 */
function DiffBadge({
  added,
  removed,
  path,
  toolId,
  onShowDiff,
  taskId
}: {
  added: number
  removed: number
  path: string
  toolId?: string
  onShowDiff?: (path: string, toolId?: string, taskId?: string) => void
  taskId?: string
}) {
  const body = (
    <>
      {added > 0 && <span className="cdx-row__add">+{added}</span>}
      {removed > 0 && <span className="cdx-row__del">-{removed}</span>}
    </>
  )
  if (!onShowDiff || !path) return <span className="cdx-row__diff">{body}</span>
  return (
    <button
      type="button"
      className="cdx-row__diff cdx-row__diff--action"
      title={`Show what changed in ${basename(path)}`}
      onClick={(e) => {
        e.stopPropagation()
        onShowDiff(path, toolId, taskId)
      }}
    >
      {body}
    </button>
  )
}

/**
 * Back-compat alias: `ToolRow` was the card's name when it lived in
 * `MessageList`. New code imports `ToolCard`; the alias keeps existing
 * importers working until they migrate.
 */
export const ToolRow = ToolCard


