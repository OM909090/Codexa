import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Property 1: Bug Condition — Production-Readiness Verification Gap Closure
 *
 * **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 1.11, 1.12, 1.13, 1.14**
 *
 * Bug-condition exploration test (Task 1). Run on UNFIXED code (F).
 * EXPECTED OUTCOME: FAILS — failure proves the CODE EXISTS vs FEATURE WORKS gap.
 * DO NOT FIX code in this task. Read-only probes only. Secrets redacted.
 *
 * Encodes isBugCondition(feature) from design + expectedBehavior(artifact) 12 conjuncts
 * via 7 scoped exploratory probes:
 *  1. Call truthfulness Idle→Requesting→Live→Unknown→Idle
 *  2. False-completion with forced silent failure
 *  3. CONNECTED-vs-HEALTHY drop/reconnect
 *  4. Isolation + intent across workspaces
 *  5. Android mapping both directions
 *  6. Batch-tooling multi-file
 *  7. Doc/drift + secrets
 */

function src(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
}

function exists(rel: string): boolean {
  try {
    return existsSync(fileURLToPath(new URL(rel, import.meta.url)))
  } catch {
    return false
  }
}

describe('exploration probe 1 — call truthfulness Idle→Requesting→Live→Unknown→Idle', () => {
  it('desktop domain exposes authoritative CallUiState contract (Idle/Requesting/Live/Unknown + direction/agentSpeaking/reconnecting/finished, Unknown forces re-fetch)', () => {
    const callModel = src('../shared/callModel.ts')
    const gateway = src('../main/calls/CallGatewayServer.ts')
    // Authoritative snapshot type must exist on desktop (today only Android has CallUiState.kt).
    expect(
      callModel,
      'COUNTEREXAMPLE probe1a: src/shared/callModel.ts has CallStatus (requested/ringing/active/…) but NO CallUiState Idle/Requesting/Live/Unknown type — UI has no authoritative snapshot to observe'
    ).toContain('CallUiState')
    expect(
      callModel,
      'COUNTEREXAMPLE probe1b: desktop domain lacks Requesting/Live/Unknown truthfulness vocabulary (only backend CallStatus)'
    ).toMatch(/Requesting/)
    expect(
      callModel,
      'COUNTEREXAMPLE probe1c: desktop domain lacks agentSpeaking/reconnecting/direction truthfulness fields'
    ).toMatch(/agentSpeaking/)
    // Gateway device projection must carry truthfulness fields + Unknown re-fetch rule.
    expect(
      gateway,
      'COUNTEREXAMPLE probe1d: CallGatewayServer device projection omits agentSpeaking/reconnecting so phone cannot show who has the floor or recoverable media-drop'
    ).toMatch(/agentSpeaking/)
    expect(
      gateway,
      'COUNTEREXAMPLE probe1e: gateway has no Unknown→re-fetch rule (Unknown would render as Idle and live conversation vanishes)'
    ).toMatch(/Unknown/)
    }
  )
})

describe('exploration probe 2 — false-completion with forced silent failure', () => {
  it('agent runtime asserts success only after read-back observation and preserves intent across retries', () => {
    const orchestrator = src('../main/agent/Orchestrator.ts')
    const registry = src('../main/agent/tools/ToolRegistry.ts')
    // Observe-before-assert gate must exist: success only after bytes-on-disk / row-in-DB / ack / snapshot update.
    expect(
      orchestrator,
      'COUNTEREXAMPLE probe2a: Orchestrator has NO observe-before-assert gate (no effectObserved/read-back token) — tool write can throw silently and loop still advances with stale content'
    ).toMatch(/effectObserved|observeBeforeAssert|observe-before-assert|readBack|read-back/)
    expect(
      registry + orchestrator,
      'COUNTEREXAMPLE probe2b: no intent-preserved-across-retry gate (retry replays mutated partial state, not original intent)'
    ).toMatch(/intentPreservedAcrossRetry|intent.*preserv/i)
  })
})

describe('exploration probe 3 — CONNECTED-vs-HEALTHY drop/reconnect', () => {
  it('CONNECTED is reported HEALTHY only with heartbeat + reconnect + media-flow + supervision proof', () => {
    const types = src('../shared/types.ts')
    const health = src('../main/core/channelHealth.ts')
    // Liveness proof fields must exist on ChannelHealth (today: channel/status/detail/at only).
    expect(
      types,
      'COUNTEREXAMPLE probe3a: ChannelHealth is {channel,status,detail,at} with NO heartbeat/media-flow/supervision/liveness fields — dropped socket reports connected for hours'
    ).toMatch(/heartbeat|mediaFlow|media-flow|supervision|liveness/i)
    expect(
      health,
      'COUNTEREXAMPLE probe3b: channelHealth.ts has no heartbeat/reconnect/media-flow evidence (only stamps at + emits bus event)'
    ).toMatch(/heartbeat|mediaFlow|media-flow|supervision/i)
  })
})

describe('exploration probe 4 — isolation + intent across workspaces', () => {
  it('context/memory/graph/embeddings evolve under single source-of-truth with preserved relationships/intent and no cross-workspace leakage', () => {
    const memory = src('../main/memory/MemoryService.ts')
    const workspace = src('../main/workspace/WorkspaceService.ts')
    const orchestrator = src('../main/agent/Orchestrator.ts')
    const combined = memory + workspace + orchestrator
    // Ownership table + isolation proof must exist as first-class gates.
    expect(
      combined,
      'COUNTEREXAMPLE probe4a: no single-source-of-truth ownership table per datum (multiple writers can drift context/memory/graph/embeddings)'
    ).toMatch(/singleSourceOfTruth|sourceOfTruthHolds|ownership.*table/i)
    expect(
      combined,
      'COUNTEREXAMPLE probe4b: no cross-workspace isolation + intent-preservation gate tokens (conflicting intents across two workspaces can leak)'
    ).toMatch(/crossWorkspaceIsolation|relationshipsPreserved/i)
  })
})

describe('exploration probe 5 — Android mapping both directions', () => {
  // The gate is the ANDROID SOURCE, not the mapping document. The document is
  // a doc artifact that may not exist even after the app is rebuilt — and the
  // two DESKTOP-side assertions below (the gateway's `agentSpeaking` and
  // `Unknown` handling) have nothing to do with Android. Keying the gate on
  // the document meant those desktop checks could skip FOREVER, hiding a
  // regression in the call gateway.
  it.skipIf(
    !exists('../../codexa-android/app/src/main/kotlin/ai/codexa/companion/core/model/CallModel.kt')
  )(
    'desktop gateway ↔ codexa-android has verified snapshot mapping table + direction/status/context rules',
    () => {
    const gateway = src('../main/calls/CallGatewayServer.ts')
    // Authoritative mapping table artifact must exist (design §5).
    expect(
      exists('../../codexa-android/SNAPSHOT_MAPPING.md') ||
        exists('../main/calls/SnapshotMapping.ts') ||
        exists('../main/calls/snapshotMapping.ts'),
      'COUNTEREXAMPLE probe5a: no authoritative snapshot mapping table artifact (every desktop domain field → Android field unmapped)'
    ).toBe(true)
    // Direction required + Unknown forces re-fetch + context scoping per workspace/session.
    expect(
      gateway,
      'COUNTEREXAMPLE probe5b: gateway projection omits agentSpeaking so Android Live(callId,…,direction,agentSpeaking,reconnecting,finished) cannot be fulfilled both directions'
    ).toMatch(/agentSpeaking/)
    expect(
      gateway,
      'COUNTEREXAMPLE probe5c: gateway has no Unknown status handling (Unknown never forces re-fetch; mid-call context update unscoped)'
    ).toMatch(/Unknown/)
  })
})

describe('exploration probe 6 — batch-tooling multi-file', () => {
  it('multi-file work uses single-call batch reads + batched edits + read/edit/write tool-call cards', () => {
    const fileTools = src('../main/agent/tools/builtin/FileTools.ts')
    // Batch reading exists (read_file paths) — assert it to lock the one healthy leg.
    expect(fileTools, 'batch read primitive (read_file paths) should exist').toMatch(/paths/)
    // Batched edits must exist (today edit_file is single-file path/oldText/newText only).
    expect(
      fileTools,
      'COUNTEREXAMPLE probe6a: 12-file review requires 12 sequential edit_file calls — no batched-edit primitive (no paths/edits array, no atomicity note, no rollback pointer)'
    ).toMatch(/batch.*edit|editMany|applyEdits|edits\s*:\s*array/i)
    // Visible tool-call cards must exist (today no ToolCard component).
    const hasCard =
      exists('../renderer/main/components/ToolCard.tsx') ||
      exists('../renderer/main/components/ToolCallCard.tsx');
    expect(
      hasCard,
      'COUNTEREXAMPLE probe6b: no visible tool-call card component (read/edit/write emits no card with tool/inputs/file-set/status/output-summary/evidence-link; review misses files)'
    ).toBe(true)
  })
})

describe('exploration probe 7 — doc/drift + secrets (edge case)', () => {
  it('maps/docs/graphs match code with drift list + 0–5 scorecard + P0–P4 blockers, audit output redacted + gates green', () => {
    // Verification matrix / scorecard / blockers artifacts must exist (design §2/§9).
    expect(
      exists('../../VERIFICATION_MATRIX.md') || exists('../../verification-matrix.md'),
      'COUNTEREXAMPLE probe7a: no feature verification matrix (no VERIFIED/PARTIALLY/BROKEN/UI-ONLY/BACKEND-ONLY/DEAD/DUPLICATED/INCONSISTENT/UNSAFE/UNTESTED rows with evidence)'
    ).toBe(true)
    expect(
      exists('../../SCORECARD.md') || exists('../../scorecard.md'),
      'COUNTEREXAMPLE probe7b: no 0–5 per-feature scorecard with subsystem aggregates'
    ).toBe(true)
    expect(
      exists('../../BLOCKERS.md') || exists('../../blockers.md'),
      'COUNTEREXAMPLE probe7c: no P0–P4 blockers list linked to matrix rows + evidence + impact (P0 ship-stopper through P4 hygiene)'
    ).toBe(true)
  })
})
