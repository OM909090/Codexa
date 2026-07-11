/**
 * Sentence Splitter — turns a blob (or stream) of text into short, speakable
 * units so the scheduler can generate-ahead and the speaker starts talking
 * almost immediately instead of after the whole reply synthesizes.
 *
 * It is deliberately simple and punctuation-driven: split on sentence
 * terminators and newlines, but merge very short fragments into the next unit
 * so we never synthesize a lone "Ok." with audible seams. Overlong sentences
 * (no punctuation for a long stretch) are soft-wrapped at a clause boundary.
 */

/** Shortest stand-alone unit; shorter fragments merge forward. */
const MIN_UNIT_CHARS = 12
/** Soft cap — beyond this we look for a comma/space to break a runaway clause. */
const SOFT_MAX_CHARS = 240

/** Split a complete text into ordered speakable units. */
export function splitSentences(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return []

  const rawUnits: string[] = []
  const re = /[^.!?…\n]*[.!?…\n]+|\S[^.!?…\n]*$/g
  let m: RegExpExecArray | null
  while ((m = re.exec(clean)) !== null) {
    const piece = m[0].trim()
    if (piece) rawUnits.push(piece)
  }

  // Merge tiny fragments forward, then soft-wrap anything too long.
  const merged: string[] = []
  for (const unit of rawUnits) {
    const prev = merged[merged.length - 1]
    if (prev && prev.length < MIN_UNIT_CHARS) merged[merged.length - 1] = `${prev} ${unit}`.trim()
    else merged.push(unit)
  }

  const out: string[] = []
  for (const unit of merged) {
    if (unit.length <= SOFT_MAX_CHARS) {
      out.push(unit)
      continue
    }
    out.push(...softWrap(unit))
  }
  return out
}

/** Break a runaway clause at the last comma/space before the soft cap. */
function softWrap(unit: string): string[] {
  const parts: string[] = []
  let rest = unit
  while (rest.length > SOFT_MAX_CHARS) {
    const window = rest.slice(0, SOFT_MAX_CHARS)
    const at = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '), window.lastIndexOf(' '))
    const cut = at > MIN_UNIT_CHARS ? at + 1 : SOFT_MAX_CHARS
    parts.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) parts.push(rest)
  return parts
}
