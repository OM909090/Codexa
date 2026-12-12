import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EXPECTED_CORE_TABLES } from '../main/core/DatabaseService'
import { mergeStudioConflicts, retireStudioWorkspace } from '../main/core/migrations/retireStudioWorkspace'
import { ConfigService, __setSafeStorageForTests } from '../main/core/ConfigService'
import { LifecycleManager } from '../main/core/LifecycleManager'
import { EventBus } from '../main/core/EventBus'
import { chunkForSqlite } from '../main/db/sqlChunk'
import { MemoryLibraryRepository } from '../main/db/repositories/MemoryLibraryRepository'
import { LiveTaskRepository } from '../main/db/repositories/LiveTaskRepository'
import { WhatsAppMasterRepository } from '../main/db/repositories/WhatsAppMasterRepository'
import { McpRegistryRepository } from '../main/db/repositories/McpRegistryRepository'
import { MemoryBookService } from '../main/knowledge/MemoryBookService'
import { IdentityService } from '../main/identity/IdentityService'
import { flattenUnion } from '../main/provider/gateway'
import {
  endpointHost,
  htmlToText,
  normalizeUrl,
  queryOverlap,
  recencyBoost
} from '../main/agent/tools/builtin/WebSearchTools'
import { MAX_WAKES_PER_WORKSPACE, MAX_PROMPT_LENGTH, SchedulerService } from '../main/schedule/SchedulerService'
import { createFileTools, invalidateFileReadCache } from '../main/agent/tools/builtin/FileTools'
import { PathValidator } from '../main/security/PathValidator'
import { sanitizeModelToolInput } from '../main/agent/Orchestrator'
import { ProviderSemaphore } from '../main/provider/semaphore'
import { matchesContactName } from '../main/agent/AgentCommService'
import { escapeRegExp, normalizeSessionDirs } from '../main/agent/sessionDirMigration'
import { GenerationSnapshotService } from '../main/agent/GenerationSnapshotService'
import { UpdateAggregator } from '../main/live/UpdateAggregator'
import { TaskSupervisor } from '../main/live/TaskSupervisor'
import { TaskStore } from '../main/live/TaskStore'
import { ResourceBroker } from '../main/live/ResourceBroker'
import { withCorrelation } from '../main/core/correlation'

const ROOT = path.resolve(__dirname, '../..')
const readRepo = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const DB_SERVICE_SRC = readRepo('src/main/core/DatabaseService.ts')

function extractTableDdl(src: string, table: string): string {
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = src.indexOf(head)
  if (start < 0) throw new Error(`DDL not found for ${table}`)
  let depth = 0
  let out = ''
  for (let i = start; i < src.length; i++) {
    if (src.startsWith('--', i)) {
      const nl = src.indexOf('\n', i)
      i = nl < 0 ? src.length : nl
      out += '\n'
      continue
    }
    const ch = src[i] ?? ''
    out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error(`Unterminated DDL for ${table}`)
}

const tmpDirs: string[] = []
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

/** Minimal DatabaseService wrapper over node:sqlite DatabaseSync for repo unit tests. */
function wrapDb(db: DatabaseSync): never {
  return {
    raw: db,
    transaction<T>(fn: () => T): T {
      db.exec('BEGIN')
      try {
        const res = fn()
        db.exec('COMMIT')
        return res
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }
  } as never
}

const origDataDir = process.env.CODEXA_DATA_DIR

afterEach(() => {
  __setSafeStorageForTests(null)
  if (origDataDir === undefined) delete process.env.CODEXA_DATA_DIR
  else process.env.CODEXA_DATA_DIR = origDataDir
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Audit Batch 05 — BUG-061 through BUG-110 regressions', () => {
  // ── BUG-061, BUG-062, BUG-067, BUG-071, BUG-072, BUG-076, BUG-081, BUG-086 ──
  it('BUG-061: EXPECTED_CORE_TABLES covers calls, whatsapp, ukg_*, and live_tasks tables', () => {
    expect(EXPECTED_CORE_TABLES.length).toBeGreaterThanOrEqual(45)
    for (const t of [
      'sessions',
      'messages',
      'calls',
      'call_events',
      'whatsapp_messages',
      'whatsapp_reactions',
      'ukg_ml_books',
      'ukg_ml_entries',
      'live_tasks',
      'live_task_events'
    ]) {
      expect(EXPECTED_CORE_TABLES).toContain(t)
    }
    expect(DB_SERVICE_SRC).toContain('EXPECTED_CORE_TABLES')
    expect(DB_SERVICE_SRC).not.toMatch(/hasCoreTables[\s\S]*?const required = \['sessions'/)
  })

  it('BUG-062: kg_nodes_fts sync triggers keep FTS index in sync on direct INSERT/UPDATE/DELETE', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE kg_nodes (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE VIRTUAL TABLE kg_nodes_fts USING fts5(node_id UNINDEXED, title, body, tags);
      CREATE TRIGGER IF NOT EXISTS trg_kg_nodes_fts_ai AFTER INSERT ON kg_nodes BEGIN
        DELETE FROM kg_nodes_fts WHERE node_id = NEW.id;
        INSERT INTO kg_nodes_fts (node_id, title, body, tags) VALUES (NEW.id, NEW.title, NEW.body, NEW.tags_json);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_kg_nodes_fts_au AFTER UPDATE OF title, body, tags_json ON kg_nodes BEGIN
        DELETE FROM kg_nodes_fts WHERE node_id = OLD.id;
        INSERT INTO kg_nodes_fts (node_id, title, body, tags) VALUES (NEW.id, NEW.title, NEW.body, NEW.tags_json);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_kg_nodes_fts_ad AFTER DELETE ON kg_nodes BEGIN
        DELETE FROM kg_nodes_fts WHERE node_id = OLD.id;
      END;
    `)
    db.prepare(`INSERT INTO kg_nodes VALUES ('n1','assistant','fact','Apollo','Moon mission','["space"]')`).run()
    const hit1 = db.prepare(`SELECT node_id FROM kg_nodes_fts WHERE kg_nodes_fts MATCH 'Apollo'`).all() as Array<{ node_id: string }>
    expect(hit1.map((r) => r.node_id)).toEqual(['n1'])

    db.prepare(`UPDATE kg_nodes SET title = 'Artemis', body = 'Lunar gateway' WHERE id = 'n1'`).run()
    expect(db.prepare(`SELECT node_id FROM kg_nodes_fts WHERE kg_nodes_fts MATCH 'Apollo'`).all()).toHaveLength(0)
    expect(db.prepare(`SELECT node_id FROM kg_nodes_fts WHERE kg_nodes_fts MATCH 'Artemis'`).all()).toHaveLength(1)

    db.prepare(`DELETE FROM kg_nodes WHERE id = 'n1'`).run()
    expect(db.prepare(`SELECT node_id FROM kg_nodes_fts WHERE kg_nodes_fts MATCH 'Artemis'`).all()).toHaveLength(0)
    db.close()

    expect(DB_SERVICE_SRC).toContain('trg_kg_nodes_fts_ai')
    expect(DB_SERVICE_SRC).toContain('trg_kg_nodes_fts_au')
    expect(DB_SERVICE_SRC).toContain('trg_kg_nodes_fts_ad')
  })

  it('BUG-067, BUG-071, BUG-072, BUG-076, BUG-081, BUG-086: DatabaseService pragmas, indexes, dead schema, checkpoint, and basename error', () => {
    // BUG-067
    expect(DB_SERVICE_SRC).toContain("pragma('synchronous = NORMAL')")
    expect(DB_SERVICE_SRC).toContain("pragma('wal_autocheckpoint = 1000')")
    // BUG-071: redundant idx_messages_session dropped
    expect(DB_SERVICE_SRC).not.toContain('CREATE INDEX IF NOT EXISTS idx_messages_session ON')
    expect(DB_SERVICE_SRC).toContain('DROP INDEX IF EXISTS idx_messages_session')
    // BUG-072: ukg_memory_index not created on fresh DBs
    expect(DB_SERVICE_SRC).not.toContain('CREATE TABLE IF NOT EXISTS ukg_memory_index')
    expect(DB_SERVICE_SRC).not.toContain("'ukg_memory_index'")
    const usrSrc = readRepo('src/main/db/repositories/UnifiedSourceRepository.ts')
    expect(usrSrc).toContain('sqlite_master')
    // BUG-076: WAL checkpoint on close
    expect(DB_SERVICE_SRC).toContain('wal_checkpoint(TRUNCATE)')
    // BUG-081: corrupt-DB user message uses basename instead of full filesystem path
    expect(DB_SERVICE_SRC).toContain('basename(this.path)')
    expect(DB_SERVICE_SRC).not.toContain('`Database at ${this.path}')
    // BUG-086: composite index on calls (status, created_at DESC)
    expect(DB_SERVICE_SRC).toContain('idx_calls_status_created ON calls (status, created_at DESC)')
  })

  // ── BUG-066: retireStudioWorkspace conflict merge & safe identifiers ───────
  it('BUG-066: mergeStudioConflicts deduplicates colliding studio rows while default retireStudioWorkspace stays backwards-compatible', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE working_memory (scope TEXT PRIMARY KEY, val TEXT);
      INSERT INTO working_memory VALUES ('assistant', 'keep'), ('studio', 'legacy');
    `)
    retireStudioWorkspace(db)
    const afterDefault = db.prepare(`SELECT scope FROM working_memory ORDER BY scope`).all() as Array<{ scope: string }>
    expect(afterDefault.map((r) => r.scope)).toEqual(['assistant', 'studio'])

    const merged = mergeStudioConflicts(db)
    expect(merged).toBe(1)
    const afterMerge = db.prepare(`SELECT scope, val FROM working_memory`).all() as Array<{ scope: string; val: string }>
    expect(afterMerge).toEqual([{ scope: 'assistant', val: 'keep' }])
    db.close()
  })

  // ── BUG-063 & BUG-068: MemoryLibraryRepository LIKE escaping & null safety ─
  it('BUG-063 & BUG-068: MemoryLibraryRepository escapes LIKE wildcards and avoids non-null assertions', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_books'))
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ukg_ml_books_slug ON ukg_ml_books (scope, slug);`)
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_chapters'))
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ukg_ml_chapters_slug ON ukg_ml_chapters (book_id, slug);`)
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_entries'))
    db.exec(`ALTER TABLE ukg_ml_entries ADD COLUMN branch_id TEXT;`)
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_branches'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_revisions'))

    const repo = new MemoryLibraryRepository(wrapDb(db))
    repo.upsertBook({ id: 'b1', scope: 'assistant', slug: 'notes', title: 'Notes', kind: 'general', createdAt: 1, updatedAt: 1 })
    repo.upsertChapter({ id: 'c1', bookId: 'b1', slug: 'ch1', title: 'Chapter 1', ordinal: 0, createdAt: 1, updatedAt: 1 })
    repo.upsertEntry({
      id: 'e1', chapterId: 'c1', title: 'Regular Note', detail: 'Hello world',
      recordKind: 'fact', recordRef: 'r1', confidence: 0.9, importance: 0.5, isCurrent: true, createdAt: 1, updatedAt: 1
    })
    repo.upsertEntry({
      id: 'e2', chapterId: 'c1', title: 'Discount 50% off', detail: 'Use code A_B',
      recordKind: 'fact', recordRef: 'r2', confidence: 0.9, importance: 0.5, isCurrent: true, createdAt: 2, updatedAt: 2
    })

    const pctHits = repo.searchEntries('assistant', '%')
    expect(pctHits.map((e) => e.title)).toEqual(['Discount 50% off'])
    const usHits = repo.searchEntries('assistant', 'A_B')
    expect(usHits.map((e) => e.title)).toEqual(['Discount 50% off'])
    const normalHits = repo.searchEntries('assistant', 'Hello')
    expect(normalHits.map((e) => e.title)).toEqual(['Regular Note'])
    db.close()

    const src = readRepo('src/main/db/repositories/MemoryLibraryRepository.ts')
    expect(src).toContain("ESCAPE '\\\\'")
    expect(src).not.toMatch(/map(Book|Chapter|Entry|Branch)\([^)]+\)!/)
  })

  // ── BUG-064 & BUG-078: KnowledgeRepository LIKE escaping & SQLite IN chunking
  it('BUG-064 & BUG-078: chunkForSqlite caps chunks at 500 and KnowledgeRepository escapes LIKE wildcards', () => {
    const ids = Array.from({ length: 1250 }, (_, i) => `id-${i}`)
    const chunks = chunkForSqlite(ids)
    expect(chunks.length).toBe(3)
    expect(chunks.every((c) => c.length <= 500)).toBe(true)
    expect(chunks.flat().length).toBe(1250)

    const krSrc = readRepo('src/main/db/repositories/KnowledgeRepository.ts')
    expect(krSrc).toContain("ESCAPE '\\\\'")
    expect(krSrc).toContain('chunkForSqlite(ids')
  })

  // ── BUG-069 & BUG-070: MemoryBookService null safety & bounded LRU cache ───
  it('BUG-069 & BUG-070: MemoryBookService avoids non-null assertions and bounds its library cache', () => {
    const src = readRepo('src/main/knowledge/MemoryBookService.ts')
    expect(src).not.toMatch(/getBookBySlug\([^)]+\)!/)
    expect(src).not.toMatch(/getBranch\([^)]+\)!/)
    expect(src).not.toMatch(/getEntry\([^)]+\)!/)
    expect(src).toContain('CACHE_MAX')
    expect(src).toContain('CACHE_TTL_MS')

    const db = new DatabaseSync(':memory:')
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_books'))
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ukg_ml_books_slug ON ukg_ml_books (scope, slug);`)
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_chapters'))
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ukg_ml_chapters_slug ON ukg_ml_chapters (book_id, slug);`)
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_entries'))
    db.exec(`ALTER TABLE ukg_ml_entries ADD COLUMN branch_id TEXT;`)
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_branches'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'ukg_ml_revisions'))

    const svc = new MemoryBookService(wrapDb(db))
    for (let i = 0; i < 80; i++) {
      svc.getLibrary(`scope-${i}`)
    }
    const cacheMap = (svc as unknown as { cache: Map<string, unknown> }).cache
    expect(cacheMap.size).toBeLessThanOrEqual(32)
    db.close()
  })

  // ── BUG-073: WhatsAppMasterRepository empty patch guards ───────────────────
  it('BUG-073: WhatsAppMasterRepository patch methods safely no-op on empty patch objects', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'wa_capture_cursor'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'wa_workers'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'wa_instructions'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'wa_worker_tasks'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'wa_relays'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'wa_master_events'))

    const repo = new WhatsAppMasterRepository(wrapDb(db))
    const now = Date.now()
    expect(() => repo.patchWorker('123@s.whatsapp.net', {}, now)).not.toThrow()
    expect(() => repo.patchTask('t1', {}, now)).not.toThrow()
    expect(() => repo.patchRelay('r1', {}, now)).not.toThrow()
    db.close()
  })

  // ── BUG-074 & BUG-082: LiveTaskRepository empty-set guard & stmt caching ───
  it('BUG-074 & BUG-082: LiveTaskRepository guards empty updates and caches prepared statements', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'live_tasks'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'live_task_events'))

    const repo = new LiveTaskRepository(wrapDb(db))
    repo.insertTask({
      taskId: 'lt-1',
      ordinal: 1,
      conversationKey: 'assistant',
      workspace: 'assistant',
      title: 'Test',
      goal: 'Goal',
      grants: [],
      root: '/tmp',
      status: 'running',
      createdAt: 1000,
      updatedAt: 1000,
      seenSeq: 0,
      toldSeq: 0
    })
    expect(() => repo.updateTask('lt-1', {})).not.toThrow()
    repo.updateTask('lt-1', { status: 'completed', updatedAt: 2000 })
    repo.updateTask('lt-1', { status: 'failed', updatedAt: 3000 })
    const cache = (repo as unknown as { updateStmtCache: Map<string, unknown> }).updateStmtCache
    expect(cache.size).toBe(1)
    db.close()
  })

  // ── BUG-079: waStore reactionsByIds chunks > 500 IDs ───────────────────────
  it('BUG-079: waStore reactionsByIds chunks messageIds into batches of 500', () => {
    const src = readRepo('src/main/services/whatsapp/waStore.ts')
    expect(src).toContain('CHUNK_SIZE = 500')
    expect(src).toMatch(/for\s*\(let i = 0; i < wanted\.length; i \+= CHUNK_SIZE\)/)
  })

  // ── BUG-083: McpRegistryRepository portable NULLS LAST ordering ────────────
  it('BUG-083: McpRegistryRepository orders null updated_at last without SQLite 3.30-only syntax', () => {
    const src = readRepo('src/main/db/repositories/McpRegistryRepository.ts')
    expect(src).not.toContain('NULLS LAST')
    expect(src).toContain('COALESCE(updated_at, 0)')

    const db = new DatabaseSync(':memory:')
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'mcp_registry'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'mcp_registry_sync'))
    db.exec(extractTableDdl(DB_SERVICE_SRC, 'marketplace'))
    db.exec(`
      ALTER TABLE marketplace ADD COLUMN health_state TEXT NOT NULL DEFAULT 'ok';
      ALTER TABLE marketplace ADD COLUMN last_ok_at INTEGER;
      ALTER TABLE marketplace ADD COLUMN last_error TEXT;
      ALTER TABLE marketplace ADD COLUMN error_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE marketplace ADD COLUMN call_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE marketplace ADD COLUMN p50_latency_ms INTEGER;
      ALTER TABLE marketplace ADD COLUMN tool_surface_hash TEXT;
      ALTER TABLE marketplace ADD COLUMN risk_score REAL;
      ALTER TABLE marketplace ADD COLUMN risk_band TEXT;
      ALTER TABLE marketplace ADD COLUMN pinned_version TEXT;
    `)
    db.prepare(
      `INSERT INTO mcp_registry (name, version, status, updated_at, synced_at)
       VALUES
         ('a', '1.0', 'active', NULL, 1),
         ('b', '1.0', 'active', 100, 2),
         ('c', '1.0', 'active', 50, 3)`
    ).run()
    const repo = new McpRegistryRepository(wrapDb(db))
    const rows = repo.list()
    expect(rows.map((r) => r.name)).toEqual(['b', 'c', 'a'])
    db.close()
  })

  // ── BUG-065, BUG-075, BUG-085: IdentityService atomic writes, swallow, async flush
  it('BUG-065, BUG-075 & BUG-085: IdentityService uses async non-blocking writes, unique temp files, and no bare catches', async () => {
    const dir = makeTmpDir('codexa-id-')
    const summariesDir = path.join(dir, 'summaries')
    fs.mkdirSync(summariesDir, { recursive: true })
    const svc = new IdentityService()
    ;(svc as unknown as { summariesDir: string }).summariesDir = summariesDir
    svc.saveSummary('assistant', 'Ada is an engineer who loves mathematics.')
    // Immediate read-through from cache works synchronously
    expect(svc.getSummary('assistant')).toContain('Ada is an engineer')
    // Flush async write and confirm persisted cleanly without leftover .tmp files
    await svc.flushPendingWrites()
    const files = fs.readdirSync(summariesDir)
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false)
    expect(files.some((f) => f.endsWith('.md'))).toBe(true)

    const src = readRepo('src/main/identity/IdentityService.ts')
    expect(src).not.toMatch(/catch\s*\{/)
    expect(src).toContain('randomUUID')
    expect(src).toContain('queueAsyncWrite')
  })

  // ── BUG-077 & BUG-080: ConfigService prototype-pollution guard & Windows ACL docs
  it('BUG-077 & BUG-080: ConfigService strips __proto__/constructor/prototype keys during merge and documents Windows ACL behavior', () => {
    const dir = makeTmpDir('codexa-cfg-')
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}},"general":{"theme":"dark"}}',
      'utf8'
    )
    const svc = new ConfigService(dir)
    expect(svc.isDegradedReadOnly()).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(({} as Record<string, unknown>).polluted2).toBeUndefined()
    const evilPatch = JSON.parse('{"__proto__":{"polluted3":true}}')
    svc.save(evilPatch)
    expect(({} as Record<string, unknown>).polluted3).toBeUndefined()

    const src = readRepo('src/main/core/ConfigService.ts')
    expect(src).toMatch(/Windows.*ACL|ACL.*Windows/i)
    expect(src).toContain("seg === '__proto__'")
  })

  // ── BUG-084: LifecycleManager per-phase boot duration logging ──────────────
  it('BUG-084: LifecycleManager emits elapsedMs per boot phase', async () => {
    const lm = new LifecycleManager()
    let ran = false
    lm.on('init', 'phase-timer-test', async () => {
      ran = true
    })
    await lm.boot()
    expect(ran).toBe(true)
    const src = readRepo('src/main/core/LifecycleManager.ts')
    expect(src).toContain('elapsedMs')
  })

  // ── BUG-087: flattenUnion depth + cycle protection ─────────────────────────
  it('BUG-087: flattenUnion terminates safely on cyclic and deeply nested anyOf/oneOf/allOf schemas', () => {
    const cyclic: Record<string, unknown> = { type: 'object', description: 'loop' }
    cyclic.anyOf = [cyclic]
    expect(() => flattenUnion(cyclic)).not.toThrow()
    const flatCyclic = flattenUnion(cyclic)
    expect(flatCyclic.anyOf).toBeUndefined()

    let deep: Record<string, unknown> = { type: 'string' }
    for (let i = 0; i < 40; i++) {
      deep = { anyOf: [deep, { type: 'null' }] }
    }
    expect(() => flattenUnion(deep)).not.toThrow()

    const normal = flattenUnion({ anyOf: [{ type: 'string' }, { type: 'null' }] })
    expect(normal.type).toBe('string')
  })

  // ── BUG-088, BUG-089, BUG-094, BUG-095, BUG-096, BUG-110: WebSearchTools ───
  it('BUG-088: endpointHost fails closed (returns null) on malformed URLs instead of defaulting to localhost', () => {
    expect(endpointHost('not a valid url')).toBeNull()
    expect(endpointHost('')).toBeNull()
    expect(endpointHost('http://127.0.0.1:8080/search')).toBe('127.0.0.1')
    expect(endpointHost('https://example.com/api')).toBe('example.com')
  })

  it('BUG-089: htmlToText decodes entities in a single pass without double-unescaping &amp;lt;', () => {
    const out = htmlToText('Hello &amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt; &amp; &quot;ok&quot;')
    expect(out).toBe('Hello &lt;script&gt;alert(1)&lt;/script&gt; & "ok"')
    expect(out).not.toContain('<script>')
  })

  it('BUG-094: queryOverlap scores non-ASCII (Devanagari, CJK, Arabic, Cyrillic) queries accurately', () => {
    const hiScore = queryOverlap('मौसम दिल्ली', {
      title: 'दिल्ली का मौसम आज',
      url: 'https://example.in',
      snippet: 'आज दिल्ली में मौसम साफ है'
    })
    expect(hiScore).toBeGreaterThan(0.5)

    const jaScore = queryOverlap('東京 天気', {
      title: '東京 天気 予報',
      url: 'https://example.jp',
      snippet: '今日の 東京 は晴れ'
    })
    expect(jaScore).toBeGreaterThan(0.5)
  })

  it('BUG-095: recencyBoost handles future years dynamically (2029+) and penalizes future-dated SEO spam', () => {
    const futureNow = Date.UTC(2029, 5, 15)
    const freshHit = {
      title: '2029 release notes',
      url: 'https://example.com/news',
      snippet: 'Released today',
      publishedDate: '2029-06-14T00:00:00Z'
    }
    const futureSpamHit = {
      title: 'Best 2029 deals',
      url: 'https://spam.example.com',
      snippet: 'Future spam',
      publishedDate: '2031-01-01T00:00:00Z'
    }
    const freshScore = recencyBoost(freshHit, 'latest release 2029', futureNow)
    const spamScore = recencyBoost(futureSpamHit, 'latest release 2029', futureNow)
    expect(freshScore).toBeGreaterThan(0)
    expect(spamScore).toBeLessThan(0)
  })

  it('BUG-096 & BUG-110: normalizeUrl preserves functional ref/source params, strips utm/fbclid, and WebSearchTools has no bare catches', () => {
    expect(normalizeUrl('https://github.com/org/repo?ref=main&utm_source=twitter&fbclid=abc')).toBe(
      'https://github.com/org/repo?ref=main'
    )
    expect(normalizeUrl('https://docs.example.com/api?source=v2&gclid=xyz')).toBe(
      'https://docs.example.com/api?source=v2'
    )
    const src = readRepo('src/main/agent/tools/builtin/WebSearchTools.ts')
    expect(src).not.toMatch(/catch\s*\{/)
  })

  // ── BUG-090: ChatService dispose(), bounded doneEmitted, watchdog cleanup ──
  it('BUG-090: ChatService implements dispose(), bounds doneEmitted, and unsubscribes EventBus listeners', () => {
    const src = readRepo('src/main/chat/ChatService.ts')
    expect(src).toContain('dispose(): void')
    expect(src).toContain('DONE_EMITTED_MAX')
    expect(src).toContain('watchdogTimers')
    expect(src).toContain('busUnsubscribers')
  })

  // ── BUG-091 & BUG-092: SchedulerService runId matching & DoS caps ──────────
  it('BUG-091 & BUG-092: SchedulerService enforces prompt/wake caps and settles explicit runId instead of oldest running record', () => {
    expect(MAX_WAKES_PER_WORKSPACE).toBe(50)
    expect(MAX_PROMPT_LENGTH).toBe(16_384)

    const svc = new SchedulerService({
      fire: async () => ({ taskId: 'task-1' })
    })

    expect(() =>
      svc.create({
        workspace: 'assistant',
        label: 'huge',
        prompt: 'x'.repeat(MAX_PROMPT_LENGTH + 1),
        everyMs: 60_000
      })
    ).toThrow(/prompt exceeds/i)

    for (let i = 0; i < MAX_WAKES_PER_WORKSPACE; i++) {
      svc.create({
        workspace: 'assistant',
        label: `wake-${i}`,
        prompt: `run ${i}`,
        everyMs: 60_000
      })
    }
    expect(() =>
      svc.create({
        workspace: 'assistant',
        label: 'one-too-many',
        prompt: 'overflow',
        everyMs: 60_000
      })
    ).toThrow(/maximum of 50/i)

    const runLog = (svc as unknown as { runLog: Array<Record<string, unknown>> }).runLog
    runLog.push(
      { id: 'run-old', wakeId: 'w1', wakeName: 'W', workspace: 'assistant', startedAt: 1000, status: 'running', taskId: 't-old' },
      { id: 'run-new', wakeId: 'w1', wakeName: 'W', workspace: 'assistant', startedAt: 2000, status: 'running', taskId: 't-new' }
    )
    svc.settleRun({ runId: 'run-new' }, { status: 'done', output: 'done' })
    expect(runLog.find((r) => r.id === 'run-old')?.status).toBe('running')
    expect(runLog.find((r) => r.id === 'run-new')?.status).toBe('done')

    runLog.push({ id: 'run-latest', wakeId: 'w1', wakeName: 'W', workspace: 'assistant', startedAt: 3000, status: 'running' })
    svc.settleRun({ wakeId: 'w1' }, { status: 'error', reason: 'boom' })
    expect(runLog.find((r) => r.id === 'run-latest')?.status).toBe('error')
    expect(runLog.find((r) => r.id === 'run-old')?.status).toBe('running')

    svc.dispose()
  })

  // ── BUG-093 & BUG-109: FileTools SHA-256 + compaction invalidation + ENOENT ─
  it('BUG-093 & BUG-109: FileTools detects same-size/same-mtime edits via SHA-256 and invalidates read cache on compaction', async () => {
    const dir = makeTmpDir('codexa-ft-')
    const file = path.join(dir, 'note.txt')
    fs.writeFileSync(file, 'AAAA', 'utf8')
    const fixedTime = new Date('2026-01-01T00:00:00Z')
    fs.utimesSync(file, fixedTime, fixedTime)

    const validator = new PathValidator()
    validator.grantRoot(dir)
    const tools = createFileTools(() => dir, validator)
    const readTool = tools.find((t) => t.name === 'read_file')
    expect(readTool).toBeDefined()

    const ac = new AbortController()
    await withCorrelation({ taskId: 't1', workspace: 'code' }, async () => {
      const r1 = await readTool!.run({ path: 'note.txt', __taskId: 't1', __step: 1, __workspace: 'code', __scope: 'code#s1' }, ac.signal)
      expect(r1.text).toContain('AAAA')

      const r2 = await readTool!.run({ path: 'note.txt', __taskId: 't1', __step: 2, __workspace: 'code', __scope: 'code#s1' }, ac.signal)
      expect(r2.text).toMatch(/unchanged/i)

      // Overwrite with SAME byte length and restore SAME mtime — SHA-256 must detect change!
      fs.writeFileSync(file, 'BBBB', 'utf8')
      fs.utimesSync(file, fixedTime, fixedTime)
      const r3 = await readTool!.run({ path: 'note.txt', __taskId: 't1', __step: 3, __workspace: 'code', __scope: 'code#s1' }, ac.signal)
      expect(r3.text).toContain('BBBB')
      expect(r3.text).not.toMatch(/unchanged/i)

      // After compaction invalidation, read_file must return full content again
      invalidateFileReadCache('code#s1')
      const r4 = await readTool!.run({ path: 'note.txt', __taskId: 't1', __step: 4, __workspace: 'code', __scope: 'code#s1' }, ac.signal)
      expect(r4.text).toContain('BBBB')
      expect(r4.text).not.toMatch(/unchanged/i)
    })

    const src = readRepo('src/main/agent/tools/builtin/FileTools.ts')
    expect(src).not.toMatch(/catch\s*\{/)
    expect(src).toContain('invalidateFileReadCache')
  })

  // ── BUG-097, BUG-099, BUG-100: Orchestrator input guard, null safety, catches
  it('BUG-097, BUG-099 & BUG-100: Orchestrator sanitizes non-object tool inputs, removes loop non-null assertions, and binds catch errors', () => {
    expect(sanitizeModelToolInput(null)).toEqual({})
    expect(sanitizeModelToolInput(undefined)).toEqual({})
    expect(sanitizeModelToolInput('string-arg')).toEqual({})
    expect(sanitizeModelToolInput(42)).toEqual({})
    expect(sanitizeModelToolInput([1, 2, 3])).toEqual({})
    expect(sanitizeModelToolInput({ path: 'a.ts', limit: 10 })).toEqual({ path: 'a.ts', limit: 10 })

    const src = readRepo('src/main/agent/Orchestrator.ts')
    expect(src).not.toMatch(/catch\s*\{/)
    expect(src).toContain('invalidateFileReadCache')
    expect(src).toContain('sanitizeModelToolInput')
  })

  // ── BUG-098: ProviderService zero explicit any ─────────────────────────────
  it('BUG-098: ProviderService tears down streams using structural type guards with zero explicit any casts', () => {
    const src = readRepo('src/main/provider/ProviderService.ts')
    expect(src).not.toMatch(/\bas\s+any\b/)
  })

  // ── BUG-101: semaphore queue shift null safety ─────────────────────────────
  it('BUG-101: ProviderSemaphore has zero next!.wake() non-null assertions and handles abort + release safely', async () => {
    const src = readRepo('src/main/provider/semaphore.ts')
    expect(src).not.toContain('next!')

    const sem = new ProviderSemaphore(() => 1)
    const ac1 = new AbortController()
    const rel1 = await sem.acquire(ac1.signal)
    const ac2 = new AbortController()
    const p2 = sem.acquire(ac2.signal)
    const ac3 = new AbortController()
    const p3 = sem.acquire(ac3.signal)
    ac2.abort()
    const rel2 = await p2
    expect(typeof rel2).toBe('function')
    rel2()
    rel1()
    const rel3 = await p3
    expect(typeof rel3).toBe('function')
    rel3()
  })

  // ── BUG-102 & BUG-103: MessagingTools & SpeechTools null safety & catches ──
  it('BUG-102 & BUG-103: MessagingTools and SpeechTools contain zero bare catches and guard JID/candidate assertions', () => {
    const msgSrc = readRepo('src/main/agent/tools/builtin/MessagingTools.ts')
    expect(msgSrc).not.toMatch(/catch\s*\{/)
    expect(msgSrc).not.toContain('recipient.jid!')
    expect(msgSrc).not.toContain('hits[0]!')
    expect(msgSrc).not.toContain('candidates[0]!')

    const speechSrc = readRepo('src/main/agent/tools/builtin/SpeechTools.ts')
    expect(speechSrc).not.toMatch(/catch\s*\{/)
  })

  // ── BUG-104: TaskSupervisor orphan pruning & dispose() ─────────────────────
  it('BUG-104: TaskSupervisor prunes orphaned sandboxes/pending questions on watchdog sweep and dispose()', () => {
    const bus = new EventBus()
    const store = new TaskStore(null)
    const broker = new ResourceBroker()
    const sup = new TaskSupervisor({
      store,
      broker,
      bus,
      orchestrator: {} as never,
      session: {} as never,
      memory: {} as never,
      tools: { listFor: () => [] } as never,
      getProjectRoot: () => '/tmp',
      homeDir: '/tmp',
      workspaceDataDir: () => '/tmp',
      watchdogMs: 0
    })

    const sandboxes = (sup as unknown as { sandboxes: Map<string, unknown> }).sandboxes
    const pending = (sup as unknown as { pending: Map<string, { taskId: string; questionId: string; resolve: () => void; cancel: (r: string) => void }> }).pending
    let cancelledReason = ''
    sandboxes.set('ghost-task', { root: '/tmp', writeRoots: [], readRoots: [] })
    pending.set('q-ghost', {
      taskId: 'ghost-task',
      questionId: 'q-ghost',
      resolve: () => {},
      cancel: (r) => {
        cancelledReason = r
      }
    })

    sup.checkStalls()
    expect(sandboxes.size).toBe(0)
    expect(pending.size).toBe(0)
    expect(cancelledReason).toContain('no longer running')

    sandboxes.set('ghost-2', { root: '/tmp', writeRoots: [], readRoots: [] })
    sup.dispose()
    expect(sandboxes.size).toBe(0)
  })

  // ── BUG-105: UpdateAggregator null safety on empty events ──────────────────
  it('BUG-105: UpdateAggregator guards empty events and has zero non-null assertions in developmentFor', () => {
    const src = readRepo('src/main/live/UpdateAggregator.ts')
    expect(src).not.toContain('events[events.length - 1]!')
    expect(src).not.toContain("of('BLOCKED').pop()!")
    expect(src).not.toContain("of('STALLED').pop()!")
    expect(src).not.toContain("of('PROGRESS').pop()!")

    const store = new TaskStore(null)
    const agg = new UpdateAggregator(store)
    const dev = (agg as unknown as { developmentFor: (v: unknown, e: unknown[], r: string) => unknown }).developmentFor(
      { taskId: 't1', ordinal: 1, title: 'T', status: 'running', phase: 'working', lastSeq: 0, updatedAt: 1 },
      [],
      ''
    )
    expect(dev).toBeNull()
  })

  // ── BUG-106: AgentCommService Unicode & hyphen-safe word boundaries ────────
  it('BUG-106: matchesContactName matches hyphenated, dotted, @-prefixed, and Unicode names without partial-word false positives', () => {
    expect(matchesContactName('please ask @code-reviewer to inspect', '@code-reviewer')).toBe(true)
    expect(matchesContactName('please ask @code-reviewer to inspect', 'code-reviewer')).toBe(true)
    expect(matchesContactName('do not match my-code-reviewer-2', 'code-reviewer')).toBe(false)
    expect(matchesContactName('send update to dr.smith right now', 'dr.smith')).toBe(true)
    expect(matchesContactName('संदेश अमित को भेजो', 'अमित')).toBe(true)
    expect(matchesContactName('संदेश अमितकुमार को भेजो', 'अमित')).toBe(false)
    expect(matchesContactName('メッセージ 田中 さんへ', '田中')).toBe(true)
  })

  // ── BUG-107: sessionDirMigration regex-escapes workspace IDs ───────────────
  it('BUG-107: normalizeSessionDirs escapes regex metacharacters in workspace IDs', () => {
    expect(escapeRegExp('ws.a+b(1)')).toBe('ws\\.a\\+b\\(1\\)')

    const root = makeTmpDir('codexa-sessmig-')
    const ws = 'a.b'
    const sessionsDir = path.join(root, ws, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const uuid = '12345678-1234-1234-1234-123456789abc'
    const decoy = path.join(sessionsDir, `axb-ws-axb-${uuid}`)
    const realLegacy = path.join(sessionsDir, `a.b-ws-a.b-${uuid}`)
    fs.mkdirSync(decoy)
    fs.mkdirSync(realLegacy)
    fs.writeFileSync(path.join(realLegacy, 'hello.txt'), 'hi', 'utf8')

    const moved = normalizeSessionDirs(root, [ws])
    expect(moved).toBe(1)
    expect(fs.existsSync(decoy)).toBe(true)
    expect(fs.existsSync(path.join(sessionsDir, `ws-a.b-${uuid}`, 'hello.txt'))).toBe(true)
  })

  // ── BUG-108: GenerationSnapshotService null safety & bound catch errors ────
  it('BUG-108: GenerationSnapshotService guards conflict/refusal indexing and binds catch errors', async () => {
    const src = readRepo('src/main/agent/GenerationSnapshotService.ts')
    expect(src).not.toMatch(/catch\s*\{/)
    expect(src).not.toContain('conflicts[0]!')
    expect(src).not.toContain('refusals[0]!')

    const dir = makeTmpDir('codexa-snap-')
    const wsDir = makeTmpDir('codexa-snap-ws-')
    const file = path.join(wsDir, 'a.txt')
    fs.writeFileSync(file, 'v1', 'utf8')

    const svc = new GenerationSnapshotService(dir)
    await svc.onFileWrite({ generationId: 'gen-1', workspace: 'code', absPath: file, rel: 'a.txt', newContent: 'v2' })
    fs.writeFileSync(file, 'user-edit', 'utf8')
    const res = await svc.apply('gen-1')
    expect(res.ok).toBe(false)
    expect(res.status).toBe('conflict')
    expect(res.message).toContain('a.txt')
  })
})
