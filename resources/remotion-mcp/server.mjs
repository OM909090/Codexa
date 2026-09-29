#!/usr/bin/env node
/**
 * Codexa — Remotion reels MCP server (stdio).
 *
 * Exposes a small, safe tool surface for producing motion-graphics reels from a
 * JSON spec. Rendering is ASYNC by design: `render_reel` starts a background job
 * and returns immediately with a jobId; the agent polls `render_status`. This
 * keeps every MCP call well under Codexa's per-tool timeout while a render (which
 * can take tens of seconds) runs to completion.
 *
 * IMPORTANT: stdout is the MCP transport — ALL logging goes to stderr.
 *
 * Env:
 *   REMOTION_MCP_HOME  absolute dir of this provisioned project (has src/index.ts)
 *   REMOTION_MCP_OUT   absolute dir renders are written to (default <HOME>/out)
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { bundle } from '@remotion/bundler'
import { selectComposition, renderMedia, ensureBrowser } from '@remotion/renderer'
import { fileURLToPath } from 'node:url'
import { dirname, join, isAbsolute } from 'node:path'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = process.env.REMOTION_MCP_HOME && isAbsolute(process.env.REMOTION_MCP_HOME) ? process.env.REMOTION_MCP_HOME : HERE
const OUT = process.env.REMOTION_MCP_OUT && isAbsolute(process.env.REMOTION_MCP_OUT) ? process.env.REMOTION_MCP_OUT : join(HOME, 'out')
const ENTRY = join(HOME, 'src', 'index.ts')

const log = (...a) => console.error('[remotion-mcp]', ...a)

try {
  mkdirSync(OUT, { recursive: true })
} catch (err) {
  log('could not create output dir', OUT, err?.message)
}

// ── render engine ────────────────────────────────────────────────────────────
let bundlePromise = null
/** Bundle the Remotion project once and reuse the served bundle for every job. */
function getBundle() {
  if (!bundlePromise) {
    log('bundling Remotion project at', ENTRY)
    bundlePromise = bundle({ entryPoint: ENTRY }).catch((err) => {
      bundlePromise = null // allow a later retry
      throw err
    })
  }
  return bundlePromise
}

let browserReady = null
function getBrowser() {
  if (!browserReady) browserReady = ensureBrowser().catch((err) => { browserReady = null; throw err })
  return browserReady
}

/** jobId -> { state, progress, path, error, startedAt, finishedAt, title } */
const jobs = new Map()

function normalizeSpec(input) {
  const s = input && typeof input === 'object' ? input : {}
  const aspect = ['9:16', '16:9', '1:1', '4:5'].includes(s.aspect) ? s.aspect : '9:16'
  const fps = Number.isFinite(s.fps) && s.fps > 0 && s.fps <= 60 ? Math.round(s.fps) : 30
  const scenesIn = Array.isArray(s.scenes) ? s.scenes : []
  const scenes = scenesIn
    .map((sc) => (sc && typeof sc === 'object' ? sc : null))
    .filter(Boolean)
    .map((sc) => ({
      text: typeof sc.text === 'string' ? sc.text.slice(0, 240) : undefined,
      subtitle: typeof sc.subtitle === 'string' ? sc.subtitle.slice(0, 240) : undefined,
      bg: sc.bg,
      image: typeof sc.image === 'string' && /^https?:\/\//i.test(sc.image) ? sc.image : undefined,
      durationInSeconds: Number.isFinite(sc.durationInSeconds) ? Math.min(20, Math.max(0.5, sc.durationInSeconds)) : 3,
      kenBurns: Number.isFinite(sc.kenBurns) ? sc.kenBurns : undefined,
      transition: ['fade', 'slide', 'none'].includes(sc.transition) ? sc.transition : 'fade'
    }))
  const captions = Array.isArray(s.captions)
    ? s.captions
        .filter((w) => w && typeof w.text === 'string' && Number.isFinite(w.start) && Number.isFinite(w.end))
        .map((w) => ({ text: String(w.text).slice(0, 80), start: Math.max(0, w.start), end: Math.max(0, w.end) }))
    : []
  const music = typeof s.music === 'string' && /^https?:\/\//i.test(s.music) ? s.music : undefined
  const accent = typeof s.accent === 'string' ? s.accent : undefined
  const title = typeof s.title === 'string' ? s.title.slice(0, 200) : undefined
  return { title, aspect, fps, accent, scenes, captions, music }
}

async function runJob(jobId, spec) {
  const job = jobs.get(jobId)
  try {
    await getBrowser()
    const serveUrl = await getBundle()
    const composition = await selectComposition({ serveUrl, id: 'Reel', inputProps: spec })
    const outputLocation = join(OUT, `${jobId}.mp4`)
    await renderMedia({
      composition,
      serveUrl,
      codec: 'h264',
      outputLocation,
      inputProps: spec,
      onProgress: ({ progress }) => {
        if (job) job.progress = Math.round(progress * 100) / 100
      }
    })
    if (job) {
      job.state = 'done'
      job.progress = 1
      job.path = outputLocation
      job.finishedAt = Date.now()
      job.durationInSeconds = composition.durationInFrames / composition.fps
      job.width = composition.width
      job.height = composition.height
    }
    log('render done', jobId, outputLocation)
  } catch (err) {
    if (job) {
      job.state = 'error'
      job.error = err?.message ? String(err.message) : String(err)
      job.finishedAt = Date.now()
    }
    log('render failed', jobId, err?.stack || err?.message || err)
  }
}

// ── tool catalog ─────────────────────────────────────────────────────────────
const SPEC_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Internal title for the reel (not burned unless a scene uses it).' },
    aspect: { type: 'string', enum: ['9:16', '16:9', '1:1', '4:5'], description: 'Output aspect (default 9:16 = Reels/Shorts/TikTok).' },
    fps: { type: 'number', description: 'Frames per second (default 30).' },
    accent: { type: 'string', description: 'Accent colour hex (e.g. "#8b5cf6") for subtitles + active caption word.' },
    music: { type: 'string', description: 'OPTIONAL http(s) URL of a music/voiceover audio track.' },
    scenes: {
      type: 'array',
      description: 'Ordered beats. Each becomes an animated full-frame scene (spring entrance, Ken Burns, dissolve).',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Headline (animated large).' },
          subtitle: { type: 'string', description: 'Secondary line under the headline.' },
          bg: { description: 'Palette name (midnight|violet|ocean|ember|forest|slate|gold|rose), a CSS colour, or a [from,to] gradient pair.' },
          image: { type: 'string', description: 'OPTIONAL http(s) image URL composited behind the text (Ken Burns applied).' },
          durationInSeconds: { type: 'number', description: 'Seconds this scene holds (default 3).' },
          kenBurns: { type: 'number', description: 'Ken Burns target zoom for the image (e.g. 1.1).' },
          transition: { type: 'string', enum: ['fade', 'slide', 'none'], description: 'Entrance from the previous scene.' }
        }
      }
    },
    captions: {
      type: 'array',
      description: 'Whole-reel word timings (seconds) for kinetic word-by-word captions. Feed Whisper word timestamps here.',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          start: { type: 'number' },
          end: { type: 'number' }
        },
        required: ['text', 'start', 'end']
      }
    }
  }
}

const TOOLS = [
  {
    name: 'list_templates',
    description:
      'List the available reel templates, background palettes, aspect ratios, and a ready-to-edit example spec. Call this FIRST to learn the render_reel spec shape. Read-only.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'render_reel',
    description:
      'Start rendering a motion-graphics reel from a JSON `spec` (scenes with animated headlines, Ken Burns, dissolves, a progress bar, optional kinetic captions from word timings, and optional music). Returns a jobId IMMEDIATELY — the render runs in the background. Poll render_status with the jobId until state is "done", then use the returned file path.',
    inputSchema: { type: 'object', properties: { spec: SPEC_SCHEMA }, required: ['spec'] }
  },
  {
    name: 'render_status',
    description: 'Get the state of a render job by jobId: state (rendering|done|error), progress (0..1), and — when done — the absolute output mp4 path. Read-only.',
    inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] }
  },
  {
    name: 'get_output_dir',
    description: 'Return the absolute directory renders are written to. Read-only.',
    inputSchema: { type: 'object', properties: {} }
  }
]

const EXAMPLE_SPEC = {
  aspect: '9:16',
  fps: 30,
  accent: '#8b5cf6',
  scenes: [
    { text: 'Your hook goes here', subtitle: 'grab attention in 2s', bg: 'violet', durationInSeconds: 3, transition: 'fade' },
    { text: 'The main idea', subtitle: 'one point per scene', bg: 'ocean', durationInSeconds: 3, transition: 'slide' },
    { text: 'Call to action', subtitle: 'follow for more', bg: 'ember', durationInSeconds: 2.5, transition: 'fade' }
  ],
  captions: [
    { text: 'Your', start: 0.0, end: 0.3 },
    { text: 'hook', start: 0.3, end: 0.7 },
    { text: 'goes', start: 0.7, end: 1.0 },
    { text: 'here', start: 1.0, end: 1.4 }
  ]
}

function ok(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] }
}
function fail(message) {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(message) }, null, 2) }], isError: true }
}

const server = new Server({ name: 'remotion-studio', version: '0.1.0' }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params?.name
  const args = req.params?.arguments ?? {}
  try {
    if (name === 'list_templates') {
      return ok({
        ok: true,
        templates: [{ id: 'Reel', description: 'Data-driven vertical/any-aspect reel: animated scenes + kinetic captions + music.' }],
        palettes: ['midnight', 'violet', 'ocean', 'ember', 'forest', 'slate', 'gold', 'rose'],
        aspects: ['9:16', '16:9', '1:1', '4:5'],
        outputDir: OUT,
        exampleSpec: EXAMPLE_SPEC
      })
    }
    if (name === 'get_output_dir') {
      return ok({ ok: true, outputDir: OUT })
    }
    if (name === 'render_reel') {
      const spec = normalizeSpec(args.spec)
      if (spec.scenes.length === 0) {
        return fail('spec.scenes must be a non-empty array. Call list_templates for the shape + an example.')
      }
      const jobId = randomUUID()
      jobs.set(jobId, { state: 'rendering', progress: 0, startedAt: Date.now(), title: spec.title })
      // Fire-and-forget; status is polled via render_status.
      void runJob(jobId, spec)
      return ok({
        ok: true,
        jobId,
        state: 'rendering',
        message: `Rendering started (${spec.scenes.length} scene(s), ${spec.aspect}). Poll render_status with this jobId until state is "done".`
      })
    }
    if (name === 'render_status') {
      const jobId = String(args.jobId ?? '')
      const job = jobs.get(jobId)
      if (!job) return fail(`no job with id ${jobId}`)
      return ok({ ok: true, jobId, ...job })
    }
    return fail(`unknown tool: ${name}`)
  } catch (err) {
    return fail(err?.message || err)
  }
})

const transport = new StdioServerTransport()
server
  .connect(transport)
  .then(() => log('connected (stdio); output dir:', OUT))
  .catch((err) => {
    log('failed to connect transport', err?.stack || err)
    process.exit(1)
  })
