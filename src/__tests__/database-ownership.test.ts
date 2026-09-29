import { describe, expect, it, vi } from 'vitest'
import { registerDatabaseOwnership } from '../main/backend/databaseOwnership'
import { KEYS } from '../main/contracts'
import { Container } from '../main/di/Container'

describe('database composition ownership', () => {
  it('keeps the database alive until every later-registered consumer is disposed', async () => {
    const container = new Container()
    const order: string[] = []
    const db = { close: vi.fn(() => void order.push('db')) }

    container.registerDisposable('error-sink', () => void order.push('error-sink'))
    container.registerDisposable('bus', () => void order.push('bus'))
    registerDatabaseOwnership(container, db)
    container.registerDisposable('db-consumer', () => void order.push('db-consumer'))

    expect(container.resolve(KEYS.database)).toBe(db)

    await container.dispose()

    expect(order).toEqual(['db-consumer', 'db', 'bus', 'error-sink'])
    expect(db.close).toHaveBeenCalledOnce()
  })
})
