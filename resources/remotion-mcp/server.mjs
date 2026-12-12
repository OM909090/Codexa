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
import { fileURLToPath } from 'node:url'
import { dirname, join, isAbsolute } from 'node:path'
import { accessSync, constants as fsConstants, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = process.env.REMOTION_MCP_HOME && isAbsolute(process.env.REMOTION_MCP_HOME) ? process.env.REMOTION_MCP_HOME : HERE
const OUT = process.env.REMOTION_MCP_OUT && isAbsolute(process.env.REMOTION_MCP_OUT) ? process.env.REMOTION_MCP_OUT : join(HOME, 'out')
const ENTRY = join(HOME, 'src', 'index.ts')

const MAX_SCENES = 30
const MAX_CAPTIONS = 1000
const MAX_CONCURRENT_RENDERS = 2
const MAX_STORED_JOBS = 100
const FINISHED_JOB_TTL_MS = 60 * 60 * 1000

const ALLOWED_PALETTES = new Set(['midnight', 'violet', 'ocean', 'ember', 'forest', 'slate', 'gold', 'rose'])
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

const log = (...a) => console.error('[remotion-mcp]', ...a)

let outDirError = null
try {
  mkdirSync(OUT, { recursive: true })
  accessSync(OUT, fsConstants.W_OK)
} catch (err) {
  outDirError = `Output directory ${OUT} is not writable: ${err?.message || err}`
  log(outDirError)
}

// ── URL & CSS safety helpers ──────────────────────────────────────────────────
function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918
  if (a === 192 && b === 168) return true // RFC1918
  if (a === 192 && b === 0 && parts[2] === 0) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true // multicast / reserved / broadcast
  return false
}

function isPrivateIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  const ver = isIP(ip)
  if (ver === 4) return isPrivateIpv4(ip)
  if (ver === 6) {
    if (ip === '::' || ip === '::1') return true
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice('::ffff:'.length)
      if (isIP(mapped) === 4) return isPrivateIpv4(mapped)
      const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped)
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16)
        const lo = parseInt(hexMatch[2], 16)
        return isPrivateIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`)
      }
      return true
    }
    const firstHextet = parseInt(ip.split(':')[0] || '0', 16)
    if ((firstHextet & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
    if ((firstHextet & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((firstHextet & 0xff00) === 0xff00) return true // ff00::/8 multicast
    return false
  }
  return true
}

function isBlockedHostname(host) {
  const h = String(host || '').trim().toLowerCase().replace(/\.$/, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (h === 'metadata.google.internal' || h === 'metadata') return true
  return false
}

async function validatePublicMediaUrl(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'URL must be a string' }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, url: undefined }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Invalid media URL' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Unsupported URL protocol: ${parsed.protocol}` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Credentials in media URLs are not allowed' }
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isBlockedHostname(hostname)) {
    return { ok: false, error: `Blocked media host: ${hostname}` }
  }
  if (isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      return { ok: false, error: `Blocked private/loopback IP: ${hostname}` }
    }
    return { ok: true, url: parsed.toString() }
  }
  try {
    const records = await dnsLookup(hostname, { all: true, verbatim: true })
    if (!Array.isArray(records) || records.length === 0) {
      return { ok: false, error: `Could not resolve media host: ${hostname}` }
    }
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        return { ok: false, error: `Media host ${hostname} resolves to a private or loopback address` }
      }
    }
  } catch {
    return { ok: false, error: `DNS lookup failed for media host: ${hostname}` }
  }
  return { ok: true, url: parsed.toString() }
}

function sanitizeColorToken(val) {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  if (HEX_COLOR_RE.test(trimmed)) return trimmed
  return undefined
}

function sanitizeBg(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (ALLOWED_PALETTES.has(trimmed)) return trimmed
    if (HEX_COLOR_RE.test(trimmed)) return trimmed
    return 'midnight'
  }
  if (Array.isArray(raw) && raw.length === 2) {
    const a = sanitizeColorToken(raw[0])
    const b = sanitizeColorToken(raw[1])
    if (a && b) return [a, b]
  }
  return 'midnight'
}

// ── render engine ────────────────────────────────────────────────────────────
let bundlePromise = null
/** Bundle the Remotion project once and reuse the served bundle for every job. */
function getBundle() {
  if (!bundlePromise) {
    log('bundling Remotion project at', ENTRY)
    bundlePromise = import('@remotion/bundler')
      .then(({ bundle }) => bundle({ entryPoint: ENTRY }))
      .catch((err) => {
        bundlePromise = null // allow a later retry
        throw err
      })
  }
  return bundlePromise
}

let browserReady = null
function getBrowser() {
  if (!browserReady) {
    browserReady = import('@remotion/renderer')
      .then(({ ensureBrowser }) => ensureBrowser())
      .catch((err) => {
        browserReady = null
        throw err
      })
  }
  return browserReady
}

/** jobId -> { state, progress, path, error, startedAt, lastProgressAt, finishedAt, title } */
const jobs = new Map()
const renderQueue = []
let activeRenders = 0

function pruneJobs() {
  const now = Date.now()
  for (const [id, job] of jobs.entries()) {
    if (job.finishedAt && now - job.finishedAt > FINISHED_JOB_TTL_MS) {
      jobs.delete(id)
    }
  }
  while (jobs.size > MAX_STORED_JOBS) {
    let removed = false
    for (const [id, job] of jobs.entries()) {
      if (job.state === 'done' || job.state === 'error') {
        jobs.delete(id)
        removed = true
        break
      }
    }
    if (!removed) break
  }
}

function pumpQueue() {
  while (activeRenders < MAX_CONCURRENT_RENDERS && renderQueue.length > 0) {
    const next = renderQueue.shift()
    if (!next) break
    activeRenders += 1
    void runJob(next.jobId, next.spec).finally(() => {
      activeRenders = Math.max(0, activeRenders - 1)
      pumpQueue()
    })
  }
}

function normalizeSpec(input) {
  const s = input && typeof input === 'object' ? input : {}
  const aspect = ['9:16', '16:9', '1:1', '4:5'].includes(s.aspect) ? s.aspect : '9:16'
  const fps = Number.isFinite(s.fps) && s.fps > 0 && s.fps <= 60 ? Math.round(s.fps) : 30
  const scenesIn = Array.isArray(s.scenes) ? s.scenes.slice(0, MAX_SCENES) : []
  const scenes = scenesIn
    .map((sc) => (sc && typeof sc === 'object' ? sc : null))
    .filter(Boolean)
    .map((sc) => ({
      text: typeof sc.text === 'string' ? sc.text.slice(0, 240) : undefined,
      subtitle: typeof sc.subtitle === 'string' ? sc.subtitle.slice(0, 240) : undefined,
      bg: sanitizeBg(sc.bg),
      image: typeof sc.image === 'string' && /^https?:\/\//i.test(sc.image.trim()) ? sc.image.trim() : undefined,
      durationInSeconds: Number.isFinite(sc.durationInSeconds) ? Math.min(20, Math.max(0.5, sc.durationInSeconds)) : 3,
      kenBurns: Number.isFinite(sc.kenBurns) ? Math.min(1.5, Math.max(1.0, sc.kenBurns)) : undefined,
      transition: ['fade', 'slide', 'none'].includes(sc.transition) ? sc.transition : 'fade'
    }))
  const captions = Array.isArray(s.captions)
    ? s.captions
        .slice(0, MAX_CAPTIONS)
        .filter((w) => w && typeof w.text === 'string' && Number.isFinite(w.start) && Number.isFinite(w.end))
        .map((w) => {
          const start = Math.max(0, w.start)
          const end = Math.max(start, w.end)
          return { text: String(w.text).slice(0, 80), start, end }
        })
    : []
  const music = typeof s.music === 'string' && /^https?:\/\//i.test(s.music.trim()) ? s.music.trim() : undefined
  const accent = sanitizeColorToken(s.accent)
  const title = typeof s.title === 'string' ? s.title.slice(0, 200) : undefined
  return { title, aspect, fps, accent, scenes, captions, music }
}

async function validateSpecMediaUrls(spec) {
  if (spec.music) {
    const check = await validatePublicMediaUrl(spec.music)
    if (!check.ok) return { ok: false, error: `Invalid spec.music URL: ${check.error}` }
    spec.music = check.url
  }
  for (let i = 0; i < spec.scenes.length; i++) {
    const img = spec.scenes[i].image
    if (img) {
      const check = await validatePublicMediaUrl(img)
      if (!check.ok) return { ok: false, error: `Invalid spec.scenes[${i}].image URL: ${check.error}` }
      spec.scenes[i].image = check.url
    }
  }
  return { ok: true }
}

async function runJob(jobId, spec) {
  const job = jobs.get(jobId)
  if (job) {
    job.state = 'rendering'
    job.lastProgressAt = Date.now()
  }
  try {
    await getBrowser()
    const serveUrl = await getBundle()
    const { selectComposition, renderMedia } = await import('@remotion/renderer')
    const composition = await selectComposition({ serveUrl, id: 'Reel', inputProps: spec })
    const outputLocation = join(OUT, `${jobId}.mp4`)
    await renderMedia({
      composition,
      serveUrl,
      codec: 'h264',
      outputLocation,
      inputProps: spec,
      onProgress: ({ progress }) => {
        if (job) {
          job.progress = Math.round(progress * 100) / 100
          job.lastProgressAt = Date.now()
        }
      }
    })
    if (job) {
      const now = Date.now()
      job.state = 'done'
      job.progress = 1
      job.path = outputLocation
      job.lastProgressAt = now
      job.finishedAt = now
      job.durationInSeconds = composition.durationInFrames / composition.fps
      job.width = composition.width
      job.height = composition.height
    }
    log('render done', jobId, outputLocation)
  } catch (err) {
    if (job) {
      const now = Date.now()
      job.state = 'error'
      job.error = err?.message ? String(err.message) : String(err)
      job.lastProgressAt = now
      job.finishedAt = now
    }
    log('render failed', jobId, err?.stack || err?.message || err)
  } finally {
    pruneJobs()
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
    music: { type: 'string', description: 'OPTIONAL public http(s) URL of a music/voiceover audio track.' },
    scenes: {
      type: 'array',
      description: 'Ordered beats (max 30). Each becomes an animated full-frame scene (spring entrance, Ken Burns, dissolve).',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Headline (animated large).' },
          subtitle: { type: 'string', description: 'Secondary line under the headline.' },
          bg: { description: 'Palette name (midnight|violet|ocean|ember|forest|slate|gold|rose), a hex colour, or a [from,to] hex gradient pair.' },
          image: { type: 'string', description: 'OPTIONAL public http(s) image URL composited behind the text (Ken Burns applied).' },
          durationInSeconds: { type: 'number', description: 'Seconds this scene holds (default 3).' },
          kenBurns: { type: 'number', description: 'Ken Burns target zoom for the image (e.g. 1.1).' },
          transition: { type: 'string', enum: ['fade', 'slide', 'none'], description: 'Entrance from the previous scene.' }
        }
      }
    },
    captions: {
      type: 'array',
      description: 'Whole-reel word timings (seconds, max 1000) for kinetic word-by-word captions. Feed Whisper word timestamps here.',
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
    description: 'Get the state of a render job by jobId: state (queued|rendering|done|error), progress (0..1), lastProgressAt, and — when done — the absolute output mp4 path. Read-only.',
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
        palettes: Array.from(ALLOWED_PALETTES),
        aspects: ['9:16', '16:9', '1:1', '4:5'],
        limits: { maxScenes: MAX_SCENES, maxCaptions: MAX_CAPTIONS, maxConcurrentRenders: MAX_CONCURRENT_RENDERS },
        outputDir: OUT,
        exampleSpec: EXAMPLE_SPEC
      })
    }
    if (name === 'get_output_dir') {
      if (outDirError) return fail(outDirError)
      return ok({ ok: true, outputDir: OUT })
    }
    if (name === 'render_reel') {
      if (outDirError) return fail(outDirError)
      if (Array.isArray(args.spec?.scenes) && args.spec.scenes.length > MAX_SCENES) {
        return fail(`spec.scenes exceeds maximum of ${MAX_SCENES} scenes`)
      }
      const spec = normalizeSpec(args.spec)
      if (spec.scenes.length === 0) {
        return fail('spec.scenes must be a non-empty array. Call list_templates for the shape + an example.')
      }
      const urlCheck = await validateSpecMediaUrls(spec)
      if (!urlCheck.ok) {
        return fail(urlCheck.error)
      }
      pruneJobs()
      const jobId = randomUUID()
      const now = Date.now()
      const initialState = activeRenders >= MAX_CONCURRENT_RENDERS ? 'queued' : 'rendering'
      jobs.set(jobId, {
        state: initialState,
        progress: 0,
        startedAt: now,
        lastProgressAt: now,
        title: spec.title
      })
      renderQueue.push({ jobId, spec })
      pumpQueue()
      return ok({
        ok: true,
        jobId,
        state: jobs.get(jobId)?.state ?? initialState,
        message: `Rendering started (${spec.scenes.length} scene(s), ${spec.aspect}). Poll render_status with this jobId until state is "done".`
      })
    }
    if (name === 'render_status') {
      if (typeof args.jobId !== 'string' || args.jobId.trim().length === 0) {
        return fail('jobId must be a non-empty string')
      }
      const jobId = args.jobId.trim()
      const job = jobs.get(jobId)
      if (!job) return fail(`no job with id ${jobId}`)
      return ok({ ok: true, jobId, ...job })
    }
    return fail(`unknown tool: ${name}`)
  } catch (err) {
    return fail(err?.message || err)
  }
})

export { normalizeSpec, sanitizeBg, sanitizeColorToken, isPrivateIp, validatePublicMediaUrl }

const isMainModule = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMainModule) {
  const transport = new StdioServerTransport()
  server
    .connect(transport)
    .then(() => log('connected (stdio); output dir:', OUT))
    .catch((err) => {
      log('failed to connect transport', err?.stack || err)
      process.exit(1)
    })
}
