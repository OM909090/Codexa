/**
 * REGRESSION TESTS FOR THE AUDIT CRITICALS.
 *
 * Every test here pins a defect that was LIVE in this tree and is now fixed.
 * They are grouped by the class of harm, because that is how each one bites:
 *
 *   1. CROSS-SCOPE / CROSS-CONTACT ACCESS — a hard-isolated surface reaching
 *      somebody else's data (memory book, WhatsApp file transfer).
 *   2. PATH JAIL BYPASS — the sanctioned binary-write path handing back a raw
 *      path, so neither the workspace jail nor the credential firewall saw it.
 *   3. PROCESS + VOICE LIFECYCLE — a stopped command that keeps running, and a
 *      voice session that answers silence and cuts off its own replies.
 *   4. UI REACHABILITY — a control that exists but can never be reached.
 *
 * WHY THE MEMORY-BOOK TESTS USE `node:sqlite` AND NOT better-sqlite3:
 * better-sqlite3 is a native addon whose binary is rebuilt for Electron by the
 * packaging step, and it cannot load under vitest's Node. `node:sqlite` ships
 * with Node 22, so these run the REAL service against the REAL shipped DDL
 * (extracted from `DatabaseService.ts`, not copied) — the same approach as
 * `memory-library-mechanics.test.ts`.
 */
import { describe, expect, it, vi, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryBookService } from '../main/knowledge/MemoryBookService'
import { DocumentService } from '../main/documents/DocumentService'
import { FileTransferService, TransferError } from '../main/transfer/FileTransferService'
import { BackgroundCommands } from '../main/services/BackgroundCommands'
import { EventBus } from '../main/core/EventBus'
import { CallVoiceSession } from '../main/calls/CallVoiceSession'
import { CallAudioBridge, MIC_FRAME_BYTES } from '../main/calls/CallAudioBridge'
import type { DatabaseService } from '../main/core/DatabaseService'
import type { PathValidator } from '../main/security/PathValidator'
import type { SttPort, TtsPort, AgentPort } from '../main/calls/CallVoiceSession'

const SRC = readFileSync(fileURLToPath(new URL('../main/core/DatabaseService.ts', import.meta.url)), 'utf8')

/** The `CREATE TABLE IF NOT EXISTS <table> (…);` statement as shipped. */
function ddl(table: string): string {
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = SRC.indexOf(head)
  if (start < 0) throw new Error(`no DDL for ${table}`)
  let depth = 0
  let out = ''
  for (let i = start; i < SRC.length; i++) {
    if (SRC.startsWith('--', i)) {
      i = SRC.indexOf('\n', i)
      out += '\n'
      continue
    }
    const ch = SRC[i]!
    out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error(`unterminated DDL for ${table}`)
}

function indexes(): string[] {
  return [...SRC.matchAll(/(CREATE (?:UNIQUE )?INDEX IF NOT EXISTS idx_ukg_ml_\w+[\S\s]*?;)/g)].map((m) => m[1]!)
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

function openBookDb(): { db: DatabaseSync; svc: DatabaseService } {
  const db = new DatabaseSync(':memory:')
  for (const t of ['ukg_ml_books', 'ukg_ml_chapters', 'ukg_ml_entries', 'ukg_ml_revisions', 'ukg_ml_branches']) {
    db.exec(ddl(t))
  }
  for (const i of indexes()) db.exec(i)
  addColumnIfMissing(db, 'ukg_ml_entries', 'branch_id', 'TEXT')
  return { db, svc: { raw: db } as unknown as DatabaseService }
}

const CONTACT_A = 'whatsapp#111@s.whatsapp.net'
const CONTACT_B = 'whatsapp#222@s.whatsapp.net'

/** Temp directories created by these tests, removed after each one. */
const tempDirs: string[] = []
afterAll(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

/** A book + chapter with one fact in `scope`. */
function seedEntry(book: MemoryBookService, scope: string, title: string): string {
  const b = book.ensureBook(scope, 'Book', { kind: 'project' })
  const c = book.ensureChapter(b.id, 'General')
  return book.addEntry({ scope, chapterId: c.id, title, importance: 0.8 }).id
}

// ── 1. CROSS-SCOPE ACCESS ────────────────────────────────────────────────────

describe('memory book — a scope may only touch its OWN entries', () => {
  it('refuses to supersede an entry that belongs to another scope', () => {
    const { svc } = openBookDb()
    const book = new MemoryBookService(svc)
    const victimEntry = seedEntry(book, CONTACT_B, "Contact B's private fact")

    // Contact A names the victim's entry id. The id is not authorization.
    expect(() =>
      book.supersedeEntry(CONTACT_A, victimEntry, { title: 'rewritten by A' })
    ).toThrow(/in this scope/)

    // The victim's fact is untouched.
    const rows = svc.raw
      .prepare('SELECT title, is_current FROM ukg_ml_entries WHERE id = ?')
      .all(victimEntry) as unknown as Array<{ title: string; is_current: number }>
    expect(rows[0]?.title).toBe("Contact B's private fact")
    expect(rows[0]?.is_current).toBe(1)
  })

  it('refuses to branch off an entry that belongs to another scope', () => {
    const { svc } = openBookDb()
    const book = new MemoryBookService(svc)
    const victimEntry = seedEntry(book, CONTACT_B, "Contact B's private fact")

    expect(() =>
      book.openBranch({ scope: CONTACT_A, baseEntryId: victimEntry, title: 'stolen branch' })
    ).toThrow(/in this scope/)

    // No branch was created in the attacker's scope.
    const branches = svc.raw
      .prepare('SELECT COUNT(*) AS n FROM ukg_ml_branches WHERE scope = ?')
      .get(CONTACT_A) as unknown as { n: number }
    expect(branches.n).toBe(0)
  })

  it('refuses to resolve a branch that belongs to another scope', () => {
    const { svc } = openBookDb()
    const book = new MemoryBookService(svc)
    const victimEntry = seedEntry(book, CONTACT_B, "Contact B's private fact")
    const { branch } = book.openBranch({
      scope: CONTACT_B,
      baseEntryId: victimEntry,
      title: "Contact B's own branch"
    })

    // Contact A resolves (promotes/discards) the victim's branch.
    expect(() => book.resolveBranch(CONTACT_A, branch.id, 'discard')).toThrow(/in this scope/)

    // The victim's branch is still open — nothing was decided on their behalf.
    const row = svc.raw
      .prepare('SELECT status FROM ukg_ml_branches WHERE id = ?')
      .get(branch.id) as unknown as { status: string }
    expect(row.status).toBe('open')
  })

  it('still lets a scope manage its OWN entries', () => {
    const { svc } = openBookDb()
    const book = new MemoryBookService(svc)
    const id = seedEntry(book, CONTACT_A, "Contact A's fact")
    const { next } = book.supersedeEntry(CONTACT_A, id, { title: "Contact A's newer fact" })
    expect(next.title).toBe("Contact A's newer fact")
  })
})

describe('WhatsApp file transfer — a contact cannot read another contact\'s files', () => {
  const root = mkdtempSync(join(tmpdir(), 'xfer-iso-'))
  const transfers = mkdtempSync(join(tmpdir(), 'xfer-iso-out-'))
  tempDirs.push(root, transfers)
  // The WhatsApp workspace root holds one folder per contact.
  mkdirSync(join(root, '111@s.whatsapp.net'), { recursive: true })
  mkdirSync(join(root, '222@s.whatsapp.net'), { recursive: true })
  writeFileSync(join(root, '111@s.whatsapp.net', 'mine.pdf'), Buffer.from('%PDF-1.4'))
  writeFileSync(join(root, '222@s.whatsapp.net', 'theirs.pdf'), Buffer.from('%PDF-secret'))

  const svc = new FileTransferService({
    paths: { validate: (p: string) => p } as unknown as PathValidator,
    resolveRoot: () => root,
    transfersDir: transfers
  })

  it('refuses an ABSOLUTE path naming another contact\'s folder', async () => {
    const other = join(root, '222@s.whatsapp.net', 'theirs.pdf')
    await expect(
      svc.materialize(other, { workspace: 'whatsapp', conversationId: '111@s.whatsapp.net' })
    ).rejects.toThrow(TransferError)
  })

  it('refuses a RELATIVE path that climbs out of the contact\'s own folder', async () => {
    await expect(
      svc.materialize('../222@s.whatsapp.net/theirs.pdf', {
        workspace: 'whatsapp',
        conversationId: '111@s.whatsapp.net'
      })
    ).rejects.toThrow(/escapes the isolated WhatsApp contact folder/)
  })

  it('still resolves the contact\'s OWN file', async () => {
    const mine = join(root, '111@s.whatsapp.net', 'mine.pdf')
    const f = await svc.materialize(mine, {
      workspace: 'whatsapp',
      conversationId: '111@s.whatsapp.net'
    })
    expect(f.path).toBe(mine)
  })
})

// ── 2. PATH JAIL BYPASS ──────────────────────────────────────────────────────

describe('DocumentService — the sanctioned binary-write path stays jailed', () => {
  const root = mkdtempSync(join(tmpdir(), 'cdx-doc-jail-'))
  const outside = mkdtempSync(join(tmpdir(), 'cdx-doc-outside-'))
  tempDirs.push(root, outside)
  const secret = join(outside, 'id_rsa')
  writeFileSync(secret, 'PRIVATE KEY')

  // A firewall that REFUSES anything outside the workspace.
  const paths = {
    validate: (p: string) => {
      if (!p.startsWith(root)) throw new Error(`path is outside the granted roots: ${p}`)
      return p
    }
  } as unknown as PathValidator

  const svc = new DocumentService({
    getRoot: () => root,
    renderPdf: { render: async () => Buffer.from('%PDF') } as never,
    paths
  })

  it('refuses a relative traversal that reaches a credential file', () => {
    // The traversal TARGET EXISTS — which is exactly why the old
    // `existsSync(resolved)` short-circuit handed it back unvalidated.
    expect(() => svc.resolveJailed(`../${outside.split('/').pop()}/id_rsa`)).toThrow()
  })

  it('refuses an absolute path outside the granted roots', () => {
    expect(() => svc.resolveJailed(secret)).toThrow()
  })

  it('still allows a path inside the workspace root', () => {
    const inside = join(root, 'report.pdf')
    expect(svc.resolveJailed('report.pdf')).toBe(inside)
  })
})

// ── 3. PROCESS + VOICE LIFECYCLE ─────────────────────────────────────────────

describe('BackgroundCommands — terminating a command STOPS it', () => {
  it('kills the process tree, not just the registry entry', () => {
    const bus = new EventBus()
    const cmds = new BackgroundCommands(bus)
    let killed = 0
    cmds.start({
      command: 'sleep 1000',
      cwd: '/tmp',
      output: () => '',
      detached: true,
      kill: () => {
        killed++
      }
    })

    expect(cmds.list().length).toBe(1)
    expect(cmds.terminate('cmd_1')).toBe(true)
    // The process tree was stopped. Without this the command kept running
    // with the owner having no way left to stop it.
    expect(killed).toBe(1)
    expect(cmds.list().length).toBe(0)
  })

  it('a kill that throws does not turn "stop this" into an error', () => {
    const bus = new EventBus()
    const cmds = new BackgroundCommands(bus)
    cmds.start({
      command: 'x',
      cwd: '/tmp',
      output: () => '',
      detached: true,
      kill: () => {
        throw new Error('ESRCH')
      }
    })
    expect(() => cmds.terminate('cmd_1')).not.toThrow()
  })
})

describe('CallVoiceSession — silence is silence', () => {
  const speech = (): Buffer => Buffer.alloc(MIC_FRAME_BYTES, 9)
  const silence = (): Buffer => Buffer.alloc(MIC_FRAME_BYTES, 0)
  /** A frame that is NOT silent but is also NOT speech: line noise. */
  const noise = (): Buffer => Buffer.alloc(MIC_FRAME_BYTES, 1)

  function harness(over: { stt?: Partial<SttPort>; tts?: Partial<TtsPort>; agent?: Partial<AgentPort> } = {}) {
    const failures: string[] = []
    const bridge = new CallAudioBridge(() => {}, () => failures.push('backpressure'))
    bridge.claim('c1', 'dev_a')
    const stt: SttPort = { transcribe: vi.fn(async () => 'hello agent'), ...over.stt }
    const tts: TtsPort = { synthesize: vi.fn(async () => Buffer.from('WAVEfake')), ...over.tts }
    const agent: AgentPort = { respond: vi.fn(async () => 'Understood.'), ...over.agent }
    const session = new CallVoiceSession({
      callId: 'c1',
      bridge,
      stt,
      tts,
      agent,
      onFailure: (r) => failures.push(r)
    })
    return { session, failures, stt, tts, agent, bridge }
  }

  it('does NOT barge in on a silent phone line', async () => {
    const h = harness()
    await h.session.onMicFrame(speech())
    await h.session.onMicFrame(silence())
    await h.session.onMicFrame(silence())
    // 14 silent frames — more than BARGE_IN_FRAMES (6).
    for (let i = 0; i < 14; i++) await h.session.onMicFrame(silence())
    expect(h.session.currentPhase()).toBe('speaking')
  })

  it('does NOT barge in on line NOISE (non-zero but not speech)', async () => {
    const h = harness()
    await h.session.onMicFrame(speech())
    for (let i = 0; i < 20; i++) await h.session.onMicFrame(noise())
    expect(h.session.currentPhase()).toBe('speaking')
  })

  it('does NOT transcribe pure silence', async () => {
    const h = harness()
    for (let i = 0; i < 40; i++) await h.session.onMicFrame(silence())
    // No speech ever happened, so there is nothing to transcribe.
    expect(h.stt.transcribe).not.toHaveBeenCalled()
    expect(h.agent.respond).not.toHaveBeenCalled()
  })

  it('a superseded turn does NOT talk over the turn that replaced it', async () => {
    let releaseTts: (() => void) | undefined
    let synthesisStarted: (() => void) | null = null
    const started = new Promise<void>((resolve) => {
      synthesisStarted = resolve
    })
    const h = harness({
      tts: {
        synthesize: vi.fn(async () => {
          synthesisStarted?.()
          return await new Promise<Buffer>((resolve) => {
            releaseTts = () => resolve(Buffer.from('WAVEold'))
          })
        })
      }
    })
    // The frames are fired WITHOUT awaiting them: the last one starts a turn,
    // and that turn parks inside synthesis — which is the state under test.
    // Awaiting the frame would await the parked synthesis too.
    void h.session.onMicFrame(speech())
    for (let i = 0; i < 14; i++) void h.session.onMicFrame(silence())
    await started
    expect(h.tts.synthesize).toHaveBeenCalledTimes(1)

    // The owner interrupts: the old turn is abandoned mid-synthesis.
    h.session.abortTurn('owner_interrupted')
    releaseTts?.()

    await new Promise((r) => setTimeout(r, 30))
    // The abandoned turn must not queue its audio over the turn that replaced it.
    expect(h.bridge.pending('c1')).toBe(0)
  })
})

// ── 4. UI REACHABILITY ───────────────────────────────────────────────────────

describe('the per-turn revert is one combined action', () => {
  // The renderer runs under a node test environment (no jsdom), so — like
  // `ui-controls-audit.test.ts` — the React wiring is pinned against the SOURCE.
  const src = (rel: string): string =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

  it('restores files before truncating the conversation', () => {
    const list = src('../renderer/main/components/MessageList.tsx')
    const fileRevert = list.indexOf('await onRevertFiles(taskId)')
    const conversationRevert = list.indexOf('await codexa.revertConversationTo')
    expect(fileRevert).toBeGreaterThan(-1)
    expect(conversationRevert).toBeGreaterThan(fileRevert)
    // The prompt action must know from fileCount whether a snapshot exists —
    // the old `files` map was never populated, so file revert never ran here.
    expect(list).toMatch(/fileCount\s*\?\?\s*0\)\s*>\s*0/)
    // A file conflict must stop the whole action, not silently leave changed
    // files behind a conversation the agent has already forgotten.
    expect(list).toMatch(/if\s*\(!res\?\.ok\)/)
  })

  it('no longer asks the owner to choose between two revert buttons', () => {
    const list = src('../renderer/main/components/MessageList.tsx')
    expect(list).not.toMatch(/showConfirm/)
    expect(list).not.toMatch(/Revert conversation only/)
    expect(list).not.toMatch(/Revert with file changes/)
    // The bottom file-only Revert / Restore-again strip is gone: its job now
    // belongs to the single prompt-level action.
    expect(list).not.toMatch(/function RevertControl/)
    expect(list).not.toMatch(/cdx-task__revert-btn/)
  })

  it('the hook no longer declares a `files` field it never sets', () => {
    const hook = src('../renderer/main/hooks/useRevert.ts')
    expect(hook).not.toMatch(/^\s*files\?:/m)
    expect(hook).toMatch(/fileCount:\s*number/)
  })
})
