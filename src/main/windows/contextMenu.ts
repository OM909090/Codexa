import { Menu, clipboard, type BrowserWindow, type ContextMenuParams, type MenuItemConstructorOptions } from 'electron'

/**
 * A compact, native right-click menu for the app: the standard clipboard actions
 * (Cut / Copy / Paste / Select All) on editable fields, Copy on a selection, and
 * Copy Link on a link. Kept minimal on purpose — only the items that make sense
 * for what was clicked are shown, so there is no bloated menu.
 *
 * Clipboard actions run as Electron ROLES (webContents.cut/copy/paste), which
 * operate on the focused element in the sandboxed renderer without needing any
 * extra IPC surface. A separate "Paste as plain text" is offered when there is
 * text on the clipboard so pasting never drags styling in.
 */
export function attachContextMenu(win: BrowserWindow): void {
  win.webContents.on('context-menu', (_e, params: ContextMenuParams) => {
    const items = buildTemplate(params)
    if (items.length === 0) return
    const menu = Menu.buildFromTemplate(items)
    menu.popup({ window: win })
  })
}

/** Build only the relevant items for what was right-clicked. */
function buildTemplate(params: ContextMenuParams): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = []
  const flags = params.editFlags
  const hasSelection = params.selectionText.trim().length > 0
  const clipboardHasText = clipboard.readText().length > 0

  if (params.isEditable) {
    items.push({ role: 'cut', enabled: flags.canCut })
    items.push({ role: 'copy', enabled: flags.canCopy && hasSelection })
    items.push({ role: 'paste', enabled: flags.canPaste })
    if (flags.canPaste && clipboardHasText) {
      items.push({ role: 'pasteAndMatchStyle', label: 'Paste as Plain Text', enabled: true })
    }
    items.push({ type: 'separator' })
    items.push({ role: 'selectAll', enabled: flags.canSelectAll })
  } else if (hasSelection) {
    // Read-only text: offer Copy (and Copy Link when the selection is a link).
    items.push({ role: 'copy', enabled: flags.canCopy })
  }

  if (params.linkURL) {
    if (items.length > 0) items.push({ type: 'separator' })
    items.push({
      label: 'Copy Link Address',
      click: () => clipboard.writeText(params.linkURL)
    })
  }

  return items
}
