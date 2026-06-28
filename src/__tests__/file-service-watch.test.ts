import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FileService } from '../main/services/FileService'

describe('FileService watchTree', () => {
  it('emits a file watch event for a created file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codexa-watch-'))
    mkdirSync(join(root, 'src'))
    const service = new FileService()

    try {
      const event = await new Promise<{ event: string; path: string }>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timed out waiting for file watch event')), 2000)
        void service.watchTree(root, (data) => {
          if (data.path.endsWith('/src/hello.ts')) {
            clearTimeout(timeout)
            resolve(data)
          }
        }).then(() => {
          writeFileSync(join(root, 'src', 'hello.ts'), 'export const hi = 1\n', 'utf-8')
        })
      })

      expect(event.path.endsWith('/src/hello.ts')).toBe(true)
    } finally {
      service.disposeWatchers()
      rmSync(root, { recursive: true, force: true })
    }
  })
})