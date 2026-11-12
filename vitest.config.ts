import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  server: {
    host: '127.0.0.1'
  },
  resolve: {
    alias: { '@shared': resolve(__dirname, 'src/shared') }
  },
  test: {
    environment: 'node',
    // BOTH suites. `src/evals/**` was previously discoverable only through
    // `src/evals/vitest.config.ts` with an explicit `--config`, so `npm test`
    // (and therefore CI) never ran a single eval. The harness could regress —
    // or be deleted — and every gate stayed green. `src/evals/vitest.config.ts`
    // is kept for running the eval suite alone during development; it is no
    // longer the only way the suite runs.
    include: ['src/__tests__/**/*.test.ts', 'src/evals/**/*.test.ts'],
    // A few tests are intentionally CPU-heavy (e.g. context-token-verification
    // builds 60 recursive tool rounds × 48k-char tool results across every
    // workspace). In isolation those run ~4–5s, i.e. right at vitest's default
    // 5000ms timeout; under full-suite parallel CPU contention they cross it
    // and get killed (surfacing as a runner-level STACK_TRACE_ERROR rather than
    // an assertion failure). Give generous headroom so timing pressure never
    // turns a passing assertion into a spurious failure. The whole suite still
    // completes in well under a minute.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // FORKS + ISOLATION.
    //
    // Several suites mutate process-wide state — `process.env` (voice/python
    // runtime probes, provider key resolution), the module-level safeStorage seam
    // in `ConfigService`, the log sink, and the correlation provider. Under the
    // default threads pool those tests share one process, so a leaked env var or
    // an un-restored global from one file changes the behaviour of another and the
    // failure appears in whichever file happened to run second. That is exactly
    // the class of flake this suite had been absorbing.
    //
    // `forks` + `isolate` costs a few seconds of startup and buys deterministic,
    // order-independent results.
    pool: 'forks',
    isolate: true,
    coverage: {
      provider: 'v8',
      // Report on the code that ships, not on the tests or the type-only files.
      include: ['src/main/**', 'src/shared/**', 'src/evals/**'],
      exclude: ['**/*.d.ts', 'src/**/__tests__/**', 'src/main/**/types.ts', 'src/shared/**/types.ts'],
      reporter: ['text-summary', 'lcov'],
      // Floors, not targets. Set at roughly the current level so coverage cannot
      // silently DROP; raise them deliberately when adding tests, never lower them
      // to make a build pass.
      thresholds: {
        lines: 55,
        functions: 60,
        statements: 55,
        branches: 70
      }
    }
  }
})
