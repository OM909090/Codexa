import { createLogger } from '@shared/logger'

const log = createLogger('whatsapp:signal')

/**
 * Reroute libsignal's hardcoded, benign crypto chatter off the console.
 *
 * ROOT CAUSE: `libsignal` (the E2E crypto layer Baileys uses) logs directly via
 * `console.error/warn/info` — see `libsignal/src/session_cipher.js`,
 * `session_builder.js`, `session_record.js`. Those calls bypass the silent
 * pino logger we hand to Baileys, so a `logger: 'silent'` setting can never
 * quiet them. During normal operation WhatsApp re-delivers historical,
 * duplicate, and out-of-order envelopes; libsignal can't decrypt some of them
 * ("Bad MAC", "Key used already or never filled", "Failed to decrypt … any
 * known session"), which is EXPECTED and NON-FATAL — Baileys sends a retry
 * receipt and the socket stays connected. Left alone, it floods the console and
 * buries real logs.
 *
 * This installs a narrow, reversible filter: only lines whose FIRST argument
 * starts with one of the known-benign libsignal signatures are intercepted and
 * demoted to our debug logger; every other console call passes through byte-for
 * -byte. Idempotent (installs once per process) and restorable.
 */
const SIGNAL_NOISE = [
  'Failed to decrypt message with any known session',
  'Session error:',
  'Closing open session in favor of incoming prekey bundle',
  'Closing session:',
  // These two are the other expected, non-fatal libsignal lines during normal
  // WhatsApp re-delivery of historical/duplicate envelopes (documented above);
  // they were named in the rationale but missing from the filter list.
  'Bad MAC',
  'Key used already or never filled'
] as const

type ConsoleMethod = 'error' | 'warn' | 'info' | 'log'

let installed = false
let restore: (() => void) | null = null

export function isSignalNoise(args: unknown[]): boolean {
  const first = args[0]
  if (typeof first !== 'string') return false
  // Match ONLY when the message STARTS WITH a known-benign libsignal signature
  // (exactly as the rationale above promises). The previous `|| includes(sig)`
  // also demoted ANY console line merely CONTAINING a short signature like
  // "Bad MAC" / "Session error:" anywhere in it — which could silently hide a
  // genuine, unrelated error that happened to quote one of those strings.
  return SIGNAL_NOISE.some((sig) => first.startsWith(sig))
}

/**
 * Install the filter once. Returns a disposer that restores the original
 * console methods (safe to call multiple times).
 */
export function installSignalLogFilter(): () => void {
  if (installed) return restore ?? (() => undefined)
  installed = true

  const methods: ConsoleMethod[] = ['error', 'warn', 'info', 'log']
  const originals = new Map<ConsoleMethod, (...args: unknown[]) => void>()

  for (const m of methods) {
    const original = console[m].bind(console) as (...args: unknown[]) => void
    originals.set(m, original)
    console[m] = (...args: unknown[]): void => {
      if (isSignalNoise(args)) {
        // Keep it, just at debug level so it never floods normal output.
        log.debug('libsignal', String(args[0]))
        return
      }
      original(...args)
    }
  }

  restore = () => {
    for (const [m, original] of originals) {
      console[m] = original as typeof console.log
    }
    installed = false
    restore = null
  }
  return restore
}
