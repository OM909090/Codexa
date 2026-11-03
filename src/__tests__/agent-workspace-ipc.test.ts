import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ConflictLoopDetector } from '../main/services/ConflictLoopDetector'
import { AgentWorkspaceManager } from '../main/services/AgentWorkspaceManager'
import { GitService } from '../main/services/GitService'
import { CALL_STATUSES } from '@shared/callModel'

/**
 * THE AGENT WORKSPACE WIRING
 *
 * The contract these tests pin down:
 *   1. Every new IPC channel has a preload binding AND a main handler (the
 *      contract-completeness suite enforces the general rule; this pins the
 *      specific set so a rename cannot silently break one of them).
 *   2. The renderer-facing view NEVER carries an absolute filesystem path.
 *   3. The workspace list projects the record's lifecycle into the panel's
 *      stage vocabulary.
 *   4. The loop detector BLOCKS a task that repeats the same structured
 *      failure, and does NOT block on different attempts.
 *   5. A stale patch's message tells the task to RE-READ, not to retry.
 */

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

describe('agent workspace IPC wiring', () => {
  const CHANNELS = [
    'agentWorkspaces',
    'agentWorkspaceReview',
    'agentWorkspaceChecks',
    'agentWorkspacePromote',
    'agentWorkspaceRelease'
  ] as const

  it('every agent-workspace channel has a preload binding', () => {
    const preload = read('../preload/index.ts')
    for (const ch of CHANNELS) {
      expect(preload, `preload is missing ${ch}`).toContain(`IPC.${ch}`)
    }
  })

  it('every agent-workspace channel has a main-process handler', () => {
    const backend = read('../main/backend/ipc.ts')
    for (const ch of CHANNELS) {
      expect(backend, `no handler for ${ch}`).toMatch(new RegExp(`handle\\(IPC\\.${ch}[,)]`))
    }
  })

  it('every agent-workspace channel is declared in the shared contract', () => {
    const ipc = read('../shared/ipc.ts')
    for (const ch of CHANNELS) {
      expect(ipc, `the contract is missing ${ch}`).toContain(`${ch}:`)
    }
  })

  it('the panel is reachable from the swarm surface', () => {
    const panel = read('../renderer/main/views/swarm/SwarmPanel.tsx')
    expect(panel).toContain('WorkspacePanel')
    // The toggle that switches between the live graph and the workspaces.
    expect(panel).toMatch(/surface/)
  })

  it('the renderer view never carries an absolute filesystem path', () => {
    const manager = read('../main/services/AgentWorkspaceManager.ts')
    // The projection must not expose `worktreePath` — the renderer has no use
    // for it, and an absolute path in a renderer payload is exfiltratable.
    const viewFn = manager.slice(manager.indexOf('private toView('), manager.indexOf('private toView(') + 900)
    expect(viewFn).not.toContain('worktreePath')
    expect(viewFn).not.toContain('repositoryRoot')
  })

  it('the shared view type does not mention a path either', () => {
    const types = read('../shared/agentWorkspace.ts')
    expect(types).not.toMatch(/worktreePath|repositoryRoot|absolutePath/)
  })
})

describe('agent workspace view projection', () => {
  it('projects a record into the panel stage vocabulary', () => {
    const manager = new AgentWorkspaceManager(new GitService(), null)
    // No database → the in-memory store. Seed it through the public path.
    const rec = manager as unknown as {
      memory: Map<string, { taskId: string; status: string; branchName: string; baseCommit: string; headCommit: string; createdAt: string; lastActivityAt: string; agentId: string; allowedPaths: string; restrictedPaths: string; notes: string; validationStatus: string }>
    }
    rec.memory.set('x', {
      taskId: 'task-1',
      status: 'integration_pending',
      branchName: 'agent/task-1-abc',
      baseCommit: 'a'.repeat(40),
      headCommit: 'b'.repeat(40),
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      agentId: 'agent-1',
      allowedPaths: 'src/a.ts,src/b.ts',
      restrictedPaths: 'src/core.ts',
      notes: '',
      validationStatus: 'unknown'
    })
    const views = manager.listViews()
    expect(views).toHaveLength(1)
    const v = views[0]!
    expect(v.taskId).toBe('task-1')
    // The stage is the pipeline's vocabulary, not the record's status string.
    expect(v.stage).toBe('changes_ready')
    // The commits are SHORT ids — enough to verify ancestry.
    expect(v.baseCommit).toHaveLength(8)
    expect(v.headCommit).toHaveLength(8)
    // The scope is split into lists.
    expect(v.allowedPaths).toEqual(['src/a.ts', 'src/b.ts'])
    expect(v.restrictedPaths).toEqual(['src/core.ts'])
  })
})

describe('the loop detector, as the runtime uses it', () => {
  it('blocks a task that repeats the SAME structured failure', () => {
    const d = new ConflictLoopDetector()
    const attempt = { kind: 'stale_revision' as const, target: 'a.ts', fingerprint: 'f1', taskId: 't1', at: 1 }
    expect(d.record(attempt).blocked).toBe(false)
    expect(d.record(attempt).blocked).toBe(false)
    const third = d.record(attempt)
    expect(third.blocked).toBe(true)
    expect(third.message).toMatch(/re-read/i)
  })

  it('does NOT block when the fingerprint differs (a different edit each time)', () => {
    const d = new ConflictLoopDetector()
    for (let i = 0; i < 6; i++) {
      const v = d.record({ kind: 'stale_revision' as const, target: 'a.ts', fingerprint: `f${i}`, taskId: 't1', at: i })
      expect(v.blocked).toBe(false)
    }
  })

  it('is attached to the orchestrator so the typed path is guarded', () => {
    const orchestrator = read('../main/agent/Orchestrator.ts')
    expect(orchestrator).toContain('attachLoopDetector')
    // The guard must consult the tool result's STRUCTURED code.
    expect(orchestrator).toContain('STALE_REVISION')
    expect(orchestrator).toContain('FILE_SCOPE_VIOLATION')
  })

  it('is passed to the swarm runner so the parallel path is guarded too', () => {
    const swarm = read('../main/swarm/SwarmService.ts')
    expect(swarm).toContain('loopDetector')
    const runner = read('../main/swarm/AgentRunner.ts')
    expect(runner).toContain('loopDetector')
    // A blocked agent must mark its workspace blocked.
    expect(swarm).toContain('onBlocked')
  })
})

describe('the desktop call contract survives the android rebuild', () => {
  it('the canonical contract still declares every call status', () => {
    // The Android app is being rebuilt; the DESKTOP side of the contract is
    // the source of truth and must not drift while the app is away.
    expect(CALL_STATUSES.length).toBeGreaterThan(0)
    expect(CALL_STATUSES).toContain('requested')
    expect(CALL_STATUSES).toContain('active')
  })
})
