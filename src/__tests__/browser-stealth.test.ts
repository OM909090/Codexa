/**
 * Browser anti-bot hardening — the passive-fingerprint and behavioural layers.
 *
 * ── Why these tests exist ────────────────────────────────────────────────────
 * An empirical probe of the embedded browser's real partition found three
 * unmitigated automation giveaways:
 *
 *   ua:            …Chrome/148.0.7778.254 Electron/42.4.0 Safari/537.36
 *   window.chrome: {} (Object.keys → [])
 *   uaDataBrands:  [Not/A)Brand 99, Chromium 148]   ← no "Google Chrome"
 *
 * plus two behavioural ones: `type()` used `insertText` (no key events at all)
 * and `click()` teleported with no pointer travel and no hold.
 *
 * These tests pin the FIXES to those specific observations, so a regression that
 * reintroduces the `Electron/` token or the unfrozen Chrome version fails here
 * rather than silently in production.
 *
 * The pure helpers are tested directly; no Electron runtime is required.
 */
import { describe, it, expect } from 'vitest'
import {
  sanitizeUserAgent,
  chromeMajorFrom,
  chromeBrands,
  STEALTH_INIT_SCRIPT
} from '../main/browser/stealth'
import { keystrokeDelay, pointerPath, jitter, type Rng } from '../main/browser/humanize'
import { safeProfileName } from '../main/browser/BrowserController'

/** The exact UA the probe observed from the real browser partition. */
const OBSERVED_ELECTRON_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.7778.254 Electron/42.4.0 Safari/537.36'

/** What real Chrome 148 on Linux reports (frozen version tail, no Electron). */
const REAL_CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

describe('user-agent sanitization (fingerprint tier A)', () => {
  it('rewrites the observed Electron UA into the real Chrome form exactly', () => {
    expect(sanitizeUserAgent(OBSERVED_ELECTRON_UA)).toBe(REAL_CHROME_UA)
  })

  it('removes the Electron token — the single highest-value signal', () => {
    expect(sanitizeUserAgent(OBSERVED_ELECTRON_UA)).not.toMatch(/electron/i)
  })

  it('freezes the Chrome version tail to 0.0.0 to match Chrome UA reduction', () => {
    // Real Chrome has frozen minor.build.patch since the UA reduction, so the
    // full build number Electron reports is itself anomalous.
    expect(sanitizeUserAgent(OBSERVED_ELECTRON_UA)).toContain('Chrome/148.0.0.0')
    expect(sanitizeUserAgent(OBSERVED_ELECTRON_UA)).not.toContain('7778')
  })

  it('strips an injected productName token between the Gecko group and Chrome', () => {
    const withProduct =
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) codexa/0.0.0 Chrome/148.0.7778.254 Electron/42.4.0 Safari/537.36'
    expect(sanitizeUserAgent(withProduct)).toBe(REAL_CHROME_UA)
  })

  it('is idempotent — sanitizing an already-clean UA changes nothing', () => {
    expect(sanitizeUserAgent(REAL_CHROME_UA)).toBe(REAL_CHROME_UA)
    expect(sanitizeUserAgent(sanitizeUserAgent(OBSERVED_ELECTRON_UA))).toBe(REAL_CHROME_UA)
  })

  it('leaves a UA with no Chrome token structurally intact (never mangles a custom UA)', () => {
    const custom = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) CustomAgent/2.1'
    expect(sanitizeUserAgent(custom)).toBe(custom)
  })

  it('handles empty input without throwing', () => {
    expect(sanitizeUserAgent('')).toBe('')
  })

  it('collapses the double space left behind by token removal', () => {
    expect(sanitizeUserAgent(OBSERVED_ELECTRON_UA)).not.toMatch(/\s{2,}/)
  })
})

describe('UA client-hints brands (fingerprint tier B)', () => {
  it('extracts the Chrome major version', () => {
    expect(chromeMajorFrom(REAL_CHROME_UA)).toBe('148')
    expect(chromeMajorFrom(OBSERVED_ELECTRON_UA)).toBe('148')
    expect(chromeMajorFrom('no chrome here')).toBe('')
  })

  it('adds the "Google Chrome" brand Electron omits', () => {
    // The probe observed only [Not/A)Brand, Chromium] — a UA claiming Chrome/148
    // with no "Google Chrome" brand is a direct self-contradiction.
    const brands = chromeBrands('148')
    expect(brands.map((b) => b.brand)).toContain('Google Chrome')
    expect(brands.map((b) => b.brand)).toContain('Chromium')
  })

  it('keeps the GREASE entry, which real Chrome also sends', () => {
    expect(chromeBrands('148').map((b) => b.brand)).toContain('Not/A)Brand')
  })

  it('reports the requested major for every non-GREASE brand', () => {
    for (const b of chromeBrands('151')) {
      if (b.brand !== 'Not/A)Brand') expect(b.version).toBe('151')
    }
  })
})

describe('window.chrome init script', () => {
  it('defines the three members a detector probes', () => {
    // Real Chrome exposes these on every page; the probe found window.chrome
    // present but with zero own keys.
    expect(STEALTH_INIT_SCRIPT).toContain('loadTimes')
    expect(STEALTH_INIT_SCRIPT).toContain('csi')
    expect(STEALTH_INIT_SCRIPT).toContain("'app'")
  })

  it('makes shims stringify as native code', () => {
    // Function.prototype.toString on a shim is among the cheapest tells.
    expect(STEALTH_INIT_SCRIPT).toContain('[native code]')
  })

  it('is wrapped so a patch failure can never break page load', () => {
    expect(STEALTH_INIT_SCRIPT).toMatch(/try\s*\{/)
    expect(STEALTH_INIT_SCRIPT).toMatch(/catch\s*\(/)
  })

  it('is a self-invoking expression safe to inject at document start', () => {
    expect(STEALTH_INIT_SCRIPT.trimStart().startsWith('(')).toBe(true)
  })
})

describe('humanized keystroke timing', () => {
  /** Deterministic rng cycling through fixed values so jitter is reproducible. */
  function seqRng(values: number[]): Rng {
    let i = 0
    return () => values[i++ % values.length]!
  }

  it('produces a delay inside the base typing band for a plain character', () => {
    // rng=0 → minimum of every band, and 0 < pause chance is false at 0? The
    // pause roll uses the SAME rng, so pin it high to suppress the hesitation.
    const ms = keystrokeDelay('a', seqRng([0, 0.99]))
    expect(ms).toBeGreaterThanOrEqual(45)
    expect(ms).toBeLessThanOrEqual(130)
  })

  it('adds extra dwell after a word boundary', () => {
    const plain = keystrokeDelay('a', seqRng([0, 0.99]))
    const space = keystrokeDelay(' ', seqRng([0, 0.99]))
    expect(space).toBeGreaterThan(plain)
  })

  it('occasionally inserts a longer hesitation', () => {
    // Second rng draw below the pause chance triggers the hesitation branch.
    const hesitant = keystrokeDelay('a', seqRng([0, 0.01, 0]))
    expect(hesitant).toBeGreaterThanOrEqual(45 + 220)
  })

  it('never returns a negative delay across many random draws', () => {
    for (let i = 0; i < 500; i++) {
      expect(keystrokeDelay('x')).toBeGreaterThan(0)
    }
  })
})

describe('humanized pointer motion', () => {
  it('emits the requested number of intermediate samples', () => {
    expect(pointerPath({ x: 0, y: 0 }, { x: 100, y: 100 }, 10)).toHaveLength(10)
  })

  it('always lands exactly on the target', () => {
    // The final sample must be the true target — an arc that misses would click
    // the wrong element.
    const path = pointerPath({ x: 10, y: 20 }, { x: 300, y: 400 }, 12)
    expect(path[path.length - 1]).toEqual({ x: 300, y: 400 })
  })

  it('does not travel in a straight line (the arc bows)', () => {
    // A linear interpolation is trivially distinguishable from a human hand.
    const from = { x: 0, y: 0 }
    const to = { x: 400, y: 0 }
    const path = pointerPath(from, to, 20, () => 0.95)
    // With a straight path every y would be 0; the bow must deviate somewhere.
    expect(path.some((p) => p.y !== 0)).toBe(true)
  })

  it('is eased rather than constant-velocity', () => {
    // Cubic ease-in-out means the first step covers less ground than a middle one.
    const path = pointerPath({ x: 0, y: 0 }, { x: 1000, y: 0 }, 10, () => 0.5)
    const firstStep = path[0]!.x
    const midStep = path[5]!.x - path[4]!.x
    expect(firstStep).toBeLessThan(midStep)
  })

  it('handles zero-length travel without producing NaN', () => {
    const path = pointerPath({ x: 50, y: 50 }, { x: 50, y: 50 }, 6)
    for (const p of path) {
      expect(Number.isFinite(p.x)).toBe(true)
      expect(Number.isFinite(p.y)).toBe(true)
    }
  })

  it('clamps a degenerate step count to at least two samples', () => {
    expect(pointerPath({ x: 0, y: 0 }, { x: 10, y: 10 }, 0).length).toBeGreaterThanOrEqual(2)
  })

  it('jitter stays within its inclusive bounds', () => {
    for (let i = 0; i < 500; i++) {
      const v = jitter(5, 9)
      expect(v).toBeGreaterThanOrEqual(5)
      expect(v).toBeLessThanOrEqual(9)
    }
    // Degenerate range returns the bound rather than NaN.
    expect(jitter(7, 7)).toBe(7)
    expect(jitter(9, 3)).toBe(9)
  })
})

describe('browser profile isolation', () => {
  it('defaults to a stable profile name', () => {
    expect(safeProfileName(undefined)).toBe('default')
    expect(safeProfileName('')).toBe('default')
    expect(safeProfileName('   ')).toBe('default')
  })

  it('sanitizes a profile name into a safe partition suffix', () => {
    expect(safeProfileName('My Account #2')).toBe('my-account-2')
    expect(safeProfileName('a/../../etc/passwd')).toBe('a-etc-passwd')
  })

  it('never yields a name that could escape or nest the partition namespace', () => {
    for (const raw of ['../x', 'persist:other', 'a b/c\\d', '!!!', '  --x--  ']) {
      const out = safeProfileName(raw)
      expect(out).toMatch(/^[a-z0-9_-]+$/)
      expect(out).not.toContain('..')
      expect(out).not.toContain(':')
    }
  })

  it('bounds the length so a partition string cannot grow without limit', () => {
    expect(safeProfileName('x'.repeat(500)).length).toBeLessThanOrEqual(48)
  })

  it('distinct account names yield distinct profiles (no cookie-jar sharing)', () => {
    // A single shared partition was what made two logged-in accounts linkable.
    expect(safeProfileName('account-one')).not.toBe(safeProfileName('account-two'))
  })
})
