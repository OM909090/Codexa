/**
 * Pure helpers for streaming an agent turn's live progress to a chat (Telegram).
 * `summarizeToolCall` turns a tool call into a short, human-readable step line;
 * `buildStreamStatus` composes the running step list into a single status
 * message that the bridge edits in place. Pure so both are unit-testable and
 * carry no chat/transport dependency.
 */

/** Clip a string to a bounded, single-line form. */
function clip(v: unknown, max: number): string {
  const t = typeof v === 'string' ? v : ''
  const c = t.replace(/\s+/g, ' ').trim()
  return c.length > max ? `${c.slice(0, max - 1)}…` : c
}

/** Humanize a tool call into a short step line (e.g. "Reading src/index.ts",
 *  "Running: npm test", "Searching the web: …"). Falls back to a spaced tool
 *  name so an unknown tool still reads sensibly. */
export function summarizeToolCall(name: string, input: Record<string, unknown> = {}): string {
  const path = clip(input.path, 48)
  switch (name) {
    case 'read_file':
      return Array.isArray(input.paths) ? `Reading ${input.paths.length} files` : `Reading ${path || 'a file'}`
    case 'read_document':
      return Array.isArray(input.paths) ? `Reading ${input.paths.length} documents` : `Reading ${path || 'a document'}`
    case 'write_file':
      return `Writing ${path || 'a file'}`
    case 'edit_file':
      return `Editing ${path || 'a file'}`
    case 'edit_many': {
      const edits = Array.isArray(input.edits) ? input.edits : []
      const files = new Set(
        edits
          .map((e) => ((e as Record<string, unknown> | null)?.['path']))
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      )
      return files.size > 0 ? `Editing ${edits.length} spot(s) in ${files.size} file(s)` : 'Editing files'
    }
    case 'list_dir':
      return `Listing ${path || 'a folder'}`
    case 'search_files':
      return `Searching files for "${clip(input.query, 40)}"`
    case 'run_command':
      return `Running: ${clip(input.command, 56)}`
    case 'web_search':
      return `Searching the web: "${clip(input.query, 40)}"`
    case 'web_fetch':
      return `Fetching ${clip(input.url, 56)}`
    case 'create_pdf':
      return `Creating PDF ${path || ''}`.trim()
    case 'create_docx':
      return `Creating document ${path || ''}`.trim()
    case 'open_file':
      return `Opening ${path || 'a file'}`
    case 'whatsapp_send_message':
      return 'Sending a WhatsApp message'
    case 'whatsapp_send_media':
      return 'Sending WhatsApp media'
    case 'telegram_send_message':
      return 'Sending a Telegram message'
    case 'swarm_map':
      return 'Mapping the project'
    case 'swarm_dispatch':
      return 'Putting a swarm of agents on the project'
    case 'swarm_note':
    case 'swarm_handoff':
      return 'Coordinating with the swarm'
    case 'swarm_read_doc':
      return 'Reading the swarm progress document'
    case 'remember':
    case 'write_artifact':
      return 'Saving a note'
    default:
      if (name.startsWith('browser_')) return `Browser: ${name.slice(8).replace(/_/g, ' ')}`
      if (name.startsWith('knowledge_')) return `Knowledge: ${name.slice(10).replace(/_/g, ' ')}`
      return name.replace(/_/g, ' ')
  }
}

const HEADER_WORKING = '⚙️ Working…'
const HEADER_DONE = '✅ Done'

export interface StreamStatusOpts {
  done?: boolean
  /** Max step lines to show; older steps collapse into a "+N earlier" note. */
  maxLines?: number
}

/**
 * Compose the live status message from the running step list. Keeps only the
 * most recent `maxLines` steps (older ones summarized as "+N earlier steps") so
 * the message never grows past Telegram's limits, and prefixes a header that
 * flips to "Done" when the turn completes.
 */
export function buildStreamStatus(steps: string[], opts: StreamStatusOpts = {}): string {
  const max = Math.max(1, opts.maxLines ?? 12)
  const shown = steps.length > max ? steps.slice(steps.length - max) : steps
  const omitted = steps.length - shown.length
  const header = opts.done ? HEADER_DONE : HEADER_WORKING
  const body = shown.map((s) => `• ${s}`)
  const more = omitted > 0 ? [`…(+${omitted} earlier step${omitted === 1 ? '' : 's'})`] : []
  return [header, ...more, ...body].join('\n')
}
