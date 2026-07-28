import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContentGatewayService } from '../main/agent/ContentGatewayService'

/**
 * The content workspace's MASTER GATEWAY. These pin the two properties the
 * feature exists for: (1) every item is provenance-tagged both ways — WHO sent
 * it and WHO retrieved it; (2) a deleted folder is MOVED into the gateway
 * archive (nothing is lost on delete), not dropped.
 */
describe('ContentGatewayService', () => {
  const dirs: string[] = []
  function freshRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cdx-gateway-'))
    dirs.push(dir)
    return dir
  }

  afterEach(async () => {
    for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => undefined)
  })

  it('deposits provenance-tagged items and lists WHO sent what', async () => {
    const gw = new ContentGatewayService(join(freshRoot(), '_gateway'))
    const a = await gw.deposit({ fromWorkspace: 'whatsapp', text: 'clip John sent', note: 'reference clip' })
    await gw.deposit({ fromWorkspace: 'assistant', text: 'the brief' })

    expect(a.fromWorkspace).toBe('whatsapp')
    expect(a.id).toMatch(/^gw_/)

    const list = await gw.list()
    expect(list).toHaveLength(2)
    // Newest first.
    expect(list[0]?.fromWorkspace).toBe('assistant')
    const wa = list.find((i) => i.fromWorkspace === 'whatsapp')
    expect(wa?.note).toBe('reference clip')
    expect(wa?.retrievedBy).toEqual([]) // nobody retrieved it yet
  })

  it('copies deposited files INTO its own store (a stable master copy)', async () => {
    const src = freshRoot()
    const srcFile = join(src, 'photo.jpg')
    await fs.writeFile(srcFile, 'JPEGDATA')
    const gw = new ContentGatewayService(join(freshRoot(), '_gateway'))

    const item = await gw.deposit({ fromWorkspace: 'telegram', files: [srcFile], note: 'incident photo' })
    expect(item.files).toHaveLength(1)
    const copied = item.files[0]!
    expect(copied.sourcePath).toBe(srcFile)
    expect(copied.path).not.toBe(srcFile) // it's the master's OWN copy
    await expect(fs.readFile(copied.path, 'utf8')).resolves.toBe('JPEGDATA')

    // The master copy survives the source being deleted.
    await fs.rm(srcFile, { force: true })
    await expect(fs.readFile(copied.path, 'utf8')).resolves.toBe('JPEGDATA')
  })

  it('records WHO retrieved an item on referral, and filters by sender', async () => {
    const gw = new ContentGatewayService(join(freshRoot(), '_gateway'))
    await gw.deposit({ fromWorkspace: 'whatsapp', text: 'from whatsapp' })
    await gw.deposit({ fromWorkspace: 'code', text: 'from code' })

    // "Give me the whatsapp agent's data."
    const got = await gw.retrieve({ byWorkspace: 'studio', from: 'whatsapp' })
    expect(got).toHaveLength(1)
    expect(got[0]?.fromWorkspace).toBe('whatsapp')
    expect(got[0]?.retrievals.at(-1)?.byWorkspace).toBe('studio')

    // The retrieval is now visible in the provenance overview.
    const list = await gw.list()
    const wa = list.find((i) => i.fromWorkspace === 'whatsapp')
    expect(wa?.retrievedBy.map((r) => r.byWorkspace)).toContain('studio')
    // The un-retrieved item is untouched.
    const code = list.find((i) => i.fromWorkspace === 'code')
    expect(code?.retrievedBy).toEqual([])
  })

  it('persists the ledger across a restart (new instance on the same root)', async () => {
    const root = join(freshRoot(), '_gateway')
    const gw1 = new ContentGatewayService(root)
    const item = await gw1.deposit({ fromWorkspace: 'assistant', text: 'survives restart', note: 'persisted' })
    await gw1.retrieve({ byWorkspace: 'studio', id: item.id })

    const gw2 = new ContentGatewayService(root)
    const list = await gw2.list()
    expect(list).toHaveLength(1)
    expect(list[0]?.note).toBe('persisted')
    expect(list[0]?.retrievedBy.map((r) => r.byWorkspace)).toContain('studio')
  })

  it('archives a folder into the gateway (moves it — nothing lost on delete)', async () => {
    const gwRoot = join(freshRoot(), '_gateway')
    const gw = new ContentGatewayService(gwRoot)

    // A "project" folder with data, as VideoService.delete would hand over.
    const projectDir = join(freshRoot(), 'tl_abc123')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(join(projectDir, 'timeline.json'), '{"id":"tl_abc123"}')

    const res = await gw.archiveFolder({ label: 'Assam Floods-tl_abc123', dir: projectDir })
    expect(res).not.toBeNull()
    // The data now lives in the gateway archive…
    await expect(fs.readFile(join(res!.archivedTo, 'timeline.json'), 'utf8')).resolves.toContain('tl_abc123')
    // …and the original folder is gone (it was MOVED, not copied-and-left).
    await expect(fs.stat(projectDir)).rejects.toBeTruthy()
  })

  it('archiveFolder is a safe no-op for a folder that does not exist', async () => {
    const gw = new ContentGatewayService(join(freshRoot(), '_gateway'))
    const res = await gw.archiveFolder({ label: 'ghost', dir: join(freshRoot(), 'does-not-exist') })
    expect(res).toBeNull()
  })

  it('purges an item and reports a miss for an unknown id', async () => {
    const gw = new ContentGatewayService(join(freshRoot(), '_gateway'))
    const item = await gw.deposit({ fromWorkspace: 'assistant', text: 'temp' })
    expect(await gw.purge(item.id)).toBe(true)
    expect(await gw.list()).toHaveLength(0)
    expect(await gw.purge('gw_missing')).toBe(false)
  })
})
