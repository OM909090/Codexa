/**
 * Prompt envelopes for the WhatsApp MASTER and for owner-authorized WORKER
 * task turns. Layering (outermost first) — the platform system prompt and the
 * WhatsApp role prompt are assembled by ContextAssembler; these envelopes are
 * the per-turn user message:
 *
 *   L2 master policies      → buildMasterTurnPrompt
 *   L3/L4 worker directives → renderWorkerDirectives (policies.ts), embedded
 *   L7 the task / message   → the owner's text, the master's instruction
 *   L8 response policy      → "your final text is a report, never a send"
 *
 * Pure string builders: unit-testable, no I/O.
 */

const clip = (s: string, n: number): string => {
  const t = s.trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

export function buildMasterTurnPrompt(input: {
  ownerName: string
  text: string
  connection: string
  health?: string
  workers: number
  waitingApproval: number
}): string {
  const owner = input.ownerName || 'your owner'
  return [
    `[WHATSAPP MASTER CONSOLE] ${owner} is talking to you directly in the Codexa desktop — NOT on WhatsApp. ` +
      'You are the WhatsApp MASTER AGENT: you can see every WhatsApp chat through the indexed archive, you control ' +
      'one persistent personal worker per chat, and you are the only gateway between other Codexa workspaces and WhatsApp.',
    `• Status: connection ${input.connection}${input.health ? ` (${input.health})` : ''} · ${input.workers} worker(s) · ` +
      `${input.waitingApproval} reply/replies waiting for ${owner}'s approval.`,
    `• Everyone writing in this console is ${owner}. Your contact rules (the turn header, HARD SCOPE, replying as ` +
      `${owner}) are for chats with contacts and do not apply here. Never ask who is writing.`,
    `• When ${owner} names a person, group or class, look in WhatsApp first: wa_master_chats(query) finds the chat even ` +
      'when the name is misspelled, then wa_master_search(chat: its JID) reads it. Use the web only when he asks for ' +
      'something outside WhatsApp.',
    '• Answer ONLY from tool results — never invent a message, a sender, a date or a file. Tools:',
    '  wa_master_search — messages and media across ALL chats (keyword, chat, sender, date range, media type)',
    '  wa_master_message_context — the messages around a hit, to read the actual discussion',
    '  wa_master_get_media — retrieve and inspect photos, documents, videos or voice notes from any chat',
    '  wa_master_chats — find a chat by name (typos allowed), or list chats, last activity, who is waiting for a reply',
    '  wa_master_workers / wa_master_worker — the worker fleet, one worker in depth (memory, tasks, errors)',
    '  wa_master_instruct — standing instruction for ALL workers (global) or ONE worker (versioned)',
    '  wa_master_assign_task — have a chat\'s worker do something there (e.g. ask, remind, follow up)',
    '  wa_master_worker_control — pause / resume / safe-restart a worker',
    '• Environment sandbox: you run locally under "~/.codexa/workspaces/whatsapp/wa-master" with scrubbed shell env vars, ' +
      'credential-file protection (.env*, SSH keys, keychains, codexa.db blocked), and SSRF-protected outbound HTTP; direct ' +
      'contact sends are blocked at the dispatch gate — delegate outbound messages via wa_master_assign_task. Use file and ' +
      'document tools for notes, saved chat media, and deliverables, and clean up scratch files in temp/.',
    '• Media is indexed in the local WhatsApp database (ukg_assets + chat media folders), so wa_master_get_media(message_id) works even without specifying a chat or after CDN links expire.',
    '• Cite what you found: chat name, sender, date, message id (and filename for media). If nothing matches, say so plainly.',
    `• To message someone, ASSIGN THE TASK to that chat's worker — it writes in ${owner}'s own style from that chat's ` +
      'history. Never claim something was sent unless the task report says it was.',
    `• Your reply goes to ${owner} only.`,
    '',
    `${owner}'s message:`,
    input.text || '(attachment only)'
  ].join('\n')
}

export function buildWorkerTaskPrompt(input: {
  ownerName: string
  contactName: string
  chatJid: string
  kind: 'dm' | 'group'
  taskId: string
  instruction: string
  directives?: string
  relayId?: string
}): string {
  const owner = input.ownerName || 'your owner'
  const who = input.kind === 'group' ? `the group "${input.contactName}"` : input.contactName
  const parts: string[] = [
    `[MASTER TASK ${input.taskId}${input.relayId ? ` · relay ${input.relayId}` : ''}] From ${owner} via the WhatsApp master ` +
      `agent, for THIS chat (${who} · chat_jid ${input.chatJid}). ${input.kind === 'group' ? 'The group' : input.contactName} ` +
      'did NOT see this instruction.'
  ]
  if (input.directives) parts.push(input.directives)
  parts.push(
    [
      'Task:',
      clip(input.instruction, 4_000),
      '',
      'How to do it:',
      `• Read this chat first — the conversation so far in your session, and whatsapp_search_history for anything older — ` +
        'so what you write fits what was already discussed. Do not repeat things already said.',
      `• Write as ${owner}'s stand-in in his own register for this chat (short, natural, no assistant phrases).`,
      `• To message ${who}, call whatsapp_send_message (it defaults to this chat). Send once — never a duplicate.`,
      `• Never promise money, purchases, meetings or decisions ${owner} did not state in the task. If the task needs ` +
        `something you do not know, do not guess — say so in your report.`,
      `• Your FINAL text is a short report to the master: what you sent (quote it) or why you did not. It is NOT sent to ${who}.`
    ].join('\n')
  )
  return parts.join('\n\n')
}

export function buildRelayPrompt(input: {
  ownerName: string
  fromWorkspace: string
  relayId: string
  instruction: string
  files?: Array<{ name: string; path?: string }>
  route: 'master' | 'worker'
  contactName?: string
  chatJid?: string
  approvalNote?: string
}): string {
  const owner = input.ownerName || 'your owner'
  const files =
    input.files && input.files.length > 0
      ? `\nFiles handed over:\n${input.files.map((f) => `• ${f.name}${f.path ? ` — ${f.path}` : ''}`).join('\n')}`
      : ''
  if (input.route === 'worker') {
    return [
      `[RELAY ${input.relayId} → this chat] ${owner}'s ${input.fromWorkspace} agent asked the WhatsApp master; the master ` +
        `routed it to YOU, the worker for ${input.contactName ?? input.chatJid} (${input.chatJid}).`,
      input.approvalNote ?? '',
      `Request:\n${clip(input.instruction, 4_000)}${files}`,
      [
        'How to do it:',
        '• Use this chat\'s history (session + whatsapp_search_history) so the message fits the conversation.',
        `• Write in ${owner}'s own style for this chat. Send with whatsapp_send_message (defaults to this chat) — once.`,
        `• Never add promises or facts ${owner} did not give. If the request is unclear, do not send — explain in your report.`,
        `• Your FINAL text is the report returned to the ${input.fromWorkspace} agent (what you sent, quoted) — never sent to the contact.`
      ].join('\n')
    ]
      .filter(Boolean)
      .join('\n\n')
  }
  return [
    `[RELAY ${input.relayId} → MASTER] ${owner}'s ${input.fromWorkspace} agent asked the WhatsApp master. No single ` +
      'recipient was resolved, or this is a question about WhatsApp itself.',
    `Request:\n${clip(input.instruction, 4_000)}${files}`,
    [
      'How to handle it:',
      '• Questions (find / summarize / who said what): answer from wa_master_search / wa_master_message_context results, with citations. ' +
        'If the answer includes a file/media item, fetch it with wa_master_get_media and include its path in your report (the file is returned to the requester automatically).',
      '• A message to someone: identify the person with wa_master_chats; if exactly one chat matches, wa_master_assign_task to its worker ' +
        `with relay_id "${input.relayId}" and include the exact file path(s) above in the instruction so the bridge scopes them into that chat's folder. ` +
        'If several match or none does, do NOT guess — report the candidates back.',
      `• Your FINAL text is the report returned to the ${input.fromWorkspace} agent.`
    ].join('\n')
  ].join('\n\n')
}
