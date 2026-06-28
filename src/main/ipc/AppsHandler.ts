import { IPC, AppsQuerySchema, SessionsLimitSchema, type AppEntry, type SessionEntry, type UsageSummary } from '@shared/ipc'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

export class AppsHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.appsList, (_e, query?: string): AppEntry[] => {
      if (query !== undefined) {
        const parsed = AppsQuerySchema.safeParse(query)
        if (!parsed.success) throw new TypeError(`Invalid apps query: ${parsed.error.message}`)
      }
      const apps = this.deps.appIndexer.search(query ?? '', 60)
      return apps.map((a) => ({ id: a.id, name: a.name, icon: a.icon, categories: a.categories }))
    })

    this.handle(IPC.sessionsList, (_e, limit?: number, platform?: string): SessionEntry[] => {
      if (limit !== undefined) {
        const parsed = SessionsLimitSchema.safeParse(limit)
        if (!parsed.success) throw new TypeError(`Invalid sessions limit: ${parsed.error.message}`)
      }
      if (!this.deps.db) return []
      return this.deps.db.getRecentSessions(limit ?? 20, platform).map((s) => ({
        id: s.id, title: s.title, workspace: s.workspace, platform: s.platform as SessionEntry['platform'],
        createdAt: s.created_at, inputTokens: s.input_tokens, outputTokens: s.output_tokens
      }))
    })

    this.handle(IPC.usageTotal, (): UsageSummary => {
      if (!this.deps.db) return { inputTokens: 0, outputTokens: 0, costUsd: 0 }
      const u = this.deps.db.getTotalUsage()
      return { inputTokens: u.input_tokens, outputTokens: u.output_tokens, costUsd: u.cost_usd }
    })
  }
}
