import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileSchedulerStore } from '../main/schedule/SchedulerService'

/**
 * SCHEDULER DATA SAFETY
 * ─────────────────────
 * `SchedulerService` holds the user's self-wakes (reminders and follow-ups the
 * agent scheduled for its future self) and persists them to one JSON file. The
 * store's `load()` was `catch { return [] }`, and the service `persist()`s its
 * in-memory list on the next mutation — so a single unreadable or truncated file
 * became the PERMANENT loss of every scheduled reminder, reported nowhere.
 *
 * The contract asserted here is narrow and specific: when the file cannot be
 * understood, the ORIGINAL BYTES MUST SURVIVE ON DISK. `[]` is only an
 * acceptable return value once the data has been moved out of overwrite range.
 */

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codexa-sched-'))
  file = join(dir, 'wakes.json')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** The quarantine copies the store makes, if any. */
function quarantined(): string[] {
  return readdirSync(dir).filter((f) => f.includes('.corrupt-'))
}

const wake = (id: string): Record<string, unknown> => ({
  id,
  prompt: 'follow up on the deploy',
  workspace: 'assistant',
  fireAt: Date.now() + 60_000
})

describe('createFileSchedulerStore.load — happy paths', () => {
  it('returns [] for a fresh install with no file, and quarantines nothing', () => {
    const store = createFileSchedulerStore(file)
    expect(store.load()).toEqual([])
    expect(quarantined()).toEqual([])
  })

  it('round-trips valid wakes', () => {
    const store = createFileSchedulerStore(file)
    store.save([wake('a'), wake('b')] as never)
    expect(store.load().map((w) => w.id)).toEqual(['a', 'b'])
  })
})

describe('createFileSchedulerStore.load — unparseable file must not be destroyed', () => {
  it('QUARANTINES a truncated/invalid JSON file instead of letting it be overwritten', () => {
    // Exactly what a crash mid-write used to leave behind.
    const truncated = '[{"id":"a","prompt":"follow up","workspace":"assis'
    writeFileSync(file, truncated, 'utf8')
    const store = createFileSchedulerStore(file)

    expect(store.load()).toEqual([])

    // THE POINT: the user's bytes still exist somewhere on disk.
    const saved = quarantined()
    expect(saved).toHaveLength(1)
    expect(readFileSync(join(dir, saved[0] as string), 'utf8')).toBe(truncated)
    // And the original path is now clear, so the next save cannot clobber it.
    expect(existsSync(file)).toBe(false)
  })

  it('quarantines valid JSON that is not an array', () => {
    writeFileSync(file, '{"wakes":[]}', 'utf8')
    const store = createFileSchedulerStore(file)
    expect(store.load()).toEqual([])
    expect(quarantined()).toHaveLength(1)
  })

  it('a subsequent save cannot reach the quarantined data', () => {
    // The real loss sequence: load() → [] → the service persists its empty list.
    writeFileSync(file, 'not json at all', 'utf8')
    const store = createFileSchedulerStore(file)
    store.load()
    store.save([]) // this is the write that used to destroy everything

    const saved = quarantined()
    expect(saved).toHaveLength(1)
    expect(readFileSync(join(dir, saved[0] as string), 'utf8')).toBe('not json at all')
    // The live file is now legitimately empty, but nothing was lost.
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })

  it('uses a distinct quarantine name per failure so a second one does not overwrite the first', async () => {
    writeFileSync(file, 'bad-1', 'utf8')
    createFileSchedulerStore(file).load()
    // The name is timestamp-based; wait past its resolution (ms) before repeating.
    await new Promise((r) => setTimeout(r, 5))
    writeFileSync(file, 'bad-2', 'utf8')
    createFileSchedulerStore(file).load()

    const saved = quarantined()
    expect(saved).toHaveLength(2)
    const contents = saved.map((f) => readFileSync(join(dir, f), 'utf8')).sort()
    expect(contents).toEqual(['bad-1', 'bad-2'])
  })
})

describe('createFileSchedulerStore.load — partially malformed array', () => {
  it('keeps the valid wakes and drops only the unusable entries', () => {
    // A malformed entry cannot be fired, so dropping it is correct — but the
    // valid ones beside it must survive.
    writeFileSync(file, JSON.stringify([wake('good'), { id: 'no-prompt' }, wake('also-good')]), 'utf8')
    const store = createFileSchedulerStore(file)
    expect(store.load().map((w) => w.id)).toEqual(['good', 'also-good'])
  })

  it('does NOT quarantine when the array itself was readable', () => {
    // Quarantine is for "cannot understand the file", not "one bad row".
    writeFileSync(file, JSON.stringify([wake('good'), { junk: true }]), 'utf8')
    createFileSchedulerStore(file).load()
    expect(quarantined()).toEqual([])
  })

  it('an array of entirely invalid entries yields [] but keeps the file readable', () => {
    writeFileSync(file, JSON.stringify([{ junk: 1 }, { junk: 2 }]), 'utf8')
    const store = createFileSchedulerStore(file)
    expect(store.load()).toEqual([])
    // Still parseable, so it is not quarantined — the operator can inspect it.
    expect(existsSync(file)).toBe(true)
  })
})

describe('createFileSchedulerStore.save — atomicity', () => {
  it('leaves no temp file behind on success', () => {
    const store = createFileSchedulerStore(file)
    store.save([wake('a')] as never)
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('an overwrite of an existing file is readable afterwards', () => {
    const store = createFileSchedulerStore(file)
    store.save([wake('a')] as never)
    store.save([wake('b'), wake('c')] as never)
    expect(store.load().map((w) => w.id)).toEqual(['b', 'c'])
    expect(quarantined()).toEqual([])
  })
})
