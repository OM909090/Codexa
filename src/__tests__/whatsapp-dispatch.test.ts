/**
 * WhatsApp dispatch — the fail-closed denylist for the third-party surface.
 *
 * The registry enforces `visibleIn` (a tool must declare 'whatsapp' to appear or
 * execute). This module is belt-and-braces: even a tool that IS registered for
 * whatsapp must not run if it sits in a prefix family this surface must never
 * invoke (agent fan-out, inter-agent relay, schedule, desktop control, bulk
 * egress, deletion). Every test pins one invariant of the contract.
 */
import { describe, it, expect } from 'vitest'
import { dispatchDecision } from '../main/agent/capabilities/whatsappDispatch'

const W = 'whatsapp'

describe('WhatsApp capability dispatch', () => {
  it('refuses agent fan-out on a contact turn', () => {
    for (const name of ['swarm_map', 'swarm_dispatch', 'swarm_note', 'swarm_handoff']) {
      const d = dispatchDecision(name, W)
      expect(d.ok).toBe(false)
      expect(d.reason).toMatch(/withheld/i)
    }
  })

  it('refuses inter-agent relay on a contact turn', () => {
    expect(dispatchDecision('message_agent', W).ok).toBe(false)
    expect(dispatchDecision('relay_send', W).ok).toBe(false)
  })

  it('refuses schedule_* on a contact turn', () => {
    expect(dispatchDecision('schedule_wake', W).ok).toBe(false)
    expect(dispatchDecision('schedule_task', W).ok).toBe(false)
  })

  it('refuses desktop / computer-use control on a contact turn', () => {
    expect(dispatchDecision('desktop_click', W).ok).toBe(false)
    expect(dispatchDecision('computer_use_act', W).ok).toBe(false)
    expect(dispatchDecision('cua_act', W).ok).toBe(false)
    expect(dispatchDecision('mcp__cua-driver__act', W).ok).toBe(false)
    expect(dispatchDecision('mcp__desktop__click', W).ok).toBe(false)
  })

  it('refuses bulk-egress and deletion on a contact turn', () => {
    expect(dispatchDecision('send_file', W).ok).toBe(false)
    expect(dispatchDecision('export_all', W).ok).toBe(false)
    expect(dispatchDecision('delete_everything', W).ok).toBe(false)
    expect(dispatchDecision('unlink_file', W).ok).toBe(false)
    expect(dispatchDecision('share_screen', W).ok).toBe(false)
  })

  it('refuses the bare `forget` capability on a contact turn', () => {
    expect(dispatchDecision('forget', W).ok).toBe(false)
  })

  it('is case-insensitive and whitespace-tolerant', () => {
    expect(dispatchDecision('  SWARM_MAP  ', W).ok).toBe(false)
    expect(dispatchDecision('Swarm_Dispatch', W).ok).toBe(false)
  })

  it('allows WhatsApp-native tools (send, react, media, read)', () => {
    for (const name of [
      'whatsapp_send_message', 'whatsapp_send_media', 'whatsapp_react',
      'whatsapp_get_media', 'whatsapp_group_info',
      'read_file', 'search_files', 'list_dir', 'web_search', 'web_fetch',
      'search_memory', 'search_knowledge', 'read_memory_book',
      'update_notes', 'remember_contact', 'remember_note', 'update_contact_book',
      'create_pdf', 'create_docx'
    ]) {
      expect(dispatchDecision(name, W).ok).toBe(true)
    }
  })

  it('owner workspaces are not gated by this list', () => {
    expect(dispatchDecision('swarm_dispatch', 'assistant').ok).toBe(true)
    expect(dispatchDecision('message_agent', 'code').ok).toBe(true)
    expect(dispatchDecision('schedule_wake', 'telegram').ok).toBe(true)
    expect(dispatchDecision('desktop_click', 'assistant').ok).toBe(true)
  })

  it('refuses empty/blank tool names', () => {
    expect(dispatchDecision('', W).ok).toBe(false)
    expect(dispatchDecision('   ', W).ok).toBe(false)
  })
})
