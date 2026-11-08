import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { ArtifactPersistence, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/** Hard cap on artifact body size so the store can't be flooded. */
const MAX_ARTIFACT_CHARS = 200_000

/**
 * The shared artifact store, surfaced to the parent + subagents (assistant +
 * code only). Instead of pasting large specs/results between agents, work is
 * written ONCE as a named artifact and referenced by name — the durable
 * hand-off surface. Scope (`__scope`) and producer (`__subAgentId`) are injected
 * by the runtime, so artifacts are isolated per conversation and attributed to
 * whoever wrote them.
 */
export function createArtifactTools(store: ArtifactPersistence): Tool[] {
  const write: Tool = {
    name: 'write_artifact',
    description:
      'Save a named, shareable artifact (a spec, plan, API contract, result, or snippet) that other ' +
      'agents can read by name. Use this to hand off work instead of pasting large text. Writing an ' +
      'existing name overwrites it and bumps its version. Prefer clear names like "api_spec.yaml" or ' +
      '"db_schema.sql".',
    workspaces: ['assistant', 'code'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Logical artifact name, e.g. "api_spec.yaml".' },
        content: { type: 'string', description: 'The artifact body.' },
        kind: { type: 'string', description: "Optional kind tag: 'spec', 'plan', 'result', 'note', 'file'." }
      },
      required: ['name', 'content']
    },
    async run(input): Promise<ToolResult> {
      const scope = scopeOf(input)
      const name = str(input.name)
      if (!name) return { text: 'Provide an artifact `name`.', isError: true }
      // Reject non-string / empty content instead of silently coercing to '' —
      // that produced a blank artifact reported as success, which downstream
      // agents then read as empty.
      if (typeof input.content !== 'string' || input.content.length === 0) {
        return { text: 'Provide non-empty string `content`.', isError: true }
      }
      const content = input.content
      if (content.length > MAX_ARTIFACT_CHARS) {
        return { text: `Artifact too large (${content.length} chars; max ${MAX_ARTIFACT_CHARS}). Split it or store a summary.`, isError: true }
      }
      const producer = str(input.__subAgentId) || 'parent'
      const workspace: WorkspaceId | undefined = isWorkspaceId(input.__workspace) ? input.__workspace : undefined
      const art = store.put({ scope, workspace, name, kind: str(input.kind) || undefined, content, producer })
      return { text: `Saved artifact "${art.name}" (v${art.version}). Other agents can read it with read_artifact("${art.name}").` }
    }
  }

  const read: Tool = {
    name: 'read_artifact',
    description:
      'Read a shared artifact by name (created via write_artifact). WHEN: picking up a spec/plan/result you ' +
      'or another agent saved, instead of re-deriving it. RETURNS: the latest content with a version header, ' +
      'or an error pointing you to list_artifacts when the name does not exist.',
    workspaces: ['assistant', 'code'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'The artifact name to read.' } },
      required: ['name']
    },
    async run(input): Promise<ToolResult> {
      const scope = scopeOf(input)
      const name = str(input.name)
      if (!name) return { text: 'Provide an artifact `name`.', isError: true }
      // Read fallback (Wave 3.6): subagents used to publish under the bare
      // WORKSPACE while the parent reads under its memory-key scope. Both are now
      // unified, but artifacts written before that — and any published by the
      // delegated tasks, whose root genuinely IS the workspace — still live under the old
      // scope. Look there when the unified scope has nothing, so upgrading does
      // not make existing hand-offs vanish. Removable after one release.
      const art = store.get(scope, name) ?? store.get(legacyScopeOf(input, scope), name)
      if (!art) return { text: `No artifact named "${name}". Use list_artifacts to see what exists.`, isError: true }
      return { text: `# ${art.name} (v${art.version}${art.producer ? `, by ${art.producer}` : ''})\n${art.content}` }
    }
  }

  const list: Tool = {
    name: 'list_artifacts',
    description:
      'List the shared artifacts available in this conversation. WHEN: discovering what has been handed off ' +
      'before reading one by name. RETURNS: each artifact\u2019s name, version, kind, and producer (or a note ' +
      'when there are none yet).',
    workspaces: ['assistant', 'code'],
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      const scope = scopeOf(input)
      // Union the unified scope with the legacy workspace scope (see read's
      // fallback above), de-duplicated by name so a re-published artifact is
      // listed once — at its newer, unified-scope version.
      const legacy = legacyScopeOf(input, scope)
      const items = store.list(scope, 200)
      if (legacy !== scope) {
        const seen = new Set(items.map((a) => a.name))
        for (const a of store.list(legacy, 200)) if (!seen.has(a.name)) items.push(a)
      }
      if (items.length === 0) return { text: 'No shared artifacts yet.' }
      const lines = items.map((a) => `- ${a.name} (v${a.version}${a.kind ? `, ${a.kind}` : ''}${a.producer ? `, by ${a.producer}` : ''})`)
      return { text: `Shared artifacts:\n${lines.join('\n')}` }
    }
  }

  return [write, read, list]
}

function scopeOf(input: Record<string, unknown>): string {
  const scope = str(input.__scope)
  return scope || (isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant')
}

/**
 * The pre-unification scope: the bare workspace. Returns `scope` unchanged when
 * they are already the same (the default lane), so callers can cheaply skip the
 * extra lookup. See the read fallback in `read_artifact`.
 */
function legacyScopeOf(input: Record<string, unknown>, scope: string): string {
  const ws = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
  return ws === scope ? scope : ws
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}
