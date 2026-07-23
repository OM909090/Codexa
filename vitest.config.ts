import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: { '@shared': resolve(__dirname, 'src/shared') }
  },
  test: {
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
    // A few tests are intentionally CPU-heavy (e.g. context-token-verification
    // builds 60 recursive tool rounds × 48k-char tool results across every
    // workspace). In isolation those run ~4–5s, i.e. right at vitest's default
    // 5000ms timeout; under full-suite parallel CPU contention they cross it
    // and get killed (surfacing as a runner-level STACK_TRACE_ERROR rather than
    // an assertion failure). Give generous headroom so timing pressure never
    // turns a passing assertion into a spurious failure. The whole suite still
    // completes in well under a minute.
    testTimeout: 30_000,
    hookTimeout: 30_000
  }
})
