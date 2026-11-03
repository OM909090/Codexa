import path from 'node:path'
import type { WorkspaceId } from '@shared/types'
import { swallow } from '@shared/swallow'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { WrittenDoc } from '../../../documents/DocumentService'
import type { IIngestionCoordinator } from '../../../knowledge/IngestionCoordinator'

/**
 * The subset of {@link DocumentService} the tools depend on — a structural
 * interface so unit tests can drive the tools with a lightweight fake (no
 * Electron / real PDF renderer). `DocumentService` satisfies it.
 */
export interface DocumentTooling {
  createPdf(rel: string, markdown: string, opts?: { title?: string; full?: boolean; ws?: WorkspaceId; conversationId?: string }): Promise<WrittenDoc>
  createDocx(rel: string, content: string, opts?: { title?: string; full?: boolean; ws?: WorkspaceId; conversationId?: string }): Promise<WrittenDoc>
  readDocument(rel: string, full?: boolean, ws?: WorkspaceId, conversationId?: string): Promise<string>
  readDocuments(paths: string[], full?: boolean, ws?: WorkspaceId, conversationId?: string): Promise<string>
  fullAccessFor(input: Record<string, unknown>): boolean
}

export interface DocumentToolsDeps {
  /**
   * Reveal a just-created / opened file in the in-app viewer pane (the
   * browser-like render area). Optional so tests / headless builds omit it; when
   * absent the tools still create/read, they just don't auto-open the viewer.
   */
  openInViewer?: (relPath: string, workspace: WorkspaceId | undefined) => void
  /**
   * Optional ingestion coordinator for archiving created/read documents into ukg_assets / ukg_sources.
   */
  ingestion?: IIngestionCoordinator | (() => IIngestionCoordinator | undefined)
}

const MAX_BATCH = 20

/** The workspace the orchestrator injected onto the tool input (for viewer scope). */
function workspaceOf(input: Record<string, unknown>): WorkspaceId | undefined {
  return typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined
}

/** The conversation id (injected `__conversationId`) — used so an embedded
 *  image saved in a multi-user workspace's per-user folder (whatsapp) is found. */
function convOf(input: Record<string, unknown>): string | undefined {
  return typeof input.__conversationId === 'string' && input.__conversationId ? input.__conversationId : undefined
}

/**
 * Document tools: create PDF/DOCX from Markdown, read/extract PDF/DOCX/text
 * (single or batch), and open any workspace file in the viewer pane. Writes are
 * binary and path-jailed by the injected {@link DocumentTooling}. After a
 * create/open, the file is surfaced in the right-side viewer via `openInViewer`.
 */
export function createDocumentTools(documents: DocumentTooling, deps: DocumentToolsDeps = {}): Tool[] {
  const getIngestion = () => (typeof deps.ingestion === 'function' ? deps.ingestion() : deps.ingestion)

  const reveal = (rel: string, input: Record<string, unknown>): void => {
    try {
      deps.openInViewer?.(rel, workspaceOf(input))
    } catch (err) {
      // Revealing the viewer must never fail the tool — but a viewer that never
      // opens looked identical to one the user simply hadn't noticed.
      swallow(err, 'documents.reveal_failed', { rel })
    }
  }

  const createPdf: Tool = {
    name: 'create_pdf',
    description:
      'Create a PDF file from Markdown content and open it in the viewer. WHEN: the user asks for a PDF ' +
      '(report, summary, letter, invoice, etc.). `content` is Markdown (headings, **bold**, lists, `code`, ' +
      'code blocks, links, quotes) rendered to a nicely-typeset PDF. EMBED IMAGES with `![alt](src)` where ' +
      'src is a file you saved in the workspace (e.g. "chart.png"), an http(s) URL, or a data: URL — the ' +
      'ACTUAL image is embedded where you place it, not just a link. `title` sets the document title. ' +
      'RETURNS: the created path + size. Path is relative to the workspace root (e.g. "report.pdf").',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output path relative to the workspace root, ending in .pdf (e.g. "report.pdf").' },
        content: { type: 'string', description: 'The document body as Markdown.' },
        title: { type: 'string', description: 'Optional document title (used in the PDF metadata/header).' }
      },
      required: ['path', 'content']
    },
    approvalReason(input) {
      return `Create a PDF file at "${String(input.path ?? '')}" in the workspace.`
    },
    async run(input): Promise<ToolResult> {
      const rel = typeof input.path === 'string' ? input.path : ''
      const content = typeof input.content === 'string' ? input.content : ''
      if (!rel) return { text: 'Provide `path` (e.g. "report.pdf") and `content` (Markdown).', isError: true }
      try {
        const res = await documents.createPdf(rel, content, {
          title: typeof input.title === 'string' ? input.title : undefined,
          full: documents.fullAccessFor(input),
          ws: workspaceOf(input),
          conversationId: convOf(input)
        })
        reveal(res.path, input)

        // Register created PDF in asset registry (§8, E8; §9.5)
        const ing = getIngestion()
        if (ing) {
          try {
            ing.registerAsset({
              filename: path.basename(res.path),
              mime: 'application/pdf',
              sizeBytes: res.bytes,
              storageRef: res.path,
              workspace: workspaceOf(input) || 'assistant',
              sessionId: typeof input.__sessionId === 'string' ? input.__sessionId : undefined,
              extractionStatus: 'completed'
            })
          } catch {
            // best-effort
          }
        }

        return { text: `Created PDF ${res.path} (${res.bytes} bytes) and opened it in the viewer.` }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  const createDocx: Tool = {
    name: 'create_docx',
    description:
      'Create a Word (.docx) file from Markdown content and open it in the viewer. WHEN: the user asks for ' +
      'a Word document / editable doc. `content` is Markdown (headings, **bold**, bullet/numbered lists). ' +
      'EMBED IMAGES with `![alt](src)` on their own line — src being a workspace file (e.g. "chart.png"), ' +
      'an http(s) URL, or a data: URL; the actual image is embedded. `title` becomes the document title. ' +
      'RETURNS: the created path + size. Path is relative to the workspace root (e.g. "notes.docx").',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output path relative to the workspace root, ending in .docx (e.g. "notes.docx").' },
        content: { type: 'string', description: 'The document body as Markdown.' },
        title: { type: 'string', description: 'Optional document title (rendered as the heading).' }
      },
      required: ['path', 'content']
    },
    approvalReason(input) {
      return `Create a Word document at "${String(input.path ?? '')}" in the workspace.`
    },
    async run(input): Promise<ToolResult> {
      const rel = typeof input.path === 'string' ? input.path : ''
      const content = typeof input.content === 'string' ? input.content : ''
      if (!rel) return { text: 'Provide `path` (e.g. "notes.docx") and `content` (Markdown).', isError: true }
      try {
        const res = await documents.createDocx(rel, content, {
          title: typeof input.title === 'string' ? input.title : undefined,
          full: documents.fullAccessFor(input),
          ws: workspaceOf(input),
          conversationId: convOf(input)
        })
        reveal(res.path, input)

        // Register created Word doc in asset registry (§8, E8; §9.5)
        const ing = getIngestion()
        if (ing) {
          try {
            ing.registerAsset({
              filename: path.basename(res.path),
              mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              sizeBytes: res.bytes,
              storageRef: res.path,
              workspace: workspaceOf(input) || 'assistant',
              sessionId: typeof input.__sessionId === 'string' ? input.__sessionId : undefined,
              extractionStatus: 'completed'
            })
          } catch {
            // best-effort
          }
        }

        return { text: `Created Word document ${res.path} (${res.bytes} bytes) and opened it in the viewer.` }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  const readDocument: Tool = {
    name: 'read_document',
    description:
      'Extract the TEXT of one OR many rich documents — PDF, Word (.docx), or plain text. WHEN: the user ' +
      'attaches/points to a PDF or Word file and you need its contents (read_file only handles UTF-8 text ' +
      'and cannot decode PDF/DOCX). Read ONE with `path`, or MANY at once with `paths` (an array, up to ' +
      '20). RETURNS: the extracted text; for `paths`, each document under a `=== path ===` header (a file ' +
      'that fails is reported inline as `[error: …]`). Paths are relative to the workspace root.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    parallelSafe: true,
    timeoutMs: 60_000,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'A single document (PDF/DOCX/text) to read, relative to the workspace root.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Several documents to extract in one call (up to 20), relative to the workspace root.'
        }
      }
    },
    async run(input): Promise<ToolResult> {
      const many = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === 'string') : []
      const one = typeof input.path === 'string' ? input.path : ''
      const full = documents.fullAccessFor(input)
      if (many.length === 0 && !one) {
        return { text: 'Provide `path` (one document) or `paths` (an array of PDF/DOCX/text files).', isError: true }
      }
      try {
        const ws = workspaceOf(input)
        // `convOf` is what jails a multi-user workspace (whatsapp) to the caller's
        // own folder. Omitting it here meant reads resolved against the SHARED
        // workspace root, so one contact could read another's documents by name.
        const conv = convOf(input)
        let docText = ''
        if (many.length > 0) {
          const text = await documents.readDocuments(many.slice(0, MAX_BATCH), full, ws, conv)
          const extra = many.length > MAX_BATCH ? `\n\n… ${many.length - MAX_BATCH} more omitted (max ${MAX_BATCH}).` : ''
          docText = text + extra
        } else {
          docText = await documents.readDocument(one, full, ws, conv)
        }

        // Archive extracted document text in unified sources (§8, E8; §9.5)
        const ing = getIngestion()
        if (ing && docText) {
          try {
            ing.ingest({
              eventId: `doc:${path.basename(one || many[0] || 'doc')}:${Date.now()}`,
              workspace: ws || 'assistant',
              sessionId: typeof input.__sessionId === 'string' ? input.__sessionId : undefined,
              sourceChannel: 'file',
              sourceType: 'document',
              content: `Document Read (${one || many.join(', ')}):\n\n${docText.slice(0, 100_000)}`,
              contentRef: one || many[0],
              timestamp: Date.now()
            })
          } catch {
            // best-effort
          }
        }

        return { text: docText }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  const openFile: Tool = {
    name: 'open_file',
    description:
      'Open a workspace file in the in-app viewer pane so the USER can see it — PDF, image, HTML, Markdown, ' +
      'or text. WHEN: you want to show the user a file you created or found (a created PDF/DOCX is opened ' +
      'automatically, so use this for OTHER files, e.g. an existing PDF, an image, or an HTML page). ' +
      'RETURNS: confirmation. Path is relative to the workspace root.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The file to display, relative to the workspace root.' }
      },
      required: ['path']
    },
    async run(input): Promise<ToolResult> {
      const rel = typeof input.path === 'string' ? input.path : ''
      if (!rel) return { text: 'Provide `path` (a file to show in the viewer).', isError: true }
      reveal(rel, input)
      return { text: `Opened ${rel} in the viewer.` }
    }
  }

  return [createPdf, createDocx, readDocument, openFile]
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
