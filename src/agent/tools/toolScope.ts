import type { LLMToolDefinition } from '../../llm/types'

export type WorkingMode = 'chat' | 'plan' | 'agent' | 'autopilot'

const READ_ONLY_TOOLS = new Set([
  'read_file',
  'list_directory',
  'search_codebase',
  'fetch_url',
  'ask_question',
])

export function filterToolsForMode(
  tools: LLMToolDefinition[],
  mode: WorkingMode,
): LLMToolDefinition[] {
  if (mode === 'chat') return []
  if (mode === 'plan') {
    return tools.filter((t) => READ_ONLY_TOOLS.has(t.name))
  }
  return tools
}

export function shouldBypassSandbox(mode: WorkingMode): boolean {
  return mode === 'autopilot'
}
