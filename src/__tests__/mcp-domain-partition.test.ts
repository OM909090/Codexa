import { describe, it, expect } from 'vitest'
import {
  mcpSelectorOf,
  normalizeGroups,
  serviceDomainOf,
  toolGroupOf,
  toolVisibleForGroups
} from '../main/agent/tools/toolGroups'
import { mcpToolDomain, MCP_DOMAIN_PARTITION_THRESHOLD } from '../main/agent/mcp/McpService'

/**
 * MCP DOMAIN PARTITIONING
 * ───────────────────────
 * A Google Workspace MCP server with ~83 tools shipped ~83k tokens of JSON
 * schema on every step once `load_tools(["mcp"])` fired. These tests pin the
 * partitioning contract: domain inference from the tool name, the
 * `mcp:<server>[:<domain>]` selectors, and the visibility rule (a partitioned
 * server's tools admit ONLY by explicit selector — blanket `mcp` never floods).
 *
 * The split-server halves below pin the follow-up fix: the two big Workspace
 * servers were split into twelve per-service servers (`ws-gmail`, `ws-drive`,
 * …), each small enough to dodge the count threshold — so each opts into
 * `explicitLoad` and stays behind its explicit selector. Without that, twelve
 * small servers would re-flood the catalog the split just drained.
 */

describe('mcpToolDomain — domain inference from the tool name', () => {
  it('takes the prefix before the first underscore', () => {
    expect(mcpToolDomain('calendar_list_events')).toBe('calendar')
    expect(mcpToolDomain('gmail_send_message')).toBe('gmail')
    expect(mcpToolDomain('drive_list_files')).toBe('drive')
  })

  it('falls back to general for degenerate names', () => {
    expect(mcpToolDomain('listfiles')).toBe('general')
    expect(mcpToolDomain('')).toBe('general')
    expect(mcpToolDomain('_private')).toBe('general')
  })

  it('lowercases the domain', () => {
    expect(mcpToolDomain('Calendar_List')).toBe('calendar')
  })

  it('prefers a Workspace service token over the verb-first prefix', () => {
    // workspace-mcp v2 names tools VERB-first, so the legacy prefix rule would
    // yield ~25 verb buckets (`search`, `get`, `manage`…). The service token
    // recovers the real partition instead.
    expect(mcpToolDomain('search_gmail_messages')).toBe('gmail')
    expect(mcpToolDomain('create_calendar')).toBe('calendar')
    expect(mcpToolDomain('modify_sheet_values')).toBe('sheets')
    expect(mcpToolDomain('search_drive_files')).toBe('drive')
    expect(mcpToolDomain('get_events')).toBe('calendar')
    expect(mcpToolDomain('list_docs_in_folder')).toBe('docs')
    expect(mcpToolDomain('manage_script_project')).toBe('appscript')
  })

  it('leaves the one shared auth helper in general (not a service domain)', () => {
    // `start_google_auth` is one tool the owner runs once — not a shelf worth
    // loading — so it must NOT match any service token.
    expect(serviceDomainOf('start_google_auth')).toBeUndefined()
    expect(mcpToolDomain('start_google_auth')).toBe('start')
  })
})

describe('partition threshold', () => {
  it('is 25 — an 83-tool server partitions, a small one does not', () => {
    expect(MCP_DOMAIN_PARTITION_THRESHOLD).toBe(25)
    expect(83 > MCP_DOMAIN_PARTITION_THRESHOLD).toBe(true)
  })
})

describe('mcpSelectorOf — server + domain off a registered name', () => {
  it('splits mcp__<server>__<tool>', () => {
    expect(mcpSelectorOf('mcp__workspace__calendar_list_events')).toEqual({ server: 'workspace', domain: 'calendar' })
  })

  it('resolves verb-first Workspace tools to their service, not the verb', () => {
    expect(mcpSelectorOf('mcp__workspace-mcp__search_gmail_messages')).toEqual({ server: 'workspace-mcp', domain: 'gmail' })
    expect(mcpSelectorOf('mcp__ws-drive__search_drive_files')).toEqual({ server: 'ws-drive', domain: 'drive' })
  })

  it('returns undefined for non-MCP names', () => {
    expect(mcpSelectorOf('read_file')).toBeUndefined()
    expect(mcpSelectorOf('mcp__browseros__navigate')).toBeDefined() // still namespaced
  })
})

describe('normalizeGroups — MCP domain selectors survive normalization', () => {
  it('accepts mcp:<server> and mcp:<server>:<domain>', () => {
    expect(normalizeGroups(['mcp', 'mcp:workspace', 'mcp:workspace:calendar'])).toEqual([
      'mcp',
      'mcp:workspace',
      'mcp:workspace:calendar'
    ])
  })

  it('still rejects unknown groups', () => {
    expect(normalizeGroups(['desktop', 'mcp:'])).toEqual([])
  })
})

describe('toolVisibleForGroups — partitioned servers never flood on blanket mcp', () => {
  const partitioned = new Set(['workspace'])
  const tool = 'mcp__workspace__calendar_list_events'

  it('toolGroupOf still reports mcp (menus/counts keep working)', () => {
    expect(toolGroupOf(tool)).toBe('mcp')
  })

  it('blanket mcp does NOT admit a partitioned server tool', () => {
    expect(toolVisibleForGroups(tool, new Set(['mcp']), 'assistant', partitioned)).toBe(false)
  })

  it('an explicit domain selector admits it', () => {
    expect(toolVisibleForGroups(tool, new Set(['mcp:workspace:calendar']), 'assistant', partitioned)).toBe(true)
  })

  it('an explicit whole-server selector admits every domain', () => {
    expect(toolVisibleForGroups(tool, new Set(['mcp:workspace']), 'assistant', partitioned)).toBe(true)
    expect(
      toolVisibleForGroups('mcp__workspace__gmail_send', new Set(['mcp:workspace']), 'assistant', partitioned)
    ).toBe(true)
  })

  it('a sibling domain selector does NOT admit another domain', () => {
    expect(toolVisibleForGroups(tool, new Set(['mcp:workspace:gmail']), 'assistant', partitioned)).toBe(false)
  })

  it('without a partition set, legacy blanket behavior applies (nothing vanishes)', () => {
    expect(toolVisibleForGroups(tool, new Set(['mcp']), 'assistant')).toBe(true)
    expect(toolVisibleForGroups(tool, new Set(['mcp']), 'assistant', new Set())).toBe(true)
  })

  it('a SMALL server keeps blanket behavior even with a partition set present', () => {
    expect(toolVisibleForGroups('mcp__tiny__do_thing', new Set(['mcp']), 'assistant', partitioned)).toBe(true)
  })
})

describe('toolVisibleForGroups — split Workspace servers stay quiet until named', () => {
  // The twelve per-service splits (`ws-gmail`, `ws-drive`, …) are small enough
  // to dodge the count threshold, so each opts into explicitLoad and lands in
  // the partition set anyway. Same visibility rule as a big server: blanket
  // `mcp` never floods, an explicit selector admits.
  const partitioned = new Set(['workspace-mcp', 'ws-gmail', 'ws-drive'])

  it('a split server tool needs its explicit selector even though it is small', () => {
    expect(toolVisibleForGroups('mcp__ws-gmail__search_gmail_messages', new Set(['mcp']), 'assistant', partitioned)).toBe(
      false
    )
    expect(
      toolVisibleForGroups('mcp__ws-gmail__search_gmail_messages', new Set(['mcp:ws-gmail']), 'assistant', partitioned)
    ).toBe(true)
  })

  it('naming one split server does NOT admit a sibling', () => {
    expect(
      toolVisibleForGroups('mcp__ws-drive__search_drive_files', new Set(['mcp:ws-gmail']), 'assistant', partitioned)
    ).toBe(false)
  })

  it('the legacy big id and the split ids gate independently', () => {
    expect(
      toolVisibleForGroups('mcp__workspace-mcp__search_gmail_messages', new Set(['mcp:ws-gmail']), 'assistant', partitioned)
    ).toBe(false)
    expect(
      toolVisibleForGroups('mcp__workspace-mcp__search_gmail_messages', new Set(['mcp:workspace-mcp']), 'assistant', partitioned)
    ).toBe(true)
  })
})

/**
 * The ENGINE-group exemption.
 *
 * Cua Driver grew past the partition threshold (36 tools after the deny
 * policy), so its tools became domain-partitioned. The documented flow is
 * `load_tools(["computer"])` → `computer_use_start` → drive — but the partition
 * then HID every driving tool behind `mcp:cua-driver`, so an agent that
 * followed the instructions could start the driver and then not see a single
 * one of its tools. The engine group is the way to load an engine, so the
 * partition must not apply to it.
 */
describe('engine groups load their own engine even when the server is partitioned', () => {
  const partitioned = new Set(['cua-driver', 'browseros', 'remotion-studio', 'ws-gmail'])

  it('the computer group admits the Cua Driver tools', () => {
    for (const tool of [
      'mcp__cua-driver__list_windows',
      'mcp__cua-driver__get_window_state',
      'mcp__cua-driver__click',
      'mcp__cua-driver__run_steps',
      'mcp__cua-driver__get_guide'
    ]) {
      expect(toolVisibleForGroups(tool, new Set(['computer']), 'code', partitioned), tool).toBe(true)
    }
  })

  it('the browser and video groups admit their own engines', () => {
    expect(toolVisibleForGroups('mcp__browseros__navigate', new Set(['browser']), 'code', partitioned)).toBe(true)
    expect(
      toolVisibleForGroups('mcp__remotion-studio__render', new Set(['video']), 'code', partitioned)
    ).toBe(true)
  })

  it('the exemption does NOT leak into another group or into blanket mcp', () => {
    // The partition's whole job: blanket `mcp` must not flood the catalog.
    expect(toolVisibleForGroups('mcp__cua-driver__click', new Set(['mcp']), 'code', partitioned)).toBe(false)
    // And the browser group must not admit the desktop driver.
    expect(toolVisibleForGroups('mcp__cua-driver__click', new Set(['browser']), 'code', partitioned)).toBe(false)
    // A NON-engine partitioned server keeps the old rule exactly.
    expect(toolVisibleForGroups('mcp__ws-gmail__search_gmail_messages', new Set(['computer']), 'code', partitioned)).toBe(
      false
    )
  })

  it('a non-partitioned engine server behaves as before', () => {
    expect(toolVisibleForGroups('mcp__cua-driver__click', new Set(['computer']), 'code', new Set())).toBe(true)
  })
})
