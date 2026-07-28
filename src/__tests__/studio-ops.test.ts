/**
 * Contract tests for the Content Studio operation catalog (the "rendering OS"
 * instruction set).
 *
 * The catalog's value depends entirely on two invariants:
 *   1. PARITY — every catalogued op has a compiler builder and vice versa. A
 *      catalog entry with no builder is a capability the agent will confidently
 *      call and silently get nothing from; a builder with no entry is dead code
 *      the agent can never reach.
 *   2. VALIDITY — every compiled fragment is a filter the real ffmpeg binary
 *      accepts. This is the expensive lesson from the Ken Burns `zoompan`
 *      collapse: a filtergraph that *parses* can still be catastrophically wrong,
 *      and a filter that doesn't parse takes down an unrelated render.
 *
 * Parity + shape checks are hermetic and always run. The ffmpeg execution sweep
 * is opt-in (`CODEXA_VALIDATE_FFMPEG=1`) so the default suite stays fast and
 * passes on machines without ffmpeg installed.
 */
import { describe, it, expect } from 'vitest'
import { execFile } from 'node:child_process'
import {
  OP_CATALOG,
  OP_BY_ID,
  opsByCategory,
  resolveOpParams,
  type OpInstance,
  type OpParam,
  type OpSpec
} from '@shared/studio/ops'
import { OP_BUILDERS, compileOp, compileOps, type OpContext } from '../main/video/ops/compile'

const CTX: OpContext = { width: 1080, height: 1920, fps: 30, durationSec: 4 }

/** Compile an op with its declared defaults. */
function compileDefaults(spec: OpSpec): string | null {
  return compileOp({ id: 'x', op: spec.id, params: {} }, CTX)
}

/**
 * Params that deliberately exercise an op which is a NO-OP at its defaults (e.g.
 * `rotate` defaults to 0°, `gain` to 0dB). Numbers move to a value inside range
 * and distinct from the default; enums/strings keep their default.
 */
function nudged(spec: OpSpec): Record<string, number | boolean | string> {
  const out: Record<string, number | boolean | string> = {}
  for (const p of spec.params as readonly OpParam[]) {
    if (p.type === 'number') {
      const min = p.min ?? 0
      const max = p.max ?? 1
      const def = Number(p.default)
      const mid = min + (max - min) * 0.5
      out[p.key] = Math.abs(mid - def) > 1e-6 ? Math.round(mid * 1000) / 1000 : Math.round((min + (max - min) * 0.25) * 1000) / 1000
    } else if (p.type === 'boolean') {
      out[p.key] = true
    } else {
      out[p.key] = String(p.default)
    }
  }
  return out
}

function run(cmd: string, args: string[]): Promise<{ ok: boolean; err: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (e, _so, se) => {
      resolve({ ok: !e, err: (se?.toString() || (e as Error | null)?.message || '').trim() })
    })
  })
}

describe('studio op catalog — parity with the compiler', () => {
  it('every catalogued op has a builder', () => {
    const missing = OP_CATALOG.filter((o) => typeof OP_BUILDERS[o.id] !== 'function').map((o) => o.id)
    expect(missing, `catalog entries with no builder: ${missing.join(', ')}`).toEqual([])
  })

  it('every builder is catalogued', () => {
    const orphans = Object.keys(OP_BUILDERS).filter((id) => !OP_BY_ID[id]).sort()
    expect(orphans, `builders with no catalog entry: ${orphans.join(', ')}`).toEqual([])
  })

  it('op ids are unique', () => {
    const ids = OP_CATALOG.map((o) => o.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('every op declares at least one parameter with an in-range default', () => {
    for (const o of OP_CATALOG) {
      expect(o.params.length, `${o.id} has no params`).toBeGreaterThan(0)
      for (const p of o.params) {
        if (p.type === 'number') {
          const d = Number(p.default)
          expect(d, `${o.id}.${p.key} default below min`).toBeGreaterThanOrEqual(p.min ?? -Infinity)
          expect(d, `${o.id}.${p.key} default above max`).toBeLessThanOrEqual(p.max ?? Infinity)
        }
        if (p.type === 'enum') {
          expect(p.options, `${o.id}.${p.key} enum has no options`).toBeTruthy()
          expect(p.options).toContain(String(p.default))
        }
      }
    }
  })
})

describe('studio op catalog — compilation shape', () => {
  it('compiles every op with defaults without throwing', () => {
    for (const o of OP_CATALOG) {
      expect(() => compileDefaults(o), `${o.id} threw`).not.toThrow()
    }
  })

  it('clamps out-of-range params instead of emitting them', () => {
    const spec = OP_BY_ID.gaussian_blur!
    const p = resolveOpParams(spec, { sigma: 10_000, steps: -5 })
    expect(p.sigma).toBe(100)
    expect(p.steps).toBe(1)
  })

  it('rejects an unknown enum value in favour of the default', () => {
    const spec = OP_BY_ID.edges!
    expect(resolveOpParams(spec, { mode: 'bogus; rm -rf /' }).mode).toBe('wires')
  })

  it('never emits a caller-supplied colour verbatim (filter-injection guard)', () => {
    const out = compileOp({ id: 'x', op: 'chroma_key', params: { color: "green:x='evil'" } }, CTX)
    expect(out).toBeTruthy()
    expect(out).not.toContain('evil')
  })

  it('a disabled op compiles to nothing', () => {
    expect(compileOp({ id: 'x', op: 'invert', params: {}, enabled: false }, CTX)).toBeNull()
  })

  it('an unknown op compiles to nothing rather than throwing', () => {
    expect(compileOp({ id: 'x', op: 'no_such_op', params: {} }, CTX)).toBeNull()
  })

  it('splits video and audio ops by target and preserves order', () => {
    const ops: OpInstance[] = [
      { id: '1', op: 'invert', params: {} },
      { id: '2', op: 'gain', params: { db: 6 } },
      { id: '3', op: 'pixelate', params: { size: 8 } }
    ]
    expect(compileOps(ops, 'video', CTX)).toEqual(['negate', 'pixelize=width=8:height=8'])
    expect(compileOps(ops, 'audio', CTX)).toEqual(['volume=6dB'])
  })

  it('times a fade-out from the clip duration', () => {
    const out = compileOp({ id: 'x', op: 'fade_out', params: { duration: 1 } }, { ...CTX, durationSec: 5 })
    expect(out).toContain('st=4')
  })

  it('groups the catalog by category for the inspector', () => {
    const groups = opsByCategory()
    expect(groups.length).toBeGreaterThan(4)
    expect(groups.flatMap((g) => g.ops).length).toBe(OP_CATALOG.length)
    expect(opsByCategory('audio').every((g) => g.ops.every((o) => o.target === 'audio'))).toBe(true)
  })
})

// ── opt-in: run every compiled filter through the real ffmpeg binary ──────────
const VALIDATE = process.env.CODEXA_VALIDATE_FFMPEG === '1'

describe.skipIf(!VALIDATE)('studio op catalog — real ffmpeg acceptance', () => {
  it('every op compiles to a filter ffmpeg accepts', async () => {
    const failures: string[] = []
    const skipped: string[] = []
    for (const o of OP_CATALOG) {
      // Prefer defaults; fall back to nudged params for ops that no-op at default.
      const filter = compileDefaults(o) ?? compileOp({ id: 'x', op: o.id, params: nudged(o) }, CTX)
      if (!filter) {
        skipped.push(o.id) // e.g. `lut` needs a real .cube file to emit anything
        continue
      }
      const args =
        o.target === 'video'
          ? ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=10:duration=0.3', '-vf', filter, '-frames:v', '2', '-f', 'null', '-']
          : ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4', '-af', filter, '-f', 'null', '-']
      const { ok, err } = await run('ffmpeg', args)
      if (!ok) failures.push(`${o.id}: ${filter}\n    ${err.split('\n').slice(-2).join(' | ')}`)
    }
    console.log(`ffmpeg sweep: ${OP_CATALOG.length - skipped.length - failures.length} ok, ${failures.length} failed, ${skipped.length} skipped (${skipped.join(', ')})`)
    expect(failures, `filters ffmpeg rejected:\n${failures.join('\n')}`).toEqual([])
  }, 300_000)
})
