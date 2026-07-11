import { randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { AddMcpInput, ClawSkillPage, MarketplaceItem } from '@shared/ipc'
import { MCP_CATALOG } from '@shared/catalog'
import type { WorkspaceId } from '@shared/types'
import type {
  IEventBus,
  IMarketplaceService,
  IMcpService,
  MarketplacePersistence,
  MarketplaceRecord
} from '../contracts'
import { ClawHubClient } from './ClawHubClient'

const log = createLogger('marketplace')

/** Total chars of enabled-skill playbook injected into a system prompt. */
const SKILL_CONTEXT_BUDGET = 4200
/** Per-skill cap so one huge SKILL.md can't dominate. */
const PER_SKILL_CAP = 1600

/**
 * The marketplace hub: merges the curated MCP catalog with the installed
 * registry, drives MCP connect/disconnect via {@link IMcpService}, browses
 * ClawHub skills live, installs a skill's SKILL.md as an enabled playbook, and
 * exposes the combined skill context the orchestrator injects. Degrades to a
 * safe no-op store when there's no database.
 */
export class MarketplaceService implements IMarketplaceService {
  private readonly clawhub = new ClawHubClient()

  constructor(
    private readonly store: MarketplacePersistence | null,
    private readonly mcp: IMcpService,
    private readonly bus: IEventBus
  ) {}

  // ── catalog (MCP seeds + installed) ─────────────────────────────────────────
  catalog(): MarketplaceItem[] {
    const records = this.store?.list() ?? []
    const byId = new Map(records.map((r) => [r.id, r]))
    const seen = new Set<string>()

    const seeds: MarketplaceItem[] = MCP_CATALOG.map((seed) => {
      seen.add(seed.id)
      const rec = byId.get(seed.id)
      const status = rec ? this.mcp.serverStatus(seed.id) : undefined
      return {
        ...seed,
        installed: Boolean(rec),
        enabled: rec?.enabled ?? false,
        ...(status ? { status: status.status, statusError: status.error, toolCount: status.toolCount } : {})
      }
    })

    // Installed items that aren't curated seeds (custom MCP + skills).
    const extra: MarketplaceItem[] = records
      .filter((r) => !seen.has(r.id))
      .map((r) => this.recordToItem(r))

    return [...seeds, ...extra]
  }

  install(id: string): MarketplaceItem[] {
    const seed = MCP_CATALOG.find((s) => s.id === id)
    if (!seed || !this.store) return this.catalog()
    const rec: MarketplaceRecord = {
      id: seed.id,
      type: 'mcp',
      name: seed.name,
      description: seed.description,
      source: 'catalog',
      install: { mcp: seed.mcp, category: seed.category, author: seed.author, capabilities: seed.capabilities, requires: seed.requires },
      enabled: true,
      installedAt: Date.now(),
      updatedAt: Date.now()
    }
    this.store.upsert(rec)
    void this.connectRecord(rec)
    this.changed()
    return this.catalog()
  }

  addMcpServer(input: AddMcpInput): MarketplaceItem[] {
    if (!this.store) return this.catalog()
    const name = (input.name || 'Custom MCP').trim()
    const id = `mcp.custom.${slugify(name)}.${randomUUID().slice(0, 6)}`
    const rec: MarketplaceRecord = {
      id,
      type: 'mcp',
      name,
      description: input.url ? `Remote MCP: ${input.url}` : `${input.command ?? ''} ${(input.args ?? []).join(' ')}`.trim(),
      source: 'custom',
      install: {
        mcp: {
          ...(input.command ? { command: input.command } : {}),
          ...(input.args ? { args: input.args } : {}),
          ...(input.env ? { env: input.env } : {}),
          ...(input.url ? { url: input.url } : {})
        },
        category: 'Custom'
      },
      enabled: true,
      installedAt: Date.now(),
      updatedAt: Date.now()
    }
    this.store.upsert(rec)
    void this.connectRecord(rec)
    this.changed()
    return this.catalog()
  }

  uninstall(id: string): MarketplaceItem[] {
    if (!this.store) return this.catalog()
    const rec = this.store.get(id)
    if (rec?.type === 'mcp') void this.mcp.disconnect(id)
    this.store.remove(id)
    this.changed()
    return this.catalog()
  }

  setEnabled(id: string, enabled: boolean): MarketplaceItem[] {
    if (!this.store) return this.catalog()
    const rec = this.store.get(id)
    if (!rec) return this.catalog()
    this.store.setEnabled(id, enabled)
    if (rec.type === 'mcp') {
      if (enabled) void this.connectRecord({ ...rec, enabled })
      else void this.mcp.disconnect(id)
    }
    this.changed()
    return this.catalog()
  }

  // ── ClawHub skills (live) ───────────────────────────────────────────────────
  async browseSkills(query: string, sort?: string, cursor?: string): Promise<ClawSkillPage> {
    const page = await this.clawhub.browse(query, sort, cursor)
    const installed = new Map((this.store?.list() ?? []).filter((r) => r.type === 'skill').map((r) => [r.id, r]))
    return {
      ...page,
      items: page.items.map((s) => {
        const rec = installed.get(skillId(s.slug))
        return { ...s, installed: Boolean(rec), enabled: rec?.enabled ?? false }
      })
    }
  }

  async installSkill(slug: string): Promise<MarketplaceItem[]> {
    if (!this.store) return this.catalog()
    try {
      const { content, displayName, summary } = await this.clawhub.fetchSkillMarkdown(slug)
      const prompt = stripFrontmatter(content).slice(0, PER_SKILL_CAP)
      if (!prompt.trim()) throw new Error('empty SKILL.md')
      const rec: MarketplaceRecord = {
        id: skillId(slug),
        type: 'skill',
        name: displayName || slug,
        description: summary || `ClawHub skill: ${slug}`,
        source: `clawhub:${slug}`,
        install: { skill: { prompt, workspaces: ['assistant', 'code'] }, category: 'ClawHub' },
        enabled: true,
        installedAt: Date.now(),
        updatedAt: Date.now()
      }
      this.store.upsert(rec)
      this.changed()
    } catch (err) {
      log.warn('installSkill failed', slug, err)
      throw err instanceof Error ? err : new Error(String(err))
    }
    return this.catalog()
  }

  // ── agent integration ───────────────────────────────────────────────────────
  skillContextFor(workspace: WorkspaceId): string {
    const records = (this.store?.list() ?? []).filter(
      (r) => r.type === 'skill' && r.enabled && r.install.skill
    )
    if (records.length === 0) return ''
    const blocks: string[] = []
    let used = 0
    for (const r of records) {
      const ws = r.install.skill?.workspaces ?? ['assistant', 'code']
      if (!ws.includes(workspace)) continue
      const body = (r.install.skill?.prompt ?? '').trim()
      if (!body) continue
      const block = `### ${r.name}\n${body}`
      if (used + block.length + 2 > SKILL_CONTEXT_BUDGET) break
      blocks.push(block)
      used += block.length + 2
    }
    if (blocks.length === 0) return ''
    return `## Installed skills (playbooks you should follow)\n${blocks.join('\n\n')}`
  }

  async initEnabled(): Promise<void> {
    const records = (this.store?.list() ?? []).filter((r) => r.type === 'mcp' && r.enabled)
    await Promise.all(records.map((r) => this.connectRecord(r).catch(() => undefined)))
  }

  // ── internals ────────────────────────────────────────────────────────────────
  private async connectRecord(rec: MarketplaceRecord): Promise<void> {
    const spec = rec.install.mcp
    if (!spec) return
    await this.mcp.connect(rec.id, rec.name, { command: spec.command, args: spec.args, env: spec.env, url: spec.url })
  }

  private recordToItem(r: MarketplaceRecord): MarketplaceItem {
    const status = r.type === 'mcp' ? this.mcp.serverStatus(r.id) : undefined
    return {
      id: r.id,
      type: r.type,
      name: r.name,
      description: r.description,
      author: r.install.author,
      category: r.install.category ?? (r.type === 'mcp' ? 'Custom' : 'ClawHub'),
      capabilities: r.install.capabilities,
      requires: r.install.requires,
      mcp: r.install.mcp,
      skill: r.install.skill,
      installed: true,
      enabled: r.enabled,
      ...(status ? { status: status.status, statusError: status.error, toolCount: status.toolCount } : {})
    }
  }

  private changed(): void {
    this.bus.emit('marketplace:changed')
  }
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 40) || 'server'
}
function skillId(slug: string): string {
  return `skill.clawhub.${slug.replace(/[^a-zA-Z0-9_.@/-]/g, '_')}`
}

/** Drop a leading YAML frontmatter block (--- … ---) from a SKILL.md body. */
function stripFrontmatter(md: string): string {
  const m = /^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(md)
  return m ? md.slice(m[0].length) : md
}
