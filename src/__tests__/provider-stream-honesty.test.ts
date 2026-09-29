import { describe, expect, it } from 'vitest'
import { parseOpenAIStream } from '../main/provider/openai'
import type { ProviderStreamEvent } from '../main/contracts'

/**
 * PROVIDER STREAM HONESTY — a failed generation must not be reported as a
 * successful one.
 *
 * `parseOpenAIStream` read only `choices[0].delta` and `usage`. It never looked
 * at two things the wire carries:
 *
 *   1. `error` on a data frame. An OpenAI-compatible gateway that loses its
 *      upstream AFTER committing a 200 reports it this way, then closes — often
 *      with no `[DONE]`. The loop fell out of the bottom and yielded `stop`, so
 *      the orchestrator saw a clean `end_turn`: the failure vanished and whatever
 *      partial text had streamed was presented as the finished answer.
 *   2. `finish_reason`. `length` (hit the output ceiling, cut off mid-sentence)
 *      and `content_filter` (suppressed) both ended in an unqualified `stop`,
 *      indistinguishable from a complete reply.
 *
 * The Anthropic reader in the same folder has always handled `case 'error'`
 * correctly, so this was an asymmetry between two paths to the same model, not a
 * missing concept.
 */

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(enc.encode(chunks[i] as string))
        i++
      } else {
        controller.close()
      }
    }
  })
}

async function collect(body: ReadableStream<Uint8Array>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = []
  for await (const ev of parseOpenAIStream(body)) out.push(ev)
  return out
}

const textFrame = (t: string): string => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n`
const types = (evs: ProviderStreamEvent[]): string[] => evs.map((e) => e.type)

describe('parseOpenAIStream — mid-stream error frame', () => {
  it('yields an error and does NOT yield stop', async () => {
    const evs = await collect(
      streamOf([
        textFrame('Here is the first half'),
        `data: ${JSON.stringify({ error: { message: 'upstream provider disconnected' } })}\n`
      ])
    )
    // The partial text is still delivered (it was really produced) …
    expect(types(evs)).toContain('text')
    // … but the turn ends in an ERROR, never a success.
    expect(types(evs)).toContain('error')
    expect(types(evs)).not.toContain('stop')
    expect(evs.find((e) => e.type === 'error')?.message).toContain('upstream provider disconnected')
  })

  it('is terminal — nothing after the error frame is emitted', async () => {
    const evs = await collect(
      streamOf([
        `data: ${JSON.stringify({ error: { message: 'boom' } })}\n`,
        textFrame('this must not appear'),
        'data: [DONE]\n'
      ])
    )
    expect(types(evs)).toEqual(['error'])
  })

  it('includes the provider error code when one is given', async () => {
    const evs = await collect(
      streamOf([`data: ${JSON.stringify({ error: { message: 'rate limited', code: 429 } })}\n`])
    )
    expect(evs.find((e) => e.type === 'error')?.message).toBe('rate limited (429)')
  })

  it('still reports an error when the frame carries no message', async () => {
    const evs = await collect(streamOf([`data: ${JSON.stringify({ error: {} })}\n`]))
    expect(types(evs)).toEqual(['error'])
    expect(evs[0]?.message).toBeTruthy()
  })

  it('a missing [DONE] after an error is still an error, not a clean end', async () => {
    // The realistic shape: gateway emits the error frame and drops the connection.
    const evs = await collect(streamOf([textFrame('partial'), `data: ${JSON.stringify({ error: { message: 'gone' } })}\n`]))
    expect(types(evs).at(-1)).toBe('error')
  })
})

describe('parseOpenAIStream — abnormal finish_reason', () => {
  it('warns that a length-truncated reply is INCOMPLETE', async () => {
    const evs = await collect(
      streamOf([
        textFrame('A very long answer that got cut'),
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n`,
        'data: [DONE]\n'
      ])
    )
    const notice = evs.find((e) => e.type === 'notice')
    expect(notice).toBeDefined()
    expect(notice?.message).toMatch(/cut off|incomplete/i)
    // It is still a completed stream — the text is valid, just unfinished.
    expect(types(evs).at(-1)).toBe('stop')
  })

  it('warns on content_filter', async () => {
    const evs = await collect(
      streamOf([`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'content_filter' }] })}\n`, 'data: [DONE]\n'])
    )
    expect(evs.find((e) => e.type === 'notice')?.message).toMatch(/filter/i)
  })

  it('names an unrecognized reason rather than hiding it', async () => {
    const evs = await collect(
      streamOf([`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'something_new' }] })}\n`, 'data: [DONE]\n'])
    )
    expect(evs.find((e) => e.type === 'notice')?.message).toContain('something_new')
  })

  it('stays SILENT for the normal endings', async () => {
    // Hardening must not add noise to every successful turn.
    for (const reason of ['stop', 'tool_calls']) {
      const evs = await collect(
        streamOf([textFrame('done'), `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}\n`, 'data: [DONE]\n'])
      )
      expect(types(evs)).not.toContain('notice')
      expect(types(evs).at(-1)).toBe('stop')
    }
  })

  it('stays silent when no finish_reason is sent at all', async () => {
    const evs = await collect(streamOf([textFrame('hi'), 'data: [DONE]\n']))
    expect(types(evs)).toEqual(['text', 'stop'])
  })
})

describe('parseOpenAIStream — unaffected happy paths', () => {
  it('still streams text and usage normally', async () => {
    const evs = await collect(
      streamOf([
        textFrame('hello '),
        textFrame('world'),
        `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n`,
        'data: [DONE]\n'
      ])
    )
    expect(evs.filter((e) => e.type === 'text').map((e) => e.text)).toEqual(['hello ', 'world'])
    const usage = evs.find((e) => e.type === 'usage')
    expect(usage?.usage).toMatchObject({ inputTokens: 10, outputTokens: 4 })
    expect(types(evs).at(-1)).toBe('stop')
  })

  it('a null error field is not treated as an error', async () => {
    // Some gateways include `"error": null` on every frame.
    const evs = await collect(
      streamOf([`data: ${JSON.stringify({ error: null, choices: [{ delta: { content: 'fine' } }] })}\n`, 'data: [DONE]\n'])
    )
    expect(types(evs)).toEqual(['text', 'stop'])
  })
})
