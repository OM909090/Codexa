/**
 * whatsapp_send_media already covers "send an image / document / ANY file to a
 * chat": documents carry arbitrary files, local paths are path-jailed via the
 * PathValidator firewall, and a local-file send is flagged off-device in the
 * approval prompt. This locks that behavior in.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMessagingTools, type WhatsAppMediaSender, type TelegramMediaSender } from '../main/agent/tools/builtin/MessagingTools'
import type { PathValidator } from '../main/security/PathValidator'

const SIG = new AbortController().signal
// A minimal real PNG (signature + 4 zero bytes): enough for the magic-byte
// check in pre-send validation to recognise it as an image.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const tg = { isConnected: () => false } as unknown as TelegramMediaSender
// Fake firewall: echoes the path back (so local-path handling is exercised
// without a real granted-root filesystem).
const fakePaths = { validate: (p: string) => p } as unknown as PathValidator

function mediaTool(over?: Partial<WhatsAppMediaSender>) {
  const calls: Array<{ jid: string; opts: { type: string; source: string; fileName?: string } }> = []
  const wa = {
    isConnected: () => true,
    findContacts: () => [],
    async sendMessage() { return true },
    async sendMedia(jid: string, opts: { type: string; source: string; fileName?: string }) { calls.push({ jid, opts }) },
    ...over
  } as WhatsAppMediaSender
  const tools = createMessagingTools(wa, tg, fakePaths)
  const tool = tools.find((t) => t.name === 'whatsapp_send_media')
  if (!tool) throw new Error('whatsapp_send_media missing')
  return { tool, calls }
}

describe('whatsapp_send_media — send any file', () => {
  it('sends a document (any file) from a data: URL to a chat', async () => {
    const { tool, calls } = mediaTool()
    const res = await tool.run(
      { type: 'document', source: 'data:application/pdf;base64,JVBERi0=', fileName: 'report.pdf', to: '123@s.whatsapp.net' },
      SIG
    )
    expect(res.isError).toBeUndefined()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.opts.type).toBe('document')
    expect(calls[0]!.jid).toBe('123@s.whatsapp.net')
  })

  it('is destructive and flags a LOCAL file send as off-device in the approval prompt', () => {
    const { tool } = mediaTool()
    expect(tool.destructive).toBe(true)
    const reason = tool.approvalReason?.({ source: 'report.pdf', to: '123@s.whatsapp.net' })
    expect(reason).toMatch(/off-device/i)
    expect(reason).toMatch(/report\.pdf/)
  })

  it('refuses when WhatsApp is not connected', async () => {
    const { tool } = mediaTool({ isConnected: () => false })
    const res = await tool.run({ type: 'document', source: 'data:text/plain;base64,QQ==', to: 'x@s.whatsapp.net' }, SIG)
    expect(res.isError).toBe(true)
  })
})

/**
 * Phase 8 item 2: a RELATIVE media `source` resolves against the CALLING
 * workspace's data folder, so an agent can send a file it just created (e.g. an
 * exported whiteboard PNG) to the current WhatsApp/Telegram chat by bare name.
 * Absolute paths and remote (data:/http) sources pass through unchanged.
 */
function mediaToolWithRoot() {
  const calls: Array<{ jid: string; opts: { type: string; source: string } }> = []
  const wa = {
    isConnected: () => true,
    findContacts: () => [],
    async sendMessage() { return true },
    async sendMedia(jid: string, opts: { type: string; source: string }) { calls.push({ jid, opts }) }
  } as unknown as WhatsAppMediaSender
  // Pre-send validation (Item 5a) stats the file before sending, so the
  // workspace folder must hold a REAL file — a temp dir stands in for it,
  // with the whiteboard export the first test sends already in place.
  const dir = mkdtempSync(join(tmpdir(), 'codexa-media-'))
  writeFileSync(join(dir, 'whiteboard-1.png'), PNG)
  const tools = createMessagingTools(wa, tg, fakePaths, undefined, () => dir)
  const tool = tools.find((t) => t.name === 'whatsapp_send_media')!
  return { tool, calls, dir }
}

describe('whatsapp_send_media — workspace-relative source resolution', () => {
  it('resolves a bare relative source against the calling workspace folder', async () => {
    const { tool, calls, dir } = mediaToolWithRoot()
    await tool.run({ type: 'image', source: 'whiteboard-1.png', __workspace: 'whatsapp', __ownerRelay: true, to: '1@s.whatsapp.net' }, SIG)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.opts.source).toBe(join(dir, 'whiteboard-1.png'))
  })

  it('leaves an absolute local path unchanged', async () => {
    const { tool, calls, dir } = mediaToolWithRoot()
    // Pre-send validation stats the file, so the absolute path must exist too.
    const absPic = join(dir, 'pic.png')
    writeFileSync(absPic, PNG)
    // Non-privileged external WhatsApp turns are jailed to their contact folder and cannot send it.
    const refused = await tool.run({ type: 'image', source: absPic, __workspace: 'whatsapp', to: '1@s.whatsapp.net' }, SIG)
    expect(refused.isError).toBe(true)
    expect(calls).toHaveLength(0)
    // Owner-privileged turns pass absolute local paths through unchanged.
    await tool.run({ type: 'image', source: absPic, __workspace: 'whatsapp', __ownerRelay: true, to: '1@s.whatsapp.net' }, SIG)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.opts.source).toBe(absPic)
  })

  it('leaves a remote data: URL unchanged (no workspace join)', async () => {
    const { tool, calls } = mediaToolWithRoot()
    await tool.run({ type: 'document', source: 'data:text/plain;base64,QQ==', __workspace: 'whatsapp', to: '1@s.whatsapp.net' }, SIG)
    expect(calls[0]!.opts.source).toBe('data:text/plain;base64,QQ==')
  })
})
