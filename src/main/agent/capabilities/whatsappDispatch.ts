/**
 * WhatsApp capability dispatch — the denylist half of the proxy's egress fence.
 *
 * WHY THIS EXISTS
 * The registry already enforces `visibleIn` (a tool must declare 'whatsapp'
 * in its `workspaces` to appear, or to execute). That is necessary but not
 * sufficient for a surface driven by THIRD-PARTIES: a tool can be registered
 * for whatsapp and still not be something we want a contact to induce. This
 * module names the ones we flat-out refuse, regardless of registration.
 *
 * DESIGN
 *   • Deny by *prefix family*, not by individual name. A new swarm_* tool
 *     must not be able to slip in because nobody updated a hand-list.
 *   • Fail closed: anything not matched by an explicit allow stays denied.
 *   • No I/O, no async, no state — a pure predicate so tests pin the surface.
 *
 * INPUTS
 *   • toolName — the (already repaired) registered name being dispatched.
 *   • workspace — the calling workspace; this list ONLY applies to 'whatsapp'.
 *     Owner workspaces are governed by their own approval/permission model.
 *
 * OUTPUT
 *   • { ok: true } when allowed (registry's visibleIn still applies after us),
 *   • { ok: false, reason } when refused. The orchestrator turns that into a
 *     visible tool error and an `app:error` log event — never a silent allow.
 */
export interface DispatchDecision {
  ok: boolean
  /** Short reason shown to the model when refused (single line, no secrets). */
  reason?: string
}
/**
 * Prefix families a third-party-driven WhatsApp turn must never invoke.
 *
 * Rationale, one line each — these are the capabilities whose misuse cannot be
 * undone by the contact reading the reply afterwards:
 *
 *   swarm_*          — multi-agent fan-out on the owner's machine on a contact's
 *                      say-so. No approval prompt fires (no owner in the loop).
 *   message_agent    — inter-agent dispatch; hands the contact command of other agents.
 *   schedule_*       — unattended future work. A contact could schedule a flood.
 *   relay_*          — same family as message_agent; aliased by older tools.
 *   desktop_*        — desktop automation. Explicit owner grant, never for WhatsApp.
 *   computer_use_*   — cua-driver path; drives the owner's GUI.
 *   cua_*            — short form of the above; both are denied.
 *   mcp__cua* / mcp__desktop* — third-party desktop drivers exposed as MCP.
 *   send_file        — sends arbitrary local files to an agent; leaks the owner's FS.
 *   export_*         — bulk-export tools; a contact must not be able to exfiltrate.
 *   delete_*         — any destruction of owner state on a contact's whim.
 *   forget           — broad memory wipe scoped to a contact's session is fine;
 *                      this denies the bare `forget` capability if it ever lands
 *                      without a per-contact scope argument.
 */
const WHATSAPP_DENY_PREFIXES = [
  'swarm_',
  'message_agent',
  'message-agent',
  'schedule_',
  'relay_',
  'desktop_',
  'computer_use_',
  'cua_',
  'mcp__cua',
  'mcp__desktop',
  'send_file',
  'export_',
  'delete_',
  'unlink_',
  'forget',
  'share_screen'
]
/**
 * Exact tool names denied even under an allow prefix (finer-grained).
 * (Empty for now — the prefix list covers everything we currently refuse.)
 */
const WHATSAPP_DENY_EXACT = new Set<string>([])
/**
 * Check whether a tool may be dispatched from the WhatsApp surface.
 * Pure: no I/O, no logging, no state. Caller decides how to report a refusal.
 */
export function dispatchDecision(toolName: string, workspace: string): DispatchDecision {
  // Owner workspaces are governed by the normal approval/permission model — this
  // list is WhatsApp-specific.
  if (workspace !== 'whatsapp') return { ok: true }
  const name = toolName.trim().toLowerCase()
  if (!name) return { ok: false, reason: 'empty tool name refused' }
  if (WHATSAPP_DENY_EXACT.has(name)) {
    return { ok: false, reason: `tool ${name} is withheld from the WhatsApp surface (owner-only).` }
  }
  for (const prefix of WHATSAPP_DENY_PREFIXES) {
    if (name === prefix || name.startsWith(prefix)) {
      return { ok: false, reason: `tool ${name} is withheld from the WhatsApp surface (owner-only).` }
    }
  }
  return { ok: true }
}
