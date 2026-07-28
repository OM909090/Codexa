import { promises as fs, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { WorkspaceId } from '@shared/types'
import type {
  ContentGatewayDepositInput,
  ContentGatewayFile,
  ContentGatewayItem,
  ContentGatewayItemSummary,
  ContentGatewayRetrieveInput,
  IContentGatewayService,
  IEventBus
} from '../contracts'

const log = createLogger('content-gateway')

/** Rolling cap on stored items — the oldest roll off (with their files). */
const MAX_ITEMS = 500
/** Max text payload kept per item (defensive against an unbounded relay). */
const MAX_TEXT_CHARS = 20_000
/** Max files copied per deposit. */
const MAX_FILES_PER_ITEM = 40
/** Skip copying any single file larger than this (a deposit is reference data,
 *  not a media dump — huge blobs stay where they are). */
const MAX_FILE_BYTES = 256 * 1024 * 1024
/** Preview length in the listing summary. */
const PREVIEW_CHARS = 160

/**
 * The MASTER Content-workspace gateway.
 *
 * The content workspace runs many sessions on different reels at once, so there
 * is no single well-known session another workspace can hand data to. This
 * service is that single, stable destination: every piece of data another
 * workspace sends INTO the content workspace is {@link deposit}ed here,
 * PROVENANCE-TAGGED with who sent it; the content workspace's own agents pull it
 * back on referral with {@link retrieve}, which RECORDS who retrieved what. It is
 * also the safe harbour for a deleted project's folder ({@link archiveFolder}),
 * so a delete never loses data — the master keeps it and can serve or purge it
 * later.
 *
 * Storage (all under one jailed root):
 *   <root>/manifest.json        the provenance ledger (who sent / who retrieved)
 *   <root>/items/<id>/<file>    the copied files for each deposited item
 *   <root>/archived/<label>/    folders moved here on delete
 *
 * Bookkeeping never throws into a caller: a disk hiccup is logged + swallowed so
 * it can never fail the relay or the delete that triggered it.
 */
export class ContentGatewayService implements IContentGatewayService {
  private readonly items: ContentGatewayItem[] = []
  private loaded = false

  constructor(
    /** The gateway's own data directory (jailed — all writes stay under it). */
    private readonly root: string,
    /** Optional bus so the UI can reflect gateway traffic live. */
    private readonly bus?: IEventBus
  ) {
    // Best-effort synchronous boot load so list()/retrieve() are correct
    // immediately. A missing/unreadable root just yields an empty gateway.
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      mkdirSync(this.itemsDir, { recursive: true, mode: 0o700 })
      mkdirSync(this.archiveDir, { recursive: true, mode: 0o700 })
      this.hydrate()
    } catch (err) {
      log.warn('could not initialize content gateway root; running in-memory only:', err)
    }
  }

  private get itemsDir(): string {
    return path.join(this.root, 'items')
  }
  private get archiveDir(): string {
    return path.join(this.root, 'archived')
  }
  private get manifestFile(): string {
    return path.join(this.root, 'manifest.json')
  }

  /** Load the provenance ledger from disk once (best-effort). */
  private hydrate(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed = JSON.parse(readFileSync(this.manifestFile, 'utf8')) as unknown
      if (Array.isArray(parsed)) {
        for (const raw of parsed) {
          const item = normalizeItem(raw)
          if (item) this.items.push(item)
        }
      }
    } catch (err) {
      swallow(err, 'content_gateway.manifest_load', {})
    }
    if (this.items.length > 0) log.info(`loaded ${this.items.length} gateway item(s)`)
  }

  /** Persist the ledger. Best-effort — a write failure is logged, not thrown. */
  private async persist(): Promise<void> {
    try {
      await fs.mkdir(this.root, { recursive: true, mode: 0o700 })
      await fs.writeFile(this.manifestFile, JSON.stringify(this.items, null, 2), 'utf8')
    } catch (err) {
      log.warn('gateway manifest persist failed', err)
    }
  }

  async deposit(input: ContentGatewayDepositInput): Promise<ContentGatewayItem> {
    const id = `gw_${randomUUID().slice(0, 8)}`
    const files = await this.copyFiles(id, Array.isArray(input.files) ? input.files : [])
    const item: ContentGatewayItem = {
      id,
      fromWorkspace: input.fromWorkspace,
      ...(input.fromTaskId ? { fromTaskId: input.fromTaskId.slice(0, 120) } : {}),
      ...(input.text ? { text: input.text.slice(0, MAX_TEXT_CHARS) } : {}),
      ...(input.note ? { note: input.note.slice(0, 300) } : {}),
      files,
      createdAt: Date.now(),
      retrievals: []
    }
    this.items.push(item)
    await this.enforceCap()
    await this.persist()
    this.emit('deposit', item.fromWorkspace, item.id)
    log.info('gateway deposit', { from: item.fromWorkspace, id: item.id, files: files.length })
    return item
  }

  async list(limit = 100): Promise<ContentGatewayItemSummary[]> {
    const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100
    return [...this.items]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, n)
      .map((it) => ({
        id: it.id,
        fromWorkspace: it.fromWorkspace,
        ...(it.note ? { note: it.note } : {}),
        ...(it.text ? { preview: it.text.slice(0, PREVIEW_CHARS) } : {}),
        fileCount: it.files.length,
        createdAt: it.createdAt,
        retrievedBy: [...it.retrievals].sort((a, b) => b.at - a.at)
      }))
  }

  async retrieve(input: ContentGatewayRetrieveInput): Promise<ContentGatewayItem[]> {
    const q = (input.query ?? '').trim().toLowerCase()
    const wantId = (input.id ?? '').trim()
    const limit = Number.isFinite(input.limit) && (input.limit ?? 0) > 0 ? Math.floor(input.limit as number) : 20
    const matches = this.items
      .filter((it) => {
        if (wantId) return it.id === wantId
        if (input.from && it.fromWorkspace !== input.from) return false
        if (q) {
          const hay = `${it.note ?? ''} ${it.text ?? ''} ${it.files.map((f) => f.name).join(' ')}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)

    // Record the retrieval on each served item (provenance OUT: who took what).
    if (matches.length > 0) {
      const at = Date.now()
      for (const it of matches) it.retrievals.push({ byWorkspace: input.byWorkspace, at })
      await this.persist()
      this.emit('retrieve', input.byWorkspace, matches.map((m) => m.id).join(','))
      log.info('gateway retrieve', { by: input.byWorkspace, count: matches.length, from: input.from ?? 'any' })
    }
    // Return deep-ish copies so a caller can't mutate the ledger in place.
    return matches.map((it) => ({ ...it, files: it.files.map((f) => ({ ...f })), retrievals: [...it.retrievals] }))
  }

  async purge(id: string): Promise<boolean> {
    const idx = this.items.findIndex((it) => it.id === id)
    if (idx < 0) return false
    this.items.splice(idx, 1)
    await this.persist()
    await fs.rm(path.join(this.itemsDir, id), { recursive: true, force: true }).catch((e) => swallow(e, 'content_gateway.purge_files', { id }))
    this.emit('purge', undefined, id)
    return true
  }

  async archiveFolder(input: { label: string; dir: string }): Promise<{ archivedTo: string } | null> {
    const dir = (input.dir || '').trim()
    if (!dir) return null
    try {
      const stat = await fs.stat(dir)
      if (!stat.isDirectory()) return null
    } catch {
      // Nothing to archive (folder never existed / already gone).
      return null
    }
    const dest = await this.uniqueArchivePath(input.label)
    try {
      await fs.mkdir(this.archiveDir, { recursive: true, mode: 0o700 })
      await fs.rename(dir, dest)
    } catch (err) {
      // Cross-device (EXDEV) or a locked move → copy then remove the source.
      try {
        await fs.cp(dir, dest, { recursive: true })
        await fs.rm(dir, { recursive: true, force: true })
      } catch (err2) {
        log.warn('gateway archiveFolder failed', input.label, err2 ?? err)
        return null
      }
    }
    log.info('gateway archived folder', { label: input.label, to: dest })
    this.emit('archive', undefined, path.basename(dest))
    return { archivedTo: dest }
  }

  // ── internals ─────────────────────────────────────────────────────────────
  /** Copy a deposit's source files into <items>/<id>/, skipping unreadable or
   *  oversized ones. Returns the files that actually landed. Never throws. */
  private async copyFiles(id: string, sources: string[]): Promise<ContentGatewayFile[]> {
    const out: ContentGatewayFile[] = []
    if (sources.length === 0) return out
    const destDir = path.join(this.itemsDir, id)
    try {
      await fs.mkdir(destDir, { recursive: true, mode: 0o700 })
    } catch (err) {
      log.warn('gateway item dir create failed', id, err)
      return out
    }
    for (const raw of sources.slice(0, MAX_FILES_PER_ITEM)) {
      const src = (raw || '').trim()
      if (!src) continue
      try {
        const st = await fs.stat(src)
        if (!st.isFile()) continue
        if (st.size > MAX_FILE_BYTES) {
          log.warn('gateway skip oversized file', src, st.size)
          continue
        }
        const name = safeBasename(src)
        const dest = path.join(destDir, name)
        await fs.copyFile(src, dest)
        out.push({ name, path: dest, bytes: st.size, sourcePath: src })
      } catch (err) {
        swallow(err, 'content_gateway.copy_file', { src })
      }
    }
    return out
  }

  /** Trim to the newest MAX_ITEMS, deleting the rolled-off items' file folders. */
  private async enforceCap(): Promise<void> {
    if (this.items.length <= MAX_ITEMS) return
    // Sort oldest-first, drop from the front.
    this.items.sort((a, b) => a.createdAt - b.createdAt)
    const dropped = this.items.splice(0, this.items.length - MAX_ITEMS)
    for (const it of dropped) {
      await fs.rm(path.join(this.itemsDir, it.id), { recursive: true, force: true }).catch((e) => swallow(e, 'content_gateway.evict_files', { id: it.id }))
    }
  }

  /** A collision-free archive destination derived from `label`. */
  private async uniqueArchivePath(label: string): Promise<string> {
    const base = safeBasename(label) || 'session'
    let candidate = path.join(this.archiveDir, base)
    let exists = await pathExists(candidate)
    if (!exists) return candidate
    // Suffix with a short timestamp so two deletes of the same title never clash.
    candidate = path.join(this.archiveDir, `${base}-${Date.now().toString(36)}`)
    exists = await pathExists(candidate)
    let n = 1
    while (exists) {
      candidate = path.join(this.archiveDir, `${base}-${Date.now().toString(36)}-${n++}`)
      exists = await pathExists(candidate)
    }
    return candidate
  }

  private emit(action: 'deposit' | 'retrieve' | 'purge' | 'archive', workspace: WorkspaceId | undefined, ref: string): void {
    try {
      this.bus?.emit('studio:gateway', { action, ...(workspace ? { workspace } : {}), ref })
    } catch (err) {
      swallow(err, 'content_gateway.emit', { action })
    }
  }
}

/** Last path segment, stripped of anything that isn't filename-safe. */
function safeBasename(p: string): string {
  const clean = (p.split(/[?#]/)[0] ?? p).split(/[\\/]/).pop() || 'file'
  return clean.replace(/[^\w.\-]+/g, '_').slice(0, 120) || 'file'
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

/** Validate + coerce one persisted manifest entry (defensive against a hand-edited
 *  or partially-written file). Returns null for anything unusable. */
function normalizeItem(raw: unknown): ContentGatewayItem | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || typeof r.fromWorkspace !== 'string') return null
  const files: ContentGatewayFile[] = Array.isArray(r.files)
    ? r.files
        .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === 'object')
        .filter((f) => typeof f.name === 'string' && typeof f.path === 'string')
        .map((f) => ({
          name: f.name as string,
          path: f.path as string,
          ...(typeof f.bytes === 'number' ? { bytes: f.bytes } : {}),
          ...(typeof f.sourcePath === 'string' ? { sourcePath: f.sourcePath } : {})
        }))
    : []
  const retrievals: ContentGatewayItem['retrievals'] = Array.isArray(r.retrievals)
    ? r.retrievals
        .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object')
        .filter((x) => typeof x.byWorkspace === 'string' && typeof x.at === 'number')
        .map((x) => ({ byWorkspace: x.byWorkspace as WorkspaceId, at: x.at as number }))
    : []
  return {
    id: r.id,
    fromWorkspace: r.fromWorkspace as WorkspaceId,
    ...(typeof r.fromTaskId === 'string' ? { fromTaskId: r.fromTaskId } : {}),
    ...(typeof r.text === 'string' ? { text: r.text } : {}),
    ...(typeof r.note === 'string' ? { note: r.note } : {}),
    files,
    createdAt: typeof r.createdAt === 'number' ? r.createdAt : Date.now(),
    retrievals
  }
}
