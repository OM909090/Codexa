/**
 * Why a microphone capture could not start — read from the real error, not guessed.
 *
 * `getUserMedia` rejects with a `DOMException` whose `name` states the actual
 * cause. Every capture path here used to collapse all of them into "Microphone
 * access denied", which is worse than saying nothing: it sends the user to fix a
 * permission that was never the problem.
 *
 * That misdirection was observed, not theorised. On one machine the app reported
 * "Microphone access denied" while the logged error was
 * `NotFoundError: Requested device not found` — the OS sound server was
 * publishing zero audio sources because of a driver fault, so there was no
 * permission to grant and no device to allow. The user went looking for a
 * settings toggle that could not have helped.
 *
 * Names come from the MediaDevices spec; the legacy aliases are the pre-standard
 * names some engines still raise, kept so an older or embedded Chromium does not
 * fall through to "unknown".
 */

/** The distinguishable reasons a capture attempt failed. */
export type CaptureFailure =
  /** Permission refused — by the user, by policy, or by an insecure context. */
  | 'denied'
  /** No audio input device exists as far as the browser can see. */
  | 'no-device'
  /** A device exists but could not be opened — usually held by another app. */
  | 'in-use'
  /** The device cannot satisfy the requested constraints. */
  | 'unsupported'
  /** Rejected with something we do not recognise. */
  | 'unknown'

/** The `DOMException.name` of a rejection, when there is one. */
function errorName(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'name' in err) {
    const name = (err as { name?: unknown }).name
    if (typeof name === 'string') return name
  }
  return ''
}

/** Map a `getUserMedia` rejection to its cause. */
export function classifyCaptureError(err: unknown): CaptureFailure {
  switch (errorName(err)) {
    case 'NotAllowedError':
    // Pre-standard name for a refused permission prompt.
    case 'PermissionDeniedError':
    // Raised when the page is not a secure context, or permissions policy
    // blocks the feature. Still "you may not have the mic", so same bucket.
    case 'SecurityError':
      return 'denied'
    case 'NotFoundError':
    // Pre-standard name for "no matching device".
    case 'DevicesNotFoundError':
      return 'no-device'
    case 'NotReadableError':
    // Pre-standard name for a device that could not be started.
    case 'TrackStartError':
    // The request was cut short — either by us tearing down, or by the OS
    // failing to hand the device over.
    case 'AbortError':
      return 'in-use'
    case 'OverconstrainedError':
    // Pre-standard name for unsatisfiable constraints.
    case 'ConstraintNotSatisfiedError':
      return 'unsupported'
    default:
      return 'unknown'
  }
}

/**
 * The user-facing sentence for a failure kind.
 *
 * Each one names the cause and, where the user can act, what to act on. None of
 * them claims a permission problem unless the browser actually reported one.
 */
export function captureFailureMessage(kind: CaptureFailure): string {
  switch (kind) {
    case 'denied':
      return 'Microphone access denied — allow it in your system settings'
    case 'no-device':
      return 'No microphone detected — no audio input device is available'
    case 'in-use':
      return 'Microphone is busy — another app may be using it'
    case 'unsupported':
      return 'Microphone cannot supply the audio format required'
    case 'unknown':
      return 'Microphone unavailable'
  }
}

/**
 * Classify a rejection and word it for the user in one step.
 *
 * An unrecognised rejection carries its `name` through in parentheses. That is
 * deliberately technical: a bare "Microphone unavailable" is exactly the dead end
 * that hid `NotFoundError` in the first place, and the name is what makes the
 * next report actionable instead of a guessing game.
 */
export function captureErrorMessage(err: unknown): string {
  const kind = classifyCaptureError(err)
  const base = captureFailureMessage(kind)
  if (kind !== 'unknown') return base
  const name = errorName(err)
  return name ? `${base} (${name})` : base
}
