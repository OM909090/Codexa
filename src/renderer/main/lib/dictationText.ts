/**
 * Splice dictated text onto whatever is already in the composer input.
 *
 * Joins with a single space so a dictated sentence does not fuse onto the last
 * typed word, and contributes nothing when either side is empty (no leading space
 * in an otherwise-empty box).
 *
 * Lives in its own module rather than inside `Composer.tsx` so it is a pure,
 * directly-testable function — importing the component pulls in `lib/api`, which
 * reads `window.codexa` at module scope and cannot load in a node test env.
 */
export function joinDictated(base: string, dictated: string): string {
  // Only the trailing whitespace of `base` is touched. The user TYPED that text,
  // so its internal spacing (indentation, deliberate blank lines in a multi-line
  // prompt) is theirs and must survive verbatim.
  const left = (base ?? '').replace(/\s+$/, '')
  // The dictated side IS collapsed: it is machine output assembled from separate
  // transcription passes, and a stray run of spaces between two utterances is an
  // artifact of that stitching rather than anything the user said.
  const right = (dictated ?? '').replace(/\s+/g, ' ').trim()
  if (!left) return right
  if (!right) return left
  return `${left} ${right}`
}
