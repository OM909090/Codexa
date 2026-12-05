import { Modal } from './Modal'
import { Button } from './Button'
import { SHORTCUTS, effectiveShortcut, formatShortcut, formatShortcutById, type ShortcutBinding } from '../lib/shortcuts'
import './HelpModal.css'

interface HelpModalProps {
  open: boolean
  onClose: () => void
  /** The remapped command-palette binding from settings (default Ctrl/Cmd+K when absent). */
  paletteBinding?: ShortcutBinding | null
}

/**
 * Real Help, opened from the Sidebar Help button and from the command
 * palette ("View keyboard shortcuts"). Previously Help just opened the
 * command palette, so there was nowhere to read what the app does or which
 * shortcuts exist. Everything listed here is a feature that exists in the
 * app; nothing is invented.
 *
 * The shared Radix Modal provides the focus trap, Escape to close, and
 * focus return; the heading is the Modal title.
 */
export function HelpModal({ open, onClose, paletteBinding }: HelpModalProps) {
  // The effective palette binding, so Help shows the remapped shortcut —
  // the same def the App keydown handler fires on. Every other row is the
  // fixed built-in (only the palette is remappable so far).
  const palette = effectiveShortcut('palette', paletteBinding ? { palette: paletteBinding } : undefined)
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Help"
      description="What Codexa does, where things live, and the keyboard shortcuts."
      size="lg"
      footer={
        <Button variant="solid" size="sm" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="cdx-help">
        <section className="cdx-help__section" aria-labelledby="cdx-help-views">
          <h3 id="cdx-help-views">Getting around</h3>
          <p>
            The sidebar lists the main views: Assistant, Code, Telegram, and
            WhatsApp, plus Knowledge, Marketplace, Control Room, and Settings.
            You can also jump with the command palette (
            <kbd className="cdx-help__kbd">{formatShortcut(palette)}</kbd>) and pick
            “Go to…” from there.
          </p>
        </section>

        <section className="cdx-help__section" aria-labelledby="cdx-help-chat">
          <h3 id="cdx-help-chat">Chatting with the agent</h3>
          <p>
            Type your request in the composer at the bottom of the Assistant,
            Code, Telegram, or WhatsApp view and press Send. “New Task” in the
            sidebar (or <kbd className="cdx-help__kbd">{formatShortcutById('new-task')}</kbd>)
            starts a fresh session. The “Island” button in the sidebar
            minimises the app to the small floating island window.
          </p>
        </section>

        <section className="cdx-help__section" aria-labelledby="cdx-help-sessions">
          <h3 id="cdx-help-sessions">Finding past sessions</h3>
          <p>
            The search box at the top of the sidebar session list searches
            session titles, workspaces, and dates. The Sessions panel on the
            Dashboard searches message text as well. From the command palette,
            “Search sessions” opens the Dashboard and focuses that search.
            Session rows can be pinned, archived, renamed, or deleted.
          </p>
        </section>

        <section className="cdx-help__section" aria-labelledby="cdx-help-settings">
          <h3 id="cdx-help-settings">Settings</h3>
          <p>
            Settings lives in the sidebar (or{' '}
            <kbd className="cdx-help__kbd">{formatShortcutById('settings')}</kbd>). That is
            where the theme (Dark / Light / System), accent colour, provider
            and model, voice, and Telegram / WhatsApp bridges are configured.
          </p>
        </section>

        <section className="cdx-help__section" aria-labelledby="cdx-help-shortcuts">
          <h3 id="cdx-help-shortcuts">Keyboard shortcuts</h3>
          <p>
            Shortcuts do not fire while you are typing in a text field — except
            the command palette, which you can always open with{' '}
            <kbd className="cdx-help__kbd">{formatShortcut(palette)}</kbd>. Press{' '}
            <kbd className="cdx-help__kbd">Escape</kbd> to close a dialog, the
            palette, or a drawer. The command palette shortcut can be changed
            in Settings › Shortcuts; the other shortcuts are fixed for now.
          </p>
          <table className="cdx-help__table">
            <thead>
              <tr>
                <th scope="col">Shortcut</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {SHORTCUTS.map((s) => {
                const def = s.id === 'palette' ? palette : s
                return (
                  <tr key={s.id}>
                    <td>
                      <kbd className="cdx-help__kbd">{formatShortcut(def)}</kbd>
                    </td>
                    <td>{s.description}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </section>
      </div>
    </Modal>
  )
}
