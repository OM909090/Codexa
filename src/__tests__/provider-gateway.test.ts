/**
 * Preflight gateway — the single verify/adapt stage in front of the provider.
 *
 * These tests pin the policy that prevents the reported failure mode: a bad or
 * model-unsupported image must never reach the provider (where it can trip a
 * multi-minute cooldown). The gateway is pure + dependency-injected, so the
 * async per-image normalizer is faked here (no Electron/network).
 */
import { describe, it, expect, vi } from 'vitest'
import { preflightRequest, type PreflightDeps } from '../main/provider/gateway'
import type { ChatMessage } from '@shared/types'

/** A normalizer that echoes data/PNG URLs and DROPS anything it can't convert. */
function fakeNormalizer(dropList: Set<string> = new Set()): PreflightDeps {
  return {
    normalizeImage: vi.fn(async (url: string) => (dropList.has(url) ? null : `norm:${url}`))
  }
}

const userImg = (imgs: string[]): ChatMessage => ({ role: 'user', content: 'hi', images: imgs })

describe('preflightRequest — no-vision model (strip policy)', () => {
  it('strips images with a clear notice and NEVER calls the normalizer', async () => {
    const deps = fakeNormalizer()
    const res = await preflightRequest({ messages: [userImg(['data:a'])], vision: 'no' }, deps)
    expect(res.stripImages).toBe(true)
    expect(res.droppedImages).toBe(0)
    expect(res.notices).toHaveLength(1)
    expect(res.notices[0]).toMatch(/can.t see images/i)
    // Verification is skipped entirely — images are omitted at wire time.
    expect(deps.normalizeImage).not.toHaveBeenCalled()
    // Conversation is returned intact (the wire builder drops image blocks).
    expect(res.messages[0]!.images).toEqual(['data:a'])
  })

  it('no images + no vision → strip flag set, no notice', async () => {
    const res = await preflightRequest({ messages: [{ role: 'user', content: 'hi' }], vision: 'no' }, fakeNormalizer())
    expect(res.stripImages).toBe(true)
    expect(res.notices).toEqual([])
  })

  it('does not repeat an image-omission notice when only history contains images', async () => {
    const deps = fakeNormalizer()
    const messages: ChatMessage[] = [
      userImg(['data:historical']),
      { role: 'assistant', content: 'I reviewed the image.' },
      { role: 'user', content: 'Continue with text only.' }
    ]

    const res = await preflightRequest({ messages, vision: 'no' }, deps)

    expect(res.stripImages).toBe(true)
    expect(res.notices).toEqual([])
    expect(deps.normalizeImage).not.toHaveBeenCalled()
  })
})

describe('preflightRequest — vision / unknown model (verify policy)', () => {
  it('verifies + normalizes every image and does NOT strip', async () => {
    const deps = fakeNormalizer()
    const res = await preflightRequest({ messages: [userImg(['data:a', 'data:b'])], vision: 'yes' }, deps)
    expect(res.stripImages).toBe(false)
    expect(res.droppedImages).toBe(0)
    expect(res.messages[0]!.images).toEqual(['norm:data:a', 'norm:data:b'])
    expect(deps.normalizeImage).toHaveBeenCalledTimes(2)
  })

  it('unknown vision is optimistic — it still sends (verified) images', async () => {
    const res = await preflightRequest({ messages: [userImg(['data:a'])], vision: 'unknown' }, fakeNormalizer())
    expect(res.stripImages).toBe(false)
    expect(res.messages[0]!.images).toEqual(['norm:data:a'])
  })

  it('drops (and counts) images that cannot be made provider-safe, with a notice', async () => {
    const deps = fakeNormalizer(new Set(['data:bad']))
    const res = await preflightRequest({ messages: [userImg(['data:ok', 'data:bad'])], vision: 'yes' }, deps)
    expect(res.droppedImages).toBe(1)
    expect(res.messages[0]!.images).toEqual(['norm:data:ok'])
    expect(res.notices[0]).toMatch(/couldn.t be converted/i)
  })

  it('when ALL images drop, the field becomes undefined (never an empty array)', async () => {
    const deps = fakeNormalizer(new Set(['data:bad']))
    const res = await preflightRequest({ messages: [userImg(['data:bad'])], vision: 'yes' }, deps)
    expect(res.messages[0]!.images).toBeUndefined()
    expect(res.droppedImages).toBe(1)
  })

  it('normalizes images riding inside tool results (screenshots), not just message images', async () => {
    const deps = fakeNormalizer()
    const msg: ChatMessage = {
      role: 'user',
      content: '',
      toolResults: [{ toolUseId: 't1', content: 'captured', images: ['data:shot'] }]
    }
    const res = await preflightRequest({ messages: [msg], vision: 'yes' }, deps)
    expect(res.messages[0]!.toolResults![0]!.images).toEqual(['norm:data:shot'])
  })

  it('does NOT mutate the caller\u2019s original messages (shallow-clones on adapt)', async () => {
    const original = userImg(['data:a'])
    const snapshot = original.images!.slice()
    await preflightRequest({ messages: [original], vision: 'yes' }, fakeNormalizer())
    expect(original.images).toEqual(snapshot)
  })

  it('no images present → passthrough, no normalizer calls, no notices', async () => {
    const deps = fakeNormalizer()
    const res = await preflightRequest({ messages: [{ role: 'user', content: 'hi' }], vision: 'yes' }, deps)
    expect(res.stripImages).toBe(false)
    expect(res.notices).toEqual([])
    expect(deps.normalizeImage).not.toHaveBeenCalled()
  })
})
