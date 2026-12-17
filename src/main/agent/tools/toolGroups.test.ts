import test from 'node:test'
import assert from 'node:assert/strict'
import Module from 'node:module'

type ModuleLoader = (req: string, parent: unknown, isMain: boolean) => unknown
const moduleInternals = Module as unknown as { _load: ModuleLoader }
const origLoad = moduleInternals._load
moduleInternals._load = function (req: string, parent: unknown, isMain: boolean): unknown {
  if (req === '@shared/types') {
    return {
      WORKSPACE_IDS: ['assistant', 'code', 'telegram', 'whatsapp'],
      BROWSER_WORKSPACE_IDS: ['assistant', 'code', 'telegram']
    }
  }
  if (req === '@shared/untrusted') return { frameUntrusted: (_k: string, s: string) => s }
  return origLoad.call(this, req, parent, isMain)
}

test('toolGroups maps dedicated team, memory, extras, and core tools accurately', async () => {
  const tg = await import('./toolGroups')

  // Dedicated 'team' group keeps Collaborative Mode lean
  for (const name of [
    'spawn_subagents',
    'launch_collaborative_team',
    'check_subagents',
    'message_subagents',
    'resume_subagents',
    'stop_subagents',
    'set_team_budget'
  ]) {
    assert.equal(tg.toolGroupOf(name), 'team', `${name} should belong to team group`)
    assert.equal(tg.isCoreTool(name), false)
  }

  // Dedicated 'memory' group holds heavy structural librarian tools
  for (const name of [
    'create_book',
    'add_chapter',
    'supersede_fact',
    'open_branch',
    'review_branches',
    'resolve_branch',
    'restructure_chapter',
    'publish_shared_note'
  ]) {
    assert.equal(tg.toolGroupOf(name), 'memory', `${name} should belong to memory group`)
    assert.equal(tg.isCoreTool(name), false)
  }

  // Everyday recall/filing stays in CORE
  for (const name of ['search_memory', 'read_memory_book', 'remember_fact', 'update_notes', 'get_source', 'read_file']) {
    assert.equal(tg.toolGroupOf(name), null, `${name} should remain a core tool`)
    assert.equal(tg.isCoreTool(name), true)
  }

  // Heavy optional tools live in extras
  for (const name of ['verify_knowledge', 'knowledge_neighbors', 'transcribe_audio', 'synthesize_speech', 'request_human_voice_call', 'report_issue', 'schedule_wake']) {
    assert.equal(tg.toolGroupOf(name), 'extras', `${name} should belong to extras group`)
  }
})

test('LAZY_GROUPS menu lines stay compact (<= 120 chars) and exclude engine servers from MCP selectors', async () => {
  const tg = await import('./toolGroups')

  for (const g of tg.LAZY_GROUPS) {
    assert.ok(g.label.trim().length > 0, `${g.id} label must be non-empty`)
    assert.ok(g.summary.trim().length > 0, `${g.id} summary must be non-empty`)
    assert.ok(g.summary.length <= 120, `${g.id} summary (${g.summary.length}) must be <= 120 chars`)
  }

  const selectors = tg.collectMcpSelectors([
    'mcp__browseros__click',
    'mcp__cua-driver__list_windows',
    'mcp__remotion-studio__render_reel',
    'mcp__github__create_issue',
    'mcp__github__list_prs',
    'mcp__workspace-mcp__send_gmail_message'
  ])
  assert.ok(!selectors.some((s) => s.includes('browseros')), 'browseros must not duplicate in MCP selectors')
  assert.ok(!selectors.some((s) => s.includes('cua-driver')), 'cua-driver must not duplicate in MCP selectors')
  assert.ok(!selectors.some((s) => s.includes('remotion-studio')), 'remotion-studio must not duplicate in MCP selectors')
  assert.ok(selectors.includes('mcp:github'), 'generic github MCP server should be selectable')
  assert.ok(selectors.includes('mcp:workspace-mcp:gmail'), 'domain-split workspace-mcp gmail should be selectable')

  const def = tg.loadToolsDefinitionFor(['browser', 'team', 'memory'])
  assert.equal(def.function.name, tg.LOAD_TOOLS_NAME)
  const desc = def.function.description
  assert.ok(desc.includes('• team —'))
  assert.ok(desc.includes('• memory —'))
  assert.ok(!desc.includes('• video'))
})

test('composeSystemPrompt stays well under 40 KB across all 4 workspaces and strips workstation bloat for subagents', async () => {
  const sp = await import('../context/systemPrompt')
  const tg = await import('./toolGroups')

  for (const ws of ['assistant', 'code', 'telegram', 'whatsapp'] as const) {
    const full = sp.composeSystemPrompt({
      workspace: ws,
      voice: false,
      island: false,
      cwd: '/project',
      vision: 'yes',
      compact: false,
      agentPrivateDir: '/agent/private',
      agentSharedDir: '/agent/shared'
    }).stable
    const compact = sp.composeSystemPrompt({
      workspace: ws,
      voice: false,
      island: false,
      cwd: '/project',
      vision: 'yes',
      compact: true,
      agentPrivateDir: '/agent/private',
      agentSharedDir: '/agent/shared'
    }).stable

    assert.ok(full.length <= 22_000, `${ws} full prompt should stay lean (got ${full.length} bytes)`)
    assert.ok(compact.length < full.length, `${ws} compact prompt must be smaller than full`)
    for (const g of tg.LAZY_GROUPS) {
      assert.ok(full.includes(`${g.id} (${g.label})`), `${ws} must disclose ${g.id} (${g.label})`)
    }
  }

  const subagent = sp.composeSystemPrompt({
    workspace: 'code',
    voice: false,
    island: false,
    cwd: '/project',
    vision: 'yes',
    teamBlock: '<team_member>Worker task</team_member>',
    agentPrivateDir: '/agent/private',
    agentSharedDir: '/agent/shared'
  }).stable

  assert.ok(subagent.length <= 13_000, `Subagent prompt should be lean (got ${subagent.length} bytes)`)
  assert.ok(subagent.includes('<safety_floor>'))
  assert.ok(subagent.includes('<tool_use>'))
  assert.ok(subagent.includes('<team_member>'))
  assert.ok(!subagent.includes('<conduct>'), 'Subagents should omit end-user conduct')
  assert.ok(!subagent.includes('<device_control>'), 'Subagents should omit workstation device control')
  assert.ok(!subagent.includes('<agent_network>'), 'Subagents should omit cross-workspace relay')
})
