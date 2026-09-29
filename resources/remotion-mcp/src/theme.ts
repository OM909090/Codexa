// Shared visual constants for the reel compositions. Kept dependency-free so both
// the Root (metadata) and the components can import it.

/** Output pixel dimensions per aspect ratio at a 1080-class short-form target. */
export const ASPECTS = {
  '9:16': { width: 1080, height: 1920 },
  '16:9': { width: 1920, height: 1080 },
  '1:1': { width: 1080, height: 1080 },
  '4:5': { width: 1080, height: 1350 }
} as const

export type AspectRatio = keyof typeof ASPECTS

export function aspectDims(aspect: string): { width: number; height: number } {
  return (ASPECTS as Record<string, { width: number; height: number }>)[aspect] ?? ASPECTS['9:16']
}

/** Named gradient palettes (from → to) for scene backgrounds. */
export const PALETTES: Record<string, [string, string]> = {
  midnight: ['#0f172a', '#1e293b'],
  violet: ['#2e1065', '#7c3aed'],
  ocean: ['#0b1e3f', '#1e6091'],
  ember: ['#1a0b0b', '#b91c1c'],
  forest: ['#052e1a', '#15803d'],
  slate: ['#0b0f17', '#334155'],
  gold: ['#1a1206', '#b45309'],
  rose: ['#2a0a1a', '#be185d']
}

export const PALETTE_NAMES = Object.keys(PALETTES)

export const DEFAULT_ACCENT = '#8b5cf6'
export const DEFAULT_FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "DejaVu Sans", sans-serif'

/** Resolve a background spec (palette name, single hex, or [from,to]) to a CSS value. */
export function resolveBackground(bg: unknown): string {
  if (Array.isArray(bg) && bg.length === 2) {
    return `linear-gradient(160deg, ${String(bg[0])} 0%, ${String(bg[1])} 100%)`
  }
  if (typeof bg === 'string') {
    if (PALETTES[bg]) {
      const [a, b] = PALETTES[bg]
      return `linear-gradient(160deg, ${a} 0%, ${b} 100%)`
    }
    return bg // treat as a raw CSS colour / gradient
  }
  const [a, b] = PALETTES.midnight
  return `linear-gradient(160deg, ${a} 0%, ${b} 100%)`
}
