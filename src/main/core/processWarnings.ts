/**
 * Targeted Node process-warning filter — imported FIRST in the main entry so
 * the override is installed before any dependency loads.
 *
 * ROOT CAUSE of the `[DEP0040] punycode is deprecated` line: a transitive
 * dependency (deep inside the WhatsApp/HTTP stack) still `require('punycode')`s
 * the deprecated built-in. We can't patch that dep, and Node prints the
 * deprecation to stderr regardless of any `'warning'` listener. Overriding
 * `process.emitWarning` lets us drop ONLY that specific, unactionable line while
 * passing every other warning (including our own future deprecations) through
 * untouched — so real signals are never hidden.
 */
const original = process.emitWarning.bind(process)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isPunycodeDeprecation(warning: string | Error, rest: any[]): boolean {
  const message = typeof warning === 'string' ? warning : warning?.message ?? ''
  if (/\bpunycode\b/i.test(message)) return true
  // `emitWarning(msg, type, code)` (positional) or `emitWarning(msg, options)`.
  for (const r of rest) {
    if (r === 'DEP0040') return true
    if (r && typeof r === 'object' && (r as { code?: unknown }).code === 'DEP0040') return true
  }
  return false
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
;(process as any).emitWarning = (warning: string | Error, ...rest: any[]): void => {
  if (isPunycodeDeprecation(warning, rest)) return
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(original as any)(warning, ...rest)
}
