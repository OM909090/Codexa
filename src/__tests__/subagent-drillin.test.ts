import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * SUBAGENT DRILL-IN SESSION — structural lock.
 *
 * A subagent runs in its own context and keeps its own transcript, but the only
 * way to see it was one collapsed row in the parent timeline: you could tell an
 * agent existed and steer it blind, but not read what it had done. With several
 * agents in flight that made the work unreviewable.
 *
 * `SubAgentSession` is the drill-in that fixes it, and it deliberately reuses the
 * contract that already existed (`getSwarmTrace` seeds, `swarm:event` `trace`
 * streams, `steerSwarmAgent` is the input channel) rather than adding a mechanism.
 *
 * These are STRUCTURAL assertions read from source, matching the convention used
 * by `ui-preservation.test.ts`: the renderer surfaces reach the preload bridge at
 * module scope and this vitest env is node (no jsdom), so they cannot be mounted.
 * The robust signal that the wiring is intact is that the component still imports
 * and INVOKES its live hooks — a swap to placeholder data necessarily removes
 * those calls.
 */

function src(rel: string): string {
  return readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')
}

const session = src('renderer/main/components/SubAgentSession.tsx')
const list = src('renderer/main/components/MessageList.tsx')
const css = src('renderer/main/components/MessageList.css')
const store = src('renderer/main/hooks/useDrillIn.ts')

describe('SubAgentSession — bound to the LIVE swarm contract', () => {
  it('seeds + streams the agent’s own transcript through the existing hooks', () => {
    expect(session).toMatch(/useSwarm\s*\(/)
    expect(session).toMatch(/useAgentTrace\s*\(\s*agentId/)
  })

  it('routes the composer to THIS agent (steer), never the master session', () => {
    // The scoped input is the whole point: typing here must reach the subagent.
    expect(session).toMatch(/actions\.steer\s*\(\s*agentId/)
    // It must NOT start a master-session turn from inside the drill-in.
    expect(session).not.toMatch(/startChat|chat\.start|sendMessage\(/)
  })

  it('renders the directory-style breadcrumb that mirrors the agent data layout', () => {
    expect(session).toContain('cdx-sas__crumbs')
    expect(session).toMatch(/main<\/span>|>main</)
    expect(session).toMatch(/cdx-sas__crumb--self/)
  })

  it('offers Back, and Escape as the same gesture', () => {
    expect(session).toMatch(/onBack/)
    expect(session).toMatch(/'Escape'/)
  })

  it('keeps the input live after the agent settles, because sending RESUMES it', () => {
    // This replaces the original rule ("disable once settled"). It was the right
    // call while a settled agent genuinely could not act again — but that is now
    // the moment the owner has read the result and wants to ask one more thing,
    // and `SwarmService.steer` answers it by starting a fresh turn. So the gate is
    // "does the runtime still know this agent", NOT "has it finished".
    expect(session).toMatch(/const canSteer = !!agent\b/)
    expect(session).not.toMatch(/canSteer\s*=\s*!!agent\s*&&\s*!settled/)
    // …and the placeholder must say so, or a resume looks like a no-op.
    expect(session).toMatch(/resumes it/)
  })

  it('only goes inert when the agent is not in the runtime at all', () => {
    // The one honest dead end: its run was cleared or replaced, so there is
    // nothing left to address. The recorded transcript is still shown.
    expect(session).toMatch(/no longer loaded/)
  })

  it('discards rejections through the sanctioned counted helper', () => {
    expect(session).toMatch(/swallow\(err/)
  })
})

describe('MessageList — hosts the drill-in for EVERY workspace', () => {
  it('renders SubAgentSession in place of the timeline when an agent is open', () => {
    // Hosted in the SHARED transcript component, so no workspace view or route
    // has to change for all five surfaces to get it.
    expect(list).toMatch(/import \{ SubAgentSession \}/)
    expect(list).toMatch(/<SubAgentSession[\s\S]{0,200}onBack=/)
  })

  it('makes the subagent path a real control that opens its session', () => {
    expect(list).toMatch(/onOpen\?\.\(item\.subAgentId\)/)
    expect(list).toMatch(/onOpenSubAgent/)
  })

  it('drives the drill-in through the SHARED store, not local state', () => {
    // The open-state was lifted into useDrillIn so the workspace view can hide its
    // own composer while a subagent is open (the double-composer fix). MessageList
    // must read+write that store rather than owning localStorage itself.
    expect(list).toMatch(/useDrillIn\(workspaceId\)/)
    expect(list).toMatch(/setDrillIn\(workspaceId,/)
  })

  it('persists the open agent per workspace so a reload returns to it', () => {
    // Persistence now lives in the shared store.
    expect(store).toMatch(/codexa\.openSubAgent\./)
    expect(store).toMatch(/localStorage\.(get|set|remove)Item/)
  })

  it('binds Back to clearing the open agent', () => {
    expect(list).toMatch(/onBack=\{\(\) => openSubAgent\(null\)\}/)
  })

  it('never leaves a bare catch around the storage access', () => {
    // The repo's lint guard: an unbindable catch can never be made loud later.
    expect(store).not.toMatch(/\}\s*catch\s*\{/)
  })
})

describe('SubAgentSession — renders like the MAIN chat, not a bespoke view', () => {
  it('folds the trace into the shared timeline model', () => {
    // The bespoke flat row (raw text, no tool detail, no markdown) is what made
    // the drill-in "look totally different". It must go through foldSubAgentTrace.
    expect(session).toMatch(/foldSubAgentTrace/)
  })

  it('reuses the main chat renderers (thinking, tools, notices, markdown)', () => {
    expect(session).toMatch(/from '\.\/MessageList'/)
    expect(session).toMatch(/Thinking/)
    expect(session).toMatch(/ToolRow/)
    expect(session).toMatch(/Markdown/)
  })

  it('makes the task prompt collapsible', () => {
    expect(session).toMatch(/cdx-sas__task-toggle/)
    expect(session).toMatch(/taskOpen/)
  })

  it('renders the report as Markdown, not raw text', () => {
    expect(session).toMatch(/agent\.summary/)
    expect(session).toMatch(/<Markdown>\{agent\.summary\}<\/Markdown>/)
  })

  it('shows the agent’s own live progress by the composer', () => {
    expect(session).toMatch(/ProgressStrip/)
    expect(session).toMatch(/agent\.steps/)
    expect(session).toMatch(/formatTokens/)
  })

  it('persists the composer draft per agent so nothing is lost on Back', () => {
    expect(session).toMatch(/codexa\.subagentDraft\./)
  })

  it('lets ToolRow show a pre-computed label for trace-sourced tools', () => {
    // The subagent trace has no structured input; the fold hands the card a
    // ready "verb + target" label instead of re-deriving one. The card lives
    // in ToolCard.tsx (extracted from MessageList so every surface renders one
    // component); MessageList re-exports it for existing importers.
    const card = src('renderer/main/components/ToolCard.tsx')
    expect(card).toMatch(/item\.label \?\? describeTool/)
    expect(list).toMatch(/from '\.\/ToolCard'/)
    expect(list).toMatch(/export \{ ToolCard, ToolRow \}/)
  })
})

describe('MessageList — subagents stay reachable after a restart', () => {
  it('lists the session’s subagents from the database, not from live events', () => {
    // A restored timeline is rebuilt from persisted MESSAGES, which contain no
    // agent events — so without a durable list the subagents existed on disk
    // (session row, transcript, thinking) with nothing to navigate to them.
    expect(list).toMatch(/useSubAgentSessions/)
    expect(list).toMatch(/cdx-subroster/)
  })

  it('shows only agents that are not already live rows, so none appears twice', () => {
    expect(list).toMatch(/live\.add\(item\.subAgentId\)/)
    expect(list).toMatch(/!live\.has\(s\.agentId\)/)
  })

  it('opens the same drill-in from the roster as from a timeline row', () => {
    expect(list).toMatch(/openSubAgent\(s\.agentId \?\? null\)/)
  })

  it('keeps the inline row promptable in every state', () => {
    // The inline row's input used to be hidden for terminal states, which removed
    // it exactly when the result had just been read.
    expect(list).toMatch(/resumes it/)
    expect(list).not.toMatch(/\{canPrompt && \(/)
  })
})

describe('drill-in styling stays usable', () => {
  it('resets the path button so it does not break the single-line row', () => {
    expect(css).toMatch(/button\.cdx-sa__path/)
    expect(css).toMatch(/appearance:\s*none/)
  })

  it('gives the drill-in container full height for its own scrolling', () => {
    // SubAgentSession manages its own header / scrolling trace / composer, which
    // only works if the host column is a full-height flex container.
    expect(css).toMatch(/\.cdx-msglist--subagent/)
  })
})


describe('every chat view suppresses its own composer while drilled in', () => {
  // The double-composer bug: the drill-in renders a scoped composer inside the
  // stream, but each view's master composer is a SIBLING that kept rendering. Each
  // view must consult the shared drill-in store and gate its composer on it.
  const views = {
    Dashboard: 'renderer/main/views/Dashboard.tsx',
    CodeWorkspace: 'renderer/main/views/CodeWorkspace.tsx',
    TelegramView: 'renderer/main/views/TelegramView.tsx'
  } as const

  for (const [name, path] of Object.entries(views)) {
    it(`${name} reads the drill-in store and gates its composer`, () => {
      const code = src(path)
      expect(code).toMatch(/useDrillIn\(/)
      expect(code).toMatch(/subOpen/)
      // The composer render must be guarded by the drill-in flag.
      expect(code).toMatch(/!subOpen && \(/)
    })
  }
})
