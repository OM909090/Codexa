/**
 * WhatsApp MASTER console tools and chat-bound HISTORY tools.
 *
 * `wa_master_*` run only in the master console (`whatsapp#wa-master`). They read
 * every chat and direct every worker, but never message a contact themselves:
 * sending is an assigned task that the chat's own worker performs from its own
 * history.
 *
 * `whatsapp_search_history` and `whatsapp_message_context` run only inside a
 * chat's worker turn and are bound to that chat.
 *
 * Both groups fail closed: outside their conversation they return an error, and
 * the dispatch gate (capabilities/whatsappDispatch.ts) refuses them earlier.
 */
import type { Tool } from '../../types'
import type { ToolResult } from '../../../contracts'
import { isMasterConversation, type WaWorker, type WaWorkerTask } from '@shared/waMaster'
import { authorOf, type WaArchive, type WaStoreHit, type WaStoreSearch } from '../../../services/whatsapp/waStore'
import type { WhatsAppMasterService } from '../../../services/whatsapp/master/WhatsAppMasterService'
import { matchChats, type ChatMatch, type ChatNameEntry } from '../../../services/whatsapp/master/chatMatch'
import { normalizeJid } from '../../../services/waJid'

/** What the master tools may ask of the bridge (kept narrow for tests).
 *
 * CROSS-WORKSPACE FILE-SHARING RULE (Item 5c): a file assigned to a worker
 * may only reach it as a SCOPED COPY in that chat's folder — never as a raw
 * path into another scope. `assignWorkerTask` receives instruction TEXT only,
 * so today a master-assigned file travels as a raw path inside that text and
 * the worker's jail refuses it (fail-closed, by design). The pending bridge
 * step: thread the relay's structured `files` through to `assignWorkerTask`,
 * copy each one with `scopeFileForChat` into the worker chat's folder,
 * register the copy as a chat-scoped asset, and rewrite the instruction to
 * the chat-local paths before the turn starts. */
export interface WaMasterControlPort {
  assignWorkerTask(
    jid: string,
    instruction: string,
    opts: { origin?: string; priority?: 'low' | 'normal' | 'high'; relayId?: string }
  ): { task: WaWorkerTask; done: Promise<WaWorkerTask | null> }
  cancelWorkerTask(taskId: string): WaWorkerTask | null
  restartWorker(jid: string): WaWorker | null
  setPaused(jid: string, paused: boolean): void
}

export interface WaMasterToolDeps {
  master: WhatsAppMasterService
  archive: WaArchive
  control: WaMasterControlPort
  /** Name, number or JID → chat JID (refuses ambiguous names). */
  resolveRecipient: (text: string) => Promise<{ jid?: string; label?: string; error?: string }>
  chatName: (jid: string) => string | undefined
  ownerName: () => string
  fetchMedia?: (
    chatJid: string,
    messageId: string,
    hint?: { kind?: string; filename?: string; force?: boolean; chatScoped?: boolean }
  ) => Promise<{
    path: string
    relPath?: string
    name: string
    kind: string
    size: number
    preview?: string
    previewMime?: string
  } | null>
}

export interface WaHistoryToolDeps {
  archive: WaArchive
  ownerName: () => string
}

const ok = (text: string): ToolResult => ({ text })
const fail = (text: string): ToolResult => ({ text, isError: true })
const MAX_RESULT_CHARS = 6_000

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

function stamp(ms: number): string {
  if (!ms) return 'unknown time'
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** `YYYY-MM-DD` (local day; the end of the day when `endOfDay`), an ISO string, or epoch ms. */
export function parseWhen(v: unknown, endOfDay: boolean): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v !== 'string' || !v.trim()) return undefined
  const s = v.trim()
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s)
  const t = Date.parse(dateOnly ? `${s}T00:00:00` : s)
  if (!Number.isFinite(t)) return undefined
  return dateOnly && endOfDay ? t + 86_399_999 : t
}

function intIn(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === 'number' ? v : Number.parseInt(String(v ?? ''), 10)
  if (!Number.isFinite(n)) return dflt
  return Math.max(lo, Math.min(hi, Math.trunc(n)))
}

/** The author label a human reads: the owner, the agent itself, or the contact. */
function authorLabel(h: { fromMe: boolean; origin: string; sender: string }, owner: string): string {
  const a = authorOf(h)
  if (a === 'owner') return `${owner} (owner)`
  if (a === 'agent') return 'You (agent)'
  return `${h.sender ? h.sender.split('@')[0] : 'contact'} (contact)`
}

/**
 * A message body for a reader: the media kind and file name (when there is media),
 * then the caption or text. A captioned file keeps its marker, so the worker can
 * see which file a caption refers to without inventing its contents.
 */
function bodyOf(content: string, mediaType: string, filename: string): string {
  const media = mediaType ? `[${mediaType}${filename ? `: ${filename}` : ''}]` : ''
  if (content) return clip(media ? `${media} ${content}` : content, 320)
  return media || '(empty)'
}

function hitLine(h: WaStoreHit, owner: string, withChat: boolean): string {
  const where = withChat ? `${h.chatName ?? h.chatJid} · ` : ''
  return `${stamp(h.timestamp)} · ${where}${authorLabel(h, owner)} · id ${h.id}\n  ${bodyOf(h.content, h.mediaType, h.filename)}`
}

function capped(lines: string[]): string {
  const out: string[] = []
  let size = 0
  for (const l of lines) {
    if (size + l.length > MAX_RESULT_CHARS) {
      out.push(`… ${lines.length - out.length} more not shown — narrow the search (dates, sender, chat).`)
      break
    }
    out.push(l)
    size += l.length + 1
  }
  return out.join('\n')
}

/** Only the master console may run a master tool. */
function masterOnly(input: Record<string, unknown>): ToolResult | null {
  if (isMasterConversation(String(input.__conversationId ?? ''))) return null
  return fail('This tool runs only in the WhatsApp master console. A chat\u2019s worker works from its own chat.')
}

/** The chat a worker turn is bound to, or '' when this is not a chat turn. */
function chatOf(input: Record<string, unknown>): string {
  const c = String(input.__conversationId ?? '').trim()
  return c.includes('@') && !isMasterConversation(c) ? c : ''
}

/** Every chat name the master knows: the workers' names and every named chat in the archive, deduplicated by JID. */
function chatNames(deps: WaMasterToolDeps): ChatNameEntry[] {
  const byJid = new Map<string, ChatNameEntry>()
  for (const c of deps.archive.chats()) {
    const jid = normalizeJid(c.jid)
    if (c.name && jid) {
      byJid.set(jid, { jid, name: c.name, lastAt: c.lastMessageTime })
    }
  }
  for (const w of deps.master.listWorkers()) {
    const jid = normalizeJid(w.jid)
    const name = w.displayName || deps.chatName(w.jid) || ''
    if (name && jid) {
      const existing = byJid.get(jid)
      byJid.set(jid, {
        jid,
        name,
        lastAt: w.lastActiveAt ?? w.updatedAt ?? existing?.lastAt
      })
    }
  }
  return Array.from(byJid.values())
}

function matchLine(m: ChatMatch): string {
  const near = m.near.length > 0 ? ` — ${m.near.map((n) => `"${n.typed}" ≈ "${n.found}"`).join(', ')}` : ''
  return `${m.name} (${m.jid})${near}`
}

/**
 * Resolve a chat named in prose to exactly one JID, or explain why not. Only an
 * exact or contained name resolves on its own; a misspelled name (a partial
 * match) is returned as a candidate with its JID, never chosen.
 */
async function resolveChat(
  raw: unknown,
  deps: WaMasterToolDeps
): Promise<{ jid: string; label: string } | { error: string }> {
  const t = String(raw ?? '').trim()
  if (!t) return { error: 'Name the chat: a contact name, phone number, or JID.' }
  if (t.includes('@')) return { jid: t, label: deps.chatName(t) ?? t }
  const matches = matchChats(t, chatNames(deps), 50)
  const exact = matches.filter((m) => m.kind === 'exact')
  const hits = exact.length > 0 ? exact : matches.filter((m) => m.kind === 'contains')
  if (hits.length === 1) return { jid: hits[0]!.jid, label: hits[0]!.name || hits[0]!.jid }
  if (hits.length > 1) {
    const shown = hits.slice(0, 6).map((m) => m.name || m.jid).join(', ')
    return { error: `"${t}" matches ${hits.length} chats (${shown}${hits.length > 6 ? ', …' : ''}). Use a more specific name or the JID.` }
  }
  const found = await deps.resolveRecipient(t)
  if (found.jid && !found.error) return { jid: found.jid, label: found.label ?? found.jid }
  const close = matches.slice(0, 5)
  if (close.length > 0) {
    return {
      error: `No chat is named "${t}". Closest: ${close.map(matchLine).join('; ')}. Pass the JID of the one you mean.`
    }
  }
  return { error: found.error ?? `No chat matches "${t}".` }
}

export function createWhatsAppMasterTools(deps: WaMasterToolDeps): Tool[] {
  const search: Tool = {
    name: 'wa_master_search',
    description:
      'Search EVERY WhatsApp chat in the complete archive (messages, captions and media file names). Filter by ' +
      'keyword, chat, sender, author (contact | owner | agent), media type, and date range. Each hit names its chat, ' +
      'sender, time and message id, so you can cite it or open its context with wa_master_message_context.',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords (all must match).' },
        chat: { type: 'string', description: 'A contact or group name, number, or JID to limit the search to one chat.' },
        sender: { type: 'string', description: 'Sender name, number or JID fragment.' },
        author: { type: 'string', enum: ['contact', 'owner', 'agent'] },
        media_type: { type: 'string', enum: ['any', 'image', 'video', 'audio', 'document', 'sticker'] },
        after: { type: 'string', description: 'Earliest date (YYYY-MM-DD).' },
        before: { type: 'string', description: 'Latest date (YYYY-MM-DD).' },
        limit: { type: 'number', description: 'Max hits (default 25, max 60).' }
      }
    },
    async run(input): Promise<ToolResult> {
      const gate = masterOnly(input)
      if (gate) return gate
      const q: WaStoreSearch = { limit: intIn(input.limit, 1, 60, 25) }
      if (typeof input.query === 'string' && input.query.trim()) q.query = input.query.trim()
      if (typeof input.sender === 'string' && input.sender.trim()) q.sender = input.sender.trim()
      if (input.author === 'contact' || input.author === 'owner' || input.author === 'agent') q.author = input.author
      if (typeof input.media_type === 'string' && input.media_type !== '') q.mediaType = input.media_type
      const after = parseWhen(input.after, false)
      const before = parseWhen(input.before, true)
      if (after !== undefined) q.after = after
      if (before !== undefined) q.before = before
      if (typeof input.chat === 'string' && input.chat.trim()) {
        const chat = await resolveChat(input.chat, deps)
        if ('error' in chat) return fail(chat.error)
        q.chatJid = chat.jid
      }
      const hits = deps.archive.search(q)
      if (hits.length === 0) return ok('No matching messages in the archive.')
      const owner = deps.ownerName()
      return ok(
        `${hits.length} hit(s), newest first:\n` +
          capped(hits.map((h) => hitLine(h, owner, !q.chatJid)))
      )
    }
  }

  const context: Tool = {
    name: 'wa_master_message_context',
    description:
      'Show the messages around one archived message (before and after, oldest first), so you can read the actual ' +
      'discussion behind a search hit. Pass the chat JID and message id from wa_master_search.',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        chat_jid: { type: 'string', description: 'The chat JID (…@s.whatsapp.net or …@g.us).' },
        message_id: { type: 'string' },
        before: { type: 'number' },
        after: { type: 'number' }
      },
      required: ['chat_jid', 'message_id']
    },
    async run(input): Promise<ToolResult> {
      const gate = masterOnly(input)
      if (gate) return gate
      const chat = String(input.chat_jid ?? '').trim()
      const id = String(input.message_id ?? '').trim()
      if (!chat.includes('@') || !id) return fail('Pass chat_jid (a JID) and message_id.')
      const rows = deps.archive.window(chat, id, intIn(input.before, 0, 30, 6), intIn(input.after, 0, 30, 6))
      if (rows.length === 0) return ok('That message is not in the archive.')
      const owner = deps.ownerName()
      return ok(
        `Context in ${deps.chatName(chat) ?? chat} (oldest first):\n` +
          capped(rows.map((m) => hitLine({ ...m, chatJid: chat }, owner, false)))
      )
    }
  }

  const getMedia: Tool = {
    name: 'wa_master_get_media',
    description:
      'Access, inspect or download the multimedia file (photo, document, video, voice note, sticker) of ANY WhatsApp message ' +
      'across any chat. Reads directly from the local workspace media cache if already downloaded, or fetches it via the bridge. ' +
      'Pass message_id, and optionally chat (contact/group name or JID). Returns file path, file size, and image preview.',
    workspaces: ['whatsapp'],
    destructive: false,
    timeoutMs: 90_000,
    inputSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'The WhatsApp message ID.' },
        chat: { type: 'string', description: 'Contact name, group name, or JID (optional).' }
      },
      required: ['message_id']
    },
    async run(input): Promise<ToolResult> {
      const gate = masterOnly(input)
      if (gate) return gate
      const id = String(input.message_id ?? '').trim()
      if (!id) return fail('Pass message_id.')
      let chatJid = ''
      if (typeof input.chat === 'string' && input.chat.trim()) {
        const c = await resolveChat(input.chat, deps)
        if ('error' in c) return fail(c.error)
        chatJid = c.jid
      } else {
        const hit = deps.archive.getMessageById?.(id) ?? deps.archive.search({ limit: 1, query: id })[0]
        if (hit?.chatJid) chatJid = hit.chatJid
      }
      if (!chatJid) {
        return fail(`Could not determine which chat message ${id} belongs to. Pass the chat name or JID.`)
      }
      if (!deps.fetchMedia) return fail('Media retrieval is not available on this connection.')
      const got = await deps.fetchMedia(chatJid, id, { force: true })
      if (!got) {
        return fail(`Could not get media for message ${id} in ${deps.chatName(chatJid) ?? chatJid}. The media was not downloaded and may have expired on WhatsApp servers.`)
      }
      const previewText = got.preview ? ' Image/still preview is attached.' : ''
      const extracted = (got as { extractedText?: string }).extractedText
        ? `\n\nExtracted content / transcript from database:\n${(got as { extractedText?: string }).extractedText}`
        : ''
      return {
        text: `Media "${got.name}" (${got.kind}, ${Math.round(got.size / 1024)} KB) is available at ${got.path || '(database record)'}.${previewText}${extracted}`,
        ...(got.preview ? { images: [got.preview] } : {})
      }
    }
  }

  const chats: Tool = {
    name: 'wa_master_chats',
    description:
      'Find a chat by name, or list chats with their latest message and whether the CONTACT spoke last (a chat waiting ' +
      'for the owner). With `query` it searches the name of EVERY chat, at any age, and also lists close spellings ' +
      '("nilit" finds "NIELIT …"), each with its JID and latest message. Use it first whenever the owner names a ' +
      'person, group or class. Without `query` it answers "who is waiting for me?".',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A contact or group name as the owner typed it (may be misspelled).' },
        waiting_only: { type: 'boolean', description: 'Only chats where the contact spoke last.' },
        limit: { type: 'number' }
      }
    },
    async run(input): Promise<ToolResult> {
      const gate = masterOnly(input)
      if (gate) return gate
      const name = typeof input.query === 'string' ? input.query.trim() : ''
      if (name) {
        const matches = matchChats(name, chatNames(deps), intIn(input.limit, 1, 20, 8))
        if (matches.length === 0) return ok(`No chat name matches "${name}", even allowing for typos.`)
        const owner = deps.ownerName()
        const label: Record<ChatMatch['kind'], string> = { exact: 'name', contains: 'contains', partial: 'close match' }
        const rows = matches.map((m) => {
          const last = deps.archive.search({ chatJid: m.jid, limit: 1 })[0]
          const latest = last ? `\n    latest ${stamp(last.timestamp)} · ${authorLabel(last, owner)}: ${bodyOf(last.content, last.mediaType, last.filename)}` : ''
          return `${label[m.kind]} · ${matchLine(m)}${latest}`
        })
        return ok(
          `${matches.length} chat(s) for "${name}", best first. Read one with wa_master_search (chat: its JID); ` +
            `a close match is a guess — say which chat you used.\n${capped(rows)}`
        )
      }
      const heads = deps.archive.heads(intIn(input.limit, 1, 200, 60))
      const workers = new Map(deps.master.listWorkers().map((w) => [w.jid, w] as const))
      const waitingOnly = input.waiting_only === true
      const rows: string[] = []
      for (const h of heads) {
        const waiting = authorOf(h.last) === 'contact'
        if (waitingOnly && !waiting) continue
        const w = workers.get(h.chatJid)
        const status = w ? ` · worker ${w.status}${w.paused ? ' (paused)' : ''}` : ''
        rows.push(
          `${waiting ? '⏳ waiting' : '  '} · ${h.chatName ?? h.chatJid} (${h.chatJid}) · last ${stamp(h.last.timestamp)}${status}\n` +
            `    ${bodyOf(h.last.content, h.last.mediaType, h.last.filename)}`
        )
      }
      if (rows.length === 0) return ok(waitingOnly ? 'No chat is waiting for a reply.' : 'No chats in the archive yet.')
      return ok(capped(rows))
    }
  }

  const workersList: Tool = {
    name: 'wa_master_workers',
    description: 'The worker fleet: one persistent worker per chat, with status, pending tasks, turns and errors.',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      const gate = masterOnly(input)
      if (gate) return gate
      const workers = deps.master.listWorkers()
      if (workers.length === 0) return ok('No workers yet — a worker is created when a chat first gets a message.')
      return ok(
        capped(
          workers.map((w) =>
            `${w.displayName || w.jid} (${w.kind}) · ${w.status}${w.paused ? ' · paused' : ''}` +
            `${w.statusDetail ? ` — ${clip(w.statusDetail, 120)}` : ''} · ${w.turns} turn(s), ${w.errorCount} error(s)` +
            `${w.pendingTasks ? `, ${w.pendingTasks} open task(s)` : ''} · last active ${w.lastActiveAt ? stamp(w.lastActiveAt) : 'never'} · ${w.jid}`
          )
        )
      )
    }
  }

  const workerDetailTool: Tool = {
    name: 'wa_master_worker',
    description:
      'One worker in depth: status and why, archive coverage, the standing instructions it applies, its open and recent ' +
      'tasks, last inbound and reply, and its recent events. Name the chat (contact or group) or give the JID.',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: { to: { type: 'string', description: 'Contact or group name, number, or JID.' } },
      required: ['to']
    },
    async run(input): Promise<ToolResult> {
      const gate = masterOnly(input)
      if (gate) return gate
      const chat = await resolveChat(input.to, deps)
      if ('error' in chat) return fail(chat.error)
      const detail = deps.master.workerDetail(chat.jid, deps.ownerName())
      if (!detail) return fail(`No worker exists for ${chat.label} yet (it has not received a message).`)
      const w = detail.worker
      const lines = [
        `${w.displayName || chat.label} (${w.jid}) · ${w.kind} · status ${w.status}${w.paused ? ' (paused)' : ''}` +
          `${w.statusDetail ? ` — ${w.statusDetail}` : ''}`,
        `Archive coverage: ${w.historyMessages} message(s) · turns ${w.turns} · errors ${w.errorCount}` +
          `${w.lastError ? ` (last: ${clip(w.lastError, 160)})` : ''}`,
        `Last inbound: ${w.lastInboundAt ? stamp(w.lastInboundAt) : 'none'}${w.lastInboundText ? ` — ${clip(w.lastInboundText, 160)}` : ''}`,
        `Last reply: ${w.lastOutboundAt ? stamp(w.lastOutboundAt) : 'none'}${w.lastResponse ? ` — ${clip(w.lastResponse, 200)}` : ''}`,
        '',
        detail.effectiveDirectives ? `Standing instructions it applies:\n${detail.effectiveDirectives}` : 'Standing instructions: none.',
        '',
        detail.tasks.length
          ? `Tasks:\n${detail.tasks.slice(0, 8).map((t) => `• [${t.status}] ${clip(t.instruction, 140)}${t.result ? ` → ${clip(t.result, 120)}` : ''}${t.error ? ` ✗ ${clip(t.error, 120)}` : ''}`).join('\n')}`
          : 'Tasks: none.',
        detail.events.length
          ? `Recent events:\n${detail.events.slice(0, 8).map((e) => `• ${stamp(e.at)} ${e.kind}: ${clip(e.detail, 120)}`).join('\n')}`
          : ''
      ]
      return ok(capped(lines))
    }
  }

  const instruct: Tool = {
    name: 'wa_master_instruct',
    description:
      'Set a standing instruction. scope "all" applies to EVERY chat\u2019s worker from its next turn; scope "worker" ' +
      'applies to one chat (the chat-specific line wins over a global one). Every change is versioned. Pass revoke_id ' +
      'to retire an earlier instruction (the id is shown when it was added).',
    workspaces: ['whatsapp'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'worker'] },
        to: { type: 'string', description: 'The chat, when scope is "worker".' },
        text: { type: 'string', description: 'The instruction, in plain words.' },
        revoke_id: { type: 'string', description: 'Id of an earlier instruction to retire.' }
      }
    },
    async run(input): Promise<ToolResult> {
      const gate = masterOnly(input)
      if (gate) return gate
      try {
        if (typeof input.revoke_id === 'string' && input.revoke_id.trim()) {
          const row = deps.master.revokeInstruction(input.revoke_id.trim(), { author: 'owner', origin: 'master-console' })
          return row ? ok(`Retired instruction ${input.revoke_id.trim()} (recorded as version ${row.version} in its scope).`) : fail('No active instruction has that id.')
        }
        const text = String(input.text ?? '').trim()
        if (!text) return fail('Provide `text` for the instruction.')
        if (input.scope === 'worker') {
          const chat = await resolveChat(input.to, deps)
          if ('error' in chat) return fail(chat.error)
          const row = deps.master.addInstruction({ kind: 'worker', jid: chat.jid }, text, { author: 'owner', origin: 'master-console' })
          return ok(`Instruction for ${chat.label} added as chat version ${row.version} (id ${row.id}). It applies from that chat's next turn.`)
        }
        const row = deps.master.addInstruction({ kind: 'global' }, text, { author: 'owner', origin: 'master-console' })
        return ok(`Instruction for ALL chats added as global version ${row.version} (id ${row.id}). Workers apply it from their next turn.`)
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
    }
  }

  const assign: Tool = {
    name: 'wa_master_assign_task',
    description:
      'Have a chat\u2019s worker do something IN THAT CHAT: ask a question, follow up, remind, or send a message. The worker ' +
      'writes in the owner\u2019s own register from that chat\u2019s history and reports back here. Use this instead of ' +
      'messaging directly. Waits up to wait_seconds (default 120) for the report; if it is still running, it keeps going ' +
      'and the Master panel shows the outcome.',
    workspaces: ['whatsapp'],
    destructive: true,
    timeoutMs: 330_000,
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'The contact or group (name, number or JID).' },
        instruction: { type: 'string', description: 'What the worker must do, with every fact it needs.' },
        priority: { type: 'string', enum: ['low', 'normal', 'high'] },
        wait_seconds: { type: 'number' },
        relay_id: { type: 'string', description: 'When handling a workspace relay, pass the relay id from the request (e.g. rly_…) so the files handed over with it are copied into the chat folder and the instruction paths rewritten safely.' }
      },
      required: ['to', 'instruction']
    },
    async run(input): Promise<ToolResult> {
      const gate = masterOnly(input)
      if (gate) return gate
      const instruction = String(input.instruction ?? '').trim()
      if (!instruction) return fail('Provide the `instruction` the worker should carry out.')
      const chat = await resolveChat(input.to, deps)
      if ('error' in chat) return fail(chat.error)
      let assigned: { task: WaWorkerTask; done: Promise<WaWorkerTask | null> }
      try {
        const priority = input.priority === 'high' || input.priority === 'low' ? input.priority : 'normal'
        const relayId = typeof input.relay_id === 'string' && input.relay_id.trim() ? input.relay_id.trim() : undefined
        assigned = deps.control.assignWorkerTask(chat.jid, instruction, {
          origin: 'master-console',
          priority,
          ...(relayId ? { relayId } : {})
        })
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
      const waitMs = intIn(input.wait_seconds, 0, 300, 120) * 1000
      const TIMED_OUT = Symbol('timed-out')
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), waitMs)
        timer.unref?.()
      })
      const settled = await Promise.race([assigned.done.catch(() => null), timeout]).finally(() => {
        if (timer) clearTimeout(timer)
      })
      const id = assigned.task.id
      if (settled === TIMED_OUT || settled === null) {
        if (settled === null) return fail(`Task ${id} for ${chat.label} ended without a report.`)
        return ok(`Task ${id} is running in ${chat.label}. Its report appears in the Master panel; check it with wa_master_worker.`)
      }
      if (settled.status === 'completed') {
        return ok(`${chat.label}'s worker completed task ${id}.\nReport: ${clip(settled.result ?? '(no report)', 1_500)}`)
      }
      return fail(`${chat.label}'s worker did not complete task ${id}: ${clip(settled.error ?? settled.status, 400)}`)
    }
  }

  const control: Tool = {
    name: 'wa_master_worker_control',
    description:
      'Control a worker: pause or resume its replies, restart it safely (stops its current turn and resets its ' +
      'conversation session; the archive and memory are kept), or cancel one of its tasks by task_id.',
    workspaces: ['whatsapp'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['pause', 'resume', 'restart', 'cancel_task'] },
        to: { type: 'string', description: 'The chat (for pause, resume, restart).' },
        task_id: { type: 'string', description: 'The task to cancel (cancel_task).' }
      },
      required: ['action']
    },
    async run(input): Promise<ToolResult> {
      const gate = masterOnly(input)
      if (gate) return gate
      const action = String(input.action ?? '')
      if (action === 'cancel_task') {
        const taskId = String(input.task_id ?? '').trim()
        if (!taskId) return fail('Pass task_id.')
        const t = deps.control.cancelWorkerTask(taskId)
        return t ? ok(`Task ${taskId} is ${t.status}.`) : fail('No task has that id.')
      }
      const chat = await resolveChat(input.to, deps)
      if ('error' in chat) return fail(chat.error)
      if (action === 'pause' || action === 'resume') {
        deps.control.setPaused(chat.jid, action === 'pause')
        return ok(`${chat.label}'s worker is ${action === 'pause' ? 'paused: it will not reply until resumed' : 'active again'}.`)
      }
      if (action === 'restart') {
        const w = deps.control.restartWorker(chat.jid)
        return w ? ok(`${chat.label}'s worker restarted safely. Its archive and memory are kept.`) : fail(`No worker exists for ${chat.label}.`)
      }
      return fail('action must be pause, resume, restart or cancel_task.')
    }
  }

  return [search, context, getMedia, chats, workersList, workerDetailTool, instruct, assign, control]
}

export function createWhatsAppHistoryTools(deps: WaHistoryToolDeps): Tool[] {
  const search: Tool = {
    name: 'whatsapp_search_history',
    description:
      'Search THIS chat\u2019s complete WhatsApp history, from the first message to today, at any age. Keywords match message ' +
      'text and media file names. Use it whenever the new message refers to something not in the conversation shown to you ' +
      '("as we discussed", an earlier date, a name, a file). Results are for this chat only.',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        from: { type: 'string', description: 'Earliest date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Latest date (YYYY-MM-DD).' },
        author: { type: 'string', enum: ['contact', 'owner', 'agent'] },
        media_type: { type: 'string', enum: ['any', 'image', 'video', 'audio', 'document', 'sticker'] },
        limit: { type: 'number', description: 'Max hits (default 25, max 60).' },
        oldest_first: { type: 'boolean' }
      }
    },
    async run(input): Promise<ToolResult> {
      const chat = chatOf(input)
      if (!chat) return fail('History search is available only inside a chat\u2019s own turn.')
      const q: WaStoreSearch = {
        chatJid: chat,
        limit: intIn(input.limit, 1, 60, 25),
        oldestFirst: input.oldest_first === true
      }
      if (typeof input.query === 'string' && input.query.trim()) q.query = input.query.trim()
      if (input.author === 'contact' || input.author === 'owner' || input.author === 'agent') q.author = input.author
      if (typeof input.media_type === 'string' && input.media_type !== '') q.mediaType = input.media_type
      const after = parseWhen(input.from, false)
      const before = parseWhen(input.to, true)
      if (after !== undefined) q.after = after
      if (before !== undefined) q.before = before
      const hits = deps.archive.search(q)
      if (hits.length === 0) return ok('Nothing in this chat matches.')
      const owner = deps.ownerName()
      return ok(`${hits.length} hit(s) in this chat:\n` + capped(hits.map((h) => hitLine(h, owner, false))))
    }
  }

  const context: Tool = {
    name: 'whatsapp_message_context',
    description: 'Show the messages around one message of THIS chat (before and after, oldest first), by its message id.',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'string' },
        before: { type: 'number' },
        after: { type: 'number' }
      },
      required: ['message_id']
    },
    async run(input): Promise<ToolResult> {
      const chat = chatOf(input)
      if (!chat) return fail('Message context is available only inside a chat\u2019s own turn.')
      const id = String(input.message_id ?? '').trim()
      if (!id) return fail('Pass message_id.')
      const rows = deps.archive.window(chat, id, intIn(input.before, 0, 30, 6), intIn(input.after, 0, 30, 6))
      if (rows.length === 0) return ok('That message is not in this chat\u2019s archive.')
      const owner = deps.ownerName()
      return ok(capped(rows.map((m) => hitLine({ ...m, chatJid: chat }, owner, false))))
    }
  }

  return [search, context]
}
