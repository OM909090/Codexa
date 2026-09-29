import { readFileSync, readdirSync, existsSync } from 'node:fs'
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
  const swarmPanel = src('../renderer/main/views/swarm/SwarmPanel.tsx')

  it('Dashboard reserves the right side for the agent render dock (usage/fleet/activity panels removed)', () => {
    // The right-side usage-by-workspace / monthly-usage / activity / fleet
    // panels were removed so the right side renders only the agent render dock
    // (the tabbed <RenderDock> that hosts the browser / whiteboard / file
    // surfaces — it superseded the single AgentBrowserPane). The Dashboard hands
    // the composer an onBrowser handler that opens the browser surface in place,
    // and mounts the dock itself — the live surface is the composer gauge
    // (asserted below), never a static right-side stat block.
    expect(dashboard).toMatch(/onBrowser=/)
    expect(dashboard).toMatch(/<RenderDock/)
  })

  it('ContextGauge — the in-composer live usage surface — binds to the live useContextWindow hook', () => {
    // Live token/context usage moved OUT of the right-side panels and INTO the
    // composer gauge, which must stay bound to the live window hook (input /
    // output / thinking / cached from the usage stream), never a static count.
    const contextGauge = src('../renderer/main/components/ContextGauge.tsx')
    expect(contextGauge).toMatch(/useContextWindow\s*\(/)
  })

  it('Composer mounts the ContextGauge so every workspace shows live in-composer usage', () => {
    // Applied uniformly across workspaces: the gauge renders for any workspace
    // the composer is given, so Dashboard/Telegram/Code all get the same live
    // in-composer usage readout instead of per-view right-side panels.
    const composer = src('../renderer/main/components/Composer.tsx')
    expect(composer).toMatch(/<ContextGauge\s+workspace=/)
  })

  it('ContextMeter binds the token fill to the live useContextWindow hook (vs the registry-derived window)', () => {
    expect(contextMeter).toMatch(/useContextWindow\s*\(/)
  })

  it('ContextMeter shows the local history vs trigger (what actually trips compaction)', () => {
    // The compaction decision runs on the LOCAL history estimate, which can
    // diverge from the provider-reported input the % bar divides by — without
    // this row a compaction at a low-looking % reads as a stuck gauge.
    expect(contextMeter).toMatch(/historyTrigger/)
  })

  it('useCompactionReport drops the previous session reports on a new session', () => {
    // Otherwise the dropdown seeds a fresh session from the previous
    // session's compaction cycle (the backend clears its cache on the same
    // event; this is the live-view half).
    const report = src('../renderer/main/hooks/useCompactionReport.ts')
    expect(report).toMatch(/onSessionCreated/)
  })

  it('Sidebar renders the Telegram/WhatsApp status dots from the live useChannelHealth hook', () => {
    expect(sidebar).toMatch(/useChannelHealth\s*\(/)
  })

  it('ActivityPanel channel chips + rows consume the live useActivitySnapshot + useChannelHealth hooks', () => {
    expect(activityPanel).toMatch(/useActivitySnapshot\s*\(/)
    expect(activityPanel).toMatch(/useChannelHealth\s*\(/)
  })

  it('SwarmPanel stays bound to the live useSwarm state (not static agent data)', () => {
    expect(swarmPanel).toMatch(/useSwarm\s*\(/)
  })

  it('the swarm lives inside the Code workspace, bound to the directory it has open', () => {
    // The swarm operates on the project the Code workspace loaded, so it must be
    // mounted there and handed that root — not exposed as a standalone page with
    // no project behind it (which is what the previous top-level Swarm view was).
    const code = src('../renderer/main/views/CodeWorkspace.tsx')
    expect(code).toMatch(/<SwarmPanel\s+root=\{root\}/)
    // And it must NOT be reachable as its own route any more.
    const routes = src('../renderer/main/lib/routes.ts')
    expect(routes).not.toMatch(/'orchestrator'/)
  })

  it("each swarm agent's render area mounts its OWN browser scope, not the shared one", () => {
    // Per-agent isolation is the point: `code#<agentId>` resolves to a dedicated
    // WebContentsView in main, so watching one agent never disturbs another.
    const inspector = src('../renderer/main/views/swarm/AgentInspector.tsx')
    expect(inspector).toMatch(/code#\$\{agent\.id\}/)
  })
})

describe('Domain G preservation — no cron surface exists to regress (Requirement 2.29 tie-in)', () => {
  it('src/main/cron has no source module (no cron data source to render)', () => {
    // The Dashboard must not surface a cron view because there is no data
    // source: src/main/cron is empty. If a cron module is ever added here, this
    // guard fails so the "no cron surface" contract is re-evaluated deliberately.
    const cronDir = fileURLToPath(new URL('../main/cron', import.meta.url))
    // The directory not existing at all satisfies the contract even more
    // strongly than an empty one — treat a missing dir as "no modules" instead
    // of letting readdirSync throw ENOENT (which fails the guard spuriously).
    const entries = existsSync(cronDir) ? readdirSync(cronDir) : []
    const modules = entries.filter((e) => e.endsWith('.ts') || e.endsWith('.tsx'))
    expect(modules).toEqual([])
  })
})
