import type { DatabaseService } from '../core/DatabaseService'
import type { ArtifactPersistence, IEventBus } from '../contracts'
import { ArtifactRepository } from '../db/repositories/ArtifactRepository'

/**
 * Wrap an {@link ArtifactPersistence} so every write emits `artifact:changed`
 * on the bus AFTER the write lands. Kept as a standalone, injectable wrapper
 * (rather than folding the emit into `buildArtifactStore`) so the emit contract
 * is unit-testable with a fake inner store + a real `EventBus`, without the
 * better-sqlite3 native module.
 *
 * Emitting HERE — at the adapter, not inside {@link ArtifactRepository} —
 * deliberately keeps the repository bus-free (it never imports the event bus),
 * mirroring how the other repositories stay decoupled from the spine. Every
 * artifact write (the parent's `write_artifact` tool, subagents' tool calls, and
 * any future direct writer) goes through this one adapter, so a single emit here
 * catches every write in every scope. Reuses the existing `artifact:changed`
 * spine key (RendererFanout forwards it) — no new mechanism (Requirement 3.3).
 */
export function withArtifactChanged(inner: ArtifactPersistence, bus: IEventBus): ArtifactPersistence {
  return {
    put: (input) => {
      const art = inner.put(input)
      // Fire AFTER the atomic put so a subscriber that immediately re-reads sees
      // the new head + freshly-superseded history.
      bus.emit('artifact:changed', art.scope)
      return art
    },
    get: (scope, name) => inner.get(scope, name),
    list: (scope, limit) => inner.list(scope, limit),
    listVersions: (scope, name) => inner.listVersions(scope, name),
    getVersion: (scope, name, version) => inner.getVersion(scope, name, version)
  }
}

/**
 * Builds the SQLite-backed shared-artifact persistence adapter (null → no db),
 * wrapped so writes emit `artifact:changed`.
 *
 * Version history (`listVersions`/`getVersion`) is delegated straight through to
 * the repository, which retains the prior row before every overwrite (§2.16).
 */
export function buildArtifactStore(db: DatabaseService | null, bus: IEventBus): ArtifactPersistence | null {
  if (!db) return null
  const repo = new ArtifactRepository(db)
  const inner: ArtifactPersistence = {
    put: (input) => repo.put(input),
    get: (scope, name) => repo.get(scope, name),
    list: (scope, limit) => repo.list(scope, limit),
    listVersions: (scope, name) => repo.listVersions(scope, name),
    getVersion: (scope, name, version) => repo.getVersion(scope, name, version)
  }
  return withArtifactChanged(inner, bus)
}
