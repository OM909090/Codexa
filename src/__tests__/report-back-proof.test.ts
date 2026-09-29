import { describe, it, expect } from 'vitest'
import { harvestArtifactPaths } from '../main/agent/AgentCommService'

/**
 * REPORT-BACK PROOF
 * ─────────────────
 * When a delegated task finished, the requesting agent only received the target's
 * PROSE ("done!") — never the thing it produced. So the requester had no way to
 * verify the work before reporting success onward, which is how a "finished" reel
 * that was never actually rendered still got announced as done.
 *
 * The relay now harvests the artifacts the target WROTE from its tool calls and
 * attaches them to the completion report (images ride as real vision attachments,
 * so the requesting agent can literally see the result).
 *
 * `harvestArtifactPaths` is the selection rule, and it has to be conservative: it
 * scans arbitrary model-supplied tool arguments, so a false positive would attach
 * an unrelated file as "proof". These tests pin exactly what qualifies.
 */

function harvest(input: unknown): string[] {
  const out: string[] = []
  harvestArtifactPaths(input, out)
  return out
}

describe('harvestArtifactPaths — what counts as proof', () => {
  it('takes an absolute output path with a known media extension', () => {
    expect(harvest({ output: '/home/om/renders/reel.mp4' })).toEqual(['/home/om/renders/reel.mp4'])
  })

  it('recognises every output-ish argument name', () => {
    for (const key of ['output', 'outputPath', 'out', 'dest', 'destination', 'savePath', 'path', 'file']) {
      expect(harvest({ [key]: '/tmp/a.png' }), key).toEqual(['/tmp/a.png'])
    }
  })

  it('handles arrays of paths', () => {
    expect(harvest({ output: ['/tmp/a.png', '/tmp/b.pdf'] })).toEqual(['/tmp/a.png', '/tmp/b.pdf'])
  })

  it('IGNORES relative paths (unresolvable from another workspace)', () => {
    // Cross-workspace handoff needs absolute paths — that is the whole reason the
    // relay states them explicitly.
    expect(harvest({ output: 'renders/reel.mp4' })).toEqual([])
    expect(harvest({ output: './out.png' })).toEqual([])
  })

  it('IGNORES unknown extensions and non-file strings', () => {
    // A model argument that merely looks path-like must not become "proof".
    expect(harvest({ target: '/usr/bin/ffmpeg' })).toEqual([])
    expect(harvest({ to: 'whatsapp' })).toEqual([])
    expect(harvest({ path: '/tmp/notes.xyz' })).toEqual([])
  })

  it('ignores non-string and malformed inputs without throwing', () => {
    expect(harvest({ output: 42 })).toEqual([])
    expect(harvest({ output: null })).toEqual([])
    expect(harvest(null)).toEqual([])
    expect(harvest('not an object')).toEqual([])
    expect(harvest(undefined)).toEqual([])
  })

  it('de-duplicates across keys and accumulates across calls', () => {
    const out: string[] = []
    harvestArtifactPaths({ output: '/tmp/a.mp4', dest: '/tmp/a.mp4' }, out)
    harvestArtifactPaths({ path: '/tmp/a.mp4' }, out)
    harvestArtifactPaths({ path: '/tmp/b.png' }, out)
    expect(out).toEqual(['/tmp/a.mp4', '/tmp/b.png'])
  })

  it('bounds the number of artifacts collected', () => {
    const out: string[] = []
    for (let i = 0; i < 30; i++) harvestArtifactPaths({ output: `/tmp/f${i}.png` }, out)
    expect(out.length).toBeLessThanOrEqual(6)
  })

  it('covers the media kinds a delegated task actually produces', () => {
    for (const p of ['/t/a.png', '/t/a.jpg', '/t/a.webp', '/t/a.mp4', '/t/a.mov', '/t/a.mp3', '/t/a.wav', '/t/a.pdf', '/t/a.docx', '/t/a.md']) {
      expect(harvest({ output: p }), p).toEqual([p])
    }
  })
})
