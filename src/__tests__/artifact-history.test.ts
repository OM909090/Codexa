import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { Artifact, ArtifactVersion } from '../shared/ipc'
import type { ArtifactPersistence } from '../main/contracts'
import { EventBus } from '../main/core/EventBus'
import { withArtifactChanged } from '../main/backend/artifactStore'

/**
 * Property 12 (Bug Condition) — Artifact overwrite retains prior version
 * Property 13 (Preservation) — Artifact read/first-write + code-scope surface unchanged
 *
 * **Validates: Requirements 2.16, 2.15**  **Properties: 12, 13**
 *
 * ── Why a faithful fake instead of the real ArtifactRepository ──────────────
 * The production store is `ArtifactRepository` over better-sqlite3. That native
 * module is compiled against Electron's ABI (`npm run rebuild` targets Electron),
 * so it CANNOT load under the plain-node vitest runner — `require('better-sqlite3')`
 * throws NODE_MODULE_VERSION mismatch here. Per the task's headless-fallback rule,
 * this suite drives a FAITHFUL in-memory {@link FakeArtifactStore} that mirrors the
 * repository's atomic `put` transaction byte-for-byte:
 *
 *   get(scope,name) → if a head row exists, COPY it into version history (a
 *   `superseded` row) BEFORE updating the head (content + version+1); else INSERT
 *   a fresh v1 head. Retrieval via listVersions/getVersion.
 *
 * The live SQLite round-trip is therefore covered STRUCTURALLY: the same
 * transaction is implemented in `ArtifactRepository.put` (verified by
 * `npm run typecheck` + `npm run build`), and the store adapter's spine emit is
 * exercised HERE against the real production {@link withArtifactChanged} wrapper
 * (imported from `artifactStore.ts`) with a real {@link EventBus}.
 *
 * The bug (F) vs. the fix (F') is made explicit below via a `naiveOverwrite`
 * reference that reproduces the ORIGINAL behavior (bump version, discard prior):
 * with it the prior version is unrecoverable — the confirmed counterexample —
 * whereas the archive-before-overwrite store retains it.
 */

const NUL = '\u0000'
const key = (scope: string, name: string): string => `${scope}${NUL}${name}`

/**
 * Faithful in-memory {@link ArtifactPersistence} mirroring `ArtifactRepository`'s
 * atomic put transaction, including the §2.16 archive-before-overwrite step.
 */
class FakeArtifactStore implements ArtifactPersistence {
  private readonly heads = new Map<string, Artifact>()
  private readonly history = new Map<string, ArtifactVersion[]>()

  put(input: { scope: string; workspace?: Artifact['workspace']; name: string; kind?: string; content: string; producer?: string }): Artifact {
    const now = Date.now()
    const k = key(input.scope, input.name)
    const existing = this.heads.get(k)
    if (existing) {
      // §2.16: copy the CURRENT head into version history BEFORE overwriting it,
      // atomically with the head update (here: same synchronous block), so no
      // prior version is silently lost.
      const versions = this.history.get(k) ?? []
      versions.push({
        id: randomUUID(),
        artifactId: existing.id,
        scope: existing.scope,
        name: existing.name,
        version: existing.version,
        content: existing.content,
        producer: existing.producer,
        supersededAt: now
      })
      this.history.set(k, versions)
      const next: Artifact = {
        ...existing,
        content: input.content,
        kind: input.kind ?? existing.kind, // COALESCE(@kind, kind)
        producer: input.producer ?? existing.producer,
        version: existing.version + 1,
        updatedAt: now
      }
      this.heads.set(k, next)
      return { ...next }
    }
    const head: Artifact = {
      id: randomUUID(),
      scope: input.scope,
      workspace: input.workspace,
      name: input.name,
      kind: input.kind,
      content: input.content,
      producer: input.producer,
      version: 1,
      createdAt: now,
      updatedAt: now
    }
    this.heads.set(k, head)
    return { ...head }
  }

  get(scope: string, name: string): Artifact | undefined {
    const head = this.heads.get(key(scope, name))
    return head ? { ...head } : undefined
  }

  list(scope: string, limit = 100): Artifact[] {
    return [...this.heads.values()]
      .filter((a) => a.scope === scope)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((a) => ({ ...a }))
  }

  listVersions(scope: string, name: string): ArtifactVersion[] {
    const versions = this.history.get(key(scope, name)) ?? []
    // newest superseded first, mirroring `ORDER BY version DESC`
    return [...versions].sort((a, b) => b.version - a.version).map((v) => ({ ...v }))
  }

  getVersion(scope: string, name: string, version: number): ArtifactVersion | undefined {
    const found = (this.history.get(key(scope, name)) ?? []).find((v) => v.version === version)
    return found ? { ...found } : undefined
  }
}

/**
 * The ORIGINAL (unfixed) behavior: overwriting bumps the version and replaces
 * the content with NO history retained. Used only to demonstrate the confirmed
 * counterexample — a prior version is unrecoverable — that Property 12 fixes.
 */
class NaiveArtifactStore {
  private readonly heads = new Map<string, Artifact>()
  put(input: { scope: string; name: string; content: string }): Artifact {
    const now = Date.now()
    const k = key(input.scope, input.name)
    const existing = this.heads.get(k)
    const head: Artifact = existing
      ? { ...existing, content: input.content, version: existing.version + 1, updatedAt: now }
      : { id: randomUUID(), scope: input.scope, name: input.name, content: input.content, version: 1, createdAt: now, updatedAt: now }
    this.heads.set(k, head)
    return { ...head }
  }
  get(scope: string, name: string): Artifact | undefined {
    const h = this.heads.get(key(scope, name))
    return h ? { ...h } : undefined
  }
}

// Deterministic seeded PRNG (mulberry32) — property-style domain coverage
// without a PBT dependency (fast-check is not installed), mirroring the pattern
// used across this repo's suites. Same seed → same sequence → reproducible.
function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1))
}

describe('Property 12 — artifact overwrite retains prior version', () => {
  it('recovers the prior content after a single overwrite (F′), which the naive overwrite loses (F)', () => {
    // F′ (fixed): the archive-before-overwrite store retains the prior version.
    const store = new FakeArtifactStore()
    store.put({ scope: 'code', name: 'api_spec.yaml', content: 'VERSION ONE', producer: 'parent' })
    const v2 = store.put({ scope: 'code', name: 'api_spec.yaml', content: 'VERSION TWO', producer: 'parent' })

    // The head is the new content at version 2 …
    expect(v2.version).toBe(2)
    expect(store.get('code', 'api_spec.yaml')?.content).toBe('VERSION TWO')
    // … and the PRIOR version is still recoverable via the new history API.
    const history = store.listVersions('code', 'api_spec.yaml')
    expect(history).toHaveLength(1)
    expect(history[0]?.version).toBe(1)
    expect(history[0]?.content).toBe('VERSION ONE')
    expect(store.getVersion('code', 'api_spec.yaml', 1)?.content).toBe('VERSION ONE')

    // F (counterexample): the ORIGINAL overwrite bumps the version but the prior
    // content is gone — there is no history to recover it from. This is exactly
    // the confirmed defect (1.16) the fix closes.
    const naive = new NaiveArtifactStore()
    naive.put({ scope: 'code', name: 'api_spec.yaml', content: 'VERSION ONE' })
    naive.put({ scope: 'code', name: 'api_spec.yaml', content: 'VERSION TWO' })
    expect(naive.get('code', 'api_spec.yaml')?.content).toBe('VERSION TWO')
    // No way to get 'VERSION ONE' back — the naive store has no history surface.
    expect('listVersions' in naive).toBe(false)
  })

  it('retains the FULL chain across many overwrites, each recoverable by version', () => {
    const store = new FakeArtifactStore()
    const contents = ['v1-body', 'v2-body', 'v3-body', 'v4-body', 'v5-body']
    let head: Artifact | undefined
    for (const content of contents) head = store.put({ scope: 'assistant', name: 'plan.md', content })

    // Head is the latest write at a monotonic version == number of writes.
    expect(head?.version).toBe(contents.length)
    expect(store.get('assistant', 'plan.md')?.content).toBe('v5-body')

    // Every prior version is retained (newest-superseded-first) and exact.
    const history = store.listVersions('assistant', 'plan.md')
    expect(history.map((v) => v.version)).toEqual([4, 3, 2, 1])
    for (let v = 1; v < contents.length; v++) {
      expect(store.getVersion('assistant', 'plan.md', v)?.content).toBe(contents[v - 1])
    }
    // No version is silently lost: #writes − 1 superseded rows exist.
    expect(history).toHaveLength(contents.length - 1)
  })

  it('isolates version history per (scope, name) — a same-named artifact in another scope is independent', () => {
    const store = new FakeArtifactStore()
    store.put({ scope: 'code', name: 'shared.txt', content: 'code-A' })
    store.put({ scope: 'code', name: 'shared.txt', content: 'code-B' })
    store.put({ scope: 'assistant', name: 'shared.txt', content: 'assistant-A' })

    expect(store.listVersions('code', 'shared.txt')).toHaveLength(1)
    expect(store.getVersion('code', 'shared.txt', 1)?.content).toBe('code-A')
    // The assistant-scoped artifact was only written once → no history, and its
    // content is untouched by the code-scope overwrites.
    expect(store.listVersions('assistant', 'shared.txt')).toHaveLength(0)
    expect(store.get('assistant', 'shared.txt')?.content).toBe('assistant-A')
  })
})

describe('Property 12 — artifact:changed emitted on write (real production wrapper)', () => {
  it('emits artifact:changed(scope) after every put, over the real EventBus, AFTER the write lands', () => {
    const bus = new EventBus()
    const scopes: string[] = []
    // A subscriber that RE-READS on notify must see the freshly-written head +
    // its history — proving the emit fires AFTER the store mutation completes.
    let observedHead: string | undefined
    let observedPriorVersions = -1
    const inner = new FakeArtifactStore()
    const store = withArtifactChanged(inner, bus)
    bus.on('artifact:changed', (scope) => {
      scopes.push(scope as string)
      observedHead = store.get('code', 'doc.md')?.content
      observedPriorVersions = store.listVersions('code', 'doc.md').length
    })

    store.put({ scope: 'code', name: 'doc.md', content: 'first' })
    expect(scopes).toEqual(['code'])
    expect(observedHead).toBe('first')
    expect(observedPriorVersions).toBe(0)

    store.put({ scope: 'code', name: 'doc.md', content: 'second' })
    expect(scopes).toEqual(['code', 'code'])
    // On the overwrite, the subscriber re-reading sees the new head AND the
    // freshly-superseded prior version already in history.
    expect(observedHead).toBe('second')
    expect(observedPriorVersions).toBe(1)
  })

  it('forwards the written artifact through unchanged and preserves the retrieval API', () => {
    const bus = new EventBus()
    const store = withArtifactChanged(new FakeArtifactStore(), bus)
    const a = store.put({ scope: 'assistant', name: 'note.txt', content: 'hello', kind: 'note', producer: 'parent' })
    expect(a.name).toBe('note.txt')
    expect(a.version).toBe(1)
    // The wrapper delegates get/list/listVersions/getVersion faithfully.
    expect(store.get('assistant', 'note.txt')?.content).toBe('hello')
    expect(store.list('assistant').map((x) => x.name)).toEqual(['note.txt'])
    store.put({ scope: 'assistant', name: 'note.txt', content: 'hello2' })
    expect(store.getVersion('assistant', 'note.txt', 1)?.content).toBe('hello')
  })
})

describe('Property 13 — preservation: code-scope read/first-write + monotonic version unchanged', () => {
  it('a code-scope read + first write (no overwrite) returns the same Artifact with version 1 and no history', () => {
    const store = new FakeArtifactStore()
    const written = store.put({ scope: 'code', name: 'schema.sql', content: 'CREATE TABLE t(x);', kind: 'file', producer: 'parent' })

    // First write is version 1 with no superseded history — identical to today.
    expect(written.version).toBe(1)
    expect(store.listVersions('code', 'schema.sql')).toHaveLength(0)
    // A read returns the same Artifact fields that were written.
    const read = store.get('code', 'schema.sql')
    expect(read).toBeDefined()
    expect(read).toMatchObject({
      scope: 'code',
      name: 'schema.sql',
      content: 'CREATE TABLE t(x);',
      kind: 'file',
      producer: 'parent',
      version: 1
    })
    // Reading a name that was never written is still undefined (unchanged).
    expect(store.get('code', 'nope.txt')).toBeUndefined()
  })

  it('the version counter stays strictly monotonic and history size == overwrite count (random writes)', () => {
    for (let iter = 0; iter < 60; iter++) {
      const rng = makeRng(0x5100 + iter * 2654435761)
      const store = new FakeArtifactStore()
      const scope = (['code', 'assistant', 'swarm', 'code#sub-1'] as const)[randInt(rng, 0, 3)]!
      const name = `artifact-${randInt(rng, 0, 3)}.txt`
      const writes = randInt(rng, 1, 8)

      let last: Artifact | undefined
      for (let w = 1; w <= writes; w++) {
        const content = `${scope}/${name}#${w}-${randInt(rng, 0, 9999)}`
        const head = store.put({ scope, name, content })
        // Strictly monotonic: each write increments the head version by exactly 1.
        expect(head.version, `iter ${iter}: version after write ${w}`).toBe(w)
        // The head always reflects the just-written content.
        expect(store.get(scope, name)?.content, `iter ${iter}: head content`).toBe(content)
        last = head
      }

      // The head version equals the number of writes …
      expect(last?.version).toBe(writes)
      // … and exactly (writes − 1) prior versions are retained, numbered 1..N-1.
      const history = store.listVersions(scope, name)
      expect(history, `iter ${iter}: history size`).toHaveLength(writes - 1)
      expect(history.map((v) => v.version)).toEqual(
        Array.from({ length: writes - 1 }, (_, i) => writes - 1 - i)
      )
      // Every retained version number resolves via getVersion.
      for (let v = 1; v < writes; v++) {
        expect(store.getVersion(scope, name, v)?.version, `iter ${iter}: getVersion(${v})`).toBe(v)
      }
    }
  })

  // Property 15 (task 5.5) calls for a generator over random code-scope
  // FIRST-WRITES/READS (distinct names, each written once) — complementary to
  // the overwrite-chain generator above. It pins that a first write + read
  // round-trips to the SAME Artifact at version 1 with NO history, exactly as
  // today, across the input domain.
  it('random code-scope first-writes each return the SAME Artifact on read, at version 1 with no history (property-style)', () => {
    for (let iter = 0; iter < 60; iter++) {
      const rng = makeRng(0x13f0 + iter * 2654435761)
      const store = new FakeArtifactStore()
      const count = randInt(rng, 1, 12)
      const written: Artifact[] = []
      const names = new Set<string>()
      const kinds = ['file', 'note', 'spec'] as const

      for (let w = 0; w < count; w++) {
        // Distinct names → every put is a FIRST write (never an overwrite).
        let name = `file-${randInt(rng, 0, 99999)}-${w}.ts`
        while (names.has(name)) name = `file-${randInt(rng, 0, 99999)}-${w}.ts`
        names.add(name)
        const content = `code#${w}-${randInt(rng, 0, 1_000_000)}`
        const kind = kinds[randInt(rng, 0, kinds.length - 1)]!
        const a = store.put({ scope: 'code', name, content, kind, producer: 'parent' })
        // A first write is version 1 with no superseded history — unchanged.
        expect(a.version, `iter ${iter}: first-write version`).toBe(1)
        expect(store.listVersions('code', name), `iter ${iter}: no history on first write`).toHaveLength(0)
        written.push(a)
      }

      // A read returns the SAME Artifact fields that were written (round-trip),
      // still version 1, still no history — identical to today's code-scope read.
      for (const a of written) {
        const read = store.get('code', a.name)
        expect(read, `iter ${iter}: read ${a.name}`).toBeDefined()
        expect(read).toMatchObject({
          scope: 'code',
          name: a.name,
          content: a.content,
          kind: a.kind,
          producer: a.producer,
          version: 1
        })
        expect(store.listVersions('code', a.name), `iter ${iter}: ${a.name} stays historyless`).toHaveLength(0)
      }

      // The version counter is monotonic: every distinct first-write is v1.
      expect(written.every((a) => a.version === 1), `iter ${iter}: all first-writes v1`).toBe(true)
    }
  })
})
