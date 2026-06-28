import { join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync, readdirSync, readFileSync, mkdirSync } from 'node:fs'
import { app } from 'electron'
import { z } from 'zod'
import type { WorkspaceId } from '@shared/types'
import { BUILTIN_SKILLS as BUILTIN_SKILLS_PROMPTS } from './SystemPrompts'
import { safeWriteFileSync } from '@shared/path-secure'

const SkillSchema = z.object({
  name: z.string(),
  description: z.string(),
  prompt: z.string(),
  allowedTools: z.array(z.string()).optional(),
  workspaces: z.array(z.string()).optional()
})

/**
 * A skill = a reusable playbook: a prompt fragment (optionally a tool
 * allow-list and the workspaces it applies to). Skills are attached per
 * workspace — their prompt text is injected into the workspace agent's system
 * prompt so the agent follows the playbook for that domain. Invokable by name
 * from the UI later; this store handles discovery + prompt assembly.
 */
export interface Skill {
  name: string
  description: string
  /** Prompt fragment appended to the workspace system prompt. */
  prompt: string
  /** Optional tool allow-list (intersection with the workspace's tools). */
  allowedTools?: string[]
  /** Workspaces this skill applies to; omit/empty = all workspaces. */
  workspaces?: WorkspaceId[]
}

const BUILTIN_SKILLS: Skill[] = BUILTIN_SKILLS_PROMPTS.map((s) => ({
  name: s.name,
  description: s.description,
  prompt: s.prompt,
  workspaces: s.workspaces ? [...s.workspaces] as WorkspaceId[] : undefined
}))

/**
 * Loads skill manifests from {userData}/skills/*.json (created on first run)
 * plus the built-ins above. Manifests override built-ins by name.
 */
export class SkillStore {
  private skills = new Map<string, Skill>()
  private readonly dir: string

  constructor() {
    this.dir = join(app?.getPath?.('userData') ?? join(homedir(), '.config', 'codexa'), 'skills')
    this.load()
  }

  private load(): void {
    // Seed the skills directory on first run so users can drop in manifests.
    try {
      if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    } catch { /* ignore */ }

    for (const s of BUILTIN_SKILLS) this.skills.set(s.name, s)

    // H-10: load the approval list (file names that have been explicitly
    // approved by the user in Settings). Manifests not in the list are
    // skipped — they need an explicit user click before their prompt is
    // injected into the agent's system prompt.
    const approved = new Set(this.loadApproved())

    try {
      for (const file of readdirSync(this.dir)) {
        if (!file.endsWith('.json')) continue
        if (!approved.has(file)) continue // quarantined
        try {
          const raw = JSON.parse(readFileSync(join(this.dir, file), 'utf-8'))
          const parsed = SkillSchema.safeParse(raw)
          if (parsed.success) {
            const skill: Skill = {
              name: parsed.data.name,
              description: parsed.data.description,
              prompt: parsed.data.prompt.replace(/[\x00-\x08\x0e-\x1f]/g, '').slice(0, 5000),
              allowedTools: parsed.data.allowedTools,
              workspaces: parsed.data.workspaces as WorkspaceId[] | undefined
            }
            this.skills.set(skill.name, skill)
          }
        } catch { /* skip malformed manifest */ }
      }
    } catch { /* dir not readable — built-ins only */ }
  }

  private get approvedPath(): string {
    return join(this.dir, 'approved.json')
  }

  private loadApproved(): string[] {
    try {
      const raw = JSON.parse(readFileSync(this.approvedPath, 'utf-8'))
      if (Array.isArray(raw)) return raw.filter((s): s is string => typeof s === 'string')
      return []
    } catch { return [] }
  }

  /** Approve a user-supplied skill manifest by file name. */
  approve(file: string): void {
    if (!/^[\w\-.]+\.json$/.test(file)) throw new TypeError('Invalid skill file name')
    const list = new Set(this.loadApproved())
    list.add(file)
    safeWriteFileSync(this.approvedPath, JSON.stringify([...list].sort(), null, 2))
  }

  /** List user-supplied manifests that haven't been approved yet. */
  listPending(): string[] {
    const approved = new Set(this.loadApproved())
    try {
      return readdirSync(this.dir).filter((f) => f.endsWith('.json') && !approved.has(f) && f !== 'approved.json')
    } catch { return [] }
  }

  list(): Skill[] {
    return [...this.skills.values()]
  }

  get(name: string): Skill | undefined {
    return this.skills.get(name)
  }

  /** Skills that apply to a workspace (explicit list, or empty = all). */
  forWorkspace(ws: WorkspaceId): Skill[] {
    return this.list().filter((s) => !s.workspaces || s.workspaces.length === 0 || s.workspaces.includes(ws))
  }

  /** Concatenated prompt fragment to append to a workspace agent's system prompt. */
  promptForWorkspace(ws: WorkspaceId): string {
    const skills = this.forWorkspace(ws)
    if (skills.length === 0) return ''
    const body = skills.map((s) => `### Skill: ${s.name}\n${s.prompt}`).join('\n\n')
    return `Active skills (follow these playbooks):\n\n${body}`
  }
}
