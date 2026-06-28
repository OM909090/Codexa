import { describe, expect, it } from 'vitest'
import { AppIndexer } from '../main/system/AppIndexer'

describe('AppIndexer', () => {
  it('continues with an in-memory index when SQLite is unavailable', () => {
    const indexer = new AppIndexer(null)
    expect(() => indexer.refresh()).not.toThrow()
    expect(Array.isArray(indexer.list())).toBe(true)
  })
})