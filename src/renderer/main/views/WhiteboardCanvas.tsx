import { Tldraw, getSnapshot, loadSnapshot, toRichText, type Editor, type TLShapePartial } from 'tldraw'
import 'tldraw/tldraw.css'
import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite'
import type { WorkspaceId, WhiteboardDrawSpec } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { registerWhiteboardEditor } from './whiteboardRegistry'
import { swallow } from '@shared/swallow'

/**
 * tldraw's UI icons/fonts are otherwise fetched from its CDN, which the app's
 * strict CSP blocks — that leaves a blank toolbar and dead zoom controls.
 * Resolving them through Vite (`?url` imports) bundles the assets locally so
 * they load from `'self'` and satisfy the CSP. Built once at module scope so we
 * never recompute the URL map on every render.
 */
let assetUrls: ReturnType<typeof getAssetUrlsByImport> | undefined
try {
  // Pass an IDENTITY formatter. tldraw's default `formatAssetUrl` prepends '/'
  // to any URL that isn't http(s)/data:, which mangles the `import.meta.url`-
  // resolved `file://` URLs of a PACKAGED build into `/file:///…/0_merged.svg`
  // → 404 → blank toolbar icons + empty style swatches. (The dev http origin is
  // exempt from that rewrite, so the bug only shows in the built app.) Returning
  // the URLs verbatim keeps them correct for BOTH the dev server and file://.
  assetUrls = getAssetUrlsByImport((url) => url)
} catch {
  // If asset resolution ever throws, fall back to tldraw's defaults so the
  // canvas ALWAYS mounts (icons may be sparse, but the board still works).
  assetUrls = undefined
}

/** tldraw color names allowed for agent-drawn nodes (others fall back to blue). */
const WB_COLORS = new Set([
  'black', 'grey', 'light-violet', 'violet', 'blue', 'light-blue',
  'yellow', 'orange', 'green', 'light-green', 'light-red', 'red', 'white'
])
/** tldraw geo kinds allowed for agent-drawn nodes (others fall back to rectangle). */
const WB_GEOS = new Set([
  'rectangle', 'ellipse', 'diamond', 'triangle', 'hexagon', 'cloud', 'star', 'oval', 'rhombus'
])

/** Fire-and-forget structured log to the main-process sink so a draw failure is
 *  VISIBLE — the board silently swallowing shape-validation errors is exactly
 *  what hid the earlier "draws OK but stays blank" bug. Never throws. */
function logWb(event: string, fields?: Record<string, unknown>): void {
  try {
    if (hasBridge && typeof codexa.logClient === 'function') {
      // eslint-disable-next-line no-restricted-syntax -- SILENT-OK: logging the log path recurses
      void codexa.logClient('whiteboard', event, fields).catch(() => undefined)
    }
  } catch (err) {
    // SILENT-OK (Wave 2.4): this wraps the log-forwarding call itself, so routing
    // the failure through swallow() would recurse into the same sink.
    void err
  }
}

/** tldraw rich-text doc for a label, or null when the helper is unavailable. */
function richTextOrNull(text: string): unknown {
  try {
    return typeof toRichText === 'function' ? toRichText(text) : null
  } catch {
    return null
  }
}

/**
 * Create ONE geo box, trying the label formats different tldraw builds accept
 * (richText → plain text → no label). A single prop-shape mismatch therefore
 * can't blank the whole diagram, and the exact validation error is logged.
 * No `createShapeId` dependency — tldraw auto-assigns the id.
 */
function createGeoNode(
  editor: Editor,
  args: { x: number; y: number; w: number; h: number; geo: string; color: string; text: string }
): boolean {
  const core = { geo: args.geo, w: args.w, h: args.h, color: args.color, fill: 'none' }
  const rich = richTextOrNull(args.text)
  const variants: Array<Record<string, unknown>> = []
  if (rich) variants.push({ ...core, richText: rich })
  if (args.text) variants.push({ ...core, text: args.text })
  variants.push({ ...core })
  for (let i = 0; i < variants.length; i++) {
    try {
      editor.createShape({ type: 'geo', x: args.x, y: args.y, props: variants[i] } as unknown as TLShapePartial)
      return true
    } catch (err) {
      logWb('geo-create-failed', { variant: i, geo: args.geo, message: err instanceof Error ? err.message : String(err) })
    }
  }
  return false
}

/** Create ONE connector arrow between two box centers (point terminals), with
 *  the same label-format fallback + error logging as {@link createGeoNode}. */
function createArrow(editor: Editor, sx: number, sy: number, ex: number, ey: number, label?: string): boolean {
  const base = { start: { x: 0, y: 0 }, end: { x: ex - sx, y: ey - sy } }
  const rich = label ? richTextOrNull(label) : null
  const variants: Array<Record<string, unknown>> = []
  if (rich) variants.push({ ...base, richText: rich })
  if (label) variants.push({ ...base, text: label })
  variants.push({ ...base })
  for (let i = 0; i < variants.length; i++) {
    try {
      editor.createShape({ type: 'arrow', x: sx, y: sy, props: variants[i] } as unknown as TLShapePartial)
      return true
    } catch (err) {
      logWb('arrow-create-failed', { variant: i, message: err instanceof Error ? err.message : String(err) })
    }
  }
  return false
}

/**
 * Turn an agent {@link WhiteboardDrawSpec} into real, editable tldraw shapes on
 * the CURRENT board — geo boxes for nodes, arrows for edges — so a diagram the
 * agent generates lands on the SAME canvas the user edits by hand (no MCP). Each
 * shape is created INDIVIDUALLY (not one all-or-nothing batch) with label-format
 * fallbacks, so one bad shape can't blank the board; every phase + failure is
 * logged. Shapes are 'user'-source changes, and the caller also saves explicitly.
 */
function applyDrawSpec(editor: Editor, spec: WhiteboardDrawSpec): void {
  try {
    const nodes = Array.isArray(spec?.nodes) ? spec.nodes : []
    const edges = Array.isArray(spec?.edges) ? spec.edges : []
    logWb('draw-apply', { nodes: nodes.length, edges: edges.length, mode: spec?.mode ?? 'append' })
    if (nodes.length === 0) return

    if (spec.mode === 'replace') {
      try {
        const existing = [...editor.getCurrentPageShapeIds()]
        if (existing.length) editor.deleteShapes(existing)
      } catch (err) {
        logWb('clear-failed', { message: err instanceof Error ? err.message : String(err) })
      }
    }

    const DEF_W = 200
    const DEF_H = 90
    const GAP_X = 90
    const GAP_Y = 80
    const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)))

    // Map each logical node id → its box, so edges can be drawn center-to-center.
    const box = new Map<string, { x: number; y: number; w: number; h: number }>()
    let placed = 0
    nodes.forEach((n, i) => {
      const w = typeof n.w === 'number' && n.w >= 40 ? n.w : DEF_W
      const h = typeof n.h === 'number' && n.h >= 30 ? n.h : DEF_H
      const x = typeof n.x === 'number' ? n.x : (i % cols) * (DEF_W + GAP_X)
      const y = typeof n.y === 'number' ? n.y : Math.floor(i / cols) * (DEF_H + GAP_Y)
      box.set(String(n.id), { x, y, w, h })
      const geo = typeof n.shape === 'string' && WB_GEOS.has(n.shape) ? n.shape : 'rectangle'
      const color = typeof n.color === 'string' && WB_COLORS.has(n.color) ? n.color : 'blue'
      if (createGeoNode(editor, { x, y, w, h, geo, color, text: String(n.text ?? '') })) placed++
    })

    let connectors = 0
    for (const e of edges) {
      const a = box.get(String(e?.from))
      const b = box.get(String(e?.to))
      if (!a || !b) continue
      if (createArrow(editor, a.x + a.w / 2, a.y + a.h / 2, b.x + b.w / 2, b.y + b.h / 2, typeof e.text === 'string' ? e.text : undefined)) {
        connectors++
      }
    }

    logWb('draw-done', { placed, connectors, requestedNodes: nodes.length, requestedEdges: edges.length })

    try {
      editor.zoomToFit()
    } catch (err) {
      swallow(err, 'whiteboard.zoom_failed')
    }
  } catch (err) {
    logWb('draw-crash', { message: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * The actual tldraw canvas, isolated in its own module so {@link WhiteboardPane}
 * can code-split it via React.lazy — the tldraw bundle (and its CSS) is large
 * and must not weigh down the initial renderer chunk, and a lazy import lets a
 * load failure degrade gracefully instead of crashing the whole view.
 *
 * The board is backed by a per-workspace `whiteboard.tldr` FILE (the shared
` * source of truth). It:
 *   • HYDRATES from that file on mount (so an existing diagram shows up),
 *   • reloads LIVE whenever the file changes on disk — so a diagram the agent
 *     draws (tldraw MCP server / file tools) builds up step-by-step in front of
 *     you, not just on reopen (`onWhiteboardChanged`), and
 *   • PERSISTS the user's own edits back to the file (debounced).
 * A short self-save guard stops our own write from echoing back as a reload,
 * and the camera is preserved across a live reload so the view never jumps.
 */
export default function WhiteboardCanvas({ workspace }: { workspace: WorkspaceId }) {
  return (
    <Tldraw
      assetUrls={assetUrls}
      onMount={(editor) => {
        registerWhiteboardEditor(workspace, editor)
        let disposed = false
        let saveTimer: ReturnType<typeof setTimeout> | undefined
        let lastSaveAt = 0

        const applySnapshot = (json: string, preserveCamera: boolean): void => {
          try {
            const snapshot = JSON.parse(json)
            const cam = preserveCamera ? editor.getCamera() : null
            loadSnapshot(editor.store, snapshot)
            // Restore the view so a live update doesn't yank the camera around.
            if (cam) editor.setCamera({ x: cam.x, y: cam.y, z: cam.z })
          } catch (err) {
            // Leaving the current board alone is right, but the user's SAVED board
            // then never loads and the canvas just looks empty — silent data loss
            // from the user's point of view.
            swallow(err, 'whiteboard.snapshot_parse_failed', { workspace }, 'warn')
          }
        }

        // Initial hydrate — only when the board is still empty, so a late load
        // can never clobber edits the user started during the async round-trip.
        if (hasBridge) {
          void codexa
            .loadWhiteboardDoc(workspace)
            .then((json) => {
              if (disposed || !json) return
              if (editor.getCurrentPageShapeIds().size > 0) return
              applySnapshot(json, false)
            })
            .catch((err) => swallow(err, 'whiteboard.doc_load_failed', { workspace, phase: 'init' }, 'warn'))
        }

        // Persist the user's edits back to the shared .tldr (debounced).
        const save = (): void => {
          if (!hasBridge) return
          try {
            lastSaveAt = Date.now()
            void codexa
              .saveWhiteboardDoc(workspace, JSON.stringify(getSnapshot(editor.store)))
              .catch((err) => swallow(err, 'whiteboard.doc_save_failed', { workspace }, 'warn'))
          } catch (err) {
            // Skipping the save silently DISCARDS the user's edits — the board looks
            // saved and comes back stale on reopen.
            swallow(err, 'whiteboard.snapshot_failed', { workspace }, 'warn')
          }
        }
        const unlisten = editor.store.listen(
          () => {
            if (saveTimer) clearTimeout(saveTimer)
            saveTimer = setTimeout(save, 800)
          },
          { source: 'user', scope: 'document' }
        )

        // LIVE: reload when the file changes on disk (the agent drawing), UNLESS
        // it's our own just-saved write echoing back. The reload isn't a 'user'
        // change, so it never re-triggers the save listener (no loop).
        const offChanged = hasBridge
          ? codexa.onWhiteboardChanged(({ workspace: changed }) => {
              if (disposed || changed !== workspace) return
              if (Date.now() - lastSaveAt < 1200) return
              void codexa
                .loadWhiteboardDoc(workspace)
                .then((json) => {
                  if (!disposed && json) applySnapshot(json, true)
                })
                .catch((err) =>
                  swallow(err, 'whiteboard.doc_load_failed', { workspace, phase: 'reload' }, 'warn')
                )
            })
          : undefined

        // AGENT DRAW (unified, no MCP): the whiteboard_draw tool buffers a spec
        // in main and pokes; create real editable shapes on THIS board. Pull on
        // mount too, since the poke almost always fires before this lazy canvas
        // has finished mounting (the pane is revealed by the same tool call).
        //
        // FULLY GUARDED: these bridge methods are newer than the rest, so under a
        // preload/version skew (e.g. the renderer hot-reloaded but the preload
        // didn't) they can be undefined. A throw here would take the WHOLE canvas
        // down via the pane's error boundary, so every access is defensive — the
        // manual board MUST keep working even if agent-draw can't wire up.
        const canDraw = hasBridge && typeof codexa.pullWhiteboardDraw === 'function'
        const drawPending = (): void => {
          if (!canDraw) return
          try {
            void codexa
              .pullWhiteboardDraw(workspace)
              .then((specs) => {
                if (disposed || !Array.isArray(specs) || specs.length === 0) return
                logWb('draw-pull', { workspace, specs: specs.length })
                for (const spec of specs) applyDrawSpec(editor, spec)
                save() // persist immediately — don't wait on the debounced 'user' listener
              })
              .catch((err) => logWb('draw-pull-failed', { message: err instanceof Error ? err.message : String(err) }))
          } catch (err) {
            // The manual board still works, but the agent's `whiteboard_draw` output
            // never appears — which is exactly the "draws OK but stays blank" class
            // of bug this file's own comments warn about.
            swallow(err, 'whiteboard.draw_pull_unavailable', { workspace }, 'warn')
          }
        }
        drawPending()
        let offDraw: (() => void) | undefined
        if (canDraw && typeof codexa.onWhiteboardDraw === 'function') {
          try {
            offDraw = codexa.onWhiteboardDraw(({ workspace: changed }) => {
              if (disposed || changed !== workspace) return
              drawPending()
            })
          } catch {
            offDraw = undefined
          }
        }

        return () => {
          disposed = true
          if (saveTimer) clearTimeout(saveTimer)
          unlisten()
          offChanged?.()
          offDraw?.()
          save() // flush the latest state on unmount (tab switch / nav away)
          registerWhiteboardEditor(workspace, null)
        }
      }}
    />
  )
}
