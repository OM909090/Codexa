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

  // Protect a period that sits between two digits (decimals, version numbers,
  // IP addresses) from the terminator split, so "3.14" / "v2.0.1" / "192.168.0.1"
  // aren't shattered (then mispronounced as "3. 14"). Masked, split, unmasked.
  const DOT = '\u0000'
  const masked = clean.replace(/(?<=\d)\.(?=\d)/g, DOT)
  const unmask = (s: string): string => s.replace(/\u0000/g, '.')

  const rawUnits: string[] = []
  const re = /[^.!?…\n]*[.!?…\n]+|\S[^.!?…\n]*$/g
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) {
    const piece = unmask(m[0].trim())
    if (piece) rawUnits.push(piece)
  }

  // Merge tiny fragments forward, then soft-wrap anything too long.
  const merged: string[] = []
  for (const unit of rawUnits) {
    const prev = merged[merged.length - 1]
    if (prev && prev.length < MIN_UNIT_CHARS) merged[merged.length - 1] = `${prev} ${unit}`.trim()
    else merged.push(unit)
  }
  // Fold a stranded too-short FINAL fragment back into its predecessor (the
  // forward-merge above can't reach a trailing fragment) so we never ship a
  // lone "Ok." with an audible seam.
  const lastUnit = merged[merged.length - 1]
  if (merged.length > 1 && lastUnit !== undefined && lastUnit.length < MIN_UNIT_CHARS) {
    const tail = merged.pop()
    if (tail !== undefined) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${tail}`.trim()
    }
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
