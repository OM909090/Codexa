/**
 * Humanize a desktop_* tool call into a short label for the background
 * live-tracks panel. Pure so it can be unit-tested; the hook feeds it the
 * existing agent:event tool_call {name, input}. Returns null for non-desktop
 * tools so the panel only logs desktop-control actions.
 */
const coord = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : '?')

function clip(s: string, max: number): string {
  const clean = s.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

export function desktopActionLabel(name: string, input: Record<string, unknown> = {}): string | null {
  if (typeof name !== 'string' || !name.startsWith('desktop_')) return null
  switch (name) {
    case 'desktop_click':
      return `${input.double ? 'Double-click' : 'Click'} (${coord(input.x)}, ${coord(input.y)})`
    case 'desktop_move':
      return `Move → (${coord(input.x)}, ${coord(input.y)})`
    case 'desktop_drag':
      return `Drag → (${coord(input.toX)}, ${coord(input.toY)})`
    case 'desktop_scroll':
      return `Scroll ${typeof input.amount === 'number' ? (input.amount >= 0 ? 'down' : 'up') : ''}`.trim()
    case 'desktop_type':
      return typeof input.text === 'string' ? `Type "${clip(input.text, 40)}"` : 'Type'
    case 'desktop_key':
      return typeof input.key === 'string' ? `Key ${clip(input.key, 24)}` : 'Key'
    case 'desktop_screenshot':
      return typeof input.window === 'string' && input.window ? `Screenshot "${clip(input.window, 28)}"` : 'Screenshot'
    case 'desktop_focus_window':
      return `Focus "${typeof input.name === 'string' ? clip(input.name, 28) : ''}"`
    case 'desktop_list_windows':
      return 'List windows'
    case 'desktop_active_window':
      return 'Active window'
    case 'desktop_snapshot':
      return 'Snapshot elements'
    case 'desktop_cursor_position':
      return 'Cursor position'
    case 'desktop_wait':
      return 'Wait'
    case 'desktop_control_mode':
      return typeof input.mode === 'string' ? `Mode → ${input.mode}` : 'Check mode'
    default:
      return name.replace(/^desktop_/, '').replace(/_/g, ' ')
  }
}
