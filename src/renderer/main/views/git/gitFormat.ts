/**
 * Display formatting shared by the Git views. Pure functions, no React.
 */

/** "just now", "12 min ago", "3 h ago", "5 d ago" — for a past epoch-ms time. */
export function ago(ms: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - ms) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.round(hours / 24)} d ago`
}

/** Short local date, e.g. "Nov 9, 2026". */
export function shortDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

/** Full local date and time, for tooltips. */
export function fullDate(ms: number): string {
  return new Date(ms).toLocaleString()
}

/** "1 file", "3 files". */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}
