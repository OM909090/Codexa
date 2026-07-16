// Self-contained Vitest config for the evaluation harness.
//
// The repo's root `vitest.config.ts` scopes test discovery to `src/__tests__`
// and is intentionally NOT edited here (that wiring is an orchestrator /
// integration step). This local config lets the harness spec run in isolation,
// fully offline:
//
//   npx vitest run --config src/evals/vitest.config.ts
//
// `root` stays at the repo root so Vite's cache uses the repo's normal
// (git-ignored) node_modules/.vite rather than creating one under src/evals.
//
// Once the root config's `include` also lists the eval-tests glob
// (src/evals + slash + double-star + slash + *.test.ts), the plain
// `npx vitest run src/evals` works too — no change needed in this file.
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    root: resolve(__dirname, '../..'),
    include: ['src/evals/**/*.test.ts']
  }
})
