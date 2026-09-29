/**
 * Vision: a captured screenshot must survive a conversation REBUILD.
 *
 * ── The bug ──────────────────────────────────────────────────────────────────
 * The agent captured the screen successfully (the UI showed
 * "Screen captured (1920x1080)" and rendered the thumbnail) and then insisted it
 * could not see: "I've captured the screen several times but the image data isn't
 * coming through to me THIS TURN."
 *
 * Root cause: `compactToolResults` strips images from the copy written to durable
 * memory + the transcript — correct, since a full-screen PNG is megabytes and
 * goes stale immediately. But `rebuildMessages()` reconstructs the provider
 * request FROM that memory. So every rebuild (a context-exhaustion auto-resume, or
 * a follow-up task continuing the same scope) handed the model a history that SAID
 * it had captured the screen while carrying no image at all — which is precisely
 * the state that makes a model report being blind, then capture again, and loop.
 *
 * Building the real provider body proved it: the live path emitted image blocks,
 * the replayed path emitted zero.
 *
 * The fix retains only the NEWEST frame per conversation scope, in memory, and
 * re-attaches it on rebuild. That matches what the wire sends for a single
 * capture; for repeated captures the wire now keeps the 3 most recent
 * image-bearing turns (`pruneOldImages` keeps a short visual register so a
 * before/after comparison survives), still bounded.
 *
 * These tests pin the wire-level outcome (does an image block actually reach the
 * body) rather than internal plumbing, because the plumbing was never the problem.
 */
import { describe, it, expect } from 'vitest'
import { buildOpenAIBody } from '../main/provider/openai'
import { buildAnthropicBody } from '../main/provider/anthropic'
import { normalizeConvo, hasImages } from '../main/provider/conversation'
import type { ChatMessage } from '@shared/types'
import type { ProviderSettings } from '@shared/settings'

/** A real 1x1 PNG, so magic-byte sniffing behaves exactly as in production. */
const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+ZQnEAAAAAElFTkSuQmCC'

const settings = {
  type: 'custom',
  model: 'claude-opus-4.8',
  baseURL: 'http://127.0.0.1:9000/v1',
  apiKey: 'x',
  maxTokens: 8192,
  temperature: 0.7,
  promptCache: true,
  wireFormat: 'auto'
} as unknown as ProviderSettings

const CTX = { contextWindow: 1_000_000, rawContextLength: undefined }
const SYS: ChatMessage = { role: 'system', content: 'SYSTEM' }

/** Count image blocks structurally in either wire shape. */
function countImages(body: Record<string, unknown>): number {
  const messages = body.messages
  if (!Array.isArray(messages)) return 0
  let n = 0
  const walk = (content: unknown): void => {
    if (!Array.isArray(content)) return
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const p = part as { type?: unknown; content?: unknown }
      if (p.type === 'image_url' || p.type === 'image') n++
      else if (p.type === 'tool_result') walk(p.content)
    }
  }
  for (const m of messages) if (m && typeof m === 'object') walk((m as { content?: unknown }).content)
  return n
}

/** One screenshot step exactly as the Orchestrator builds it (live, full fidelity). */
function liveStep(id: string): ChatMessage[] {
  return [
    { role: 'assistant', content: '', toolUses: [{ id, name: 'desktop_screenshot', input: {} }] },
    { role: 'user', content: '', toolResults: [{ toolUseId: id, content: 'Screen captured (1920x1080).', images: [PNG] }] }
  ]
}

/** The same step as durable memory stores it — images stripped by compaction. */
function compactedStep(id: string): ChatMessage[] {
  return [
    { role: 'assistant', content: '', toolUses: [{ id, name: 'desktop_screenshot', input: {} }] },
    { role: 'user', content: '', toolResults: [{ toolUseId: id, content: 'Screen captured (1920x1080).' }] }
  ]
}

/**
 * The production re-attachment: restore the retained frame onto the tool result
 * with the matching id. Mirrors `reattachRetainedFrame` in the Orchestrator.
 */
function reattach(history: ChatMessage[], frame: { toolUseId: string; images: string[] }): ChatMessage[] {
  let attached = false
  const out = history.map((m) => {
    if (attached || !m.toolResults?.length) return m
    if (!m.toolResults.some((r) => r.toolUseId === frame.toolUseId)) return m
    attached = true
    return {
      ...m,
      toolResults: m.toolResults.map((r) => (r.toolUseId === frame.toolUseId ? { ...r, images: frame.images } : r))
    }
  })
  return attached ? out : history
}

describe('screenshot reaches the model on the LIVE path', () => {
  it('emits an image block for a single capture (OpenAI wire)', () => {
    const msgs = [SYS, { role: 'user' as const, content: 'look at my screen' }, ...liveStep('t1')]
    expect(countImages(buildOpenAIBody(msgs, [], settings, false, CTX))).toBeGreaterThan(0)
  })

  it('emits an image block for a single capture (Anthropic wire)', () => {
    const msgs = [SYS, { role: 'user' as const, content: 'look at my screen' }, ...liveStep('t1')]
    expect(countImages(buildAnthropicBody(msgs, [], settings, false, CTX))).toBeGreaterThan(0)
  })

  it('places the image AFTER the tool message, preserving tool-call pairing', () => {
    // OpenAI `tool` messages cannot carry images, so the screenshot must ride on a
    // following user message — and the tool message must still directly answer the
    // assistant's tool_calls or the request 400s.
    const msgs = [SYS, { role: 'user' as const, content: 'look' }, ...liveStep('t1')]
    const body = buildOpenAIBody(msgs, [], settings, false, CTX) as {
      messages: Array<{ role: string; content: unknown }>
    }
    const roles = body.messages.map((m) => m.role)
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(Array.isArray(body.messages[4]!.content)).toBe(true)
  })

  it('keeps the recent frames across repeated captures (bounded visual register)', () => {
    const msgs = [
      SYS,
      { role: 'user' as const, content: 'continue' },
      ...liveStep('t1'),
      ...liveStep('t2'),
      ...liveStep('t3')
    ]
    const carrying = normalizeConvo(msgs.filter((m) => m.role !== 'system')).filter((m) =>
      m.toolResults?.some((r) => r.images?.length)
    )
    // A short bounded register (3 most recent) so before/after comparisons
    // survive; older captures beyond the register are still pruned.
    expect(carrying).toHaveLength(3)
    // Still image(s) on the wire — never zero.
    expect(countImages(buildOpenAIBody(msgs, [], settings, false, CTX))).toBeGreaterThan(0)
  })
})

describe('screenshot survives a conversation REBUILD (the reported bug)', () => {
  it('BUG CONDITION: replaying image-free memory sends NO image', () => {
    // This is the state the model was actually given: history asserting a capture
    // happened, with nothing to look at.
    const replayed = [SYS, { role: 'user' as const, content: 'continue' }, ...compactedStep('t1')]
    expect(hasImages(replayed.filter((m) => m.role !== 'system'))).toBe(false)
    expect(countImages(buildOpenAIBody(replayed, [], settings, false, CTX))).toBe(0)
  })

  it('FIX: re-attaching the retained frame restores the image on the wire', () => {
    const replayed = [SYS, { role: 'user' as const, content: 'continue' }, ...compactedStep('t1')]
    const fixed = reattach(replayed, { toolUseId: 't1', images: [PNG] })
    expect(hasImages(fixed.filter((m) => m.role !== 'system'))).toBe(true)
    expect(countImages(buildOpenAIBody(fixed, [], settings, false, CTX))).toBeGreaterThan(0)
  })

  it('re-attaches onto the CORRECT tool result when several are replayed', () => {
    const replayed = [
      SYS,
      { role: 'user' as const, content: 'continue' },
      ...compactedStep('t1'),
      ...compactedStep('t2')
    ]
    const fixed = reattach(replayed, { toolUseId: 't2', images: [PNG] })
    const withImages = fixed.filter((m) => m.toolResults?.some((r) => r.images?.length))
    expect(withImages).toHaveLength(1)
    expect(withImages[0]!.toolResults!.find((r) => r.images?.length)!.toolUseId).toBe('t2')
  })

  it('is a no-op when the retained frame’s tool result was compacted away', () => {
    // A stale frame must not resurrect a dangling image with no matching tool_use —
    // that would be an invalid tool pairing on the wire.
    const replayed = [SYS, { role: 'user' as const, content: 'continue' }, ...compactedStep('t1')]
    const fixed = reattach(replayed, { toolUseId: 'gone', images: [PNG] })
    expect(hasImages(fixed.filter((m) => m.role !== 'system'))).toBe(false)
    expect(fixed).toBe(replayed) // identity preserved — no needless cloning
  })

  it('never mutates the durable history it was given', () => {
    const replayed = [SYS, { role: 'user' as const, content: 'continue' }, ...compactedStep('t1')]
    reattach(replayed, { toolUseId: 't1', images: [PNG] })
    // The original memory copy must stay image-free.
    expect(hasImages(replayed.filter((m) => m.role !== 'system'))).toBe(false)
  })
})

describe('no-vision models still omit images', () => {
  it('sends zero image blocks when stripImages is set', () => {
    const msgs = [SYS, { role: 'user' as const, content: 'look' }, ...liveStep('t1')]
    expect(countImages(buildOpenAIBody(msgs, [], settings, true, CTX))).toBe(0)
    expect(countImages(buildAnthropicBody(msgs, [], settings, true, CTX))).toBe(0)
  })
})
