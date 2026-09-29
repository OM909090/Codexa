import { describe, it, expect } from 'vitest'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import {
  toolGroupOf,
  isCoreTool,
  toolVisibleForGroups,
  normalizeGroups,
  createToolLoaderTools,
  LOAD_TOOLS_NAME
} from '../main/agent/tools/toolGroups'
import type { Tool, ToolDefinition } from '../main/agent/types'

/**
 * Lazy tool-group disclosure — the token lever.
 *
 * The full tool catalog (~20k+ tokens of JSON schema) used to ship on EVERY
 * ReAct step. These tests pin the fix: only CORE tools are offered by default,
 * heavy groups are gated behind `load_tools`, and — critically — a mis-tag can
 * never make a core tool vanish (unknown ⇒ core).
 */

const tool = (name: string): Tool => ({
  name,
  description: `desc for ${name}`,
  inputSchema: { type: 'object', properties: {} },
  workspaces: 'all',
  destructive: false,
  run: async () => ({ text: 'ok' })
})

const names = (defs: unknown[]): string[] => (defs as ToolDefinition[]).map((d) => d.function.name)

describe('toolGroupOf — heavy families are grouped, everything else is core', () => {
  it('maps the prefix families to their lazy group', () => {
    expect(toolGroupOf('browser_navigate')).toBe('browser')
    expect(toolGroupOf('remotion_start')).toBe('video')
    expect(toolGroupOf('mcp__remotion-studio__render_reel')).toBe('video')
    expect(toolGroupOf('computer_use_start')).toBe('computer')
    expect(toolGroupOf('swarm_dispatch')).toBe('swarm')
    expect(toolGroupOf('mcp__github__create_issue')).toBe('mcp')
  })

  it('maps the explicit document/extras members', () => {
    expect(toolGroupOf('create_pdf')).toBe('documents')
    expect(toolGroupOf('whiteboard_draw')).toBe('documents')
    expect(toolGroupOf('schedule_wake')).toBe('extras')
    expect(toolGroupOf('knowledge_neighbors')).toBe('extras')
  })

  it('treats the reliability-critical + unknown tools as CORE (never gated)', () => {
    for (const n of [
      'read_file', 'write_file', 'edit_file', 'list_dir', 'search_files', 'search_workspace',
      'run_command', 'parallel_web_search', 'web_extract', 'search_knowledge', 'remember',
      'write_todos', 'find_skills', 'load_skill', 'message_agent', 'send_file',
      'telegram_send_media', 'whatsapp_send_message', 'some_future_tool'
    ]) {
      expect(toolGroupOf(n), n).toBeNull()
      expect(isCoreTool(n), n).toBe(true)
    }
    // load_tools itself is always core.
    expect(isCoreTool(LOAD_TOOLS_NAME)).toBe(true)
  })
})

describe('toolVisibleForGroups — the gating predicate', () => {
  it('undefined groups = no gating (full catalog for subagents/tests)', () => {
    expect(toolVisibleForGroups('remotion_start', undefined)).toBe(true)
    expect(toolVisibleForGroups('browser_navigate', undefined)).toBe(true)
  })
  it('empty set = CORE only', () => {
    const none = new Set<string>()
    expect(toolVisibleForGroups('read_file', none)).toBe(true)
    expect(toolVisibleForGroups('swarm_dispatch', none)).toBe(false)
    expect(toolVisibleForGroups('remotion_start', none)).toBe(false)
  })
  it('a group in the set unlocks exactly that group', () => {
    const g = new Set(['browser'])
    expect(toolVisibleForGroups('browser_navigate', g)).toBe(true)
    expect(toolVisibleForGroups('remotion_start', g)).toBe(false)
    expect(toolVisibleForGroups('read_file', g)).toBe(true) // core always
  })
})

describe('normalizeGroups — only known group ids, deduped', () => {
  it('keeps known ids and drops junk', () => {
    expect(normalizeGroups(['browser', 'video', 'nonsense'])).toEqual(['browser', 'video'])
    expect(normalizeGroups('video')).toEqual(['video'])
    expect(normalizeGroups(['BROWSER', 'browser'])).toEqual(['browser'])
    expect(normalizeGroups(undefined)).toEqual([])
    expect(normalizeGroups(42)).toEqual([])
    // Retired with the Content Studio — no longer a group.
    expect(normalizeGroups(['publishing'])).toEqual([])
  })
})

describe('ToolRegistry.listFor — lazy gating end to end', () => {
  const registry = new ToolRegistry()
  registry.registerAll([
    tool('read_file'),
    tool('run_command'),
    tool('browser_navigate'),
    tool('browser_click'),
    tool('remotion_start'),
    ...createToolLoaderTools()
  ])

  it('with no groups arg, returns the FULL catalog (backward compatible)', () => {
    const all = names(registry.listFor('code'))
    expect(all).toContain('browser_navigate')
    expect(all).toContain('remotion_start')
  })

  it('with an empty set, returns CORE only (+ load_tools) — the lean baseline', () => {
    const lean = names(registry.listFor('code', new Set()))
    expect(lean).toContain('read_file')
    expect(lean).toContain('run_command')
    expect(lean).toContain(LOAD_TOOLS_NAME)
    expect(lean).not.toContain('browser_navigate')
    expect(lean).not.toContain('remotion_start')
  })

  it('activating a group unlocks exactly that group, core stays', () => {
    const withBrowser = names(registry.listFor('code', new Set(['browser'])))
    expect(withBrowser).toContain('browser_navigate')
    expect(withBrowser).toContain('browser_click')
    expect(withBrowser).toContain('read_file') // core
    expect(withBrowser).not.toContain('remotion_start') // other group still gated
  })
})

import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService } from '../main/contracts'

/**
 * A provider that RECORDS the tool names offered on each stream call, then on
 * the first call emits a `load_tools(["browser"])` tool call and on later calls
 * just ends the turn. Lets the test observe the catalog BEFORE and AFTER the
 * agent loads a group.
 */
function recordingProvider(offered: string[][]): IProviderService {
  let call = 0
  return {
    listModels: async () => [],
    modelVision: () => 'unknown' as const,
    contextWindowFor: () => 128_000,
    stream: async function* (_messages: unknown, tools: unknown) {
      offered.push((tools as ToolDefinition[]).map((d) => d.function.name))
      call++
      if (call === 1) {
        yield { type: 'tool_use', toolId: 'c1', toolName: LOAD_TOOLS_NAME }
        yield { type: 'tool_input', toolId: 'c1', inputJson: JSON.stringify({ groups: ['browser'] }) }
        yield { type: 'stop' }
      } else {
        yield { type: 'text', text: 'done' }
        yield { type: 'stop' }
      }
    }
  } as unknown as IProviderService
}

describe('Orchestrator — load_tools widens the next step catalog', () => {
  it('offers CORE only first, then the browser group after load_tools', async () => {
    const registry = new ToolRegistry()
    registry.registerAll([tool('read_file'), tool('browser_navigate'), ...createToolLoaderTools()])
    const offered: string[][] = []
    const orch = new Orchestrator(recordingProvider(offered), registry, new EventBus())

    await orch.run({
      taskId: 't-lazy',
      workspace: 'code',
      prompt: 'open example.com in the browser',
      signal: new AbortController().signal
    })

    expect(offered.length).toBeGreaterThanOrEqual(2)
    // Step 0 — lean baseline: core + load_tools, but NOT the browser group.
    expect(offered[0]).toContain('read_file')
    expect(offered[0]).toContain(LOAD_TOOLS_NAME)
    expect(offered[0]).not.toContain('browser_navigate')
    // Step 1 — after the agent called load_tools(["browser"]) the group is live.
    expect(offered[1]).toContain('browser_navigate')
    expect(offered[1]).toContain('read_file') // core still there
  })
})
