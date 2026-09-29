import type { ArtifactKind, WorkspaceId } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import { ARTIFACT_TOOL, isArtifactKind } from '../../artifactStream'

/**
 * Minimal persistence surface the render tool needs — a structural subset of
 * DocumentService (path-jailed, size-capped, workspace-scoped writes). Optional
 * so tests / headless builds omit it; the LIVE render happens regardless (it is
 * driven by the streamed tool input, not by this write).
 */
export interface RenderDocumentPersist {
  writeBinary(
    rel: string,
    buf: Buffer,
    full?: boolean,
    ws?: WorkspaceId,
    conversationId?: string
  ): Promise<{ path: string; bytes: number }>
  fullAccessFor(input: Record<string, unknown>): boolean
}

export interface RenderDocumentToolsDeps {
  persist?: RenderDocumentPersist
}

const EXT: Record<ArtifactKind, string> = {
  markdown: 'md',
  html: 'html',
  svg: 'svg',
  mermaid: 'mmd',
  code: 'txt'
}

function workspaceOf(input: Record<string, unknown>): WorkspaceId | undefined {
  return typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined
}

/** Sanitize a title into a safe, bounded filename stem (no path traversal). */
function slug(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'artifact'
  )
}

/**
 * The `render_document` tool: renders a LIVE document/diagram in the workspace's
 * render dock — Markdown, HTML, SVG, Mermaid, or code — that builds up AS THE
 * MODEL TYPES IT (Canvas-style), because the orchestrator mirrors this tool's
 * streamed `content` input into a dedicated pane. On completion the content is
 * ALSO persisted to a sandboxed `artifacts/` file (generated, sanitized name —
 * no model-controlled path, hence non-destructive) so it is durable and can be
 * exported. A persist failure never fails the render — the pane already has it.
 *
 * NOTE: distinct from the subagent artifact STORE tools in ArtifactTools.ts —
 * this is the live RENDER surface, that is the durable key/value hand-off store.
 */
export function createRenderDocumentTools(deps: RenderDocumentToolsDeps = {}): Tool[] {
  const render: Tool = {
    name: ARTIFACT_TOOL,
    description:
      'Render a LIVE document or diagram in the viewer that builds up as you type it (Canvas-style). WHEN: ' +
      'the user wants a document, write-up, report, web page, SVG graphic, diagram, or code shown live in ' +
      'the render area (NOT a chat reply). `kind` is one of markdown | html | svg | mermaid | code; `title` ' +
      'labels the tab; `content` is the body (Markdown for markdown, a full HTML doc for html, `<svg>…</svg>` ' +
      'for svg, Mermaid source for mermaid, source code for code). The content streams to the pane as it is ' +
      'written and is saved to the workspace on completion. RETURNS: confirmation + saved path.',
    // WHATSAPP REMOVED and `destructive: true`.
    //
    // This tool WRITES A FILE — model-authored content into `artifacts/*.html` —
    // while declaring `destructive: false`, so it was the one write path that never
    // reached the approval gate. On a third-party surface that made "have the agent
    // put arbitrary HTML on the owner's disk" a no-prompt operation, and the file is
    // then rendered in a pane.
    //
    // Marking it destructive puts it behind the same gate as `write_file`; removing
    // whatsapp matches the decision made for `write_file`/`edit_file`.
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short label for the artifact tab (e.g. "Launch Plan").' },
        kind: {
          type: 'string',
          enum: ['markdown', 'html', 'svg', 'mermaid', 'code'],
          description: 'How to render the content. Defaults to markdown.'
        },
        content: { type: 'string', description: 'The document/diagram body, in the format for `kind`.' }
      },
      required: ['content']
    },
    async run(input): Promise<ToolResult> {
      const kind: ArtifactKind = isArtifactKind(input.kind) ? input.kind : 'markdown'
      const title = typeof input.title === 'string' ? input.title : ''
      const content = typeof input.content === 'string' ? input.content : ''
      if (!content) return { text: 'Provide `content` (the document/diagram body).', isError: true }
      const label = title ? ` "${title}"` : ''
      if (!deps.persist) {
        return { text: `Rendered ${kind} artifact${label} live in the viewer (${content.length} chars).` }
      }
      try {
        const rel = `artifacts/${slug(title)}-${Date.now().toString(36)}.${EXT[kind]}`
        const res = await deps.persist.writeBinary(
          rel,
          Buffer.from(content, 'utf8'),
          deps.persist.fullAccessFor(input),
          workspaceOf(input),
          // Jails a multi-user workspace (whatsapp) to the caller's own folder.
          typeof input.__conversationId === 'string' ? input.__conversationId : undefined
        )
        return { text: `Rendered ${kind} artifact${label} live in the viewer and saved ${res.path} (${res.bytes} bytes).` }
      } catch (err) {
        // The live pane already has the content — a save failure is non-fatal.
        return { text: `Rendered ${kind} artifact${label} live in the viewer (save failed: ${errorMessage(err)}).` }
      }
    }
  }
  return [render]
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
