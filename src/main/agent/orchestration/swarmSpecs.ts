import type { OrchRun, OrchSlice, OrchFinding } from '@shared/orchestration'
import type { SubAgentSpec } from '../../contracts'

/**
 * Stable artifact name for a slice's published contract, namespaced by the
 * run's repo fingerprint so a fixer only ever reads a contract written for the
 * current repo state (a stale contract has a different fingerprint).
 */
export function contractName(fingerprint: string, sliceId: string): string {
  return `contract:${fingerprint}:${sliceId}`
}

/** Mapping wave: each subagent reads its slice and publishes a compact contract
 *  (purpose + public surface + invariants) that dependents read instead of files. */
export function mapperSpecs(run: OrchRun, slices: OrchSlice[], fingerprint: string): SubAgentSpec[] {
  return slices.map((s) => ({
    role: 'Code Mapper',
    task:
      `Read the source files under \`${s.path}\` in this project (${s.fileCount} files, ~${s.loc} LOC). ` +
      `Then call \`write_artifact\` with the EXACT name "${contractName(fingerprint, s.id)}" and a body that states, in ≤120 words: ` +
      `(1) the module's purpose, (2) its key exports / public surface, and (3) the invariants callers rely on. ` +
      `This contract is what dependent modules read instead of your files. Do NOT modify any source files.`,
    goal: `Map the codebase for: ${run.goal}`,
    constraints: [
      `Only read files under ${s.path}`,
      `Write exactly one artifact named "${contractName(fingerprint, s.id)}"`,
      'Read-only — no source edits'
    ]
  }))
}

/** Analysis wave: each subagent flags concrete, located issues against the goal. */
export function analyzerSpecs(run: OrchRun, slices: OrchSlice[]): SubAgentSpec[] {
  return slices.map((s) => ({
    role: 'Code Analyzer',
    task:
      `Analyze the files under \`${s.path}\` for the goal: "${run.goal}". ` +
      `List up to 5 concrete findings as \`- [severity] file:line — issue\`. ` +
      `Flag anything whose fix would change a public signature other slices import. Do NOT modify files.`,
    goal: run.goal,
    constraints: [`Focus on ${s.path}`, 'Read-only — no edits', 'Be specific with file:line references']
  }))
}

/** Fixing wave: one subagent per finding makes the minimal correct edit and
 *  verifies with the project's own command. `check` is the locked verification
 *  command; `contracts` is the upstream-contract context (may be empty). */
export function fixerSpec(run: OrchRun, f: OrchFinding, check: string | undefined, contracts: string): SubAgentSpec {
  return {
    id: f.id, // correlate the structured result back to this finding
    role: 'Code Fixer',
    task:
      `Fix this finding for the goal "${run.goal}": [${f.severity}] ${f.title}` +
      (f.file ? ` (in \`${f.file}\`${f.line ? `:${f.line}` : ''})` : '') +
      `. Make the minimal correct edit` +
      (check ? `, then run \`${check}\` to confirm nothing broke` : ', then confirm nothing obvious broke') +
      `. Do NOT change a public signature other slices import unless strictly necessary — if you must, note it explicitly.`,
    goal: run.goal,
    context: contracts || undefined,
    constraints: [
      f.file ? `You may only edit \`${f.file}\` and its direct tests.` : 'Keep the edit tightly scoped.',
      check ? `Verify with: ${check}` : 'Verify the change compiles/runs',
      contracts ? 'Honor the upstream contracts above — do not break what callers rely on.' : 'Keep public behavior stable.',
      'Report file:line of every change'
    ]
  }
}

/** Review wave: a read-only second opinion over the uncommitted diff. */
export function reviewerSpec(run: OrchRun, changed: OrchSlice[]): SubAgentSpec {
  const paths = changed.map((s) => s.path).slice(0, 12).join(', ')
  return {
    role: 'Change Reviewer',
    task:
      `Review the UNCOMMITTED code changes just made for the goal "${run.goal}". Run \`git diff\` (or read the ` +
      `changed files under: ${paths}) and check ONLY for: (1) a broken PUBLIC signature other modules import, ` +
      `(2) scope creep beyond the intended fixes, (3) an obvious logic or security regression a test suite might ` +
      `miss. Report a short bullet list of concrete concerns as \`- file:line — concern\`, or exactly ` +
      `"No concerns." when the diff looks safe. Do NOT modify any files.`,
    goal: run.goal,
    constraints: ['Read-only — no edits', 'Prefer `git diff` to see exactly what changed', 'Be concrete: file:line']
  }
}
