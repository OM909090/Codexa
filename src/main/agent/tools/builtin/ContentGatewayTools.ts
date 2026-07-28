import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { ContentGatewayItem, IContentGatewayService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/** Workspaces that SEND data into the content workspace (the studio itself is
 *  the receiver, so it is not a sender target). */
const SENDER_WORKSPACES: WorkspaceId[] = ['assistant', 'code', 'telegram', 'whatsapp']

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}
function fromWs(input: Record<string, unknown>): WorkspaceId {
  return isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
}
function fileList(v: unknown): string[] {
  return Array.isArray(v) ? v.map((s) => str(s)).filter(Boolean) : []
}

/** Render one retrieved item for the agent: provenance + text + the master's
 *  file paths (which the content agent can hand to video_import / video_add_clip). */
function renderItem(it: ContentGatewayItem): string {
  const head = `• [${it.id}] from ${it.fromWorkspace}${it.note ? ` — ${it.note}` : ''}`
  const body = it.text ? `\n    ${it.text.slice(0, 800)}` : ''
  const files = it.files.length ? `\n    files:\n${it.files.map((f) => `      - ${f.path}`).join('\n')}` : ''
  return `${head}${body}${files}`
}

/**
 * The content workspace's MASTER GATEWAY, exposed as tools.
 *
 * The content workspace runs many sessions on different reels at once, so no
 * other workspace can know WHICH content session to hand data to. These tools
 * make the gateway that single stable destination:
 *   - other workspaces `content_gateway_send` reference data IN (provenance: who),
 *   - the content agents `content_gateway_get` it back on referral (recording
 *     who retrieved what),
 *   - anyone `content_gateway_list`s the provenance overview,
 *   - the content agent `content_gateway_purge`s what is no longer needed.
 */
export function createContentGatewayTools(gateway: IContentGatewayService): Tool[] {
  const send: Tool = {
    name: 'content_gateway_send',
    description:
      'Send REFERENCE DATA into the Content workspace via its MASTER GATEWAY — the single, stable destination ' +
      'for anything the content agents might need (a reel brief, a message, an image/clip, research). The ' +
      'content workspace runs many sessions at once, so you do NOT address a specific session: you deposit here ' +
      'and it is tagged with WHO sent it. Pass `message` (text/instruction) and/or `files` (ABSOLUTE local ' +
      'paths, copied into the gateway store). The content agents pull it later with content_gateway_get. ' +
      'RETURNS: the stored item id.',
    workspaces: SENDER_WORKSPACES,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The text/instruction/reference to hand to the content workspace.' },
        note: { type: 'string', description: 'Short label/category for the item (e.g. "reel brief", "logo").' },
        files: { type: 'array', items: { type: 'string' }, description: 'Absolute local file paths to copy into the gateway store.' }
      }
    },
    async run(input): Promise<ToolResult> {
      try {
        const message = str(input.message)
        const files = fileList(input.files)
        if (!message && files.length === 0) {
          return { text: 'Provide a `message` and/or `files` to send into the content gateway.', isError: true }
        }
        const item = await gateway.deposit({
          fromWorkspace: fromWs(input as Record<string, unknown>),
          ...(typeof input.__taskId === 'string' ? { fromTaskId: input.__taskId } : {}),
          ...(message ? { text: message } : {}),
          ...(str(input.note) ? { note: str(input.note) } : {}),
          ...(files.length ? { files } : {})
        })
        return { text: `Sent to the content gateway as [${item.id}] (from ${item.fromWorkspace}, ${item.files.length} file(s)). The content agents can retrieve it with content_gateway_get.` }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }
    }
  }

  const list: Tool = {
    name: 'content_gateway_list',
    description:
      'List what is in the Content workspace MASTER GATEWAY — the provenance overview: WHO sent each item, what ' +
      'it is, how many files it carries, and WHO has already retrieved it. WHEN: before producing, to see the ' +
      'reference data other workspaces have handed in; or to confirm something you sent arrived. RETURNS: items ' +
      'newest first.',
    workspaces: ['studio', ...SENDER_WORKSPACES],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Max items (default 100).' } }
    },
    async run(input): Promise<ToolResult> {
      try {
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        const items = await gateway.list(limit)
        if (items.length === 0) return { text: 'The content gateway is empty — nothing has been sent in yet.' }
        const lines = items.map((s) => {
          const took = s.retrievedBy.length
            ? ` · retrieved by: ${s.retrievedBy.map((r) => r.byWorkspace).join(', ')}`
            : ' · not yet retrieved'
          const what = s.note ? ` — ${s.note}` : s.preview ? ` — ${s.preview}` : ''
          return `• [${s.id}] from ${s.fromWorkspace} · ${s.fileCount} file(s)${what}${took}`
        })
        return { text: `${items.length} item(s) in the content gateway (newest first):\n${lines.join('\n')}` }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }
    }
  }

  const get: Tool = {
    name: 'content_gateway_get',
    description:
      'RETRIEVE reference data from the content workspace MASTER GATEWAY, by referral. Example: "give me what ' +
      'the whatsapp agent sent" → pass from:"whatsapp". You can also fetch a specific `id`, or `query` by ' +
      'keyword. This RECORDS that the content workspace retrieved it (provenance out). RETURNS: each item with ' +
      'its text and the gateway file paths — hand those paths to video_import / video_add_clip to use them. ' +
      'Studio-only.',
    workspaces: ['studio'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', enum: SENDER_WORKSPACES, description: 'Only items sent by this workspace (e.g. "whatsapp").' },
        id: { type: 'string', description: 'A specific gateway item id.' },
        query: { type: 'string', description: 'Keyword filter over the note/text/file names.' },
        limit: { type: 'number', description: 'Max items to return (default 20).' }
      }
    },
    async run(input): Promise<ToolResult> {
      try {
        const from = isWorkspaceId(input.from) ? input.from : undefined
        const items = await gateway.retrieve({
          byWorkspace: fromWs(input as Record<string, unknown>),
          ...(from ? { from } : {}),
          ...(str(input.id) ? { id: str(input.id) } : {}),
          ...(str(input.query) ? { query: str(input.query) } : {}),
          ...(typeof input.limit === 'number' ? { limit: input.limit } : {})
        })
        if (items.length === 0) {
          return { text: 'No matching items in the content gateway. Use content_gateway_list to see what is available.' }
        }
        return { text: `Retrieved ${items.length} item(s) from the content gateway:\n${items.map(renderItem).join('\n')}` }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }
    }
  }

  const purge: Tool = {
    name: 'content_gateway_purge',
    description:
      'Delete one item (and its copied files) from the content workspace MASTER GATEWAY. WHEN: reference data ' +
      'that is no longer needed and is just taking up space. Pass the item `id` (from content_gateway_list). ' +
      'Studio-only.',
    workspaces: ['studio'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The gateway item id to purge.' } },
      required: ['id']
    },
    approvalReason(input): string | undefined {
      return `Permanently removes gateway item ${str(input.id) || '(missing id)'} and its files.`
    },
    async run(input): Promise<ToolResult> {
      try {
        const id = str(input.id)
        if (!id) return { text: 'Provide the item `id` to purge.', isError: true }
        const ok = await gateway.purge(id)
        return ok ? { text: `Purged gateway item ${id}.` } : { text: `No gateway item ${id} to purge.`, isError: true }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }
    }
  }

  return [send, list, get, purge]
}
