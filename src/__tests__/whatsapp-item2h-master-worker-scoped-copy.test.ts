/**
 * WhatsApp item 2 (h) — master → worker scoped copy, called from the bridge.
 *
 * Pins the bridge step that closes Item 5 (c) (NOT RUN — no node_modules in
 * this extracted copy, so run with `npm test` on the owner's side):
 *
 *   `WhatsAppBridge.assignWorkerTask` (`scopeRelayFiles`) is the one layer
 *   with BOTH halves — the relay row's structured `files` (via
 *   `master.getRelay(relayId)`) and the destination chat folder
 *   (`chatFolder(target)`). The relay gateway stays pure text (it never
 *   rewrites paths), `relayId` already flows through the transport adapter,
 *   and no `WaMasterControlPort` exists in this tree — the chain is
 *   relayGateway → createWaRelayTransport → WhatsAppBridge.
 *
 *   Per relay file, before the worker turn starts: validate the source
 *   (`validateMediaForSend` — exists, type by magic bytes, size cap), copy
 *   it into `<chatDir>/media/` (`scopeFileForChat`), re-validate the copy
 *   inside the chat folder + against the source's full-file hash, and rewrite
 *   the instruction to the CHAT-LOCAL path. Any refusal fails the WHOLE
 *   assignment: no turn starts, nothing is sent from the wrong place.
 *   http(s) URLs pass through (nothing local to copy); data: URLs are
 *   validated and pass through (self-contained); a file already inside the
 *   chat folder is returned as-is. The copy is deliberately NOT registered
 *   as an asset — a relay copy has no message id, and `whatsapp_get_media`
 *   is message-id addressed — so the worker reads/sends it by its
 *   chat-local path.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, writeFile, readFile, mkdir, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventBus } from '../main/core/EventBus'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { WhatsAppRelayGateway, createWaRelayTransport } from '../main/services/whatsapp/master/relayGateway'
import { FakeChat, JID_ANA, makeConfig, makeMaster, openTempDb, type TempDb } from './whatsapp-master-fixture'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0])
const PDF = Buffer.from('%PDF-1.4 fake pdf content, definitely not an image')

interface Harness {
  t: TempDb
  tmp: string
  chat: FakeChat
  master: ReturnType<typeof makeMaster>['master']
  bridge: WhatsAppBridge
  gateway: WhatsAppRelayGateway
  chatDirFor: (jid: string) => string
}

async function setup(): Promise<Harness> {
  const t = openTempDb()
  const tmp = await mkdtemp(join(tmpdir(), 'wa-item2h-'))
  const bus = new EventBus()
  const chat = new FakeChat(bus)
  const { master } = makeMaster(t)
  const chatDirFor = (jid: string) => join(tmp, 'chats', jid.replace(/[^A-Za-z0-9]/g, '_'))
  const bridge = new WhatsAppBridge(makeConfig(), chat as unknown as never, bus, null, undefined, { master, chatDir: chatDirFor })
  const gateway = new WhatsAppRelayGateway(master, createWaRelayTransport(bridge), {
    ownerName: () => 'Om',
    approvalPolicy: () => 'never'
  })
  return { t, tmp, chat, master, bridge, gateway, chatDirFor }
}

/** Submit a relay to Ana's worker and await its settled relay row. */
async function relay(h: Harness, files: Array<{ name: string; path?: string }>, intent = 'Send Ana the file') {
  const admission = await h.gateway.submit({
    fromWorkspace: 'code',
    intent,
    recipientJid: JID_ANA,
    recipientName: 'Ana',
    files
  })
  expect(admission.kind).toBe('running')
  if (admission.kind !== 'running') throw new Error(`relay was not admitted as running (got ${admission.kind})`)
  return admission.finished
}

describe('master → worker scoped copy (bridge)', () => {
  let h: Harness | undefined
  afterEach(async () => {
    if (h) {
      h.t.close()
      await rm(h.tmp, { recursive: true, force: true })
      h = undefined
    }
  })

  it('copies an owner file into the worker chat folder and rewrites the worker prompt to the chat-local path', async () => {
    h = await setup()
    const ownerDir = join(h.tmp, 'owner')
    await mkdir(ownerDir, { recursive: true })
    const src = join(ownerDir, 'chart.png')
    await writeFile(src, PNG)
    const finished = await relay(h, [{ name: 'chart.png', path: src }], 'Send Ana the chart')
    expect(finished.status).toBe('completed')
    const chatDir = h.chatDirFor(JID_ANA)
    const copy = join(chatDir, 'media', 'chart.png')
    expect(await readFile(copy)).toEqual(PNG)
    expect(await readFile(src)).toEqual(PNG) // source untouched
    expect(h.chat.starts).toHaveLength(1)
    const prompt = h.chat.starts[0]!.text
    expect(prompt).toContain(copy)
    expect(prompt).not.toContain(src)
    // The stored task instruction names the chat-local copy too, so a later
    // turn's workerDirectives listing never leaks the owner path.
    const tasks = h.master.listTasks({ workerJid: JID_ANA })
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.status).toBe('completed')
    expect(tasks[0]!.instruction).toContain(copy)
    expect(tasks[0]!.instruction).not.toContain(src)
  })

  it('refuses a file whose bytes contradict its name and starts no turn', async () => {
    h = await setup()
    const ownerDir = join(h.tmp, 'owner')
    await mkdir(ownerDir, { recursive: true })
    const src = join(ownerDir, 'photo.png')
    await writeFile(src, PDF)
    const finished = await relay(h, [{ name: 'photo.png', path: src }], 'Send Ana the photo')
    expect(finished.status).toBe('failed')
    expect(finished.error ?? '').toMatch(/not a image/i)
    expect(h.chat.starts).toHaveLength(0)
    const tasks = h.master.listTasks({ workerJid: JID_ANA })
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.status).toBe('failed')
    expect(tasks[0]!.error ?? '').toMatch(/not a image/i)
    // No copy was left in the chat folder.
    await expect(readdir(join(h.chatDirFor(JID_ANA), 'media'))).rejects.toThrow(/ENOENT/)
  })

  it('refuses a missing source file and starts no turn', async () => {
    h = await setup()
    const finished = await relay(h, [{ name: 'gone.png', path: join(h.tmp, 'owner', 'gone.png') }])
    expect(finished.status).toBe('failed')
    expect(finished.error ?? '').toMatch(/not found/i)
    expect(h.chat.starts).toHaveLength(0)
  })

  it('refuses a relay file with no path and starts no turn', async () => {
    h = await setup()
    const finished = await relay(h, [{ name: 'chart.png' }])
    expect(finished.status).toBe('failed')
    expect(finished.error ?? '').toMatch(/no file attached/i)
    expect(h.chat.starts).toHaveLength(0)
  })

  it('a master-panel task without a relay runs unchanged (no scoping, no refusal)', async () => {
    h = await setup()
    const { task, started, done } = h.bridge.assignWorkerTask(JID_ANA, 'Tell Ana the auth module is done', { origin: 'master-panel' })
    expect(await started).toMatch(/^task-/)
    const settled = await done
    expect(settled?.status).toBe('completed')
    expect(settled?.id).toBe(task.id)
    expect(h.chat.starts).toHaveLength(1)
    expect(h.chat.starts[0]!.text).toContain('Tell Ana the auth module is done')
  })

  it('does not re-copy a file already inside the destination chat folder', async () => {
    h = await setup()
    const mediaDir = join(h.chatDirFor(JID_ANA), 'media')
    await mkdir(mediaDir, { recursive: true })
    const inside = join(mediaDir, 'photo.png')
    await writeFile(inside, PNG)
    const finished = await relay(h, [{ name: 'photo.png', path: inside }])
    expect(finished.status).toBe('completed')
    expect(h.chat.starts).toHaveLength(1)
    expect(h.chat.starts[0]!.text).toContain(inside)
    expect(await readdir(mediaDir)).toEqual(['photo.png'])
  })

  it('leaves a remote http(s) file as-is (nothing local to copy)', async () => {
    h = await setup()
    const url = 'https://example.com/pic.png'
    const finished = await relay(h, [{ name: 'pic.png', path: url }])
    expect(finished.status).toBe('completed')
    expect(h.chat.starts).toHaveLength(1)
    expect(h.chat.starts[0]!.text).toContain(url)
    await expect(readdir(join(h.chatDirFor(JID_ANA), 'media'))).rejects.toThrow(/ENOENT/)
  })

  it('never overwrites a same-name file with different bytes (suffixed copy)', async () => {
    h = await setup()
    const dirA = join(h.tmp, 'a')
    const dirB = join(h.tmp, 'b')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })
    const srcA = join(dirA, 'note.pdf')
    const srcB = join(dirB, 'note.pdf')
    await writeFile(srcA, PDF)
    await writeFile(srcB, Buffer.from('%PDF-1.4 a DIFFERENT pdf with the same name'))
    const first = await relay(h, [{ name: 'note.pdf', path: srcA }], 'Send Ana the first note')
    expect(first.status).toBe('completed')
    const chatDir = h.chatDirFor(JID_ANA)
    const firstCopy = join(chatDir, 'media', 'note.pdf')
    expect(await readFile(firstCopy)).toEqual(PDF)
    const second = await relay(h, [{ name: 'note.pdf', path: srcB }], 'Send Ana the second note')
    expect(second.status).toBe('completed')
    const prompt2 = h.chat.starts[1]!.text
    expect(prompt2).toContain(join(chatDir, 'media', 'note-'))
    expect(prompt2).not.toContain(srcB)
    expect(await readFile(firstCopy)).toEqual(PDF) // first copy intact
    const entries = (await readdir(join(chatDir, 'media'))).sort()
    expect(entries).toHaveLength(2)
    // Default sort is lexicographic: '-' (0x2d) sorts before '.' (0x2e), so
    // the suffixed copy ('note-<rand>.pdf') sorts BEFORE 'note.pdf'.
    expect(entries[0]).toMatch(/^note-[0-9a-z]+\.pdf$/)
    expect(entries[1]).toBe('note.pdf')
  })

  it('validates a data: URL by its bytes and leaves it as-is; a lying one fails the assignment', async () => {
    h = await setup()
    const good = `data:image/png;base64,${PNG.toString('base64')}`
    const finished = await relay(h, [{ name: 'inline.png', path: good }])
    expect(finished.status).toBe('completed')
    expect(h.chat.starts).toHaveLength(1)
    expect(h.chat.starts[0]!.text).toContain('data:image/png;base64,')
    const lying = `data:image/png;base64,${PDF.toString('base64')}`
    const failed = await relay(h, [{ name: 'inline.png', path: lying }], 'Send Ana the other inline image')
    expect(failed.status).toBe('failed')
    expect(failed.error ?? '').toMatch(/application\/pdf/i)
    expect(h.chat.starts).toHaveLength(1) // no second turn started
  })
})
