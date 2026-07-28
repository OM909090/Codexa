import type { IMarketplaceService, ToolResult } from '../../../contracts'
import type { WorkspaceId } from '@shared/types'
import type { Tool } from '../../types'

/**
 * Skill GROWTH tools: let the agent expand its own skill library on demand by
 * discovering the most-starred public skill repositories on GitHub and installing
 * the good ones.
 *
 * This closes the loop with progressive disclosure (find_skills / load_skill):
 *
 *   discover_skill_repos(query) → top GitHub repos, most-starred      (find)
 *   install_skill_repo(ref)     → clone + register every SKILL.md     (grow)
 *   find_skills / load_skill    → use the newly installed playbooks   (apply)
 *
 * Scoped to the OWNER workspaces (assistant + code) only — never the contact-
 * facing telegram/whatsapp surfaces, so a remote contact can't steer the agent
 * into cloning arbitrary repositories. `discover_*` is a pure read; installing is
 * DESTRUCTIVE (runs git + pulls third-party content over the network) and so is
 * approval-gated. Installed skill bodies remain UNTRUSTED reference data — the
 * marketplace sanitizes them and scopes a fresh install to the assistant only.
 */
const OWNER_WORKSPACES: WorkspaceId[] = ['assistant', 'code']

export function createSkillDiscoveryTools(marketplace: IMarketplaceService): Tool[] {
  const discover: Tool = {
    name: 'discover_skill_repos',
    description:
      'Search GitHub for the most-starred public repositories of agent SKILLS (reusable playbooks) on a ' +
      'topic — e.g. content creation, marketing, a specific platform. WHEN: no installed skill fits the ' +
      'task and you want to pull in a proven library to power up. Pass the topic in your own words. ' +
      'RETURNS: repos ranked by star count as "owner/repo ★stars — description" lines. This only LOOKS — ' +
      'install a chosen one with `install_skill_repo("owner/repo")`, then use `find_skills`/`load_skill`.',
    workspaces: OWNER_WORKSPACES,
    destructive: false,
    parallelSafe: true,
    timeoutMs: 20_000,
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The topic to find skill libraries for, e.g. "content creation" or "linkedin marketing".'
        },
        limit: {
          type: 'number',
          description: 'Maximum repositories to return (default 12, max 25).'
        }
      },
      required: ['query']
    },
    async run(input): Promise<ToolResult> {
      const query = typeof input.query === 'string' ? input.query.trim() : ''
      if (!query) return { text: 'Provide a `query` describing the kind of skills to find.', isError: true }
      const limit = clampLimit(input.limit)
      try {
        const repos = await marketplace.discoverSkillRepos(query, limit)
        if (repos.length === 0) {
          return { text: `No skill repositories found on GitHub for "${query}". Try broader terms.` }
        }
        const lines = repos.map((r) => {
          const stars = `★${r.stars.toLocaleString()}`
          const flag = r.installed ? ' (already installed)' : ''
          const desc = r.description ? ` — ${r.description}` : ''
          return `- ${r.ref}  ${stars}${flag}${desc}`
        })
        return {
          text:
            `Top skill repositories for "${query}" (most-starred first). ` +
            'Install one with install_skill_repo("owner/repo"):\n' +
            lines.join('\n')
        }
      } catch (err) {
        return { text: `Skill discovery failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  const installRepo: Tool = {
    name: 'install_skill_repo',
    description:
      'Clone a public GitHub repository ("owner/repo" or an https URL) and install every SKILL.md it ' +
      'contains into your skill library. WHEN: `discover_skill_repos` surfaced a repo you want to use. ' +
      'The skills become searchable via `find_skills` and readable via `load_skill`. Note: this fetches ' +
      'third-party content from the internet and requires approval; installed skills are treated as ' +
      'untrusted reference data.',
    workspaces: OWNER_WORKSPACES,
    destructive: true,
    // A clone + scan can take tens of seconds; opt out of the registry's 30s cap
    // (the source enforces its own 90s clone timeout). Abort still propagates.
    longRunning: true,
    approvalReason: (input) => {
      const ref = typeof input.ref === 'string' ? input.ref.trim() : ''
      return `Clone "${ref}" from GitHub and install its skills (runs git and downloads third-party content).`
    },
    inputSchema: {
      type: 'object',
      properties: {
        ref: {
          type: 'string',
          description: '"owner/repo" or an https git URL — e.g. a result from discover_skill_repos.'
        }
      },
      required: ['ref']
    },
    async run(input): Promise<ToolResult> {
      const ref = typeof input.ref === 'string' ? input.ref.trim() : ''
      if (!ref) return { text: 'Provide a `ref` — "owner/repo" or an https git URL.', isError: true }
      try {
        const items = await marketplace.installSkillRepo(ref)
        const count = items.filter((i) => i.type === 'skill').length
        return {
          text:
            `Installed skills from ${ref}. ${count} skill${count === 1 ? '' : 's'} now available — ` +
            'use find_skills to search them and load_skill to read one before relying on it.'
        }
      } catch (err) {
        return { text: `Could not install ${ref}: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  return [discover, installRepo]
}

/** Bound a model-supplied result limit into a sane range. */
function clampLimit(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : 12
  return Math.max(1, Math.min(25, n))
}
