import { LongTermMemory } from '../agent/memory/LongTermMemory'
import type { DatabaseService } from '../core/DatabaseService'

/**
 * MemoryService — single owner of the LongTermMemory singleton.
 *
 * Why this exists: previously both `PipelineService` and `SessionService`
 * constructed their own `new LongTermMemory(db)`. That's a quiet duplicate
 * — two FTS-availability probes on every boot, two caches if either side
 * ever adds one, and two distinct instances means state changes through
 * one service aren't visible to the other. A single owner fixes that.
 *
 * Construction is still cheap (just a feature probe + table ensure), so
 * eager init in the constructor is fine. The service is stateless apart
 * from the database handle, so concurrent reads are safe.
 */
export class MemoryService {
  readonly ltm: LongTermMemory | null

  constructor(db: DatabaseService | null) {
    this.ltm = db ? new LongTermMemory(db) : null
  }

  get available(): boolean {
    return this.ltm !== null
  }
}