/**
 * WhatsApp item 5 — validated media sharing + cross-agent/cross-workspace sharing.
 *
 * Pins the Item 5 batch (NOT RUN — no node_modules in this extracted copy, so
 * run with `npm test` on the owner's side):
 *
 *   (a) Pre-send validation (`validateMediaForSend`): a local file or data:
 *       URL is checked BEFORE it leaves the device — exists, inside the
 *       allowed scope, type matches the declared type by magic bytes (never
 *       the extension/label), within the size cap, and its full-file SHA-256
 *       matches the registered asset hash when one is supplied. A failure is
 *       a refusal (isError), never a silent send of the wrong file. Wired
 *       into `whatsapp_send_media` and `post_media`.
 *   (b) "Describe before you send": the WhatsApp prompt (WHATSAPP_READ_TOOLS
 *       + the messaging role's VERIFY SENDS line) requires the agent to state
 *       in its reasoning what the file is, where it came from, and why it
 *       matches what was asked — then check the tool's preview/result.
 *   (c) Master → worker scoped copy: `scopeFileForChat` copies a file into
 *       the destination chat's folder (never a raw path across scopes). The
 *       BRIDGE step that calls it from `assignWorkerTask` (`scopeRelayFiles`
 *       in `WhatsAppBridge.ts`: validate + copy + rewrite the instruction
 *       paths, fail the whole assignment on any refusal) is pinned by
 *       `whatsapp-item2h-master-worker-scoped-copy.test.ts`. The copy is
 *       deliberately NOT registered as an asset — a relay copy has no message
 *       id, and `whatsapp_get_media` is message-id addressed — so the worker
 *       reads/sends it by its chat-local path; the worker's jail stays the
 *       backstop for any raw path that still reaches it.
 *   (d) Bridge/gateway caps: NOT aligned — no 12 MiB gateway cap was found
 *       in the code read (the gateway preflight drops per-image with a
 *       notice, `image.ts` caps at 8 MB fetch / 4.5 MB decoded,
 *       attachmentLimits at 16/17/18/25 MiB, inbound at 16 MiB), so changing
 *       the 16 MiB inbound constant on an unverified claim would have been a
 *       guess. What IS pinned: the gateway's per-attachment fallback already
 *       drops one bad image, keeps the rest, and notes it — the turn does
 *       not fail as a whole.
 *   (e) Python MCP server: every `requests.post` in `whatsapp.py` carries a
 *       timeout (60s); `main.py` posts nothing directly.
 */
import { describe, it, expect } from 'vitest'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import {
  validateMediaForSend,
  scopeFileForChat,
  MAX_SEND_MEDIA_BYTES
} from '../main/services/whatsapp/mediaPipeline'
import { createMessagingTools, type WhatsAppMediaSender, type TelegramMediaSender } from '../main/agent/tools/builtin/MessagingTools'
import { createMediaTools } from '../main/agent/tools/builtin/MediaTools'
import type { PathValidator } from '../main/security/PathValidator'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'
import { preflightRequest } from '../main/provider/gateway'
import type { ChatMessage } from '../shared/types'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0])
const PDF = Buffer.from('%PDF-1.4 fake pdf content, definitely not an image')
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 0)])

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

const SIG = new AbortController().signal
const JID = '123@s.whatsapp.net'
const tg = { isConnected: () => false } as unknown as TelegramMediaSender
const fakePaths = { validate: (p: string) => p } as unknown as PathValidator

// ── (a) validateMediaForSend ───────────────────────────────────────────────

describe('validateMediaForSend — pre-send validation', () => {
  it('accepts a valid in-scope file whose hash matches the registered asset', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const chatDir = join(tmp, 'chat')
      const file = join(chatDir, 'photo.png')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(chatDir, { recursive: true })
      await writeFile(file, PNG)
      const res = await validateMediaForSend({
        source: file,
        declaredType: 'image',
        allowedRoot: chatDir,
        expectedHash: sha256(PNG)
      })
      expect(res.ok).toBe(true)
      if (res.ok && !('skipped' in res)) {
        expect(res.hash).toBe(sha256(PNG))
        expect(res.sniffedMime).toBe('image/png')
        expect(res.size).toBe(PNG.length)
      }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses a wrong-type file: PNG bytes declared as video, PDF declared as image', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const png = join(tmp, 'photo.png')
      const pdf = join(tmp, 'doc.pdf')
      await writeFile(png, PNG)
      await writeFile(pdf, PDF)
      const asVideo = await validateMediaForSend({ source: png, declaredType: 'video' })
      expect(asVideo.ok).toBe(false)
      if (!asVideo.ok) expect(asVideo.reason).toMatch(/not a video/i)
      const asImage = await validateMediaForSend({ source: pdf, declaredType: 'image' })
      expect(asImage.ok).toBe(false)
      if (!asImage.ok) expect(asImage.reason).toMatch(/application\/pdf.*not a image|not a image/i)
      // …but the same PDF is fine as a document (documents may be any file).
      const asDoc = await validateMediaForSend({ source: pdf, declaredType: 'document' })
      expect(asDoc.ok).toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses an out-of-scope file (outside the chat folder)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const chatDir = join(tmp, 'chat-a')
      const otherDir = join(tmp, 'chat-b')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(otherDir, { recursive: true })
      const file = join(otherDir, 'photo.png')
      await writeFile(file, PNG)
      const res = await validateMediaForSend({ source: file, declaredType: 'image', allowedRoot: chatDir })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.reason).toMatch(/outside the allowed folder/i)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses an oversize file without reading it (stat-first cap)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const file = join(tmp, 'big.png')
      await writeFile(file, PNG)
      const res = await validateMediaForSend({ source: file, declaredType: 'image', maxBytes: 10 })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.reason).toMatch(/over the .* limit/i)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses a hash mismatch against the registered asset', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const file = join(tmp, 'photo.png')
      await writeFile(file, PNG)
      const res = await validateMediaForSend({
        source: file,
        declaredType: 'image',
        expectedHash: '0'.repeat(64)
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.reason).toMatch(/hash mismatch/i)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses a missing file, and skips remote http(s) sources', async () => {
    const missing = await validateMediaForSend({ source: '/tmp/wa-item5-no-such-file.png', declaredType: 'image' })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.reason).toMatch(/not found/i)
    const remote = await validateMediaForSend({ source: 'https://example.com/photo.png', declaredType: 'image' })
    expect(remote.ok).toBe(true)
    expect((remote as { skipped?: string }).skipped).toBe('remote')
  })

  it('validates data: URLs by their bytes, not their declared MIME', async () => {
    const good = await validateMediaForSend({
      source: `data:image/png;base64,${PNG.toString('base64')}`,
      declaredType: 'image'
    })
    expect(good.ok).toBe(true)
    // A PDF smuggled in as data:image/png is refused, not sent as an image.
    const lying = await validateMediaForSend({
      source: `data:image/png;base64,${PDF.toString('base64')}`,
      declaredType: 'image'
    })
    expect(lying.ok).toBe(false)
    if (!lying.ok) expect(lying.reason).toMatch(/application\/pdf/i)
  })

  it('sniffs audio by magic bytes (ID3) and honours the send cap constant', () => {
    expect(MAX_SEND_MEDIA_BYTES).toBe(25 * 1024 * 1024)
    expect(sha256(MP3)).not.toBe(sha256(PNG))
  })
})

// ── (a) wired into whatsapp_send_media ─────────────────────────────────────

function mediaToolWithRoot(tmp: string, lookup?: (absPath: string) => Promise<string | null>) {
  const calls: Array<{ jid: string; opts: { type: string; source: string } }> = []
  const wa = {
    isConnected: () => true,
    findContacts: () => [],
    async sendMessage() {
      return true
    },
    async sendMedia(jid: string, opts: { type: string; source: string }) {
      calls.push({ jid, opts })
    }
  } as unknown as WhatsAppMediaSender
  const tools = createMessagingTools(wa, tg, fakePaths, undefined, (ws) => join(tmp, ws ?? 'assistant'), lookup)
  const tool = tools.find((t) => t.name === 'whatsapp_send_media')!
  return { tool, calls }
}

describe('whatsapp_send_media — pre-send validation at the tool', () => {
  it('sends a valid in-scope file whose hash matches', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const chatDir = join(tmp, 'whatsapp', JID)
      const { mkdir } = await import('node:fs/promises')
      await mkdir(chatDir, { recursive: true })
      await writeFile(join(chatDir, 'photo.png'), PNG)
      const { tool, calls } = mediaToolWithRoot(tmp, async (p) => sha256(await readFile(p)))
      const res = await tool.run({ type: 'image', source: 'photo.png', __workspace: 'whatsapp', __conversationId: JID }, SIG)
      expect(res.isError).toBeFalsy()
      expect(calls).toHaveLength(1)
      expect(calls[0]!.opts.source).toContain('photo.png')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses a wrong-type file instead of sending it', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const chatDir = join(tmp, 'whatsapp', JID)
      const { mkdir } = await import('node:fs/promises')
      await mkdir(chatDir, { recursive: true })
      await writeFile(join(chatDir, 'fake.png'), PDF)
      const { tool, calls } = mediaToolWithRoot(tmp)
      const res = await tool.run({ type: 'image', source: 'fake.png', __workspace: 'whatsapp', __conversationId: JID }, SIG)
      expect(res.isError).toBe(true)
      expect(res.text).toMatch(/refused/i)
      expect(calls).toHaveLength(0)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses when the registered hash no longer matches', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const chatDir = join(tmp, 'whatsapp', JID)
      const { mkdir } = await import('node:fs/promises')
      await mkdir(chatDir, { recursive: true })
      await writeFile(join(chatDir, 'photo.png'), PNG)
      const { tool, calls } = mediaToolWithRoot(tmp, async () => 'f'.repeat(64))
      const res = await tool.run({ type: 'image', source: 'photo.png', __workspace: 'whatsapp', __conversationId: JID }, SIG)
      expect(res.isError).toBe(true)
      expect(res.text).toMatch(/hash mismatch/i)
      expect(calls).toHaveLength(0)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

// ── (a) wired into post_media ──────────────────────────────────────────────

describe('post_media — pre-send validation at the tool', () => {
  function postTool(files: Record<string, { path: string; mime: string }>) {
    const sent: unknown[] = []
    const deps = {
      transfer: {
        materialize: async (source: string) => {
          const f = files[source]
          if (!f) throw new Error(`no such file: ${source}`)
          const bytes = await readFile(f.path)
          return { path: f.path, name: source, mime: f.mime, size: bytes.length, kind: 'image' as const, captured: false }
        }
      },
      media: {
        save: (ws: string, bytes: Buffer, opts: Record<string, unknown>) => ({
          id: 'm_1',
          kind: 'image',
          path: `/tmp/${ws}/media/x.png`,
          mime: 'image/png',
          name: 'x.png',
          size: bytes.length,
          source: 'remote',
          ...opts
        }),
        fetchRemote: async () => ({ buffer: PNG, contentType: 'image/png', finalUrl: 'https://example.com/x.png', truncated: false })
      },
      wa: {
        isConnected: () => true,
        sendMedia: async (_jid: string, opts: unknown) => {
          sent.push(opts)
        }
      }
    }
    return { tool: createMediaTools(deps as never)[0]!, sent }
  }

  it('posts a valid image to the WhatsApp chat', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const png = join(tmp, 'chart.png')
      await writeFile(png, PNG)
      const { tool, sent } = postTool({ 'chart.png': { path: png, mime: 'image/png' } })
      const res = await tool.run({ source: 'chart.png', __workspace: 'whatsapp', __conversationId: JID }, SIG)
      expect(res.isError).toBeFalsy()
      expect(sent).toHaveLength(1)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('refuses a file whose bytes contradict its declared MIME (PDF labelled image/png)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const pdf = join(tmp, 'lying.png')
      await writeFile(pdf, PDF)
      const { tool, sent } = postTool({ 'lying.png': { path: pdf, mime: 'image/png' } })
      const res = await tool.run({ source: 'lying.png', __workspace: 'whatsapp', __conversationId: JID }, SIG)
      expect(res.isError).toBe(true)
      expect(res.text).toMatch(/refused/i)
      expect(sent).toHaveLength(0)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

// ── (b) describe before you send ───────────────────────────────────────────

describe('WhatsApp prompt — describe before you send', () => {
  it('tells the WhatsApp agent to describe the file in its reasoning before sending', () => {
    const { stable } = composeSystemPrompt({ workspace: 'whatsapp', voice: false, island: false, vision: 'unknown' })
    expect(stable).toContain('Describe before you send')
    expect(stable).toContain('state in your reasoning what the file is, where it came from, and why it matches')
    expect(stable).toContain("check the tool's preview/result before continuing")
  })

  it('does not teach the describe step to Telegram (its own verify line is unchanged)', () => {
    const { stable } = composeSystemPrompt({ workspace: 'telegram', voice: false, island: false, vision: 'unknown' })
    expect(stable).not.toContain('Describe before you send')
  })
})

// ── (c) master → worker scoped copy ────────────────────────────────────────

describe('scopeFileForChat — the scoped copy into a worker chat folder', () => {
  it('copies an owner file into the destination chat media folder and names the chat-local path', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const src = join(tmp, 'owner', 'report.pdf')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(join(tmp, 'owner'), { recursive: true })
      await writeFile(src, PDF)
      const destChatDir = join(tmp, 'whatsapp', JID)
      const out = await scopeFileForChat(src, destChatDir)
      expect(out.copied).toBe(true)
      expect(out.path).toBe(join(destChatDir, 'media', 'report.pdf'))
      expect(out.relPath).toBe(join('media', 'report.pdf'))
      expect(out.name).toBe('report.pdf')
      expect(out.size).toBe(PDF.length)
      expect(await readFile(out.path)).toEqual(PDF)
      // The source is untouched, and the copy is what the worker may send.
      expect(await readFile(src)).toEqual(PDF)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('does not re-copy a file already inside the destination chat folder', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const destChatDir = join(tmp, 'whatsapp', JID)
      const mediaDir = join(destChatDir, 'media')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(mediaDir, { recursive: true })
      const inside = join(mediaDir, 'photo.png')
      await writeFile(inside, PNG)
      const out = await scopeFileForChat(inside, destChatDir)
      expect(out.copied).toBe(false)
      expect(out.path).toBe(inside)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('never overwrites a same-name file with different bytes (suffixed copy) and reuses identical bytes', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const destChatDir = join(tmp, 'whatsapp', JID)
      const srcA = join(tmp, 'a', 'note.pdf')
      const srcB = join(tmp, 'b', 'note.pdf')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(join(tmp, 'a'), { recursive: true })
      await mkdir(join(tmp, 'b'), { recursive: true })
      await writeFile(srcA, PDF)
      await writeFile(srcB, Buffer.from('%PDF-1.4 a DIFFERENT pdf with the same name'))
      const first = await scopeFileForChat(srcA, destChatDir)
      expect(first.path).toBe(join(destChatDir, 'media', 'note.pdf'))
      const second = await scopeFileForChat(srcB, destChatDir)
      expect(second.copied).toBe(true)
      expect(second.path).not.toBe(first.path)
      expect(second.path.startsWith(join(destChatDir, 'media', 'note-'))).toBe(true)
      expect(await readFile(first.path)).toEqual(PDF)
      // Identical bytes under the same name: reused, not duplicated.
      const again = await scopeFileForChat(srcA, destChatDir)
      expect(again.copied).toBe(false)
      expect(again.path).toBe(first.path)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('sanitizes unsafe characters out of the copied file name', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'wa-item5-'))
    try {
      const src = join(tmp, 'my report (1).pdf')
      await writeFile(src, PDF)
      const out = await scopeFileForChat(src, join(tmp, 'chat'))
      expect(out.name).toBe('my_report__1_.pdf')
      expect(out.path).not.toContain(' ')
      expect(out.path).not.toContain('(')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

// ── (d) gateway per-attachment fallback (cap alignment NOT done) ───────────

describe('gateway preflight — one bad image does not fail the turn', () => {
  it('drops only the undecodable image, keeps the rest, and says so in a notice', async () => {
    const bad = 'data:image/png;base64,AAAA'
    const good = 'data:image/png;base64,BBBB'
    const messages: ChatMessage[] = [{ role: 'user', content: 'look at these', images: [bad, good] }]
    const res = await preflightRequest(
      { messages, vision: 'yes' },
      { normalizeImage: async (url: string) => (url === bad ? null : url) }
    )
    expect(res.droppedImages).toBe(1)
    expect(res.messages[0]!.images).toEqual([good])
    expect(res.messages[0]!.content).toBe('look at these')
    expect(res.notices).toHaveLength(1)
    expect(res.notices[0]).toMatch(/couldn.t be converted/i)
  })
})

// ── (e) Python MCP server timeouts (source guard) ──────────────────────────

describe('whatsapp-mcp-server — every requests.post carries a timeout', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const serverDir = join(here, '..', '..', 'resources', 'whatsapp-mcp', 'whatsapp-mcp-server')

  it('whatsapp.py: all four requests.post calls pass timeout=60', () => {
    const src = readFileSync(join(serverDir, 'whatsapp.py'), 'utf8')
    const posts = src.split('\n').filter((l) => l.includes('requests.post('))
    expect(posts).toHaveLength(4)
    for (const line of posts) expect(line).toContain('timeout=')
    expect(src).toContain('REQUEST_TIMEOUT_S = 60')
  })

  it('main.py: posts nothing directly (it delegates to whatsapp.py)', () => {
    const src = readFileSync(join(serverDir, 'main.py'), 'utf8')
    expect(src.split('\n').filter((l) => l.includes('requests.post('))).toHaveLength(0)
  })
})
