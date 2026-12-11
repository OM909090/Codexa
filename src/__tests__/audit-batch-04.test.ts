import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { RENDERER_CSP_POLICY, RENDERER_CSP_DIRECTIVES } from '../shared/csp'
import { isSecretEnvValue, scrubSecretEnv } from '../main/security/EnvScrubber'
import { PathValidator } from '../main/security/PathValidator'
import { InputSanitizer } from '../main/security/InputSanitizer'
import { LifecycleManager } from '../main/core/LifecycleManager'
import { EventBus } from '../main/core/EventBus'
import { ConfigService, __setSafeStorageForTests } from '../main/core/ConfigService'
import { applyForeignKeysV44, V44_FK_TABLE_SPECS } from '../main/core/migrations/foreignKeysV44'
import type { AppError } from '../shared/types'

const ROOT = path.resolve(__dirname, '../..')
const readRepo = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8')

function extractTableDdl(src: string, table: string): string {
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = src.indexOf(head)
  if (start < 0) throw new Error(`DDL not found for ${table}`)
  let depth = 0
  let out = ''
  for (let i = start; i < src.length; i++) {
    if (src.startsWith('--', i)) {
      i = src.indexOf('\n', i)
      out += '\n'
      continue
    }
    const ch = src[i]!
    out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error(`Unterminated DDL for ${table}`)
}

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string): Buffer => Buffer.from(`MOCK::${plain}`, 'utf8'),
  decryptString: (buf: Buffer): string => {
    const s = buf.toString('utf8')
    if (!s.startsWith('MOCK::')) throw new Error('decrypt failed')
    return s.slice('MOCK::'.length)
  }
}

afterEach(() => {
  __setSafeStorageForTests(null)
})

describe('Audit Batch 04 — BUG-041 through BUG-060 regressions', () => {
  // ── BUG-041 & BUG-052: CSP hardening & lockstep parity ───────────────────
  it('BUG-041 & BUG-052: enforces upgrade-insecure-requests and drops external https:/dead localhost ports across CSP & HTML', () => {
    expect(RENDERER_CSP_DIRECTIVES).toContain('upgrade-insecure-requests')
    expect(RENDERER_CSP_POLICY).toContain('upgrade-insecure-requests')
    expect(RENDERER_CSP_POLICY).not.toMatch(/img-src[^;]*https:/)
    expect(RENDERER_CSP_POLICY).not.toMatch(/media-src[^;]*https:/)
    expect(RENDERER_CSP_POLICY).not.toContain('127.0.0.1:8880')
    expect(RENDERER_CSP_POLICY).not.toContain('127.0.0.1:8881')

    for (const htmlFile of ['src/renderer/index.html', 'src/renderer/island.html']) {
      const html = readRepo(htmlFile)
      expect(html).toContain('upgrade-insecure-requests')
      expect(html).not.toContain('127.0.0.1:8880')
      expect(html).not.toContain('127.0.0.1:8881')
    }
  })

  // ── BUG-042 & BUG-051: Preload isolation & typed factory ─────────────────
  it('BUG-042 & BUG-051: preload exposes a strictly typed createCodexaApi factory with isolated listeners and no `as never` casts', () => {
    const src = readRepo('src/preload/index.ts')
    expect(src).toContain('export function createCodexaApi(): CodexaApi')
    expect(src).not.toContain('as never')
    expect(src).toContain('try {')
    expect(src).toContain('catch (err)')
  })

  // ── BUG-043: createBackend floating promises & silent catches ────────────
  it('BUG-043: createBackend has no bare silent catch blocks and attaches handlers to async teardown/boot calls', () => {
    const src = readRepo('src/main/backend/createBackend.ts')
    expect(src).not.toMatch(/\bcatch\s*\{\s*\}/)
    expect(src).not.toMatch(/void\s+whatsapp\.start\(\)\s*$/)
    expect(src).not.toMatch(/void\s+telegram\.start\(\)\s*$/)
  })

  // ── BUG-044: EnvScrubber git SHA false positive ──────────────────────────
  it('BUG-044: EnvScrubber preserves 40-char git SHAs while still redacting high-entropy tokens', () => {
    const gitSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    expect(isSecretEnvValue(gitSha)).toBe(false)
    expect(isSecretEnvValue(sha256)).toBe(false)

    const realToken = 'Zx9Qp2Lm7Vn4Kr8Wt1Ys6Bj3Hc5Df0Gm2Np4Qr7St9Uv1Wx3'
    expect(isSecretEnvValue(realToken)).toBe(true)
    expect(isSecretEnvValue('sk-proj-abcdefghijklmnopqrstuvwxyz123456')).toBe(true)

    const scrubbed = scrubSecretEnv({
      GIT_COMMIT: gitSha,
      GITHUB_SHA: gitSha,
      CUSTOM_TOKEN_VALUE: realToken,
      OPENAI_API_KEY: 'sk-1234567890abcdefghijklmnop'
    })
    expect(scrubbed.GIT_COMMIT).toBe(gitSha)
    expect(scrubbed.GITHUB_SHA).toBe(gitSha)
    expect(scrubbed.CUSTOM_TOKEN_VALUE).toBeUndefined()
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined()
  })

  // ── BUG-045: PathValidator ADS & macOS named fork rejection ──────────────
  it('BUG-045: PathValidator rejects Windows Alternate Data Streams and macOS named forks', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codexa-pv-'))
    try {
      const pv = new PathValidator()
      pv.grantRoot(tmp)
      expect(() => pv.validate(path.join(tmp, 'file.txt:Zone.Identifier'))).toThrow(/Alternate Data Stream/i)
      expect(() => pv.validate(path.join(tmp, 'file.txt::$DATA'))).toThrow(/Alternate Data Stream/i)
      expect(() => pv.validate('C:\\Users\\alice\\file.txt:hidden')).toThrow(/Alternate Data Stream/i)
      expect(() => pv.validate(path.join(tmp, 'file.txt/..namedfork/rsrc'))).toThrow(/resource fork/i)

      const safeFile = path.join(tmp, 'normal.txt')
      fs.writeFileSync(safeFile, 'ok')
      expect(pv.validate(safeFile)).toBe(fs.realpathSync(safeFile))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  // ── BUG-046: logger lint hygiene & bound catch errors ────────────────────
  it('BUG-046: logger uses targeted eslint-disable rationale and binds catch errors', () => {
    const src = readRepo('src/shared/logger.ts')
    expect(src).toContain('eslint-disable-next-line no-console')
    expect(src).not.toMatch(/\bcatch\s*\{/)
  })

  // ── BUG-047: ipc.ts lint hygiene ─────────────────────────────────────────
  it('BUG-047: ipc.ts cleans up type-only imports and floating async calls', () => {
    const src = readRepo('src/main/backend/ipc.ts')
    expect(src).toContain("import type { BackgroundCommands } from '../services/BackgroundCommands'")
    expect(src).not.toMatch(/^\s*void\s+channels\.stopWhatsApp\(\)\s*$/m)
  })

  // ── BUG-048: ComputerUseEngine driver allowlist matches security comment ─
  it('BUG-048: ComputerUseEngine excludes user-writable ~/.local/bin/cua-driver from driver locations', () => {
    const src = readRepo('src/main/system/ComputerUseEngine.ts')
    expect(src).not.toContain("'.local', 'bin', 'cua-driver'")
  })

  // ── BUG-049: Typed IPC embeddings contracts ──────────────────────────────
  it('BUG-049: shared IPC defines typed EmbeddingsStats and EmbeddingsTestResult interfaces', () => {
    const src = readRepo('src/shared/ipc.ts')
    expect(src).toContain('export interface EmbeddingsStats')
    expect(src).toContain('export interface EmbeddingsTestResult')
    expect(src).toContain('getEmbeddingsStats(): Promise<EmbeddingsStats | null>')
    expect(src).not.toContain('getEmbeddingsStats(): Promise<Record<string, unknown> | null>')
  })

  // ── BUG-050: InputSanitizer BigInt serialization safety ──────────────────
  it('BUG-050: InputSanitizer converts BigInt values so JSON.stringify never throws', () => {
    const sanitizer = new InputSanitizer()
    const scrubbed = sanitizer.sanitizeObject({
      id: 9007199254740993123456n,
      nested: [1n, { count: 42n }],
      normal: 'hello'
    })
    expect(() => JSON.stringify(scrubbed)).not.toThrow()
    expect(scrubbed).toEqual({
      id: '9007199254740993123456',
      nested: ['1', { count: '42' }],
      normal: 'hello'
    })
  })

  // ── BUG-053: LifecycleManager dispose() settles delayed hooks ────────────
  it('BUG-053: LifecycleManager.dispose() resolves pending delayed hooks so settleDetached() never deadlocks', async () => {
    const lm = new LifecycleManager()
    const hookRan = vi.fn()
    lm.onDetached('post-init', 'very-delayed', hookRan, 60_000)

    await lm.boot()
    lm.dispose()

    const settled = await Promise.race([
      lm.settleDetached().then(() => 'settled'),
      new Promise<string>((r) => setTimeout(() => r('timeout'), 300))
    ])

    expect(settled).toBe('settled')
    expect(hookRan).not.toHaveBeenCalled()
  })

  // ── BUG-058: LifecycleManager boot() idempotency & dispose-mid-boot ──────
  it('BUG-058: LifecycleManager.boot() is idempotent and aborts remaining hooks if disposed mid-boot', async () => {
    const lm1 = new LifecycleManager()
    const runs = vi.fn()
    lm1.on('init', 'once', runs)
    await Promise.all([lm1.boot(), lm1.boot()])
    await lm1.boot()
    expect(runs).toHaveBeenCalledTimes(1)

    const lm2 = new LifecycleManager()
    const afterDispose = vi.fn()
    lm2.on('pre-init', 'trigger-dispose', async () => {
      lm2.dispose()
    })
    lm2.on('init', 'should-not-run', afterDispose)
    lm2.onDetached('post-init', 'detached-should-not-run', afterDispose)
    await lm2.boot()
    await lm2.settleDetached()
    expect(afterDispose).not.toHaveBeenCalled()
  })

  // ── BUG-059: EventBus async listener rejection isolation & ErrorReporter ─
  it('BUG-059: EventBus catches async listener rejections and reports them via ErrorReporter without recursing on app:error', async () => {
    const bus = new EventBus()
    const reported: AppError[] = []
    bus.on('app:error', (e) => {
      reported.push(e as AppError)
    })

    const nextListener = vi.fn()
    bus.on('demo:event', async () => {
      await Promise.resolve()
      throw new Error('async listener boom')
    })
    bus.on('demo:event', nextListener)

    bus.emit('demo:event', { ok: true })
    await new Promise((r) => setTimeout(r, 20))

    expect(nextListener).toHaveBeenCalledOnce()
    expect(reported).toHaveLength(1)
    expect(reported[0]?.code).toBe('eventbus.async_listener_rejected')
    expect(reported[0]?.technicalDetail).toContain('async listener boom')

    // Async rejection on `app:error` itself must NOT trigger infinite recursion.
    const bus2 = new EventBus()
    let appErrorCalls = 0
    bus2.on('app:error', async () => {
      appErrorCalls++
      throw new Error('error-sink async failure')
    })
    bus2.emit('app:error', { code: 'x', source: 'y', severity: 'error', userMessage: 'z', at: Date.now() })
    await new Promise((r) => setTimeout(r, 20))
    expect(appErrorCalls).toBe(1)
  })

  // ── BUG-054: ConfigService degraded read-only mode on non-ENOENT error ───
  it('BUG-054: ConfigService enters degraded read-only mode on non-ENOENT read errors and refuses to clobber settings.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexa-cfg-degraded-'))
    try {
      // Creating a directory at settings.json produces EISDIR (non-ENOENT) reliably even under root.
      const settingsPath = path.join(dir, 'settings.json')
      fs.mkdirSync(settingsPath)

      const cfg = new ConfigService(dir)
      expect(cfg.isDegradedReadOnly()).toBe(true)
      expect(() => cfg.save({ provider: { model: 'should-not-write' } })).toThrow(/degraded read-only/i)

      // Once the obstacle is resolved and reload() succeeds, saves work normally again.
      fs.rmdirSync(settingsPath)
      fs.writeFileSync(settingsPath, JSON.stringify({ provider: { apiKey: 'sk-preserved' } }))
      expect(cfg.reload()).toBe(true)
      expect(cfg.isDegradedReadOnly()).toBe(false)
      expect(cfg.get().provider.apiKey).toBe('sk-preserved')
      expect(() => cfg.save({ provider: { model: 'ok-now' } })).not.toThrow()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // ── BUG-060: ConfigService literal `enc:v1:` secret handling ─────────────
  it('BUG-060: ConfigService encrypts and round-trips a literal secret starting with `enc:v1:`', () => {
    const literalSecret = 'enc:v1:literal-user-token-xyz'

    // 1. With safeStorage available: must NOT store literalSecret raw on disk, and must round-trip.
    const dirEnc = fs.mkdtempSync(path.join(os.tmpdir(), 'codexa-cfg-enc-'))
    try {
      __setSafeStorageForTests(fakeSafeStorage)
      new ConfigService(dirEnc).save({ provider: { apiKey: literalSecret } })
      const raw = fs.readFileSync(path.join(dirEnc, 'settings.json'), 'utf8')
      expect(raw).not.toContain(literalSecret)
      expect(new ConfigService(dirEnc).get().provider.apiKey).toBe(literalSecret)
    } finally {
      fs.rmSync(dirEnc, { recursive: true, force: true })
    }

    // 2. Without safeStorage: escapes with plain:v1: so reload reads literalSecret (not locked ciphertext),
    //    and migrates cleanly once safeStorage becomes available.
    const dirPlain = fs.mkdtempSync(path.join(os.tmpdir(), 'codexa-cfg-plain-'))
    try {
      __setSafeStorageForTests(null)
      new ConfigService(dirPlain).save({ provider: { apiKey: literalSecret } })
      const reloaded = new ConfigService(dirPlain)
      expect(reloaded.get().provider.apiKey).toBe(literalSecret)
      expect(reloaded.lockedSecretPaths()).toEqual([])

      __setSafeStorageForTests(fakeSafeStorage)
      const migrated = new ConfigService(dirPlain)
      expect(migrated.get().provider.apiKey).toBe(literalSecret)
      expect(fs.readFileSync(path.join(dirPlain, 'settings.json'), 'utf8')).not.toContain(literalSecret)
    } finally {
      fs.rmSync(dirPlain, { recursive: true, force: true })
    }
  })

  // ── BUG-055 & BUG-056: DatabaseService busy_timeout ordering & -journal ──
  it('BUG-055 & BUG-056: DatabaseService sets busy_timeout before quick_check and quarantines -journal', () => {
    const src = readRepo('src/main/core/DatabaseService.ts')
    const busyIdx = src.indexOf("this.db.pragma('busy_timeout = 5000')")
    const checkIdx = src.indexOf('this.assertIntegrityOrQuarantine()')
    expect(busyIdx).toBeGreaterThan(-1)
    expect(checkIdx).toBeGreaterThan(-1)
    expect(busyIdx).toBeLessThan(checkIdx)
    expect(src).toContain("for (const suffix of ['-wal', '-shm', '-journal'])")
  })

  // ── BUG-057: DatabaseService 17-table FK DDL + v44 migration & cascades ──
  it('BUG-057: v44 DDL enforces foreign keys on all 17 tables and cascades/nullifies on parent delete', () => {
    const dbSrc = readRepo('src/main/core/DatabaseService.ts')
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON;')

    const tablesToCreate = [
      'sessions',
      'messages',
      'episodes',
      'usage',
      'usage_events',
      'context_state',
      'live_tasks',
      'live_task_events',
      'call_devices',
      'calls',
      'call_events',
      'call_transcripts',
      'whatsapp_contacts',
      'whatsapp_messages',
      'whatsapp_reactions',
      'ukg_sources',
      'ukg_ingest_queue',
      'ukg_assets',
      'ukg_dead_letters',
      'ukg_ml_books',
      'ukg_ml_chapters',
      'ukg_ml_entries',
      'ukg_ml_branches'
    ]
    for (const t of tablesToCreate) {
      db.exec(extractTableDdl(dbSrc, t))
    }

    // Verify all 17 tables carry their expected PRAGMA foreign_key_list constraint.
    expect(V44_FK_TABLE_SPECS).toHaveLength(17)
    for (const spec of V44_FK_TABLE_SPECS) {
      const fks = db.prepare(`PRAGMA foreign_key_list(${spec.table})`).all() as Array<{
        table: string
        from: string
        on_delete: string
      }>
      expect(
        fks.some(
          (fk) =>
            fk.table === spec.parentTable &&
            fk.from === spec.fkColumn &&
            fk.on_delete.toUpperCase() === spec.onDelete
        ),
        `expected FK ${spec.table}.${spec.fkColumn} -> ${spec.parentTable} ON DELETE ${spec.onDelete}`
      ).toBe(true)
    }

    // Verify runtime CASCADE & SET NULL behavior on parent delete.
    db.exec(`
      INSERT INTO sessions (id, title, workspace, created_at) VALUES ('s1', 'test', 'assistant', 1);
      INSERT INTO messages (session_id, role, content, created_at) VALUES ('s1', 'user', 'hi', 1);
      INSERT INTO usage (session_id, input_tokens) VALUES ('s1', 10);
      INSERT INTO usage_events (session_id, workspace, input_tokens, created_at) VALUES ('s1', 'assistant', 10, 1);
      INSERT INTO episodes (id, session_id, workspace, created_at) VALUES ('ep1', 's1', 'assistant', 1);
      INSERT INTO context_state (scope, session_id, updated_at) VALUES ('assistant', 's1', 1);
    `)
    db.exec(`DELETE FROM sessions WHERE id = 's1'`)
    expect((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c).toBe(0)
    expect((db.prepare('SELECT COUNT(*) AS c FROM usage').get() as { c: number }).c).toBe(0)
    expect((db.prepare('SELECT COUNT(*) AS c FROM context_state').get() as { c: number }).c).toBe(0)
    expect((db.prepare("SELECT session_id FROM episodes WHERE id = 'ep1'").get() as { session_id: string | null }).session_id).toBeNull()
    expect((db.prepare('SELECT session_id FROM usage_events').get() as { session_id: string | null }).session_id).toBeNull()

    // Book -> chapter -> entry -> branch multi-level cascade.
    db.exec(`
      INSERT INTO ukg_ml_books (id, scope, slug, title, created_at, updated_at) VALUES ('b1', 'global', 'b1', 'Book', 1, 1);
      INSERT INTO ukg_ml_chapters (id, book_id, slug, title, created_at, updated_at) VALUES ('c1', 'b1', 'c1', 'Chap', 1, 1);
      INSERT INTO ukg_ml_entries (id, chapter_id, title, created_at, updated_at) VALUES ('e1', 'c1', 'Entry', 1, 1);
      INSERT INTO ukg_ml_branches (id, scope, base_entry_id, title, created_at, updated_at) VALUES ('br1', 'global', 'e1', 'Alt', 1, 1);
      DELETE FROM ukg_ml_books WHERE id = 'b1';
    `)
    expect((db.prepare('SELECT COUNT(*) AS c FROM ukg_ml_chapters').get() as { c: number }).c).toBe(0)
    expect((db.prepare('SELECT COUNT(*) AS c FROM ukg_ml_entries').get() as { c: number }).c).toBe(0)
    expect((db.prepare('SELECT COUNT(*) AS c FROM ukg_ml_branches').get() as { c: number }).c).toBe(0)
    db.close()
  })

  it('BUG-057: applyForeignKeysV44 cleans orphaned rows, preserves valid rows + indexes, and passes foreign_key_check', () => {
    const db = new DatabaseSync(':memory:')
    // Simulate a legacy v43 database without foreign keys, containing both valid and orphaned rows.
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, workspace TEXT, platform TEXT, created_at INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, meta TEXT, created_at INTEGER);
      CREATE INDEX idx_messages_session ON messages (session_id);
      CREATE TABLE episodes (id TEXT PRIMARY KEY, session_id TEXT, workspace TEXT, scope TEXT, goal TEXT, started_at INTEGER, ended_at INTEGER, outcome TEXT, step_count INTEGER DEFAULT 0, tools_used TEXT, files_touched TEXT, errors TEXT, summary TEXT, created_at INTEGER);
      CREATE TABLE call_devices (device_id TEXT PRIMARY KEY, label TEXT NOT NULL, platform TEXT NOT NULL DEFAULT 'android', created_at INTEGER NOT NULL);
      CREATE TABLE calls (call_id TEXT PRIMARY KEY, correlation_id TEXT NOT NULL, direction TEXT NOT NULL, caller_type TEXT NOT NULL, caller_identity TEXT NOT NULL, recipient_type TEXT NOT NULL, recipient_identity TEXT NOT NULL, workspace TEXT NOT NULL, device_id TEXT, purpose_summary TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE call_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL, from_status TEXT, to_status TEXT, payload TEXT NOT NULL);

      INSERT INTO sessions (id, title, workspace, created_at) VALUES ('live', 'Live', 'assistant', 1);
      INSERT INTO messages (session_id, role, content, created_at) VALUES ('live', 'user', 'keep me', 1);
      INSERT INTO messages (session_id, role, content, created_at) VALUES ('ghost', 'user', 'orphan', 2);
      INSERT INTO episodes (id, session_id, workspace, created_at) VALUES ('ep-orphan', 'ghost', 'assistant', 1);
      INSERT INTO calls (call_id, correlation_id, direction, caller_type, caller_identity, recipient_type, recipient_identity, workspace, device_id, purpose_summary, status, created_at, updated_at)
        VALUES ('call-ok', 'c1', 'agent_to_user', 'agent', 'a', 'user', 'u', 'code', 'missing-dev', 'hi', 'ended', 1, 1);
      INSERT INTO call_events (call_id, at, type, payload) VALUES ('call-ok', 1, 'ended', '{}');
      INSERT INTO call_events (call_id, at, type, payload) VALUES ('call-ghost', 2, 'ended', '{}');
    `)

    db.exec('PRAGMA foreign_keys = OFF;')
    const res = applyForeignKeysV44(db)
    db.exec('PRAGMA foreign_keys = ON;')

    expect(res.cleaned).toBe(4) // 1 orphan message, 1 orphan episode session_id, 1 orphan call device_id, 1 orphan call_event
    expect(res.rebuilt).toEqual(expect.arrayContaining(['messages', 'episodes', 'calls', 'call_events']))
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    // Valid rows survived; orphaned rows cleaned/nullified.
    const msgs = db.prepare('SELECT session_id, content FROM messages').all() as Array<{ session_id: string; content: string }>
    expect(msgs).toEqual([{ session_id: 'live', content: 'keep me' }])
    expect((db.prepare("SELECT session_id FROM episodes WHERE id = 'ep-orphan'").get() as { session_id: string | null }).session_id).toBeNull()
    expect((db.prepare("SELECT device_id FROM calls WHERE call_id = 'call-ok'").get() as { device_id: string | null }).device_id).toBeNull()
    expect((db.prepare('SELECT COUNT(*) AS c FROM call_events').get() as { c: number }).c).toBe(1)

    // Indexes preserved after rebuild.
    const idxs = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='messages'")
      .all() as Array<{ name: string }>
    expect(idxs.map((i) => i.name)).toContain('idx_messages_session')
    db.close()
  })
})
