import type { DesktopElement } from '../../contracts'
import type { CuaScreenSize } from './cuaProtocol'

/**
 * Parse the accessibility (AT-SPI) elements out of a cua-driver
 * `get_desktop_state` / `get_window_state` response into our normalized
 * {@link DesktopElement}[].
 *
 * DEFENSIVE + TOLERANT by design: cua-driver's exact AX field names vary by
 * version/platform, so this accepts the common variants — role (`role` /
 * `role_name` / `type` / `control_type`), name (`name` / `label` / `title` /
 * `text` / `value` / `description`), and bounds (`bounds` / `bbox` / `rect` /
 * `frame`) in several coordinate shapes ({x,y,width,height}, {x,y,w,h},
 * [x,y,w,h], {left,top,right,bottom}, or position+size). It also FLATTENS a
 * nested tree (children under `children`/`nodes`/`elements`). Anything that
 * can't become a usably-bounded, named-or-roled node is dropped — so a schema
 * mismatch yields an EMPTY list (the caller then falls back to windows), never
 * garbage clicks. `sampleKeys` exposes the first raw node's keys so the real
 * field names can be mapped from a one-time debug log if the driver differs.
 */

const INTERACTABLE_ROLE =
  /(button|link|menu|item|tab|checkbox|radio|switch|text|entry|field|combo|list|option|slider|spin|toggle|icon|cell|tree|heading|label)/i

interface RawBounds {
  x: number
  y: number
  width: number
  height: number
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))

function asNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** Extract a pixel bounds rect from the many shapes AX payloads use. */
function readBounds(node: Record<string, unknown>): RawBounds | null {
  const raw = node.bounds ?? node.bbox ?? node.rect ?? node.frame ?? node.box
  if (Array.isArray(raw) && raw.length >= 4) {
    const x = asNum(raw[0])
    const y = asNum(raw[1])
    const w = asNum(raw[2])
    const h = asNum(raw[3])
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) return { x, y, width: w, height: h }
    return null
  }
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>
    const x = asNum(r.x) ?? asNum(r.left)
    const y = asNum(r.y) ?? asNum(r.top)
    let w = asNum(r.width) ?? asNum(r.w)
    let h = asNum(r.height) ?? asNum(r.h)
    const right = asNum(r.right)
    const bottom = asNum(r.bottom)
    if (w === undefined && x !== undefined && right !== undefined) w = right - x
    if (h === undefined && y !== undefined && bottom !== undefined) h = bottom - y
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) return { x, y, width: w, height: h }
  }
  const pos = node.position ?? node.location
  const size = node.size
  if (pos && typeof pos === 'object' && size && typeof size === 'object') {
    const p = pos as Record<string, unknown>
    const s = size as Record<string, unknown>
    const x = asNum(p.x)
    const y = asNum(p.y)
    const w = asNum(s.width) ?? asNum(s.w)
    const h = asNum(s.height) ?? asNum(s.h)
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) return { x, y, width: w, height: h }
  }
  return null
}

function readRole(node: Record<string, unknown>): string {
  for (const k of ['role', 'role_name', 'roleName', 'type', 'control_type', 'controlType']) {
    const v = node[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function readName(node: Record<string, unknown>): string {
  for (const k of ['name', 'label', 'title', 'text', 'value', 'description', 'aria_label']) {
    const v = node[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/** Flatten a possibly-nested AX node list (children under common keys). Bounded
 *  by depth and total node count so a pathological tree can't hang the parse. */
function flatten(nodes: unknown, out: Record<string, unknown>[], depth = 0): void {
  if (!Array.isArray(nodes) || depth > 40 || out.length > 4000) return
  for (const n of nodes) {
    if (n && typeof n === 'object') {
      const node = n as Record<string, unknown>
      out.push(node)
      const kids = node.children ?? node.child ?? node.nodes ?? node.elements
      if (Array.isArray(kids)) flatten(kids, out, depth + 1)
    }
  }
}

/** Pull the element list out of a state response under the common keys. */
function extractNodeList(state: unknown): unknown {
  if (Array.isArray(state)) return state
  if (state && typeof state === 'object') {
    const s = state as Record<string, unknown>
    return s.elements ?? s.ax_tree ?? s.axTree ?? s.accessibility ?? s.tree ?? s.nodes ?? s.a11y ?? null
  }
  return null
}

export interface ParseCuaElementsResult {
  elements: DesktopElement[]
  /** Keys of the first raw node (for a one-time debug log to ease field mapping). */
  sampleKeys: string[]
}

export function parseCuaElements(
  state: unknown,
  size: CuaScreenSize,
  opts: { max?: number } = {}
): ParseCuaElementsResult {
  const max = Math.max(1, Math.min(opts.max ?? 100, 400))
  const w = size.width || 1
  const h = size.height || 1
  const raw: Record<string, unknown>[] = []
  flatten(extractNodeList(state), raw)
  const sampleKeys = raw[0] ? Object.keys(raw[0]) : []
  const out: DesktopElement[] = []
  for (const node of raw) {
    const b = readBounds(node)
    if (!b || b.width <= 0 || b.height <= 0) continue
    // Off-screen? Skip. Full-frame container (window/panel)? Not a target, skip.
    if (b.x + b.width <= 0 || b.y + b.height <= 0 || b.x >= w || b.y >= h) continue
    if ((b.width * b.height) / (w * h) >= 0.9) continue
    const role = readRole(node)
    const name = readName(node)
    if (!role && !name) continue // no way to identify it — unusable
    // Keep interactable roles, or anything with a name (labels give the model
    // context/anchors); drop non-interactable, nameless structural nodes.
    if (role && !INTERACTABLE_ROLE.test(role) && !name) continue
    out.push({
      ref: out.length,
      role: role || 'element',
      label: name,
      center: { x: clamp01((b.x + b.width / 2) / w), y: clamp01((b.y + b.height / 2) / h) },
      bounds: { x: clamp01(b.x / w), y: clamp01(b.y / h), width: clamp01(b.width / w), height: clamp01(b.height / h) }
    })
    if (out.length >= max) break
  }
  return { elements: out, sampleKeys }
}
