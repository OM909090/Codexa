import type { WorkspaceId, WhiteboardDrawSpec } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { IIngestionCoordinator } from '../../../knowledge/IngestionCoordinator'

/**
 * The subset of DocumentService the whiteboard tool needs — reading the shared
 * per-workspace `whiteboard.tldr`. Structural so tests can pass a fake.
 */
export interface WhiteboardTooling {
  readWhiteboard(ws?: WorkspaceId): Promise<string | null>
}

const MAX_LISTED = 80

function workspaceOf(input: Record<string, unknown>): WorkspaceId | undefined {
  return typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined
}

/**
 * Whiteboard perception tool. The whiteboard is a SHARED canvas: the agent draws
 * on it with `whiteboard_draw`, the USER edits it by hand with the full tldraw
 * tools, and both persist to the SAME per-workspace `whiteboard.tldr`. This tool
 * closes the loop by letting the agent READ BACK the current board — so it can
 * VERIFY what it drew, see what the user changed, and decide what to adjust, all
 * on the one shared space. Because the tool is named `whiteboard_*`, invoking it
 * also reveals the board (see AgentControlCoordinator), so the user is looking at
 * the same canvas the agent just read.
 */
/**
 * Sink the `whiteboard_draw` tool pushes a diagram spec into. Wired in
 * createBackend to buffer the spec per-workspace and poke the open canvas, which
 * creates editable tldraw shapes on the SAME board — unifying agent generation
 * with the manual canvas, with NO MCP server. Optional so callers/tests that
 * only need perception (whiteboard_read) pass nothing and get just that tool.
 */
export interface WhiteboardDrawSink {
  enqueue(ws: WorkspaceId | undefined, spec: WhiteboardDrawSpec): void
}

export function createWhiteboardTools(
  docs: WhiteboardTooling,
  draw?: WhiteboardDrawSink,
  ingestion?: IIngestionCoordinator | (() => IIngestionCoordinator | undefined)
): Tool[] {
  const getIngestion = () => (typeof ingestion === 'function' ? ingestion() : ingestion)
  const read: Tool = {
    name: 'whiteboard_read',
    description:
      'Read the current WHITEBOARD (the shared canvas the user can also edit by hand) and get a text ' +
      'summary of what is on it — shape kinds, their text labels, and positions. WHEN: to VERIFY a diagram ' +
      'you drew (via whiteboard_draw) actually landed, to see what the USER changed/added on the board, or ' +
      'before adjusting it so you build on the current state instead of guessing. The board is per-workspace ' +
      'and is the SAME file whiteboard_draw and the canvas read/write. RETURNS: a shape-by-shape summary, ' +
      'or a note that the board is empty.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      let json: string | null = null
      try {
        json = await docs.readWhiteboard(workspaceOf(input))
      } catch {
        json = null
      }
      if (!json) {
        return { text: 'The whiteboard is empty — nothing has been drawn on the shared canvas yet.' }
      }
      return { text: summarizeWhiteboard(json) }
    }
  }
  if (!draw) return [read]

  const drawTool: Tool = {
    name: 'whiteboard_draw',
    description:
      'DRAW a diagram directly onto the shared WHITEBOARD — the SAME canvas the user can edit by hand ' +
      '(no separate pane, no MCP server). Provide NODES (labelled boxes) and EDGES (arrows between them by ' +
      'node id); they become real, movable, editable tldraw shapes and the board opens automatically. WHEN: to ' +
      'plan or explain an architecture / flow / mind-map VISUALLY. Prefer this over a mermaid code block when ' +
      'you want an EDITABLE diagram the user can rearrange. Call whiteboard_read afterward to verify what landed ' +
      'or to build on the current state. mode:"replace" starts a fresh board; otherwise nodes are ADDED to it. ' +
      'Coordinates are optional (nodes are auto-laid-out in a grid when omitted).',
    workspaces: ['assistant', 'code'],
    destructive: false,
    parallelSafe: false,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional diagram title.' },
        mode: { type: 'string', enum: ['append', 'replace'], description: 'append (default) or replace the board.' },
        nodes: {
          type: 'array',
          description: 'Labelled boxes. Each: { id (referenced by edges), text (label), shape?, color?, x?, y?, w?, h? }.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              text: { type: 'string' },
              shape: { type: 'string', description: 'rectangle|ellipse|diamond|triangle|hexagon|cloud|star|oval|rhombus' },
              color: { type: 'string', description: 'blue|green|red|orange|yellow|violet|light-blue|grey|black|white|…' },
              x: { type: 'number' },
              y: { type: 'number' },
              w: { type: 'number' },
              h: { type: 'number' }
            },
            required: ['id', 'text']
          }
        },
        edges: {
          type: 'array',
          description: 'Arrows connecting nodes. Each: { from (node id), to (node id), text? (label) }.',
          items: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              text: { type: 'string' }
            },
            required: ['from', 'to']
          }
        }
      },
      required: ['nodes']
    },
    async run(input): Promise<ToolResult> {
      const ws = workspaceOf(input)
      if (!ws) {
        return { text: 'whiteboard_draw: no workspace context — cannot route the drawing to a canvas.', isError: true }
      }
      const spec = normalizeDrawSpec(input)
      if (spec.nodes.length === 0) {
        return { text: 'whiteboard_draw: provide at least one node, e.g. { "nodes": [{ "id": "a", "text": "Start" }] }.', isError: true }
      }
      draw.enqueue(ws, spec)

      // Archive diagram in unified sources (§8, E8)
      const ing = getIngestion()
      if (ing) {
        try {
          ing.ingest({
            eventId: `whiteboard:${ws}:${Date.now()}`,
            workspace: ws,
            sourceChannel: 'whiteboard',
            sourceType: 'diagram',
            content: `Whiteboard Diagram in ${ws}:\n${JSON.stringify(spec, null, 2)}`,
            timestamp: Date.now()
          })
        } catch {
          // best-effort
        }
      }

      const edgeCount = spec.edges?.length ?? 0
      return {
        text:
          `Drew ${spec.nodes.length} node(s) and ${edgeCount} connector(s) on the whiteboard (mode: ${spec.mode ?? 'append'}). ` +
          'The board is open and fully editable — the user can rearrange it. Call whiteboard_read to verify what landed.'
      }
    }
  }
  return [read, drawTool]
}

/**
 * Coerce arbitrary tool input into a safe {@link WhiteboardDrawSpec}: drop
 * malformed nodes/edges, cap counts, and keep only string/number fields, so the
 * renderer converter never sees garbage (and can't be made to build absurd
 * shape counts).
 */
function normalizeDrawSpec(input: Record<string, unknown>): WhiteboardDrawSpec {
  const rawNodes = Array.isArray(input.nodes) ? input.nodes : []
  const nodes = rawNodes
    .slice(0, 200)
    .map((n) => (n && typeof n === 'object' ? (n as Record<string, unknown>) : null))
    .filter((n): n is Record<string, unknown> => !!n && typeof n.id === 'string' && typeof n.text === 'string')
    .map((n) => ({
      id: n.id as string,
      text: n.text as string,
      ...(typeof n.shape === 'string' ? { shape: n.shape } : {}),
      ...(typeof n.color === 'string' ? { color: n.color } : {}),
      ...(typeof n.x === 'number' ? { x: n.x } : {}),
      ...(typeof n.y === 'number' ? { y: n.y } : {}),
      ...(typeof n.w === 'number' ? { w: n.w } : {}),
      ...(typeof n.h === 'number' ? { h: n.h } : {})
    }))
  const rawEdges = Array.isArray(input.edges) ? input.edges : []
  const edges = rawEdges
    .slice(0, 400)
    .map((e) => (e && typeof e === 'object' ? (e as Record<string, unknown>) : null))
    .filter((e): e is Record<string, unknown> => !!e && typeof e.from === 'string' && typeof e.to === 'string')
    .map((e) => ({
      from: e.from as string,
      to: e.to as string,
      ...(typeof e.text === 'string' ? { text: e.text } : {})
    }))
  const mode: 'append' | 'replace' = input.mode === 'replace' ? 'replace' : 'append'
  return {
    ...(typeof input.title === 'string' ? { title: input.title } : {}),
    mode,
    nodes,
    edges
  }
}

/**
 * Summarize a tldraw snapshot (`whiteboard.tldr` contents) into a human/agent
 * readable description of the board. Defensive: tldraw stores records in
 * `document.store` (or `store`); shapes are records whose `typeName` is
 * `'shape'`. Pure + tolerant of format drift, so it never throws on an
 * unexpected snapshot shape.
 */
export function summarizeWhiteboard(json: string): string {
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch {
    return 'The whiteboard snapshot could not be parsed (the board file may be mid-write).'
  }
  const shapes = shapeRecords(data)
  if (shapes.length === 0) return 'The whiteboard has no shapes yet (empty canvas).'

  const byKind = new Map<string, number>()
  const lines: string[] = []
  for (const s of shapes) {
    const kind = shapeKind(s)
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1)
    if (lines.length < MAX_LISTED) lines.push(`- ${describeShape(s, kind)}`)
  }
  const tally = [...byKind.entries()].map(([k, n]) => `${n} ${k}`).join(', ')
  const omitted = shapes.length - lines.length
  const more = omitted > 0 ? `\n… and ${omitted} more shape(s).` : ''
  return `The whiteboard has ${shapes.length} shape(s) (${tally}):\n${lines.join('\n')}${more}`
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function shapeRecords(data: any): any[] {
  const store = data?.document?.store ?? data?.store
  if (!store || typeof store !== 'object') return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (Object.values(store) as any[]).filter((r) => r && typeof r === 'object' && r.typeName === 'shape')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function shapeKind(s: any): string {
  const geo = typeof s?.props?.geo === 'string' ? s.props.geo : undefined
  if (geo) return geo // rectangle / ellipse / diamond / …
  return typeof s?.type === 'string' ? s.type : 'shape'
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function describeShape(s: any, kind: string): string {
  const text = shapeText(s?.props)
  const label = text ? ` "${clip(text, 60)}"` : ''
  const pos =
    typeof s?.x === 'number' && typeof s?.y === 'number' ? ` @(${Math.round(s.x)}, ${Math.round(s.y)})` : ''
  return `${kind}${label}${pos}`
}

/** Extract label text from a shape's props: plain `text`, or tldraw's richText
 *  (a tiptap-style doc) by collecting its text leaves. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function shapeText(props: any): string {
  if (!props || typeof props !== 'object') return ''
  if (typeof props.text === 'string') return props.text.trim()
  const rt = props.richText
  if (rt && typeof rt === 'object') {
    const out: string[] = []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const walk = (n: any): void => {
      if (!n || typeof n !== 'object') return
      if (typeof n.text === 'string') out.push(n.text)
      if (Array.isArray(n.content)) n.content.forEach(walk)
    }
    walk(rt)
    return out.join(' ').trim()
  }
  return ''
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
