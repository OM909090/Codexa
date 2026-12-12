import { createLogger } from '@shared/logger'
import { KEYS } from '../contracts'
import type { Container } from '../di/Container'

const log = createLogger('backend')

export interface ClosableDatabase {
  close(): void
}

/**
 * Registers the optional database and its ownership as one composition step.
 * Consumers are registered later, so strict LIFO disposal releases all of them
 * before SQLite, while the earlier bus and error sink remain available.
 */
export const registerDatabaseOwnership = <T extends ClosableDatabase | null>(container: Container, db: T): T => {
  container.register(KEYS.database, db)
  container.registerDisposable('db', () => {
    try {
      db?.close()
    } catch (err) {
      // Shutdown is already in progress; the file log is the only useful sink.
      log.error('db close failed', err)
    }
  })
  return db
}
