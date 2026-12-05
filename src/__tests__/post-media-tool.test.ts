/**
 * `post_media` — the tool that puts media IN FRONT of the owner instead of
 * describing it or pasting a link.
 *
 * Pinned here:
 *   • a LOCAL source becomes a media item that points at the file (no copy);
 *   • a REMOTE url is downloaded BY THE APP (the store's SSRF-guarded fetch)
 *     and saved into the workspace's media folder;
 *   • the tool hands the media back on the RESULT, which is what the
 *     orchestrator turns into the `media` event the transcript renders;
 *   • on the channel workspaces it delivers to the current conversation instead.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMediaTools } from '../main/agent/tools/builtin/MediaTools'
import type { ChatMediaItem } from '../shared/types'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

function deps(over: Record<string, unknown> = {}) {
  const saved: Array<{ ws: string; bytes: Buffer; opts: Record<string, unknown> }> = []
  const media = {
    save: (ws: string, bytes: Buffer, opts: Record<string, unknown>) => {
      saved.push({ ws, bytes, opts })
      return {
        id: 'm_1',
        kind: 'image',
        path: `/tmp/${ws}/media/x.png`,
        mime: 'image/png',
        name: 'x.png',
        size: bytes.length,
        source: 'remote',
        ...opts
      } as unknown as ChatMediaItem
    },
    fetchRemote: async () => ({
      buffer: PNG,
      contentType: 'image/png',
      finalUrl: 'https://example.com/shot.png',
      truncated: false
    })
  }
  // validatePostSource stats the file before posting (Item 5a), so the
  // materialized path must be a REAL file — write the PNG fixture to a temp
  // dir and materialize into it, keeping the source's basename like the
  // real transfer does.
  const dir = mkdtempSync(join(tmpdir(), 'codexa-post-media-'))
  const localPath = join(dir, 'chart.png')
  writeFileSync(localPath, PNG)
  const transfer = {
    materialize: async (source: string) => ({
      path: join(dir, source),
      name: 'chart.png',
      mime: 'image/png',
      size: 10,
      kind: 'image' as const,
      captured: false
    })
  }
  return { saved, media, transfer, localPath, deps: { transfer, media, ...over } }
}

const sig = new AbortController().signal

describe('post_media', () => {
  it('is a non-destructive tool every workspace can use', () => {
    const tool = createMediaTools(deps().deps)[0]!
    expect(tool.name).toBe('post_media')
    expect(tool.workspaces).toBe('all')
    // Posting into the owner's own chat is not a destructive act — it must
    // never raise an approval prompt.
    expect(tool.destructive).toBe(false)
  })

  it('turns a local file into a media item on the result', async () => {
    const d = deps()
    const tool = createMediaTools(d.deps)[0]!
    const res = await tool.run({ source: 'chart.png', __workspace: 'assistant' }, sig)
    expect(res.isError).toBeFalsy()
    expect(res.media).toHaveLength(1)
    expect(res.media![0]!.path).toBe(d.localPath)
    expect(res.media![0]!.kind).toBe('image')
    expect(res.text).toContain('chart.png')
  })

  it('downloads a remote url through the store and saves it into the workspace', async () => {
    const d = deps()
    const tool = createMediaTools(d.deps)[0]!
    const res = await tool.run({ source: 'https://example.com/shot.png', __workspace: 'assistant' }, sig)
    expect(res.isError).toBeFalsy()
    expect(d.saved).toHaveLength(1)
    expect(d.saved[0]!.ws).toBe('assistant')
    expect(d.saved[0]!.opts.source).toBe('remote')
    expect(d.saved[0]!.opts.url).toBe('https://example.com/shot.png')
    expect(res.media).toHaveLength(1)
  })

  it('posts the newest captured picture for "last_capture"', async () => {
    const d = deps({ lastCapture: () => [`data:image/png;base64,${PNG.toString('base64')}`] })
    const tool = createMediaTools(d.deps)[0]!
    const res = await tool.run({ source: 'last_capture', __workspace: 'assistant', __scope: 'assistant#s' }, sig)
    expect(res.isError).toBeFalsy()
    expect(d.saved).toHaveLength(1)
    expect(d.saved[0]!.opts.source).toBe('capture')
    expect(res.media).toHaveLength(1)
  })

  it('says so plainly when there is nothing captured yet', async () => {
    const d = deps({ lastCapture: () => [] })
    const tool = createMediaTools(d.deps)[0]!
    const res = await tool.run({ source: 'last_capture', __workspace: 'assistant' }, sig)
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/no picture/i)
  })

  it('delivers to the current Telegram chat instead of the desktop', async () => {
    const sent: unknown[] = []
    const d = deps({
      tg: {
        isConnected: () => true,
        currentChatId: () => 42,
        sendMedia: async (_chat: number, opts: unknown) => {
          sent.push(opts)
        }
      }
    })
    const tool = createMediaTools(d.deps)[0]!
    const res = await tool.run({ source: 'https://example.com/a.jpg', __workspace: 'telegram' }, sig)
    expect(res.isError).toBeFalsy()
    expect(sent).toHaveLength(1)
    expect(res.media).toBeUndefined()
  })

  it('delivers to the current WhatsApp conversation instead of the desktop', async () => {
    const sent: unknown[] = []
    const d = deps({
      wa: {
        isConnected: () => true,
        sendMedia: async (_jid: string, opts: unknown) => {
          sent.push(opts)
        }
      }
    })
    const tool = createMediaTools(d.deps)[0]!
    const res = await tool.run(
      { source: 'https://example.com/a.jpg', __workspace: 'whatsapp', __conversationId: '123@s.whatsapp.net' },
      sig
    )
    expect(res.isError).toBeFalsy()
    expect(sent).toHaveLength(1)
    expect(res.media).toBeUndefined()
  })
})
