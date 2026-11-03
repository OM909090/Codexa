import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { curatedCapabilities } from '../main/provider/registry.data'

/**
 * SCRATCH (not committed): compares the 9Router gateway's OWN reported
 * context_length / capabilities against the new exact registry rows.
 */
describe('9router gateway vs exact registry rows', () => {
  it('compares provider-reported caps with the registry', async () => {
    const secret = readFileSync('/home/om/.9router/auth/cli-secret', 'utf8').trim()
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
    for (const d of disagree) console.log('  ' + d)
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
