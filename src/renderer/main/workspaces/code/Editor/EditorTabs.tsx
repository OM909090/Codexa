import { useEditorStore, type OpenFile } from '../stores/editorStore'
import { basename, extname } from '../../../../../shared/path-utils'

const LANG_COLORS: Record<string, string> = {
  '.ts': '#3178c6',
  '.tsx': '#3178c6',
  '.js': '#f7df1e',
  '.jsx': '#f7df1e',
  '.py': '#3776ab',
  '.rs': '#dea584',
  '.go': '#00add8',
  '.json': '#a8b9cc',
  '.md': '#519aba',
  '.css': '#1572b6',
  '.html': '#e34c26',
  '.sh': '#4eaa25',
  '.yaml': '#cb171e',
  '.yml': '#cb171e',
}

function getFileColor(name: string): string {
  const ext = extname(name).toLowerCase()
  return LANG_COLORS[ext] ?? '#889696'
}

function CloseIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  )
}

function PinIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 17v5" />
      <path d="M9 11V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v7" />
      <path d="M5 11h14" />
    </svg>
  )
}

export function EditorTabs() {
  const { openFiles, activeFilePath, pinnedTabs, setActiveFile, closeFile, pinTab, unpinTab } = useEditorStore()

  if (openFiles.length === 0) return null

  const sorted = [...openFiles].sort((a, b) => {
    const aPinned = pinnedTabs.includes(a.path)
    const bPinned = pinnedTabs.includes(b.path)
    if (aPinned && !bPinned) return -1
    if (!aPinned && bPinned) return 1
    return 0
  })

  return (
    <div className="editor-tabs" role="tablist" aria-label="Open files">
      {sorted.map((file) => (
        <FileTab
          key={file.path}
          file={file}
          active={file.path === activeFilePath}
          pinned={pinnedTabs.includes(file.path)}
          onClick={() => setActiveFile(file.path)}
          onClose={() => closeFile(file.path)}
          onPin={() => pinnedTabs.includes(file.path) ? unpinTab(file.path) : pinTab(file.path)}
        />
      ))}
    </div>
  )
}

function FileTab({ file, active, pinned, onClick, onClose, onPin }: {
  file: OpenFile
  active: boolean
  pinned: boolean
  onClick: () => void
  onClose: () => void
  onPin: () => void
}) {
  const fileColor = getFileColor(file.name)

  return (
    <div
      className={`etab ${active ? 'active' : ''} ${pinned ? 'pinned' : ''}`}
      onClick={onClick}
      onContextMenu={(e) => { e.preventDefault(); onPin() }}
      role="tab"
      aria-selected={active}
      aria-label={`${basename(file.path)}${pinned ? ' (pinned)' : ''}${file.isDirty ? ' (unsaved)' : ''}`}
      tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick() } }}
    >
      {/* File type indicator dot */}
      <span
        style={{
          width: 6,
          height: 6,
          borderRadius: '50%',
          background: fileColor,
          flexShrink: 0,
          opacity: 0.8,
        }}
        aria-hidden="true"
      />
      <span className="etab-name">{basename(file.path)}</span>
      {file.isDirty ? (
        <span className="etab-dirty" aria-label="Unsaved changes" />
      ) : null}
      {pinned ? (
        <span className="etab-pin" aria-label="Pinned">
          <PinIcon />
        </span>
      ) : (
        <button
          className="etab-close"
          onClick={(e) => { e.stopPropagation(); onClose() }}
          title="Close"
          aria-label={`Close ${basename(file.path)}`}
        >
          <CloseIcon />
        </button>
      )}
    </div>
  )
}
