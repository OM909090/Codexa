// src/types/chat.ts
// Working modes the chat panel can be in. These are surfaced to the user as
// four distinct buttons in the chat input toolbar and translated to the
// appropriate tool-scope + sandbox policy in the backend.
//
// - chat:     no tool use, plain conversation
// - plan:     read-only tools only (read_file, list_directory, search_codebase,
//             fetch_url) — the agent is expected to come back with a structured
//             plan instead of mutating anything on disk
// - agent:    full read + write + run tools with the normal ToolSandbox in
//             effect (commands must stay inside the project root, dangerous
//             patterns are blocked)
// - autopilot: same tool set as agent but the ToolSandbox is bypassed entirely
//              so the agent can run any command and touch any path. The model
//              is explicitly told it is operating without safety rails so it
//              can make risky decisions on its own.
export type ChatMode = 'chat' | 'plan' | 'agent' | 'autopilot'

export const CHAT_MODES: {
  key: ChatMode
  label: string
  icon: string
  hint: string
}[] = [
  { key: 'chat',      label: 'Chat',      icon: '💬', hint: 'No tools, just a plain conversation' },
  { key: 'plan',      label: 'Plan',      icon: '🗺️', hint: 'Read-only — agent inspects the project and returns a plan, no writes' },
  { key: 'agent',     label: 'Agent',     icon: '🤖', hint: 'Full read + write + run with the safe sandbox in effect' },
  { key: 'autopilot', label: 'Autopilot', icon: '🚀', hint: 'No restrictions — risky commands, writes outside the project, all allowed' },
]
