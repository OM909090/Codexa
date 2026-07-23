/**
 * Regression: an image-CONTENT rejection that arrives mid-stream (an SSE `error`
 * event, so it carries NO "failed: 400" HTTP-status prefix) must be treated as
 * a PERMANENT failure — never auto-resumed. Auto-resuming re-sends the exact
 * same images and re-emits the identical error up to `autoResumeMax` times,
 * which is the user-visible "the same image error repeated and the images were
 * stripped/retried even though the model supports images" bug.
 *
 * These pin the fix at two layers:
 *   • wire.isImageContentRejection — the pure, status-less detector.
 *   • Orchestrator.classifyProviderError — maps that to a terminal 'error'
 *     (not the resumable 'model_error').
 */
import { describe, it, expect } from 'vitest'
import { isImageContentRejection } from '../main/provider/wire'
import { classifyProviderError } from '../main/agent/Orchestrator'

describe('isImageContentRejection (status-less image rejection detector)', () => {
  it('is true for an image-content rejection with no HTTP status', () => {
    expect(isImageContentRejection('The model could not process image content you provided')).toBe(true)
    expect(isImageContentRejection('This endpoint does not support image input')).toBe(true)
    expect(isImageContentRejection('media type image/png but the image appears to be a different format')).toBe(true)
  })

  it('is false for non-image errors (so genuinely transient errors stay resumable)', () => {
    expect(isImageContentRejection('Internal server error (500) from upstream model')).toBe(false)
    expect(isImageContentRejection('rate limit exceeded, retry later')).toBe(false)
    // Merely containing the word "image" without a rejection phrase is not enough.
    expect(isImageContentRejection('500 while processing image')).toBe(false)
  })

  it('is false for empty/undefined input', () => {
    expect(isImageContentRejection(undefined)).toBe(false)
    expect(isImageContentRejection('')).toBe(false)
  })
})

describe('classifyProviderError — image rejections are terminal, not auto-resumed', () => {
  it('classifies a status-less image-content rejection as "error" (permanent)', () => {
    // Today this returns 'model_error' → the run auto-resumes and re-sends the
    // same images, repeating the identical error. The fix makes it terminal.
    expect(classifyProviderError('The provider could not process image content')).toBe('error')
    expect(classifyProviderError('This model does not support image input')).toBe('error')
  })

  it('still classifies a generic model error as "model_error" (resumable)', () => {
    expect(classifyProviderError('Internal server error (500) from upstream model')).toBe('model_error')
  })

  it('still classifies a rate limit as "rate_limited"', () => {
    expect(classifyProviderError('HTTP 429 Too Many Requests: rate limit exceeded')).toBe('rate_limited')
  })

  it('still classifies an explicit permanent 4xx as "error"', () => {
    expect(classifyProviderError('Provider request failed: 400 Bad Request — invalid params')).toBe('error')
  })
})
