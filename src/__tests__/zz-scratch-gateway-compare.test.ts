import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { curatedCapabilities } from '../main/provider/registry.data'

/**
 * SCRATCH probe: compares the 9Router gateway's OWN reported context_length /
 * capabilities against the exact registry rows.
 *
 * THE SKIP IS A LIVENESS CHECK, NOT A FILE CHECK. The credential file can
 * exist on a machine where the gateway is NOT running (it outlives the
 * service), and a `skipIf(!existsSync(secret))` guard then let the probe RUN
 * against a dead port — which failed with `ECONNREFUSED` and turned a local
 * scratch tool into a suite failure for anyone who has the secret but not the
 * service. (An absolute path to one developer's home directory is worse still:
 * it fails for everyone else, for a different reason.)
 *
 * So the probe asks the gateway itself first, with a short bound, and skips
 * unless it answers. A missing credential and an unreachable gateway mean the
 * same thing here: "this probe cannot run on this machine".
 */
const SECRET_PATH = join(homedir(), '.9router', 'auth', 'cli-secret')

/** The credential, or `null` when this machine has none. */
const secret = existsSync(SECRET_PATH) ? readFileSync(SECRET_PATH, 'utf8').trim() : null

/**
 * Is the gateway actually answering? One short, bounded request — the probe
 * must never hang the suite waiting on a service that is not there.
 */
const gatewayReachable = await (async (): Promise<boolean> => {
  if (!secret) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2_000)
  try {
    const res = await fetch('http://localhost:20128/v1/models', {
      headers: { Authorization: `Bearer ${secret}` },
      signal: controller.signal
    })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
})()

describe.skipIf(!gatewayReachable)('9router gateway vs exact registry rows', () => {
  it('compares provider-reported caps with the registry', async () => {
    const res = await fetch('http://localhost:20128/v1/models', {
      headers: { Authorization: `Bearer ${secret}` }
    })
    const body = (await res.json()) as { data: Array<Record<string, any>> }
    const rows = body.data
    console.log(`gateway models: ${rows.length}`)
    const disagree: string[] = []
    const covered: string[] = []
    for (const m of rows) {
      const id = String(m.id)
      const caps = curatedCapabilities(id, 'custom')
      const pCtx = m.context_length ?? m.capabilities?.contextWindow
      const pVision = m.capabilities?.vision
      const pVideo = m.capabilities?.videoInput
      const pAudio = m.capabilities?.audioInput
      const pReason = m.capabilities?.reasoning
      const rCtx = caps.contextWindow
      const flags = [
        pCtx !== undefined && rCtx !== undefined && pCtx !== rCtx ? `ctx ${pCtx} vs ${rCtx}` : '',
        pVision !== undefined && caps.vision !== undefined && pVision !== caps.vision ? `vision ${pVision} vs ${caps.vision}` : '',
        pVideo !== undefined && caps.video !== undefined && pVideo !== caps.video ? `video ${pVideo} vs ${caps.video}` : '',
        pAudio !== undefined && caps.audio !== undefined && pAudio !== caps.audio ? `audio ${pAudio} vs ${caps.audio}` : '',
        pReason !== undefined && caps.reasoning !== undefined && pReason !== caps.reasoning ? `reason ${pReason} vs ${caps.reasoning}` : ''
      ].filter(Boolean)
      if (flags.length) disagree.push(`${id}: ${flags.join('; ')}`)
      else if (rCtx !== undefined) covered.push(id)
    }
    console.log(`registry-covered: ${covered.length}/${rows.length}`)
    console.log('DISAGREEMENTS:')
    for (const d of disagree) console.log(`  ${d}`)
    const mm = rows.filter((m) => String(m.id).includes('minimax-m3'))
    for (const m of mm) {
      const caps = curatedCapabilities(String(m.id), 'custom')
      console.log(
        `  ${m.id}: provider ctx=${m.context_length} maxOut=${m.max_completion_tokens} | registry ctx=${caps.contextWindow} ` +
          `vision=${caps.vision} video=${caps.video} audio=${caps.audio} reasoning=${caps.reasoning}`
      )
    }
    expect(rows.length).toBeGreaterThan(10)
  })
})
