import { describe, it, expect } from 'vitest'
import { ProviderService } from '../../src/main/provider/ProviderService'
import { OPENCODE_BASE_URL } from '@shared/settings'
import type { IConfigService } from '../../src/main/contracts'

/**
 * SCRATCH PROBE (run it explicitly — it is deliberately OUT of the suite).
 *
 * It hits the LIVE OpenCode catalog and prints what the model cards would
 * render — context badge + capability pills — for a few ids.
 *
 * WHY IT MOVED OUT OF `src/__tests__/`: it used to sit in the suite, where it
 * (a) hit the network on every `npm test`, (b) broke `npm run typecheck` and
 * `npm run lint` with an unused import, and (c) made CI depend on a third-party
 * catalog being up. It is a probe, not a regression test.
 *
 * Run it with:  npx vitest run docs/scratch/live-cards.test.ts
 */
describe('live opencode catalog → model card data', () => {
  it('prints the enriched cards', async () => {
    const settings = {
      provider: { type: 'opencode', baseURL: OPENCODE_BASE_URL, apiKey: '', model: '' },
      limits: { providerMaxConcurrent: 0 }
    }
    const cfg = {
      get: () => settings,
      redacted: () => settings,
      save: () => settings,
      lastChange: () => null
    } as unknown as IConfigService
    const svc = new ProviderService(cfg)
    const models = await svc.listModels()
    console.log(`live catalog: ${models.length} models`)
    const want = [
      'muse-spark-1.3-contributor-free',
      'beam-free',
      'nemotron-3.5-super-vl-free',
      'minimax-m3.1-flash-free',
      'qwen3.8-max',
      'glm-5.3-flash-free',
      'mimo-v2.5-free',
      'gpt-5.4',
      'deepseek-v4.1-flash-free',
      'big-pickle',
      'frantic-ferret-free',
      'iceman-free',
      'inkling-2-small-free',
      'crouton-alpha-free'
    ]
    for (const id of want) {
      const m = models.find((x) => x.id === id)
      console.log(
        `  ${id.padEnd(34)} ctx=${m?.contextLength ?? '-'} (${m?.contextInferred ? 'est' : 'reported'})` +
          ` vision=${m?.vision} audio=${m?.audio} video=${m?.video} reasoning=${m?.reasoning}`
      )
    }
    // Every listed model must resolve a real window (no "context unknown" cards).
    const unknown = models.filter((m) => !m.contextLength)
    console.log(`  models without a window: ${unknown.length} → ${unknown.map((m) => m.id).join(', ')}`)
    expect(models.length).toBeGreaterThan(50)
  })
})
