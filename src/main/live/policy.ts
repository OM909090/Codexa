import type { LiveGrant } from './events'

/**
 * LIVE RUNTIME — who may call what.
 *
 * Two roles run through the same Orchestrator loop:
 *
 *  • the MAIN voice assistant — it holds the conversation. It answers from
 *    memory and quick lookups, launches apps, and DELEGATES anything that takes
 *    real work. It never drives the browser/desktop or edits files itself: a
 *    spoken turn that blocks on a 40-second browser session is a dead
 *    conversation, and the whole point of the runtime is that the main never
 *    waits.
 *
 *  • a WORKER (a delegated background task) — it does the work, on autopilot, in
 *    a sandbox. It never talks to the owner, never writes durable owner memory,
 *    never spawns more workers, and reaches the owner only through `ask_parent`.
 *
 * The lists are enforced twice: the Orchestrator offers only allowed tools, AND
 * refuses a call to anything else at execution time (a model can name a tool it
 * was never offered).
 */

/** Tools that exist only for live runs. Hidden from — and refused in — every
 *  ordinary typed turn. */
export const LIVE_MAIN_TOOLS: ReadonlySet<string> = new Set([
  'delegate_task',
  'check_tasks',
  'answer_subagent',
  'steer_task',
  'cancel_task',
  'open_app'
])
export const LIVE_WORKER_TOOLS: ReadonlySet<string> = new Set(['report_progress', 'ask_parent'])

export function isLiveOnlyTool(name: string): boolean {
  return LIVE_MAIN_TOOLS.has(name) || LIVE_WORKER_TOOLS.has(name)
}

/**
 * The main voice assistant's direct tools: memory and knowledge, quick web and
 * read-only file lookups, the live task controls, and launching an app. A fixed
 * allowlist (not lazy groups) — the main needs `remember_owner`/`forget` without
 * a `load_tools` round trip, and must not be able to load a device group at all.
 */
export const MAIN_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  // live task control
  ...LIVE_MAIN_TOOLS,
  // memory — the main is the one that talks to the owner, so it is the one that remembers
  'remember',
  'forget',
  'remember_owner',
  'remember_contact',
  'recall',
  'search_knowledge',
  'knowledge_query',
  'knowledge_recent',
  'knowledge_workspace',
  'knowledge_neighbors',
  'read_notes',
  'update_notes',
  // quick lookups
  'parallel_web_search',
  'web_extract',
  'read_file',
  'list_dir',
  'search_files',
  // a reminder for later is conversation, not work
  'schedule_wake'
])

/** Worker tools that are never available, whatever the grants. */
const WORKER_NEVER: ReadonlySet<string> = new Set([
  ...LIVE_MAIN_TOOLS,
  // the owner is reached through ask_parent only
  'ask_questions',
  // durable OWNER memory is the main assistant's job
  'remember',
  'forget',
  'remember_owner',
  'remember_contact',
  'remember_coding_style',
  'save_recipe',
  // no recursion: a worker does not spawn workers or relay to other workspaces
  'message_agent',
  // no scheduling future runs from a background task
  'schedule_wake',
  // installing software is an owner decision
  'install_mcp_server',
  'install_marketplace_skill',
  'install_skill_repo',
  // opening files in desktop apps is a desktop action
  'open_file'
])

const MESSAGING_TOOLS: ReadonlySet<string> = new Set([
  'whatsapp_send_message',
  'whatsapp_send_media',
  'whatsapp_send_status',
  'whatsapp_find_contact',
  'whatsapp_group_info',
  'telegram_send_message',
  'telegram_send_media',
  'send_file'
])

function isSwarmTool(name: string): boolean {
  return name.startsWith('swarm_')
}

function isComputerTool(name: string): boolean {
  return name.startsWith('computer_use_') || name.startsWith('mcp__cua-driver__')
}

/** May a worker holding `grants` call `name`? */
export function workerMayUse(name: string, grants: readonly LiveGrant[]): boolean {
  if (WORKER_NEVER.has(name) || isSwarmTool(name)) return false
  if (MESSAGING_TOOLS.has(name)) return grants.includes('messaging')
  if (isComputerTool(name)) return grants.includes('computer')
  return true
}

/** May the main voice assistant call `name`? */
export function mainMayUse(name: string): boolean {
  return MAIN_DIRECT_TOOLS.has(name)
}

/** Plain-words description of each grant, for prompts and tool results. */
export const GRANT_LABELS: Readonly<Record<LiveGrant, string>> = {
  project_write: 'edit files in the open project (not just its own folder)',
  computer: 'control native desktop apps',
  messaging: 'send WhatsApp/Telegram messages and files'
}
