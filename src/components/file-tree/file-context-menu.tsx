import { useRef, useEffect } from 'react'
import { FilePlus, FolderPlus, Pencil, Trash2, Copy, Scissors, ClipboardPaste } from 'lucide-react'
import { cn } from '@/lib/utils'

interface FileContextMenuProps {
  x: number
  y: number
  onClose: () => void
  onNewFile: () => void
  onNewFolder: () => void
  onRename: () => void
  onDelete: () => void
  isDirectory?: boolean
}

export function FileContextMenu({
  x, y, onClose, onNewFile, onNewFolder, onRename, onDelete, isDirectory,
}: FileContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', handler)
    document.addEventListener('keydown', keyHandler)
    return () => {
      document.removeEventListener('mousedown', handler)
      document.removeEventListener('keydown', keyHandler)
    }
  }, [onClose])

  const adjustedX = Math.min(x, window.innerWidth - 200)
  const adjustedY = Math.min(y, window.innerHeight - 260)

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="File actions"
      className="fixed z-[100] bg-popover border border-border rounded-lg shadow-xl py-1 min-w-[180px]"
      style={{ left: adjustedX, top: adjustedY }}
    >
      <MenuItem icon={<FilePlus className="size-3.5" />} label="New File" shortcut="Ctrl+N" onClick={onNewFile} />
      {isDirectory && (
        <MenuItem icon={<FolderPlus className="size-3.5" />} label="New Folder" shortcut="Ctrl+Shift+N" onClick={onNewFolder} />
      )}
      <div className="border-t border-border my-1" />
      <MenuItem icon={<Pencil className="size-3.5" />} label="Rename" shortcut="F2" onClick={onRename} />
      <MenuItem icon={<Scissors className="size-3.5" />} label="Cut" shortcut="Ctrl+X" disabled />
      <MenuItem icon={<Copy className="size-3.5" />} label="Copy" shortcut="Ctrl+C" disabled />
      <MenuItem icon={<ClipboardPaste className="size-3.5" />} label="Paste" shortcut="Ctrl+V" disabled />
      <div className="border-t border-border my-1" />
      <MenuItem
        icon={<Trash2 className="size-3.5" />}
        label="Delete"
        shortcut="Del"
        onClick={onDelete}
        danger
      />
    </div>
  )
}

function MenuItem({
  icon, label, shortcut, onClick, disabled, danger,
}: {
  icon: React.ReactNode
  label: string
  shortcut?: string
  onClick?: () => void
  disabled?: boolean
  danger?: boolean
}) {
  return (
    <button
      role="menuitem"
      className={cn(
        'w-full flex items-center gap-2 px-3 py-1.5 text-xs transition-colors text-left',
        disabled
          ? 'opacity-40 cursor-default'
          : danger
            ? 'hover:bg-destructive/10 text-destructive cursor-pointer'
            : 'hover:bg-accent cursor-pointer'
      )}
      onClick={!disabled ? onClick : undefined}
      tabIndex={disabled ? -1 : 0}
    >
      <span className="shrink-0">{icon}</span>
      <span className="flex-1">{label}</span>
      {shortcut && <span className="text-[10px] text-muted-foreground">{shortcut}</span>}
    </button>
  )
}
