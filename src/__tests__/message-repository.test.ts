import { describe, expect, it } from 'vitest'
import { MessageRepository } from '../main/db/repositories/MessageRepository'
import type { DatabaseService } from '../main/core/DatabaseService'

interface StoredRow {
  sessionId: string
  role: string
  content: string
  meta: string | null
  createdAt: number
}

function fakeDatabase(): { db: DatabaseService; rows: StoredRow[] } {
  const rows: StoredRow[] = []
  const raw = {
    prepare(sql: string) {
      if (sql.includes('INSERT INTO messages')) {
        return { run: (row: StoredRow) => { rows.push({ ...row }) } }
      }
      if (sql.includes('SELECT role, content, meta, created_at')) {
        return {
          all: (sessionId: string) => rows
            .filter((row) => row.sessionId === sessionId)
            .map((row) => ({
              role: row.role,
              content: row.content,
              meta: row.meta,
              created_at: row.createdAt
            }))
        }
      }
      return { run: () => undefined }
    }
  }
  return { db: { raw } as unknown as DatabaseService, rows }
}

describe('MessageRepository metadata round-trip', () => {
  it('rehydrates persisted user images', () => {
    const { db } = fakeDatabase()
    const repo = new MessageRepository(db)
    const image = 'data:image/png;base64,AAAA'

    repo.insert({
      sessionId: 'ws:assistant-test',
      role: 'user',
      content: 'Review this image',
      meta: JSON.stringify({ images: [image] })
    })

    expect(repo.listBySession('ws:assistant-test')[0]?.images).toEqual([image])
  })

  it('rehydrates assistant reasoning needed to replay a tool-use turn', () => {
    const { db } = fakeDatabase()
    const repo = new MessageRepository(db)

    repo.insert({
      sessionId: 'ws:assistant-test',
      role: 'assistant',
      content: '',
      meta: JSON.stringify({ reasoning: 'I should inspect the file before editing.' })
    })

    const restored = repo.listBySession('ws:assistant-test')[0] as
      | (ReturnType<MessageRepository['listBySession']>[number] & { reasoning?: string })
      | undefined
    expect(restored?.reasoning).toBe('I should inspect the file before editing.')
  })
})
