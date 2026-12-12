import { promises as fs, existsSync, readdirSync, statSync } from 'node:fs'
import { swallow } from '@shared/swallow'
import os from 'node:os'
import path from 'node:path'
import { PDFParse } from 'pdf-parse'
import * as mammoth from 'mammoth'
import { createLogger } from '@shared/logger'
import { isHardIsolatedWorkspace, type WorkspaceId, type OpenFile } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
import type { PathValidator } from '../security/PathValidator'
import { htmlDocument, markdownToHtml } from './markdown'
import { markdownToDocxBuffer } from './docxBuild'
import { IMAGE_MD_RE, MAX_EMBED_IMAGE_BYTES, parseImageDataUrl } from './imageEmbed'
import { sniffImageType } from '../provider/image'
import { perUserSubdir, workspacesRoot } from '../agent/tools/workspaceRoots'
import { currentSandbox } from '../core/correlation'
import { isInsideRoot } from '../agent/tools/builtin/FileTools'

const log = createLogger('documents')

const MAX_DOC_WRITE_BYTES = 25 * 1024 * 1024
const MAX_DOC_READ_BYTES = 30 * 1024 * 1024
const MAX_BATCH = 20

/** Format a byte count into a concise human-readable unit (B / KB / MB). PURE. */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${Math.round(bytes)} B`
}

const WHITEBOARD_FILE = 'whiteboard.tldr'
const BATCH_CONCURRENCY = 4
const MAX_BATCH_TOTAL_BYTES = 5 * 1024 * 1024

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

export class DocumentService {
  constructor(private readonly deps: DocumentServiceDeps) {}

  fullAccessFor(input: Record<string, unknown>): boolean {
    const ws = input.__workspace
    const convId = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
    const scopeKey = typeof input.__scope === 'string' ? input.__scope : ''
    if (
      ws === 'whatsapp' &&
      (isMasterConversation(convId) ||
        scopeKey === 'whatsapp#wa-master' ||
        scopeKey.endsWith('#wa-master') ||
        input.__ownerRelay === true)
    ) {
      return true
    }
    if (isHardIsolatedWorkspace(ws)) return false
    return typeof ws === 'string' && this.deps.isFullAccess ? this.deps.isFullAccess(ws as WorkspaceId) : false
  }

  private baseFor(ws?: WorkspaceId, conversationId?: string): string {
    const root = path.resolve(this.deps.getRoot(ws))
    const sub = perUserSubdir(ws, conversationId)
    return sub ? path.join(root, sub) : root
  }

  /**
   * Search session artifact folders (`~/.codexa/workspaces/<ws>/sessions/<sid>/{shared,agents/main}`)
   * and WhatsApp per-chat media folders when a relative or bare filename (e.g. `FINAL-REPORT.md`
   * or `home-sweep.md`) does not exist at the top-level workspace root.
   */
  private findInWorkspaceFolders(rel: string, base: string, ws?: WorkspaceId, conversationId?: string): string | null {
    if (path.isAbsolute(rel) || rel.includes('..')) return null
    const cleanRel = rel.replace(/^\.\/+/, '')
    const baseName = path.basename(cleanRel)
    const candidates: string[] = []

    // 1. Direct subdirectories of base (shared/, media/, private/)
    candidates.push(
      path.join(base, 'shared', cleanRel),
      path.join(base, 'private', cleanRel),
      path.join(base, 'media', cleanRel),
      path.join(base, 'media', baseName)
    )

    // 2. Session folders under ~/.codexa/workspaces/<ws>/sessions
    const wsRoot = ws ? path.join(workspacesRoot(), ws) : base
    for (const rootDir of new Set([base, wsRoot])) {
      const sessionsDir = path.join(rootDir, 'sessions')
      if (existsSync(sessionsDir)) {
        try {
          const entries = readdirSync(sessionsDir)
            .map((name) => {
              const p = path.join(sessionsDir, name)
              let mtime = 0
              try {
                mtime = statSync(p).mtimeMs
              } catch (err) {
                void err
                mtime = 0
              }
              return { name, p, mtime }
            })
            .sort((a, b) => b.mtime - a.mtime)
          for (const s of entries.slice(0, 25)) {
            candidates.push(
              path.join(s.p, 'shared', cleanRel),
              path.join(s.p, 'agents', 'main', cleanRel),
              path.join(s.p, 'shared', baseName),
              path.join(s.p, 'agents', 'main', baseName)
            )
          }
        } catch (err) {
          log.debug('findInWorkspaceFolders sessions scan failed', err)
        }
      }
    }

    // 3. WhatsApp Master only: check per-JID folders under whatsapp root (never when conversationId is missing)
    if (ws === 'whatsapp' && isMasterConversation(conversationId)) {
      const waRoot = path.resolve(this.deps.getRoot('whatsapp'))
      if (existsSync(waRoot)) {
        try {
          for (const sub of readdirSync(waRoot).slice(0, 60)) {
            candidates.push(
              path.join(waRoot, sub, cleanRel),
              path.join(waRoot, sub, 'media', cleanRel),
              path.join(waRoot, sub, 'media', baseName),
              path.join(waRoot, sub, 'shared', cleanRel)
            )
          }
        } catch (err) {
          log.debug('findInWorkspaceFolders whatsapp scan failed', err)
        }
      }
    }

    for (const cand of candidates) {
      try {
        if (existsSync(cand) && statSync(cand).isFile()) {
          return cand
        }
      } catch (err) {
        void err
      }
    }
    return null
  }

  /** Resolve a user path inside the workspace root (+ firewall), or anywhere in
   *  Full-Access mode. Mirrors FileTools.resolveJailed. */
  resolveJailed(
    rel: unknown,
    full = false,
    ws?: WorkspaceId,
    conversationId?: string,
    mode: 'read' | 'write' = 'read'
  ): string {
    if (typeof rel !== 'string' || rel.length === 0) {
      throw new Error('path must be a non-empty string, e.g. "report.pdf".')
    }
    const cleaned = rel.startsWith('file://') ? rel.replace(/^file:\/\//i, '') : rel
    const expanded =
      cleaned === '~'
        ? os.homedir()
        : cleaned.startsWith('~/') || cleaned.startsWith('~\\')
          ? path.join(os.homedir(), cleaned.slice(2))
          : cleaned

    const sandbox = currentSandbox()
    if (sandbox) {
      const sandboxBase = path.resolve(sandbox.root)
      const resolved = path.resolve(sandboxBase, expanded)
      const roots = mode === 'write' ? sandbox.writeRoots : [...sandbox.writeRoots, ...sandbox.readRoots]
      const inside = (p: string): boolean => roots.some((r) => isInsideRoot(r, p))
      if (!inside(resolved)) {
        throw new Error(
          mode === 'write'
            ? `path "${rel}" is outside the folders this task may write (${sandbox.writeRoots.join(', ')}).`
            : `path "${rel}" is outside the folders this task may read (${roots.join(', ')}).`
        )
      }
      const real = this.deps.paths ? this.deps.paths.validate(resolved) : resolved
      if (!inside(real)) throw new Error(`path "${rel}" resolves outside this task's folders (through a link).`)
      return real
    }

    const base = this.baseFor(ws, conversationId)
    let resolved = path.resolve(base, expanded)
    // Only search session/media folders on READ — never redirect writes to an existing file elsewhere.
    if (mode === 'read' && !existsSync(resolved) && !path.isAbsolute(expanded)) {
      const found = this.findInWorkspaceFolders(expanded, base, ws, conversationId)
      if (found) resolved = found
    }
    const relToBase = path.relative(base, resolved)
    const escapesBase = relToBase.startsWith('..') || path.isAbsolute(relToBase)

    // Fail closed when ws === 'whatsapp' and conversationId is empty or not wa-master.
    const isIsolatedWaContact = ws === 'whatsapp' && !isMasterConversation(conversationId)
    const ownWsDataRoot = ws ? path.resolve(path.join(workspacesRoot(), ws)) : ''
    const insideWsData = !isIsolatedWaContact && Boolean(ownWsDataRoot) && isInsideRoot(ownWsDataRoot, resolved)

    if (!full && escapesBase && !insideWsData) {
      throw new Error(
        `path "${rel}" escapes the workspace root. Pass a path INSIDE the project (e.g. "report.pdf"), or turn on "Full access".`
      )
    }
    return this.deps.paths ? this.deps.paths.validate(resolved) : resolved
  }

  /** Write raw bytes to a jailed path (creates parent dirs). Binary by design. */
  async writeBinary(rel: string, buf: Buffer, full = false, ws?: WorkspaceId, conversationId?: string): Promise<WrittenDoc> {
    if (buf.length > MAX_DOC_WRITE_BYTES) {
      throw new Error(`document too large (${formatByteSize(buf.length)}, max ${formatByteSize(MAX_DOC_WRITE_BYTES)}).`)
    }
    const target = this.resolveJailed(rel, full, ws, conversationId, 'write')
    await fs.mkdir(path.dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    try {
      await fs.writeFile(tmp, buf)
      await fs.rename(tmp, target)
    } catch (err) {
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

  async embedImages(md: string, opts?: { full?: boolean; ws?: WorkspaceId; conversationId?: string }): Promise<string> {
    const text = String(md ?? '')
    const srcs = [...new Set([...text.matchAll(IMAGE_MD_RE)].map((m) => m[2]).filter((s): s is string => typeof s === 'string' && s.length > 0))]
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

  private async imageToDataUrl(src: string, opts?: { full?: boolean; ws?: WorkspaceId; conversationId?: string }): Promise<string | null> {
    const s = (src ?? '').trim()
    if (!s) return null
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
    for (const cand of this.imagePathCandidates(s, opts)) {
      try {
        const target = this.deps.paths ? this.deps.paths.validate(cand) : cand
        const buf = await fs.readFile(target)
        const url = this.bufToDataUrl(buf)
        if (url) return url
      } catch (err) {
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

  private imagePathCandidates(rel: string, opts?: { full?: boolean; ws?: WorkspaceId; conversationId?: string }): string[] {
    if (path.isAbsolute(rel)) return opts?.full ? [rel] : []
    const base = path.resolve(this.deps.getRoot(opts?.ws))
    const sub = perUserSubdir(opts?.ws, opts?.conversationId)
    return sub ? [path.join(base, sub, rel), path.join(base, rel)] : [path.join(base, rel)]
  }

  async readWhiteboard(ws?: WorkspaceId): Promise<string | null> {
    try {
      const target = this.resolveJailed(WHITEBOARD_FILE, false, ws)
      const buf = await fs.readFile(target)
      if (buf.length > MAX_DOC_READ_BYTES) return null
      return buf.toString('utf8')
    } catch (err) {
      swallow(err, 'documents.whiteboard_read_failed')
      return null
    }
  }

  async writeWhiteboard(json: string, ws?: WorkspaceId): Promise<void> {
    await this.writeBinary(WHITEBOARD_FILE, Buffer.from(json, 'utf8'), false, ws)
  }

  async readDocument(rel: string, full = false, ws?: WorkspaceId, conversationId?: string): Promise<string> {
    const target = this.resolveJailed(rel, full, ws, conversationId)
    const info = await fs.stat(target)
    if (!info.isFile()) throw new Error(`"${rel}" is not a file.`)
    if (info.size > MAX_DOC_READ_BYTES) {
      throw new Error(`document "${rel}" is too large (${formatByteSize(info.size)}, max ${formatByteSize(MAX_DOC_READ_BYTES)}).`)
    }
    const kind = documentKind(target)
    const data = await fs.readFile(target)
    if (kind === 'pdf') {
      const parser = new PDFParse({ data })
      try {
        const result = await parser.getText()
        return result?.text ?? ''
      } catch (err) {
        log.warn('pdf-parse extraction failed', { rel, err })
        throw new Error(`PDF parse failed (pdf-parse): ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        await parser.destroy?.().catch((err) => swallow(err, 'documents.pdf_destroy_failed', { rel }))
      }
    }
    if (kind === 'docx') {
      try {
        const result = await mammoth.extractRawText({ buffer: data })
        return result?.value ?? ''
      } catch (err) {
        log.warn('mammoth docx extraction failed', { rel, err })
        throw new Error(`DOCX parse failed (mammoth): ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (kind === 'image' || kind === 'other') {
      return `[${kind} file "${path.basename(target)}" — ${formatByteSize(info.size)}; not text-extractable. Use open_file to view it.]`
    }
    return data.toString('utf8')
  }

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
  async buildViewPayload(rel: string, full = false, ws?: WorkspaceId, conversationId?: string): Promise<Omit<OpenFile, 'workspace'>> {
    const target = this.resolveJailed(rel, full, ws, conversationId)
    const info = await fs.stat(target)
    const kind = documentKind(target)
    const base = { path: target, name: path.basename(target), kind, bytes: info.size }
    if (kind === 'pdf' || kind === 'image' || kind === 'html' || kind === 'audio' || kind === 'video') {
      const du = await this.readAsDataUrl(target, true, ws, conversationId)
      if (du) return { ...base, dataUrl: du.dataUrl }
    }
    if (kind === 'docx') {
      const data = await fs.readFile(target)
      const result = await mammoth.convertToHtml({ buffer: data })
      return { ...base, html: result?.value ?? '' }
    }
    return { ...base, text: await this.readDocument(target, true, ws, conversationId) }
  }

  /** Read a file as a data URL for the in-app viewer (returns null when too big
   *  or unreadable — the caller falls back to a path/text note). */
  async readAsDataUrl(rel: string, full = false, ws?: WorkspaceId, conversationId?: string): Promise<{ dataUrl: string; kind: DocumentKind } | null> {
    try {
      const target = this.resolveJailed(rel, full, ws, conversationId)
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
