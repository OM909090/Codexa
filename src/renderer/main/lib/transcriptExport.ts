import type { TimelineItem, TimelineTask } from './restoreTimeline'

/**
 * Session export: the shown transcript as Markdown (and as plain text for
 * "Copy transcript").
 *
 * Pure functions, so they can be tested without the bridge. The export is a
 * faithful rendering of what the transcript shows — user prompts, agent reply
 * text (verbatim Markdown), tool rows, media references, notices and
 * migration/team-update blocks — in order. Thinking blocks are included as
 * quoted lines so the export does not silently lose the agent's reasoning;
 * tool rows are one line each, not the full tool input/result JSON, so the
 * file stays readable.
 *
 * There is no existing export/download pattern in the app to reuse: the
 * whiteboard "export" saves via IPC to the workspace, and the only
 * browser-download in the renderer is WhatsApp's `<a download>` for
 * documents. So the Markdown file is downloaded the same way — a Blob +
 * anchor click — which works in the Electron renderer without a new IPC
 * channel or a save dialog.
 */

export function formatTurnTime(createdAt: number): string {
  return new Date(createdAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
}

export function formatExportDate(createdAt: number): string {
  return new Date(createdAt).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

/** File-safe name for the exported file, e.g. `codexa-session-my-task-2026-11-30.md`. */
export function exportFileName(title: string, createdAt?: number): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  const date = new Date(createdAt ?? Date.now())
  const stamp = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate()
  ).padStart(2, '0')}`
  return `codexa-session${slug ? `-${slug}` : ''}-${stamp}.md`
}

/** Best-effort Markdown → plain text for "Copy reply" (the raw Markdown is what "Copy as Markdown" copies). */
export function markdownToPlainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?/m, '').replace(/\n?```\s*$/, ''))
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/^>\s?/gm, '')
    .replace(/^[-*+]\s+\[[ x]\]\s+/gm, '- ')
    .replace(/^\s*[-*_]{3,}\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function toolLine(item: Extract<TimelineItem, { kind: 'tool' }>): string {
  const label = item.label ? `${item.label.verb} ${item.label.target}`.trim() : item.name
  return `- ${label}${item.isError ? ' (failed)' : ''}`
}

function itemToMarkdown(item: TimelineItem): string[] {
  switch (item.kind) {
    case 'text':
      return [item.text]
    case 'thinking':
      return [item.text.split('\n').map((l) => `> ${l}`).join('\n')]
    case 'tool':
      return [toolLine(item)]
    case 'notice':
      return [`> ${item.text}`]
    case 'migration':
      return [`**${item.title}**`, '', item.text]
    case 'team_update':
      return [`**${item.title}**`, '', item.text]
    case 'media':
      return item.media.map(
        (m) =>
          `- ${m.kind}: ${m.name}${m.size > 0 ? ` (${m.size} bytes)` : ''}${m.caption ? ` — ${m.caption}` : ''}`
      )
    case 'compaction':
      return [`> Context compacted: ${item.summary}`]
  }
}

function taskToMarkdown(task: TimelineTask): string[] {
  const lines: string[] = []
  const time = task.createdAt !== undefined ? ` — ${formatTurnTime(task.createdAt)}` : ''
  const model = task.model ? ` · ${task.model}` : ''
  if (task.userText !== undefined || (task.userImages?.length ?? 0) > 0) {
    lines.push(`## You${time}`, '')
    if (task.userText) lines.push(task.userText, '')
    if (task.userImages && task.userImages.length > 0) {
      lines.push(`[${task.userImages.length} attached image${task.userImages.length > 1 ? 's' : ''}]`, '')
    }
  }
  const agentParts: string[] = []
  for (const item of task.items) agentParts.push(...itemToMarkdown(item))
  if (agentParts.length > 0) {
    lines.push(`## Codexa${time}${model}`, '', ...agentParts, '')
  }
  return lines
}

export function buildSessionMarkdown(
  tasks: TimelineTask[],
  opts: { title?: string; sessionCreatedAt?: number }
): string {
  const title = opts.title?.trim() || 'Codexa session'
  const lines: string[] = [`# ${title}`, '']
  if (opts.sessionCreatedAt !== undefined) {
    lines.push(`Session started ${formatExportDate(opts.sessionCreatedAt)}`, '')
  }
  lines.push(`Exported ${formatExportDate(Date.now())}`, '')
  for (const task of tasks) lines.push(...taskToMarkdown(task))
  return lines.join('\n').trimEnd() + '\n'
}

/** Plain-text version of the same transcript, for "Copy transcript". */
export function transcriptText(tasks: TimelineTask[]): string {
  const lines: string[] = []
  for (const task of tasks) {
    const time = task.createdAt !== undefined ? ` (${formatTurnTime(task.createdAt)})` : ''
    if (task.userText) lines.push(`You${time}:`, task.userText, '')
    const reply = task.items
      .filter((i): i is Extract<TimelineItem, { kind: 'text' }> => i.kind === 'text')
      .map((i) => markdownToPlainText(i.text))
      .join('\n\n')
    if (reply) lines.push(`Codexa${time}:`, reply, '')
  }
  return lines.join('\n').trimEnd() + '\n'
}

/** Download a text file via a Blob + anchor click (the app's WhatsApp document download uses the same mechanism). */
export function downloadTextFile(fileName: string, text: string, mime = 'text/markdown'): void {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
