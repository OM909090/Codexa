import { promises as fs } from 'node:fs'
import { swallow } from '@shared/swallow'
import path from 'node:path'

/**
 * The project's own verification commands. These form the swarm's LOCKED
 * evaluator surface (harness-engineering): fixers run them to confirm a change,
 * and the verify wave gates on them — the agent scores itself against the
 * project's real suite, never a rule it can weaken.
 */
export interface ProjectCommands {
  test?: string
  build?: string
  lint?: string
  typecheck?: string
}

/**
 * Detect the project's commands so the fix/verify waves run the real suite
 * instead of guessing. Reads package.json scripts first (npm ecosystem), then
 * falls back to language-manifest conventions (cargo/go/python/maven/gradle).
 */
export async function detectProjectCommands(root: string): Promise<ProjectCommands> {
  const cmds: ProjectCommands = {}
  try {
    const raw = await fs.readFile(path.join(root, 'package.json'), 'utf8')
    const scripts = (JSON.parse(raw) as { scripts?: Record<string, string> }).scripts ?? {}
    const pm = 'npm run'
    if (scripts.test) cmds.test = `${pm} test`
    if (scripts.build) cmds.build = `${pm} build`
    if (scripts.lint) cmds.lint = `${pm} lint`
    if (scripts.typecheck) cmds.typecheck = `${pm} typecheck`
    else if (scripts['type-check']) cmds.typecheck = `${pm} type-check`
    if (cmds.test || cmds.build || cmds.typecheck) return cmds
  } catch (err) {
    // Absence of package.json is the normal "not a node project" case. A PARSE
    // failure is not: the project does have one and we could not read it, so the
    // swarm silently falls back to guessing the wrong verify command.
    swallow(err, 'orch.package_json_unreadable')
  }
  const has = async (rel: string): Promise<boolean> => {
    try {
      await fs.access(path.join(root, rel))
      return true
    } catch (err) {
      // SILENT-OK (Wave 2.5): `false` is the COMPLETE semantics of an existence
      // probe, not a fallback that hides a failure — `fs.access` rejecting is
      // exactly how "not present" is expressed. Nothing is lost by discarding it.
      void err
      return false
    }
  }
  if (await has('Cargo.toml')) return { test: 'cargo test', build: 'cargo build', lint: 'cargo clippy' }
  if (await has('go.mod')) return { test: 'go test ./...', build: 'go build ./...', lint: 'go vet ./...' }
  if ((await has('pyproject.toml')) || (await has('setup.py')) || (await has('requirements.txt'))) return { test: 'pytest', typecheck: 'mypy .' }
  if (await has('pom.xml')) return { test: 'mvn test', build: 'mvn -q compile' }
  if ((await has('build.gradle')) || (await has('build.gradle.kts'))) return { test: './gradlew test', build: './gradlew build' }
  return cmds
}

export function describeCommands(c: ProjectCommands): string {
  const parts: string[] = []
  if (c.test) parts.push(`test: \`${c.test}\``)
  if (c.typecheck) parts.push(`typecheck: \`${c.typecheck}\``)
  if (c.build) parts.push(`build: \`${c.build}\``)
  if (c.lint) parts.push(`lint: \`${c.lint}\``)
  return parts.join(', ')
}
