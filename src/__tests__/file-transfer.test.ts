import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FileTransferService,
  TransferError,
  mimeForPath,
  kindForMime,
  parseDataUrl
} from '../main/transfer/FileTransferService'
import type { PathValidator } from '../main/security/PathValidator'
import { perUserSubdir } from '../main/agent/tools/workspaceRoots'

/**
 * FileTransferService — the one contract that makes "send this file anywhere"
 * work. Every source shape an agent can produce (an absolute path, a bare name
 * of a file it just created, a data: URL, a live screen/browser capture) must
 * collapse into ONE firewall-validated file + metadata, or fail with a message
 * the model can act on.
 *
 * A permissive fake PathValidator is used so the resolution logic is exercised
 * without a real granted-root filesystem; a separate test proves a REFUSAL from
 * the firewall is surfaced rather than silently bypassed.
 */
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgo='

let root: string
let transfers: string

/** Echoing firewall: resolution logic is under test, not the firewall itself. */
const okPaths = { validate: (p: string) => p } as unknown as PathValidator
/** Refusing firewall: proves a denial propagates as a TransferError. */
const denyPaths = {
  validate: (p: string) => {
    throw new Error(`path is under a protected system location: ${p}`)
  }
} as unknown as PathValidator

function svc(over: Partial<Parameters<typeof makeSvc>[0]> = {}) {
  return makeSvc({ paths: okPaths, resolveRoot: () => root, transfersDir: transfers, ...over })
}
function makeSvc(deps: ConstructorParameters<typeof FileTransferService>[0]): FileTransferService {
  return new FileTransferService(deps)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'xfer-root-'))
  transfers = mkdtempSync(join(tmpdir(), 'xfer-out-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(transfers, { recursive: true, force: true })
})

describe('pure helpers', () => {
  it('mimeForPath maps known extensions and falls back to octet-stream', () => {
    expect(mimeForPath('a.png')).toBe('image/png')
    expect(mimeForPath('a.PNG')).toBe('image/png')
    expect(mimeForPath('clip.mp4')).toBe('video/mp4')
    expect(mimeForPath('doc.pdf')).toBe('application/pdf')
    expect(mimeForPath('mystery.qqq')).toBe('application/octet-stream')
  })

  it('kindForMime classifies for the right send call', () => {
    expect(kindForMime('image/jpeg')).toBe('image')
    expect(kindForMime('video/mp4')).toBe('video')
    expect(kindForMime('audio/mpeg')).toBe('audio')
    expect(kindForMime('application/pdf')).toBe('document')
    expect(kindForMime('image/png; charset=binary')).toBe('image')
  })

  it('parseDataUrl decodes base64 + plain payloads and rejects junk', () => {
    expect(parseDataUrl(PNG_DATA_URL)?.mime).toBe('image/png')
    expect(parseDataUrl('data:text/plain,hello')?.bytes.toString()).toBe('hello')
    expect(parseDataUrl('not-a-data-url')).toBeNull()
    expect(parseDataUrl('data:image/png;base64,')).toBeNull() // empty payload
  })
})

describe('materialize — existing files', () => {
  it('accepts an absolute path and reports name/mime/size/kind', async () => {
    const p = join(root, 'chart.png')
    writeFileSync(p, Buffer.from([1, 2, 3, 4, 5]))
    const f = await svc().materialize(p)
    expect(f).toMatchObject({ path: p, name: 'chart.png', mime: 'image/png', size: 5, kind: 'image', captured: false })
  })

  it('resolves a BARE name against the workspace root (a file the agent just created)', async () => {
    writeFileSync(join(root, 'report.pdf'), Buffer.from('%PDF-1.4'))
    const f = await svc().materialize('report.pdf', { workspace: 'assistant' })
    expect(f.path).toBe(join(root, 'report.pdf'))
    expect(f.kind).toBe('document')
  })

  it('resolves a whatsapp per-user sub-folder before the bare root', async () => {
    const jid = '15551234567@s.whatsapp.net'
    // Derive the folder from the SHARED helper the file tools use, so this test
    // can never drift from the real sanitization rule.
    const sub = join(root, perUserSubdir('whatsapp', jid))
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, 'pic.jpg'), Buffer.from([9, 9, 9]))
    const f = await svc().materialize('pic.jpg', { workspace: 'whatsapp', conversationId: jid })
    expect(f.path).toBe(join(sub, 'pic.jpg'))
  })

  it('accepts a file:// URL', async () => {
    const p = join(root, 'a.txt')
    writeFileSync(p, 'hi')
    const f = await svc().materialize(`file://${p}`)
    expect(f.path).toBe(p)
  })

  it('fails with an actionable message when the file is missing', async () => {
    await expect(svc().materialize('nope.png', { workspace: 'assistant' })).rejects.toThrow(TransferError)
    await expect(svc().materialize('nope.png', { workspace: 'assistant' })).rejects.toThrow(/could not read/i)
  })

  it('refuses an EMPTY file instead of sending 0 bytes', async () => {
    writeFileSync(join(root, 'empty.png'), Buffer.alloc(0))
    await expect(svc().materialize('empty.png', { workspace: 'assistant' })).rejects.toThrow(/empty/i)
  })

  it('surfaces a firewall REFUSAL rather than bypassing it', async () => {
    const p = join(root, 'secret.png')
    writeFileSync(p, Buffer.from([1]))
    await expect(svc({ paths: denyPaths }).materialize(p)).rejects.toThrow(/Refused:/)
  })

  it('rejects an empty source and an http(s) URL with guidance', async () => {
    await expect(svc().materialize('   ')).rejects.toThrow(/no file source/i)
    await expect(svc().materialize('https://example.com/a.png')).rejects.toThrow(/not a local file/i)
  })
})

describe('materialize — captures and data URLs', () => {
  it('captures the SCREEN into the shared transfers dir', async () => {
    const f = await svc({ captureScreen: async () => PNG_DATA_URL }).materialize('screen')
    expect(f.captured).toBe(true)
    expect(f.kind).toBe('image')
    expect(f.path.startsWith(transfers)).toBe(true)
    expect(f.name).toMatch(/screen-.*\.png$/)
    expect(f.size).toBeGreaterThan(0)
  })

  it('writes a data: URL to a real file so any workspace can read it', async () => {
    const f = await svc().materialize('data:text/plain,hello world')
    expect(f.captured).toBe(true)
    expect(f.path.startsWith(transfers)).toBe(true)
    expect(f.size).toBe('hello world'.length)
  })

  it('reports clearly when a capture provider is absent or returns nothing', async () => {
    await expect(svc().materialize('screen')).rejects.toThrow(/not available/i)
    await expect(svc({ captureScreen: async () => null }).materialize('desktop')).rejects.toThrow(/could not capture/i)
  })

  it('does not collide when two captures happen in the same second', async () => {
    const s = svc({ captureScreen: async () => PNG_DATA_URL })
    const a = await s.materialize('screen')
    const b = await s.materialize('screen')
    expect(a.path).not.toBe(b.path)
    expect(readdirSync(transfers)).toHaveLength(2)
  })

  it('prunes the transfers dir to its cap so captures cannot grow unbounded', async () => {
    const s = svc({ captureScreen: async () => PNG_DATA_URL, keepTransfers: 10 })
    for (let i = 0; i < 14; i++) await s.materialize('screen')
    expect(readdirSync(transfers).length).toBeLessThanOrEqual(10)
  })
})

describe('toDataUrl — inline preview', () => {
  it('returns a data URL for a small file and null when over the cap', async () => {
    const p = join(root, 'small.png')
    writeFileSync(p, Buffer.from([1, 2, 3]))
    const f = await svc().materialize(p)
    expect(await svc().toDataUrl(f)).toMatch(/^data:image\/png;base64,/)
    expect(await svc().toDataUrl(f, 2)).toBeNull()
  })
})
