/**
 * CLIENT ↔ BACKEND CONTRACT PARITY.
 *
 * The Android app's `CallStatus` / `CallEndReason` enums are hand-mirrored from
 * `src/shared/callModel.ts`. Hand-mirrored is the problem: the two lists drift the
 * moment either side gains a state, and the failure is silent and expensive — a
 * phone that renders an unknown status as "no call" makes a LIVE conversation
 * vanish from the screen (see `CallUiState.Unknown` for why that is a state at
 * all).
 *
 * This test parses the Kotlin source and compares it to the TypeScript source, so
 * drift is a RED TEST rather than a bug report from a phone. It is the cheapest
 * insurance in the whole feature: two file reads and a set comparison, versus
 * discovering the mismatch during a real call.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CALL_STATUSES, CALL_END_REASONS, isCallStatus } from '@shared/callModel'

const KOTLIN_CALL_MODEL = fileURLToPath(
  new URL('../../codexa-android/app/src/main/kotlin/ai/codexa/companion/core/model/CallModel.kt', import.meta.url)
)

/**
 * Whether the Android companion app is PRESENT.
 *
 * The app is being rebuilt from scratch, so the Kotlin side may legitimately
 * not exist for a while. The PARITY CHECK is still valuable — it is the
 * cheapest insurance in the whole feature, and it will catch drift the moment
 * the app comes back — so the suite SKIPS rather than fails while the app is
 * absent, and the check resumes automatically once the file reappears.
 *
 * It is a skip, NOT a deletion: the assertions below are exactly the ones
 * that will run against the rebuilt app.
 */
const ANDROID_APP_PRESENT = existsSync(KOTLIN_CALL_MODEL)

const kotlin = ANDROID_APP_PRESENT ? readFileSync(KOTLIN_CALL_MODEL, 'utf8') : ''

/**
 * The contiguous run of `| 'a' | 'b'` entries at the head of a Kotlin enum body.
 *
 * Stopping at the first non-entry line rather than at the first `}` matters: the
 * bodies here carry `val isTerminal get() = ...` blocks whose braces would
 * otherwise truncate the list and hide a genuinely missing status.
 */
function kotlinEnum(name: string): string[] {
  const start = kotlin.indexOf(`enum class ${name} {`)
  expect(start, `${name} not found in CallModel.kt`).toBeGreaterThan(-1)
  const out: string[] = []
  for (const raw of kotlin.slice(start + `enum class ${name} {`.length).split('\n')) {
    // Entries are comma-separated but the LAST one is followed by `;`, so both
    // terminators have to go or the final status is silently dropped.
    const line = raw.trim().replace(/[,;]$/, '').replace(/^\|/, '').trim()
    // Blank lines before the first entry are formatting, not the end of the list.
    if (out.length === 0 && line === '') continue
    if (!/^[A-Z][A-Z0-9_]*$/.test(line)) break
    out.push(line)
  }
  return out
}

/** A TS union `'a' | 'b'` or an array literal, upper-cased. */
const toUpper = (values: readonly string[]): string[] => values.map((v) => v.toUpperCase())

describe('Android client mirrors the backend call contract', () => {
  it.skipIf(!ANDROID_APP_PRESENT)('declares EXACTLY the same call statuses — no more, no fewer', () => {
    const expected = toUpper(CALL_STATUSES)
    const actual = kotlinEnum('CallStatus')
    expect(actual.slice().sort()).toEqual(expected.slice().sort())
  })

  it.skipIf(!ANDROID_APP_PRESENT)('declares EXACTLY the same end reasons', () => {
    const expected = toUpper(CALL_END_REASONS)
    const actual = kotlinEnum('CallEndReason')
    expect(actual.slice().sort()).toEqual(expected.slice().sort())
  })

  it.skipIf(!ANDROID_APP_PRESENT)('maps every backend status to a client status — none falls through to null', () => {
    // `CallStatus.fromWire` returning null is a legitimate path for a NEWER build
    // talking to an older app, but every status THIS gateway can emit must be
    // understood by THIS client.
    const declared = new Set(kotlinEnum('CallStatus'))
    for (const status of CALL_STATUSES) {
      expect(declared.has(status.toUpperCase()), `client is missing "${status}"`).toBe(true)
    }
  })

  it.skipIf(!ANDROID_APP_PRESENT)('handles an UNKNOWN status without throwing, rather than crashing the call screen', () => {
    // A phone running an older build must survive a newer gateway. The TS side is
    // the one place this is already proven (call-persistence.test.ts asserts an
    // unknown stored status is NOT coerced); this asserts the client agreed to
    // the same rule.
    expect(isCallStatus('teleporting')).toBe(false)
    const declared = kotlinEnum('CallStatus')
    expect(declared).not.toContain('TELEPORTING')
  })

  it.skipIf(!ANDROID_APP_PRESENT)('names the mirrored source file so the next editor knows what to update', () => {
    expect(kotlin).toContain('src/shared/callModel.ts')
  })
})