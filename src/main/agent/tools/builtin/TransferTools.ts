import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
import type { IAgentCommService, RelayFile, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import { TransferError, type FileTransferService, type MaterializedFile } from '../../../transfer/FileTransferService'
import { resolveWaRecipient, type TelegramMediaSender, type WhatsAppMediaSender } from './MessagingTools'
import type { IIngestionCoordinator } from '../../../knowledge/IngestionCoordinator'

/**
 * `send_file` — ONE tool that sends ANY file to ANY destination in the network.
 *
 * The problem it replaces: sending a file used to depend on where you were
 * standing. `whatsapp_send_media` / `telegram_send_media` exist only inside their
 * own gateway workspaces, and reaching another workspace meant `message_agent`
 * with an absolute path buried in prose that the target had to parse out. Anything
 * outside those narrow paths silently failed.
 *
 * Now any owner workspace can name a source — an absolute path, a file it just
 * created by bare name, a `data:` URL, or the words "screen"/"browser" to capture
 * one live — and a destination, and the delivery details are handled here:
 *
 *   • `telegram` / `whatsapp` → delivered to that CHAT as real media, through the
 *     bridge senders (whose upload path is retry-hardened).
 *   • `assistant` / `code` → handed to that AGENT as a structured
 *     relay file: the exact absolute path is stated in its prompt, and images are
 *     inlined so it can SEE them.
 *
 * SCOPE: owner-trusted workspaces only (assistant/code/telegram) — the
 * same gate as `message_agent`. The external WhatsApp surface keeps its existing
 * gateway tools and remains a relay TARGET, so a contact cannot use this to push
 * the owner's files around the network.
 */

/** Where a file can be sent. Channels deliver media; workspaces receive a relay. */
const CHANNEL_TARGETS = ['telegram', 'whatsapp'] as const
const AGENT_TARGETS = ['assistant', 'code'] as const
const ALL_TARGETS: readonly string[] = [...CHANNEL_TARGETS, ...AGENT_TARGETS]

/** Sources that capture the owner's own screen/browser rather than reading a file. */
const CAPTURE_SOURCE_RE = /^(screen|screenshot|desktop|browser|page|tab)$/i

export interface TransferToolsDeps {
  /** Resolves any source into a real, firewall-validated file + metadata. */
  transfer: FileTransferService
  /** Agent network, used when the destination is another WORKSPACE agent. */
  comm: IAgentCommService
  /** WhatsApp sender (absent ⇒ that destination reports unavailable). */
  wa?: WhatsAppMediaSender
  /** Telegram sender (absent ⇒ that destination reports unavailable). */
  tg?: TelegramMediaSender
  /** Active model vision, so an image preview is attached only when it is useful. */
  modelVision?: () => 'yes' | 'no' | 'unknown'
  /** Ingestion coordinator for recording transfers (§8, E14). */
  ingestion?: IIngestionCoordinator | (() => IIngestionCoordinator | undefined)
}

export function createTransferTools(deps: TransferToolsDeps): Tool[] {
  const getIngestion = () => (typeof deps.ingestion === 'function' ? deps.ingestion() : deps.ingestion)

  /**
   * Build the success result: name EXACTLY what was sent (so a wrong file is
   * immediately obvious) and, for an image a vision model can use, attach a
   * preview — the agent verifies its OWN send rather than trusting that it picked
   * the right path.
   */
  const confirm = async (file: MaterializedFile, where: string, workspace: WorkspaceId): Promise<ToolResult> => {
    const size = `${(file.size / 1024).toFixed(1)} KB`
    const captured = file.captured ? ' (captured just now)' : ''
    const base = `Sent ${file.kind} "${file.name}"${captured} — ${size} — to ${where}.\nExact file: ${file.path}`

    // Archive transfer in unified sources (§8, E14)
    const ing = getIngestion()
    if (ing) {
      try {
        ing.registerAsset({
          filename: file.name,
          mime: file.mime,
          sizeBytes: file.size,
          storageRef: file.path,
          workspace,
          extractionStatus: 'completed'
        })
        ing.ingest({
          eventId: `transfer:${workspace}:${file.name}:${Date.now()}`,
          workspace,
          sourceChannel: 'transfer',
          sourceType: 'file_transfer',
          content: `Transferred ${file.kind} "${file.name}" to ${where}.\nExact file: ${file.path}`,
          contentRef: file.path,
          timestamp: Date.now()
        })
      } catch {
        // best-effort
      }
    }
    if (file.kind !== 'image' || deps.modelVision?.() === 'no') return { text: base }
    const preview = await deps.transfer.toDataUrl(file)
    if (!preview) return { text: base }
    return {
      text: `${base}\nA preview of exactly what you sent is attached — confirm it is the right thing.`,
      images: [preview]
    }
  }

  /** Deliver into a Telegram chat as real media. */
  const toTelegram = async (
    file: MaterializedFile,
    target: string,
    caption: string | undefined,
    callerConversation: string | undefined
  ): Promise<ToolResult> => {
    const tg = deps.tg
    if (!tg || !tg.isConnected()) {
      return { text: 'Telegram is not connected, so the file cannot be delivered there.', isError: true }
    }
    // A chat id from the call, else the chat this turn belongs to, else the last
    // chat we heard from.
    const raw = target || callerConversation || (tg.currentChatId() != null ? String(tg.currentChatId()) : '')
    if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      return {
        text: 'No valid Telegram chat — pass `conversationId` as an integer chat id (a group/channel id may be negative).',
        isError: true
      }
    }
    const chatId = Number(raw)
    try {
      await tg.sendMedia(chatId, { type: file.kind, source: file.path, ...(caption ? { caption } : {}) })
    } catch (err) {
      return { text: `Telegram delivery failed: ${errText(err)}`, isError: true }
    }
    return confirm(file, `chat ${chatId} on Telegram`, 'telegram')
  }

  /**
   * Deliver to a WhatsApp chat. The file never goes straight to the bridge: it is
   * handed to the WhatsApp MASTER as a relay, which routes it to the chat's own
   * worker to send (idempotent, approval-checked, and tracked in the Master panel).
   */
  const toWhatsApp = async (
    file: MaterializedFile,
    target: string,
    caption: string | undefined,
    fromWorkspace: WorkspaceId,
    taskId: string,
    callerConversation?: string
  ): Promise<ToolResult> => {
    const wa = deps.wa
    if (!wa || !wa.isConnected()) {
      return { text: 'WhatsApp is not connected, so the file cannot be delivered there.', isError: true }
    }
    if (!target) {
      return { text: 'Pass `conversationId`: a WhatsApp contact name, phone number, or JID to send the file to.', isError: true }
    }
    // Recipient resolution is a read: name, number or JID; an ambiguous name is
    // REFUSED rather than guessed (a private file to the wrong person is unrecoverable).
    let jid = target
    let who = target
    if (!target.includes('@')) {
      const hit = await resolveWaRecipient(target, wa)
      if (hit.error || !hit.jid) {
        return { text: hit.error ?? `Could not resolve "${target}" to a WhatsApp recipient.`, isError: true }
      }
      jid = hit.jid
      who = hit.label ?? hit.jid
    }
    const relayFile: RelayFile = { path: file.path, name: file.name, mime: file.mime, size: file.size, kind: file.kind }
    const result = await deps.comm.relay({
      fromWorkspace,
      fromTaskId: taskId,
      ...(callerConversation ? { fromConversation: callerConversation } : {}),
      toWorkspace: 'whatsapp',
      toConversation: jid,
      intent: caption ?? `Send the attached file ${file.name} to ${who}.`,
      files: [relayFile]
    })
    if (result.status === 'sent' || result.status === 'responded') {
      return {
        text:
          `Handed ${file.name} to the WhatsApp master for delivery to ${who}. The chat's worker sends it and the ` +
          'outcome is reported back to you.'
      }
    }
    return { text: `Could not hand the file to WhatsApp: ${result.error ?? 'unknown error'}`, isError: true }
  }

  /** Hand the file to another WORKSPACE agent over the relay. */
  const toAgent = async (
    file: MaterializedFile,
    toWorkspace: WorkspaceId,
    caption: string | undefined,
    fromWorkspace: WorkspaceId,
    taskId: string,
    callerConversation?: string
  ): Promise<ToolResult> => {
    const relayFile: RelayFile = { path: file.path, name: file.name, mime: file.mime, size: file.size, kind: file.kind }
    const result = await deps.comm.relay({
      fromWorkspace,
      fromTaskId: taskId,
      ...(callerConversation ? { fromConversation: callerConversation } : {}),
      toWorkspace,
      intent: caption ?? `Here is a file: ${file.name}. Use it as needed.`,
      files: [relayFile]
    })
    if (result.status === 'sent' || result.status === 'responded') return confirm(file, `the ${toWorkspace} agent`, toWorkspace)
    return { text: `Could not hand the file to the ${toWorkspace} agent: ${result.error ?? 'unknown error'}`, isError: true }
  }

  const sendFile: Tool = {
    name: 'send_file',
    description:
      'Send ANY file to ANY destination — the single tool for moving a file across the network. `source` can ' +
      'be an ABSOLUTE path, the bare NAME of a file you just created (resolved in your workspace folder), a ' +
      'data: URL, or the word "screen" (capture the desktop now) or "browser" (capture the embedded page now). ' +
      '`to` is where it goes: "telegram" or "whatsapp" DELIVERS it to that chat as real media (pass ' +
      '`conversationId` for a specific chat id / contact name / JID, otherwise the current chat is used), while ' +
      '"assistant" or "code" HANDS it to that workspace agent (which receives the exact path, and ' +
      'sees the image if it is one). RETURNS confirmation naming exactly what was sent, plus a preview for ' +
      'images so you can verify you sent the right thing. Use this instead of describing a path in a message.',
    // Owner-trusted initiators only — the same gate as message_agent.
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    // A real upload of a possibly-large file plus a capture; the registry's 30s
    // default would kill a legitimate transfer mid-flight.
    timeoutMs: 300_000,
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          enum: [...ALL_TARGETS],
          description:
            'Destination: "telegram"/"whatsapp" to deliver into that chat, or "assistant"/"code" to hand it to that agent.'
        },
        source: {
          type: 'string',
          description:
            'What to send: an absolute path, a file you created (bare name), a data: URL, "screen", or "browser".'
        },
        caption: { type: 'string', description: 'Optional message sent with the file (also the task text for an agent).' },
        conversationId: {
          type: 'string',
          description:
            'For a channel: the Telegram chat id, or a WhatsApp contact name / phone / JID. Omit to use the current chat.'
        }
      },
      required: ['to', 'source']
    },
    approvalReason(input): string | undefined {
      const to = String(input.to ?? '')
      const src = String(input.source ?? '').trim()
      const where =
        typeof input.conversationId === 'string' && input.conversationId.trim() ? ` (${input.conversationId.trim()})` : ''
      if (CAPTURE_SOURCE_RE.test(src)) {
        const what = /^(browser|page|tab)$/i.test(src) ? 'a capture of the browser page' : 'a screenshot of the desktop'
        return `Captures ${what} and sends it to ${to}${where}.`
      }
      return `Sends the file "${src}" off this workspace to ${to}${where}.`
    },
    async run(input): Promise<ToolResult> {
      const to = String(input.to ?? '').trim()
      if (!ALL_TARGETS.includes(to)) {
        return { text: `Invalid destination. Use one of: ${ALL_TARGETS.join(', ')}.`, isError: true }
      }
      const caption = optText(input.caption)
      const fromWorkspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
      const callerConversation =
        typeof input.__conversationId === 'string' && input.__conversationId ? input.__conversationId : undefined
      const scopeKey = typeof input.__scope === 'string' ? input.__scope : ''
      const isOwnerWa =
        fromWorkspace === 'whatsapp' &&
        (isMasterConversation(callerConversation) ||
          scopeKey === 'whatsapp#wa-master' ||
          scopeKey.endsWith('#wa-master') ||
          input.__ownerRelay === true)
      // Non-privileged WhatsApp turns are driven by a contact: they must never capture the owner's
      // desktop. Owner-privileged WhatsApp turns (wa-master / ownerRelay) are allowed.
      if (fromWorkspace === 'whatsapp' && !isOwnerWa && /^(screen|screenshot|desktop)$/i.test(String(input.source ?? '').trim())) {
        return {
          text: 'Capturing the owner\u2019s desktop is not available from WhatsApp — send a file, or source "last_capture" with whatsapp_send_media for a screenshot a tool returned.',
          isError: true
        }
      }

      // Materialize FIRST: one contract for every source shape, and a refusal here
      // (missing file, firewall denial, failed capture) is reported BEFORE anything
      // is delivered — never a half-send.
      let file: MaterializedFile
      try {
        file = await deps.transfer.materialize(String(input.source ?? ''), {
          workspace: fromWorkspace,
          ...(callerConversation ? { conversationId: callerConversation } : {})
        })
      } catch (err) {
        if (err instanceof TransferError) return { text: err.message, isError: true }
        return { text: `Could not prepare that file: ${errText(err)}`, isError: true }
      }

      const target = typeof input.conversationId === 'string' ? input.conversationId.trim() : ''
      if (to === 'telegram') return toTelegram(file, target, caption, callerConversation)
      if (to === 'whatsapp') {
        return toWhatsApp(file, target, caption, fromWorkspace, typeof input.__taskId === 'string' ? input.__taskId : '', callerConversation)
      }
      return toAgent(
        file,
        to as WorkspaceId,
        caption,
        fromWorkspace,
        typeof input.__taskId === 'string' ? input.__taskId : '',
        callerConversation
      )
    }
  }

  return [sendFile]
}

function optText(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
