import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentCommService } from '../main/agent/AgentCommService'
import { EventBus } from '../main/core/EventBus'
import type { IChatService, RelayFile } from '../main/contracts'
import type { ChatAttachment } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'

/**
 * FILES ON THE AGENT RELAY.
 *
 * Before this, `AgentCommRelayInput` carried TEXT only, so "send this file to the
 * whatsapp agent" worked only if the target managed to parse an absolute path out
 * of prose — the reason cross-workspace file sending was unreliable. A relay now
 * carries structured {@link RelayFile}s: every file is stated explicitly in the
 * wrapped prompt with its exact absolute path, and IMAGES are additionally
 * inlined as vision attachments so the receiving agent can actually SEE them.
 * Large non-images are deliberately NOT inlined (that would blow the target's
 * context) — they travel as paths.
 */
let dir: string

function harness() {
  const bus = new EventBus()
  const starts: Array<{ workspace: WorkspaceId; text: string; attachments?: ChatAttachment[] }> = []
  const chat: Partial<IChatService> = {
    async start(workspace, text, opts) {
      starts.push({
        workspace,
        text,
        ...(opts?.attachments ? { attachments: opts.attachments } : {})
      })
      const taskId = `t-${starts.length}`
      // Settle the relayed turn on a macrotask so the background collector ends.
      setTimeout(() => {
        bus.emit('agent:event', { type: 'text_delta', taskId, workspace, text: 'done' })
        bus.emit('agent:event', { type: 'done', taskId, workspace, reason: 'end_turn' })
      }, 0)
      return { taskId }
    },
    cancel() {},
    cancelWorkspace() {}, isTaskActive() { return false },
    clearSessionMemory() {},
    resetConversation() {
      return 'reset'
    },
  }
  return { comm: new AgentCommService(chat as IChatService, bus), starts }
}

/** Write a real file so the image inlining has bytes to read. */
function file(name: string, bytes: number, kind: RelayFile['kind'], mime: string): RelayFile {
  const path = join(dir, name)
  writeFileSync(path, Buffer.alloc(bytes, 7))
  return { path, name, mime, size: bytes, kind }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-files-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('relay with files', () => {
  it('states each file with its EXACT absolute path, kind, mime and size', async () => {
    const { comm, starts } = harness()
    const f = file('chart.png', 64, 'image', 'image/png')
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'code', intent: 'review this', files: [f] })

    const prompt = starts[0]!.text
    expect(prompt).toContain('FILES HANDED TO YOU')
    expect(prompt).toContain(f.path) // the exact absolute path, not a guessed name
    expect(prompt).toContain('image/png')
    expect(prompt).toMatch(/64 B/)
    // It must tell the target to reuse that path verbatim.
    expect(prompt).toMatch(/exact path|EXACT absolute paths/i)
    expect(prompt).toContain('review this')
  })

  it('INLINES an image as a vision attachment so the target can see it', async () => {
    const { comm, starts } = harness()
    const f = file('shot.png', 128, 'image', 'image/png')
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'code', intent: 'look', files: [f] })

    const atts = starts[0]!.attachments ?? []
    expect(atts).toHaveLength(1)
    expect(atts[0]!.kind).toBe('image')
    expect(atts[0]!.name).toBe('shot.png')
    expect(atts[0]!.dataUrl).toMatch(/^data:image\/png;base64,/)
  })

  it('does NOT inline a non-image (a video travels as a path only)', async () => {
    const { comm, starts } = harness()
    const f = file('clip.mp4', 256, 'video', 'video/mp4')
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'whatsapp', intent: 'send this', files: [f] })

    expect(starts[0]!.attachments).toBeUndefined()
    expect(starts[0]!.text).toContain(f.path) // still fully addressable
  })

  it('does NOT inline an oversized image, but keeps its path', async () => {
    const { comm, starts } = harness()
    const f = file('huge.png', 5 * 1024 * 1024, 'image', 'image/png') // > 4MB cap
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'code', intent: 'big', files: [f] })

    expect(starts[0]!.attachments).toBeUndefined()
    expect(starts[0]!.text).toContain(f.path)
  })

  it('degrades gracefully when an image file cannot be read (path line survives)', async () => {
    const { comm, starts } = harness()
    const missing: RelayFile = {
      path: join(dir, 'gone.png'),
      name: 'gone.png',
      mime: 'image/png',
      size: 32,
      kind: 'image'
    }
    const res = await comm.relay({
      fromWorkspace: 'assistant',
      fromTaskId: 'x',
      toWorkspace: 'code',
      intent: 'try',
      files: [missing]
    })
    expect(res.status).toBe('sent') // the relay is NOT failed by an unreadable image
    expect(starts[0]!.attachments).toBeUndefined()
    expect(starts[0]!.text).toContain(missing.path)
  })

  it('accepts a file-only relay (no prose) instead of declining it as empty', async () => {
    const { comm, starts } = harness()
    const f = file('doc.pdf', 32, 'document', 'application/pdf')
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'code', intent: '', files: [f] })
    expect(res.status).toBe('sent')
    expect(starts[0]!.text).toContain(f.path)
  })

  it('still declines a relay with neither message nor files', async () => {
    const { comm } = harness()
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'code', intent: '   ' })
    expect(res.status).toBe('declined')
    expect(res.error).toMatch(/empty/i)
  })

  it('adds no FILES block or attachments to an ordinary text relay', async () => {
    const { comm, starts } = harness()
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'code', intent: 'just talk' })
    expect(starts[0]!.text).not.toContain('FILES HANDED TO YOU')
    expect(starts[0]!.attachments).toBeUndefined()
  })

  it('caps how many files one relay can carry', async () => {
    const { comm, starts } = harness()
    const many = Array.from({ length: 14 }, (_, i) => file(`f${i}.pdf`, 16, 'document', 'application/pdf'))
    await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 'x', toWorkspace: 'code', intent: 'lots', files: many })
    const listed = many.filter((f) => starts[0]!.text.includes(f.path)).length
    expect(listed).toBe(10) // MAX_RELAY_FILES
  })
})
