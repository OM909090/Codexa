import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTransferTools, type TransferToolsDeps } from '../main/agent/tools/builtin/TransferTools'
import { FileTransferService } from '../main/transfer/FileTransferService'
import type { WhatsAppMediaSender, TelegramMediaSender } from '../main/agent/tools/builtin/MessagingTools'
import type { AgentCommRelayInput, AgentCommResult, IAgentCommService, ToolResult } from '../main/contracts'
import type { PathValidator } from '../main/security/PathValidator'

/**
 * `send_file` — the one tool that moves a file anywhere in the network.
 *
 * What this locks in: ANY source shape reaches ANY destination, the DELIVERY is
 * the real bridge/relay call (not a described path), the exact file is named back
 * so a wrong send is visible, and every failure mode is reported before anything
 * is delivered rather than half-sent.
 */
const SIG = new AbortController().signal
const PNG = 'data:image/png;base64,iVBORw0KGgo='

let root: string
let transfers: string

const okPaths = { validate: (p: string) => p } as unknown as PathValidator

function harness(over: Partial<TransferToolsDeps> = {}) {
  const waSends: Array<{ jid: string; opts: { type: string; source: string; caption?: string; fileName?: string } }> = []
  const tgSends: Array<{ chatId: number; opts: { type: string; source: string; caption?: string } }> = []
  const relays: AgentCommRelayInput[] = []

  const wa = {
    isConnected: () => true,
    findContacts: (q: string) => (q === 'John' ? [{ jid: '99@s.whatsapp.net', name: 'John' }] : []),
    async sendMessage() {
      return true
    },
    async sendMedia(jid: string, opts: { type: string; source: string; caption?: string; fileName?: string }) {
      waSends.push({ jid, opts })
    }
  } as unknown as WhatsAppMediaSender

  const tg = {
    isConnected: () => true,
    currentChatId: () => 555,
    async sendMessage() {},
    async sendMedia(chatId: number, opts: { type: string; source: string; caption?: string }) {
      tgSends.push({ chatId, opts })
    }
  } as unknown as TelegramMediaSender

  const comm: IAgentCommService = {
    async relay(input): Promise<AgentCommResult> {
      relays.push(input)
      return { id: 'r1', status: 'sent' }
    },
    recent: () => []
  }

  const transfer = new FileTransferService({
    paths: okPaths,
    resolveRoot: () => root,
    transfersDir: transfers,
    captureScreen: async () => PNG
  })

  const tools = createTransferTools({ transfer, comm, wa, tg, modelVision: () => 'yes', ...over })
  const tool = tools.find((t) => t.name === 'send_file')
  if (!tool) throw new Error('send_file missing')
  return {
    run: (i: Record<string, unknown>): Promise<ToolResult> => tool.run(i, SIG),
    tool,
    waSends,
    tgSends,
    relays
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-root-'))
  transfers = mkdtempSync(join(tmpdir(), 'sf-out-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(transfers, { recursive: true, force: true })
})

describe('send_file — scope and shape', () => {
  it('is offered to the owner workspaces only (whatsapp cannot initiate)', () => {
    const { tool } = harness()
    expect(tool.workspaces).toEqual(['assistant', 'code', 'telegram'])
    expect(tool.destructive).toBe(true)
  })

  it('names the file and destination in the approval prompt', () => {
    const { tool } = harness()
    expect(tool.approvalReason?.({ to: 'whatsapp', source: '/tmp/a.pdf', conversationId: 'John' })).toMatch(/a\.pdf.*whatsapp/is)
    expect(tool.approvalReason?.({ to: 'telegram', source: 'screen' })).toMatch(/screenshot of the desktop/i)
  })

  it('rejects an unknown destination', async () => {
    const { run } = harness()
    const res = await run({ to: 'nowhere', source: '/tmp/x.png' })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/invalid destination/i)
  })
})

describe('send_file — channel delivery', () => {
  it('delivers a workspace-relative file to Telegram with the EXACT materialized path', async () => {
    const { run, tgSends } = harness()
    writeFileSync(join(root, 'report.pdf'), Buffer.from('%PDF-1.4'))
    const res = await run({ to: 'telegram', source: 'report.pdf', caption: 'here', __workspace: 'assistant' })

    expect(res.isError).toBeUndefined()
    expect(tgSends).toHaveLength(1)
    expect(tgSends[0]!.chatId).toBe(555) // fell back to the current chat
    expect(tgSends[0]!.opts.source).toBe(join(root, 'report.pdf'))
    expect(tgSends[0]!.opts.type).toBe('document')
    expect(tgSends[0]!.opts.caption).toBe('here')
    expect(res.text).toContain('report.pdf')
  })

  it('honours an explicit Telegram chat id, including a negative group id', async () => {
    const { run, tgSends } = harness()
    writeFileSync(join(root, 'a.png'), Buffer.from([1, 2, 3]))
    await run({ to: 'telegram', source: 'a.png', conversationId: '-1001234567890', __workspace: 'code' })
    expect(tgSends[0]!.chatId).toBe(-1001234567890)
  })

  it('refuses a non-integer Telegram chat id instead of sending to the wrong chat', async () => {
    const { run, tgSends } = harness()
    writeFileSync(join(root, 'a.png'), Buffer.from([1]))
    const res = await run({ to: 'telegram', source: 'a.png', conversationId: 'not-an-id', __workspace: 'code' })
    expect(res.isError).toBe(true)
    expect(tgSends).toHaveLength(0)
  })

  it('resolves a WhatsApp contact NAME to a JID and hands the file to the master for that chat', async () => {
    const { run, waSends, relays } = harness()
    writeFileSync(join(root, 'pic.jpg'), Buffer.from([1, 2, 3]))
    const res = await run({ to: 'whatsapp', source: 'pic.jpg', conversationId: 'John', __workspace: 'assistant' })

    expect(res.isError).toBeUndefined()
    // The file goes through the WhatsApp master, never straight to the bridge.
    expect(waSends).toHaveLength(0)
    expect(relays).toHaveLength(1)
    expect(relays[0]!.toWorkspace).toBe('whatsapp')
    expect(relays[0]!.toConversation).toBe('99@s.whatsapp.net')
    expect(relays[0]!.files?.[0]?.name).toBe('pic.jpg')
    expect(relays[0]!.files?.[0]?.path).toBe(join(root, 'pic.jpg'))
    expect(res.text).toContain('WhatsApp master')
  })

  it('refuses an UNKNOWN WhatsApp contact without sending', async () => {
    const { run, waSends } = harness()
    writeFileSync(join(root, 'pic.jpg'), Buffer.from([1]))
    const res = await run({ to: 'whatsapp', source: 'pic.jpg', conversationId: 'Nobody', __workspace: 'assistant' })
    expect(res.isError).toBe(true)
    expect(waSends).toHaveLength(0)
  })

  it('requires a recipient for WhatsApp (no silent default)', async () => {
    const { run, waSends } = harness()
    writeFileSync(join(root, 'pic.jpg'), Buffer.from([1]))
    const res = await run({ to: 'whatsapp', source: 'pic.jpg', __workspace: 'assistant' })
    expect(res.isError).toBe(true)
    expect(waSends).toHaveLength(0)
  })

  it('reports a disconnected channel instead of pretending it sent', async () => {
    const { run } = harness({ tg: { isConnected: () => false } as unknown as TelegramMediaSender })
    writeFileSync(join(root, 'a.png'), Buffer.from([1]))
    const res = await run({ to: 'telegram', source: 'a.png', __workspace: 'code' })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/not connected/i)
  })
})

describe('send_file — captures', () => {
  it('captures the screen and delivers it as an image with a preview', async () => {
    const { run, tgSends } = harness()
    const res = await run({ to: 'telegram', source: 'screen', __workspace: 'assistant' })

    expect(tgSends).toHaveLength(1)
    expect(tgSends[0]!.opts.type).toBe('image')
    expect(tgSends[0]!.opts.source.startsWith(transfers)).toBe(true) // a real file, any workspace can read
    expect(res.text).toMatch(/captured just now/i)
    expect(res.images?.[0]).toMatch(/^data:image\/png;base64,/) // verify-what-you-sent
  })

  it('omits the preview for a no-vision model (it cannot use the image)', async () => {
    const { run, tgSends } = harness({ modelVision: () => 'no' })
    const res = await run({ to: 'telegram', source: 'screen', __workspace: 'assistant' })
    expect(tgSends).toHaveLength(1) // still delivered
    expect(res.images).toBeUndefined()
  })
})

describe('send_file — handing a file to another workspace agent', () => {
  it('relays the file with its exact path and metadata', async () => {
    const { run, relays } = harness()
    writeFileSync(join(root, 'chart.png'), Buffer.from([1, 2, 3, 4]))
    const res = await run({ to: 'code', source: 'chart.png', caption: 'review this', __workspace: 'assistant', __taskId: 'T1' })

    expect(res.isError).toBeUndefined()
    expect(relays).toHaveLength(1)
    expect(relays[0]!.toWorkspace).toBe('code')
    expect(relays[0]!.fromWorkspace).toBe('assistant')
    expect(relays[0]!.fromTaskId).toBe('T1')
    expect(relays[0]!.intent).toBe('review this')
    expect(relays[0]!.files?.[0]).toMatchObject({
      path: join(root, 'chart.png'),
      name: 'chart.png',
      mime: 'image/png',
      size: 4,
      kind: 'image'
    })
  })

  it('supplies a default message when no caption is given', async () => {
    const { run, relays } = harness()
    writeFileSync(join(root, 'notes.md'), Buffer.from('# hi'))
    await run({ to: 'code', source: 'notes.md', __workspace: 'assistant' })
    expect(relays[0]!.intent).toContain('notes.md')
  })

  it('surfaces a failed relay rather than reporting success', async () => {
    const comm: IAgentCommService = {
      async relay() {
        return { id: 'r', status: 'declined', error: 'code is busy' }
      },
      recent: () => []
    }
    const { run } = harness({ comm })
    writeFileSync(join(root, 'a.txt'), Buffer.from('x'))
    const res = await run({ to: 'code', source: 'a.txt', __workspace: 'assistant' })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/code is busy/)
  })
})

describe('send_file — failures are reported before any delivery', () => {
  it('reports a missing file and delivers nothing', async () => {
    const { run, tgSends, relays } = harness()
    const res = await run({ to: 'telegram', source: 'ghost.png', __workspace: 'assistant' })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/could not read/i)
    expect(tgSends).toHaveLength(0)
    expect(relays).toHaveLength(0)
  })

  it('reports a firewall refusal', async () => {
    const denyPaths = {
      validate: (p: string) => {
        throw new Error(`path is under a protected system location: ${p}`)
      }
    } as unknown as PathValidator
    const transfer = new FileTransferService({ paths: denyPaths, resolveRoot: () => root, transfersDir: transfers })
    const { run, tgSends } = harness({ transfer })
    writeFileSync(join(root, 'secret.png'), Buffer.from([1]))
    const res = await run({ to: 'telegram', source: 'secret.png', __workspace: 'assistant' })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/refused/i)
    expect(tgSends).toHaveLength(0)
  })

  it('reports a failed capture without delivering', async () => {
    const transfer = new FileTransferService({
      paths: okPaths,
      resolveRoot: () => root,
      transfersDir: transfers,
      captureScreen: async () => null
    })
    const { run, tgSends } = harness({ transfer })
    const res = await run({ to: 'telegram', source: 'screen', __workspace: 'assistant' })
    expect(res.isError).toBe(true)
    expect(tgSends).toHaveLength(0)
  })
})
