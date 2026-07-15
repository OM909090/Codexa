import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Domain G — UI PRESERVATION guard (Requirements 3.11, 3.13; Property 25).
 *
 * This is a PRESERVATION test, not a feature: it locks the two things the
 * Domain G work (tasks 8.1–8.4) had to leave intact, so a FUTURE silent
 * regression is caught headlessly.
 *
 *   • 3.13 — the app-shell grid in `App.css` stays responsive at the shell
 *     level (`grid-template-columns: auto 1fr` + `min-width: 0`).
 *   • 3.11 — every usage/token/fleet/status panel keeps consuming its LIVE
 *     source and is NOT quietly swapped for static/placeholder data.
 *
 * The renderer surfaces are React components and this vitest env is node
 * (no jsdom — see the source-reading checks already in `system-hardening.test`
 * for Settings.tsx / MessageList.tsx), so we assert against the component
 * SOURCE via readFileSync rather than mounting. The strongest robust signal
 * that a panel is still live-bound is that it IMPORTS and INVOKES its live hook
 * / derivation: a swap to a hardcoded array necessarily removes that call, so
 * the invocation assertion fails. The pure derivations themselves
 * (`deriveFleet`, `deriveActivity`) and the channel-health emit are already
 * behaviourally covered by `dashboard-fleet.test.ts`, `activity-view.test.ts`,
 * and `channel-health.test.ts`; this file is the missing structural lock that
 * the SURFACES keep calling them.
 */

/** Read a repo source file relative to this test file. */
function src(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
}

describe('Domain G preservation — shell grid stays responsive (Requirement 3.13)', () => {
  const appCss = src('../renderer/main/App.css')

  it('the app-shell grid keeps `grid-template-columns: auto 1fr` (sidebar auto, view flexes)', () => {
    expect(appCss).toContain('grid-template-columns: auto 1fr')
  })

  it('the view track keeps `min-width: 0` so a wide child cannot force the shell to overflow', () => {
    // The `.cdx-app__view` grid area must keep min-width:0 — the classic fix
    // that lets the 1fr track shrink instead of clipping (Requirement 3.13).
    expect(appCss).toMatch(/\.cdx-app__view\s*{[^}]*min-width:\s*0/)
  })
})

describe('Domain G preservation — panels stay bound to LIVE sources (Requirement 3.11)', () => {
  const dashboard = src('../renderer/main/views/Dashboard.tsx')
  const contextMeter = src('../renderer/main/components/ContextMeter.tsx')
  const sidebar = src('../renderer/main/components/Sidebar.tsx')
  const activityPanel = src('../renderer/main/components/ActivityPanel.tsx')
  const orchestrator = src('../renderer/main/views/OrchestratorView.tsx')

  it('Dashboard binds "Usage by workspace" to the live useWorkspaceUsage hook', () => {
    expect(dashboard).toMatch(/useWorkspaceUsage\s*\(/)
  })

  it('Dashboard binds "Usage this month" to the live usage hook — a CalendarDays-labelled LIVE panel, not a cron surface', () => {
    // The Dashboard consolidates the monthly stats behind the live useUsage
    // hook, which itself wraps the SQLite-backed useUsageStats (asserted in the
    // next case) — so the panel is fed live stats, never a static object.
    expect(dashboard).toMatch(/useUsage\s*\(/)
    // The CalendarDays icon labels the monthly USAGE panel, fed the live stats.
    expect(dashboard).toMatch(/title="Usage this month"\s+icon={<CalendarDays/)
    expect(dashboard).toMatch(/<MonthlyUsagePanel\s+stats={usageStats}/)
  })

  it('useUsage keeps the monthly panel bound to the live SQLite-backed useUsageStats source', () => {
    // Consolidation must not sever the live chain: useUsage wraps useUsageStats
    // (which fetches usage:stats and refetches on every usage/done agent event),
    // so the monthly panel is still fed a live source, never a static object.
    const useUsage = src('../renderer/main/hooks/useUsage.ts')
    expect(useUsage).toMatch(/useUsageStats\s*\(/)
  })

  it('Dashboard fleet is derived from the live snapshot + session state (deriveFleet), never a ws:${workspace} placeholder', () => {
    // The fleet must come from the two real-id-bearing live sources, not a
    // literal array: deriveFleet(activity, sessionState) with activity from the
    // live useActivitySnapshot hook (defect 1.29 / §2.29, Property 6).
    expect(dashboard).toMatch(/useActivitySnapshot\s*\(/)
    expect(dashboard).toMatch(/deriveFleet\(\s*activity\s*,\s*sessionState\s*\)/)
  })

  it('ContextMeter binds the token fill to the live useContextWindow hook (vs the registry-derived window)', () => {
    expect(contextMeter).toMatch(/useContextWindow\s*\(/)
  })

  it('Sidebar renders the Telegram/WhatsApp status dots from the live useChannelHealth hook', () => {
    expect(sidebar).toMatch(/useChannelHealth\s*\(/)
  })

  it('ActivityPanel channel chips + rows consume the live useActivitySnapshot + useChannelHealth hooks', () => {
    expect(activityPanel).toMatch(/useActivitySnapshot\s*\(/)
    expect(activityPanel).toMatch(/useChannelHealth\s*\(/)
  })

  it('OrchestratorView stays bound to the live useOrchestration state (not static run data)', () => {
    expect(orchestrator).toMatch(/useOrchestration\s*\(/)
  })
})

describe('Domain G preservation — no cron surface exists to regress (Requirement 2.29 tie-in)', () => {
  it('src/main/cron has no source module (no cron data source to render)', () => {
    // The Dashboard must not surface a cron view because there is no data
    // source: src/main/cron is empty. If a cron module is ever added here, this
    // guard fails so the "no cron surface" contract is re-evaluated deliberately.
    const cronDir = fileURLToPath(new URL('../main/cron', import.meta.url))
    const entries = readdirSync(cronDir)
    const modules = entries.filter((e) => e.endsWith('.ts') || e.endsWith('.tsx'))
    expect(modules).toEqual([])
  })
})
