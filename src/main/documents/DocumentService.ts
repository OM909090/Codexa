import { promises as fs, existsSync } from 'node:fs'
import { swallow } from '@shared/swallow'
import path from 'node:path'
import { PDFParse } from 'pdf-parse'
import * as mammoth from 'mammoth'
import { createLogger } from '@shared/logger'
import { isHardIsolatedWorkspace, type WorkspaceId, type OpenFile, type FileViewKind } from '@shared/types'
import type { PathValidator } from '../security/PathValidator'
import { htmlDocument, markdownToHtml } from './markdown'
import { markdownToDocxBuffer } from './docxBuild'
import { IMAGE_MD_RE, MAX_EMBED_IMAGE_BYTES, parseImageDataUrl } from './imageEmbed'
import { sniffImageType } from '../provider/image'
import { perUserSubdir } from '../agent/tools/workspaceRoots'

const log = createLogger('documents')

/** Caps: documents are heavier than source files but still bounded so a
 *  created/read doc can't spike main-process memory or the IPC payload. */
const MAX_DOC_WRITE_BYTES = 25 * 1024 * 1024
const MAX_DOC_READ_BYTES = 30 * 1024 * 1024
const MAX_BATCH = 20

/** The per-workspace whiteboard document (a tldraw snapshot). Fixed name so the
 *  desktop canvas, the file tools, and the tldraw MCP server all target the SAME
 *  file — that shared file is what makes a programmatically-drawn diagram appear
 *  on the canvas and, in reverse, what the user's edits persist to. */
const WHITEBOARD_FILE = 'whiteboard.tldr'
const BATCH_CONCURRENCY = 4
const MAX_BATCH_TOTAL_BYTES = 5 * 1024 * 1024

/** Renders a full HTML document to a PDF byte buffer. Injected so the service
 *  is testable without Electron (the real one uses webContents.printToPDF). */
export type PdfRenderer = (html: string) => Promise<Buffer>

export type DocumentKind = 'pdf' | 'docx' | 'markdown' | 'text' | 'image' | 'html' | 'audio' | 'video' | 'code' | 'other'

const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.pyw',
  '.rs', '.go', '.java', '.kt', '.kts',
  '.c', '.cpp', '.cc', '.cxx', '.h', '.hpp',
  '.cs', '.rb', '.php', '.swift',
  '.sh', '.bash', '.zsh', '.fish',
  '.sql', '.json', '.yaml', '.yml', '.toml', '.xml',
  '.css', '.scss', '.sass', '.less',
  '.vue', '.svelte', '.astro',
  '.graphql', '.gql', '.proto',
  '.diff', '.patch', '.env', '.gitignore'
])

/** Classify a path by extension — drives extraction + how the viewer renders it. */
export function documentKind(p: string): DocumentKind {
  const filename = path.basename(String(p ?? '')).toLowerCase()
  if (filename === 'dockerfile' || filename === 'makefile') return 'code'
  const ext = path.extname(String(p ?? '')).toLowerCase()
  if (ext === '.pdf') return 'pdf'
  if (ext === '.docx') return 'docx'
  if (ext === '.md' || ext === '.markdown') return 'markdown'
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'].includes(ext)) return 'image'
  if (ext === '.html' || ext === '.htm') return 'html'
  if (['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.flac', '.aac'].includes(ext)) return 'audio'
  if (['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v'].includes(ext)) return 'video'
  if (CODE_EXTS.has(ext)) return 'code'
  if (['.txt', '.text', '.log', '.csv', ''].includes(ext)) return 'text'
  return 'other'
}

export interface DocumentServiceDeps {
  /** Live workspace-root getter. Optionally scoped to the calling workspace so
   *  created/read documents land in that workspace's dedicated data folder. */
  getRoot: (ws?: WorkspaceId) => string
  renderPdf: PdfRenderer
  paths?: PathValidator
  isFullAccess?: (ws: WorkspaceId) => boolean
}

export interface WrittenDoc {
  path: string
  bytes: number
  kind: DocumentKind
}

/**
 * Creates and reads rich documents (PDF/DOCX) for the agent. Writes are BINARY
 * (unlike FileTools/FileService which reject NUL bytes), so this is the sole
 * sanctioned binary-write path. Every path is jailed to the workspace root and
 * routed through the shared PathValidator firewall, exactly like FileTools —
 * unless the workspace is in Full-Access mode.
 */
export class DocumentService {
  constructor(private readonly deps: DocumentServiceDeps) {}

  fullAccessFor(input: Record<string, unknown>): boolean {
    const ws = input.__workspace
    // WhatsApp is HARD-ISOLATED, exactly as in FileTools.fullAccessFor.
    //
    // `isFullAccess` returns true unconditionally for `whatsapp`, and this service
    // is the app's ONLY sanctioned binary-write path — so without this carve-out an
    // allowlisted contact could write arbitrary bytes to any path on the owner's
    // disk (and read any file back through `read`). FileTools already refuses this;
    // this is the same rule applied to the document tools.
    if (isHardIsolatedWorkspace(ws)) return false
    return typeof ws === 'string' && this.deps.isFullAccess ? this.deps.isFullAccess(ws as WorkspaceId) : false
  }

  /**
   * The base directory for a call: the workspace root plus, for MULTI-USER
   * workspaces, the caller's own sub-folder. Mirrors `FileTools.rootFor`, which
   * this service previously did not — so every WhatsApp contact shared one
   * document root and could read and overwrite each other's documents by name.
   */
  private baseFor(ws?: WorkspaceId, conversationId?: string): string {
    const root = path.resolve(this.deps.getRoot(ws))
    const sub = perUserSubdir(ws, conversationId)
    return sub ? path.join(root, sub) : root
  }

  /** Resolve a user path inside the workspace root (+ firewall), or anywhere in
   *  Full-Access mode. Mirrors FileTools.resolveJailed. */
  resolveJailed(rel: unknown, full = false, ws?: WorkspaceId, conversationId?: string): string {
    if (typeof rel !== 'string' || rel.length === 0) {
      throw new Error('path must be a non-empty string, e.g. "report.pdf".')
    }
    const base = this.baseFor(ws, conversationId)
    const resolved = path.resolve(base, rel)
    const relToBase = path.relative(base, resolved)
    const escapesBase = relToBase.startsWith('..') || path.isAbsolute(relToBase)

    // EVERY PATH GOES THROUGH THE FIREWALL.
    //
    // Two early returns used to hand back a RAW path: an absolute path that
    // happened to exist, and — the dangerous one — ANY existing path reached
    // with `..`. `../../../../home/user/.ssh/id_rsa` exists, so it came back
    // unvalidated: neither the workspace jail nor the credential firewall ever
    // saw it, and this service is the app's sanctioned binary-WRITE path, so
    // that also meant writing arbitrary bytes over a credential file.
    //
    // "Full access" widens the agent's reach to the whole granted root; it does
    // not switch the firewall off.
    if (!full && escapesBase) {
      // The project workspace is a legitimate second home for a relative path.
      const inCwd = path.resolve(process.cwd(), rel)
      if (existsSync(inCwd)) {
        return this.deps.paths ? this.deps.paths.validate(inCwd) : inCwd
      }
      throw new Error(
        `path "${rel}" escapes the workspace root. Pass a path INSIDE the project (e.g. "report.pdf"), or turn on "Full access".`
      )
    }
    return this.deps.paths ? this.deps.paths.validate(resolved) : resolved
  }

  /** Write raw bytes to a jailed path (creates parent dirs). Binary by design. */
  async writeBinary(rel: string, buf: Buffer, full = false, ws?: WorkspaceId, conversationId?: string): Promise<WrittenDoc> {
    if (buf.length > MAX_DOC_WRITE_BYTES) {
      throw new Error(`document too large (${buf.length} bytes, max ${MAX_DOC_WRITE_BYTES}).`)
    }
    const target = this.resolveJailed(rel, full, ws, conversationId)
    await fs.mkdir(path.dirname(target), { recursive: true })
    // ATOMIC replace: write to a sibling temp file, then rename over the target.
    // `fs.writeFile` truncates the destination BEFORE writing, so a crash (or a
    // quit mid-save) left a 0-byte or half-written file where the previous good
    // one had been — the whiteboard's shared .tldr board goes through here on
    // every save, so an interrupted write destroyed the user's diagram rather
    // than leaving the last saved version intact. rename(2) within the same
    // directory is atomic, so a reader sees either the old file or the new one.
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    try {
      await fs.writeFile(tmp, buf)
      await fs.rename(tmp, target)
    } catch (err) {
      // Never leave the temp file behind to accumulate in the user's folder.
      await fs.rm(tmp, { force: true }).catch((e) => swallow(e, 'documents.temp_cleanup_failed', { rel }))
      throw err
    }
    return { path: rel, bytes: buf.length, kind: documentKind(target) }
  }

  /** Create a PDF from Markdown (rendered to styled HTML → printToPDF). */
  async createPdf(rel: string, markdown: string, opts?: { title?: string; full?: boolean; ws?: WorkspaceId; conversationId?: string }): Promise<WrittenDoc> {
    const md = await this.embedImages(String(markdown ?? ''), opts)
    const html = htmlDocument(markdownToHtml(md), opts?.title)
    const buf = await this.deps.renderPdf(html)
    return this.writeBinary(rel, buf, opts?.full, opts?.ws, opts?.conversationId)
  }

  /** Create a .docx from Markdown-ish content. */
  async createDocx(rel: string, content: string, opts?: { title?: string; full?: boolean; ws?: WorkspaceId; conversationId?: string }): Promise<WrittenDoc> {
    const md = await this.embedImages(String(content ?? ''), opts)
    const buf = await markdownToDocxBuffer(md, opts?.title)
    return this.writeBinary(rel, buf, opts?.full, opts?.ws, opts?.conversationId)
  }

  /**
   * Resolve every Markdown `![alt](src)` image src to an inline data: URL so the
   * PDF (<img>) and DOCX (ImageRun) renderers embed the ACTUAL image, not a
   * broken link / literal text. A LOCAL src is read through the same jail as
   * file tools (trying the per-user folder first for multi-user workspaces, then
   * the bare root — matching where the agent may have saved it); an http(s) src
   * is fetched SSRF-safe; an existing data:image URL passes through. Anything
   * unresolvable is left untouched (renders as its alt text). Best-effort: a
   * failed image never fails the document.
   */
  async embedImages(md: string, opts?: { full?: boolean; ws?: WorkspaceId; conversationId?: string }): Promise<string> {
    const text = String(md ?? '')
    const srcs = [...new Set([...text.matchAll(IMAGE_MD_RE)].map((m) => m[2]!))]
    if (srcs.length === 0) return text
    const resolved = new Map<string, string>()
    await Promise.all(
      srcs.map(async (src) => {
        const dataUrl = await this.imageToDataUrl(src, opts)
        if (dataUrl) resolved.set(src, dataUrl)
      })
    )
    if (resolved.size === 0) return text
    return text.replace(IMAGE_MD_RE, (whole, alt: string, src: string) => {
      const dataUrl = resolved.get(src)
      return dataUrl ? `![${alt}](${dataUrl})` : whole
    })
  }

  /** Resolve one image src to a base64 data: URL, or null when unresolvable. */
  private async imageToDataUrl(src: string, opts?: { full?: boolean; ws?: WorkspaceId; conversationId?: string }): Promise<string | null> {
    const s = (src ?? '').trim()
    if (!s) return null
    // Already inline — validate it's a real image, then pass through.
    if (/^data:image\//i.test(s)) {
      return parseImageDataUrl(s) ? s : null
    }
    if (/^https?:\/\//i.test(s)) {
      try {
        const { safeFetchBinary } = await import('../security/SafeFetch')
        const res = await safeFetchBinary(s, { maxBytes: MAX_EMBED_IMAGE_BYTES, timeoutMs: 20_000 })
        return this.bufToDataUrl(res.buffer)
      } catch (err) {
        log.warn('embed image fetch failed', s, err)
        return null
      }
    }
    // Local file: try the per-user folder then the bare root, each firewalled.
    for (const cand of this.imagePathCandidates(s, opts)) {
      try {
        const target = this.deps.paths ? this.deps.paths.validate(cand) : cand
        const buf = await fs.readFile(target)
        const url = this.bufToDataUrl(buf)
        if (url) return url
      } catch (err) {
        // Two very different failures land here: "this candidate path does not
        // exist" (expected, try the next) and "the path firewall DENIED it"
        // (a real refusal). Counted so a systematically-denied image directory is
        // not mistaken for a missing file.
        swallow(err, 'documents.image_candidate_unavailable')
      }
    }
    return null
  }

  private bufToDataUrl(buf: Buffer): string | null {
    if (!buf || buf.length === 0 || buf.length > MAX_EMBED_IMAGE_BYTES) return null
    const mime = sniffImageType(buf)
    if (!mime) return null
    return `data:${mime};base64,${buf.toString('base64')}`
  }

  /** Candidate on-disk locations for a relative image src (per-user first for
   *  multi-user workspaces, then the bare workspace root). Absolute paths are
   *  only honored in Full-Access mode. */
  private imagePathCandidates(rel: string, opts?: { full?: boolean; ws?: WorkspaceId; conversationId?: string }): string[] {
    if (path.isAbsolute(rel)) return opts?.full ? [rel] : []
    const base = path.resolve(this.deps.getRoot(opts?.ws))
    const sub = perUserSubdir(opts?.ws, opts?.conversationId)
    return sub ? [path.join(base, sub, rel), path.join(base, rel)] : [path.join(base, rel)]
  }

  /** Read this workspace's whiteboard document (`whiteboard.tldr`, a tldraw
   *  snapshot JSON), or null when none exists yet. Hydrates the canvas so a
   *  diagram drawn programmatically (tldraw MCP server / file tools writing the
   *  shared file) shows up, in every workspace. */
  async readWhiteboard(ws?: WorkspaceId): Promise<string | null> {
    try {
      const target = this.resolveJailed(WHITEBOARD_FILE, false, ws)
      const buf = await fs.readFile(target)
      if (buf.length > MAX_DOC_READ_BYTES) return null
      return buf.toString('utf8')
    } catch {
      return null
    }
  }

  /** Persist this workspace's whiteboard document (`whiteboard.tldr`) — the
   *  user's canvas edits saved back to the shared file. Reuses the jailed
   *  binary-write path (PathValidator firewall + size cap + mkdir). */
  async writeWhiteboard(json: string, ws?: WorkspaceId): Promise<void> {
    await this.writeBinary(WHITEBOARD_FILE, Buffer.from(json, 'utf8'), false, ws)
  }

  /** Extract the text of one document (PDF/DOCX/text). Never throws for an
   *  unreadable binary — returns a clear note instead. */
  async readDocument(rel: string, full = false, ws?: WorkspaceId, conversationId?: string): Promise<string> {
    const target = this.resolveJailed(rel, full, ws, conversationId)
    const info = await fs.stat(target)
    if (!info.isFile()) throw new Error(`"${rel}" is not a file.`)
    if (info.size > MAX_DOC_READ_BYTES) {
      throw new Error(`document "${rel}" is too large (${info.size} bytes, max ${MAX_DOC_READ_BYTES}).`)
    }
    const kind = documentKind(target)
    const data = await fs.readFile(target)
    if (kind === 'pdf') {
      const parser = new PDFParse({ data })
      try {
        const result = await parser.getText()
        return result?.text ?? ''
      } finally {
        await parser.destroy?.().catch(() => undefined)
      }
    }
    if (kind === 'docx') {
      const result = await mammoth.extractRawText({ buffer: data })
      return result?.value ?? ''
    }
    if (kind === 'image' || kind === 'other') {
      return `[${kind} file "${path.basename(target)}" — ${info.size} bytes; not text-extractable. Use open_file to view it.]`
    }
    // text / markdown / html → decode as UTF-8.
    return data.toString('utf8')
  }

  /** Batch-read documents (bounded concurrency + total-text budget), each under
   *  a `=== path ===` header; a file that fails is reported inline. */
  async readDocuments(paths: string[], full = false, ws?: WorkspaceId, conversationId?: string): Promise<string> {
    const capped = paths.slice(0, MAX_BATCH)
    const parts: string[] = []
    let total = 0
    let budgetHit = -1
    for (let i = 0; i < capped.length; i += BATCH_CONCURRENCY) {
      if (total >= MAX_BATCH_TOTAL_BYTES) {
        budgetHit = i
        break
      }
      const wave = capped.slice(i, i + BATCH_CONCURRENCY)
      const results = await Promise.all(
        wave.map(async (p) => {
          try {
            return `=== ${p} ===\n${await this.readDocument(p, full, ws, conversationId)}`
          } catch (err) {
            return `=== ${p} ===\n[error: ${err instanceof Error ? err.message : String(err)}]`
          }
        })
      )
      for (const r of results) {
        parts.push(r)
        total += Buffer.byteLength(r, 'utf8')
      }
    }
    const budgetNote = budgetHit >= 0 ? `\n\n… ${capped.length - budgetHit} file(s) omitted (batch text budget reached).` : ''
    const extra = paths.length > capped.length ? `\n\n… ${paths.length - capped.length} more omitted (max ${MAX_BATCH}).` : ''
    return parts.join('\n\n') + budgetNote + extra
  }

  /** Build the in-app viewer payload for a file: a data URL (pdf/image/html),
   *  pre-rendered HTML (docx via mammoth), or raw text (markdown/text/other).
   *  Exactly one of dataUrl/html/text is set. Path-jailed like every read. */
  async buildViewPayload(rel: string, full = false, ws?: WorkspaceId): Promise<Omit<OpenFile, 'workspace'>> {
    const target = this.resolveJailed(rel, full, ws)
    const info = await fs.stat(target)
    const kind = documentKind(target) as FileViewKind
    const base = { path: rel, name: path.basename(target), kind, bytes: info.size }
    if (kind === 'pdf' || kind === 'image' || kind === 'html' || kind === 'audio' || kind === 'video') {
      const du = await this.readAsDataUrl(rel, full, ws)
      if (du) return { ...base, dataUrl: du.dataUrl }
      // Too large to inline → fall back to extracted text below.
    }
    if (kind === 'docx') {
      const data = await fs.readFile(target)
      const result = await mammoth.convertToHtml({ buffer: data })
      return { ...base, html: result?.value ?? '' }
    }
    return { ...base, text: await this.readDocument(rel, full, ws) }
  }

  /** Read a file as a data URL for the in-app viewer (returns null when too big
   *  or unreadable — the caller falls back to a path/text note). */
  async readAsDataUrl(rel: string, full = false, ws?: WorkspaceId): Promise<{ dataUrl: string; kind: DocumentKind } | null> {
    try {
      const target = this.resolveJailed(rel, full, ws)
      const info = await fs.stat(target)
      if (!info.isFile() || info.size > MAX_DOC_READ_BYTES) return null
      const kind = documentKind(target)
      const data = await fs.readFile(target)
      return { dataUrl: `data:${mimeFor(kind, target)};base64,${data.toString('base64')}`, kind }
    } catch (err) {
      log.warn('readAsDataUrl failed', err)
      return null
    }
  }
}

/** MIME for a data URL, good enough for the viewer's <iframe>/<img>. */
function mimeFor(kind: DocumentKind, p: string): string {
  if (kind === 'pdf') return 'application/pdf'
  if (kind === 'html') return 'text/html'
  if (kind === 'image') {
    const ext = path.extname(p).toLowerCase()
    if (ext === '.png') return 'image/png'
    if (ext === '.gif') return 'image/gif'
    if (ext === '.webp') return 'image/webp'
    if (ext === '.svg') return 'image/svg+xml'
    if (ext === '.bmp') return 'image/bmp'
    return 'image/jpeg'
  }
  if (kind === 'audio') {
    const ext = path.extname(p).toLowerCase()
    if (ext === '.wav') return 'audio/wav'
    if (ext === '.ogg' || ext === '.oga') return 'audio/ogg'
    if (ext === '.m4a') return 'audio/mp4'
    if (ext === '.flac') return 'audio/flac'
    if (ext === '.aac') return 'audio/aac'
    return 'audio/mpeg'
  }
  if (kind === 'video') {
    const ext = path.extname(p).toLowerCase()
    if (ext === '.webm') return 'video/webm'
    if (ext === '.mov') return 'video/quicktime'
    if (ext === '.mkv') return 'video/x-matroska'
    if (ext === '.avi') return 'video/x-msvideo'
    return 'video/mp4'
  }
  if (kind === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  return 'text/plain'
}
