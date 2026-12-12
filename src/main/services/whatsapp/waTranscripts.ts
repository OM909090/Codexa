/**
 * Full per-chat transcripts in each chat's workspace folder.
 *
 * The agent used to see at most the last 20–25 messages of a chat. Everything
 * older existed only in the Go bridge's SQLite store, reachable solely through
 * MCP tools the agent was rarely told about. This writes the COMPLETE synced
 * history of every chat — DMs and groups — to
 * `~/.codexa/workspaces/whatsapp/<chat>/chat-history.md`, which is the same
 * folder the agent's file tools operate in for that chat. So "what did we decide
 * in March" is a `search_files` away, and the owner can open the file too.
 *
 * Rewrites are debounced per chat and skipped when nothing changed (message
 * count + newest timestamp), so a busy chat costs one write every few seconds,
 * not one per message.
 */
import { mkdir, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import { mediaLabel, speakerLabel, WA_THINKING_TEXT } from './waContext'
import type { WaAuthor, WaStoreMessage } from './waStore'

const log = createLogger('whatsapp:transcripts')

/** File name of the transcript inside each chat folder. */
export const TRANSCRIPT_FILE = 'chat-history.md'

/** How long a chat's pending rewrite waits for more messages. */
const DEBOUNCE_MS = 4_000

export interface TranscriptChatInfo {
  jid: string
  title: string
  kind: 'dm' | 'group'
  ownerName: string
  /** Display name for a contact-authored row. */
  speakerOf: (m: WaStoreMessage) => string
  authorOf: (m: WaStoreMessage) => WaAuthor
}

export interface TranscriptDeps {
  /** Absolute folder for a chat (created on demand). */
  dirFor: (jid: string) => string
  /** Every stored message of a chat, oldest → newest. */
  listAll: (jid: string) => WaStoreMessage[]
  describe: (jid: string) => TranscriptChatInfo | null
}

/** `YYYY-MM-DD HH:MM` in the machine's local time (the owner's clock). */
export function localStamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '????-??-?? ??:??'
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Render one transcript line (full date — this is a record, not a chat bubble). */
export function transcriptLine(m: WaStoreMessage, info: Pick<TranscriptChatInfo, 'ownerName' | 'speakerOf' | 'authorOf'>): string {
  const when = localStamp(m.timestamp)
  const who = speakerLabel(info.authorOf(m), info.speakerOf(m), info.ownerName)
  const text = (m.content ?? '').replace(/\r?\n/g, ' ⏎ ').trim()
  const media = m.mediaType
    ? `[${mediaLabel(m.mediaType)}${m.filename ? ` "${m.filename}"` : ''} id=${m.id}]`
    : ''
  return `[${when}] ${who}: ${[media, text].filter(Boolean).join(' ')}`
}

/** Render a whole transcript document. */
export function renderTranscript(info: TranscriptChatInfo, messages: readonly WaStoreMessage[]): string {
  const rows = messages.filter((m) => (m.content?.trim() || m.mediaType) && m.content?.trim() !== WA_THINKING_TEXT)
  const first = rows[0]?.timestamp ?? 0
  const last = rows[rows.length - 1]?.timestamp ?? 0
  const header = [
    `# WhatsApp ${info.kind === 'group' ? 'group' : 'chat'}: ${info.title}`,
    '',
    `- chat_jid: ${info.jid}`,
    `- messages: ${rows.length}${first ? ` (from ${localStamp(first)} to ${localStamp(last)})` : ''}`,
    `- written: ${localStamp(Date.now())} — regenerated automatically from the synced WhatsApp store`,
    `- legend (typed tags): "${info.ownerName} (owner)" = ${info.ownerName} typed it himself · "You (agent, for ${info.ownerName})" = ` +
      'sent by the Codexa assistant on his behalf · other names = that person. Times are local. ' +
      'Media lines carry the message id (fetch with whatsapp_get_media).',
    ''
  ]
  return `${header.join('\n')}\n${rows.map((m) => transcriptLine(m, info)).join('\n')}\n`
}

export class WaTranscriptWriter {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly signatures = new Map<string, string>()
  private readonly inFlight = new Set<string>()
  private stopped = false

  constructor(private readonly deps: TranscriptDeps) {}

  /** Rewrite one chat's transcript soon (debounced). */
  schedule(jid: string): void {
    if (this.stopped || !jid) return
    const existing = this.timers.get(jid)
    if (existing) clearTimeout(existing)
    const t = setTimeout(() => {
      this.timers.delete(jid)
      this.write(jid).catch((err) => log.warn('debounced transcript write failed', jid, err))
    }, DEBOUNCE_MS)
    t.unref?.()
    this.timers.set(jid, t)
  }

  /** Rewrite every listed chat now, one at a time, yielding between chats so a
   *  large account never blocks the main process for long. */
  async writeAll(jids: readonly string[]): Promise<number> {
    let written = 0
    for (const jid of jids) {
      if (this.stopped) break
      if (await this.write(jid)) written++
      await new Promise<void>((r) => setImmediate(r))
    }
    return written
  }

  /** Write one transcript if its content changed. Returns true when written. */
  async write(jid: string): Promise<boolean> {
    if (this.stopped || this.inFlight.has(jid)) return false
    const info = this.deps.describe(jid)
    if (!info) return false
    this.inFlight.add(jid)
    try {
      const messages = this.deps.listAll(jid)
      if (messages.length === 0) return false
      const newest = messages[messages.length - 1]
      const sig = `${messages.length}:${newest?.timestamp ?? 0}:${newest?.content?.length ?? 0}:${info.title}`
      if (this.signatures.get(jid) === sig) return false
      const dir = this.deps.dirFor(jid)
      await mkdir(dir, { recursive: true })
      const target = join(dir, TRANSCRIPT_FILE)
      const tmp = `${target}.tmp`
      await writeFile(tmp, renderTranscript(info, messages), 'utf8')
      await rename(tmp, target)
      this.signatures.set(jid, sig)
      return true
    } catch (err) {
      log.warn('transcript write failed', err)
      return false
    } finally {
      this.inFlight.delete(jid)
    }
  }

  stop(): void {
    this.stopped = true
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
  }

  /** Re-enable after a stop (the bridge reconnects). */
  resume(): void {
    this.stopped = false
  }
}
