import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { IWorkingMemoryService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import { MAX_NOTES_CHARS } from '../../../memory/WorkingMemoryService'

/**
 * `update_notes` / `read_notes` — the agent's DURABLE, FREE-FORM SCRATCHPAD for
 * the current task (the "structured note-taking" long-horizon lever).
 *
 * Unlike `write_todos` (a structured checklist) this is prose the agent owns: the
 * architectural decisions it made, key file paths, an unresolved bug, the next
 * step it intends. It is stored in Tier-1 working memory keyed by the
 * orchestrator-injected `__scope` (= memKey, i.e. workspace#session), so it is
 * isolated PER SESSION, persists across an app restart, and — crucially — the
 * ContextAssembler pins it back into EVERY subsequent turn's system prompt as a
 * volatile block. That is what lets it survive a context compaction: when the
 * live history is summarized and re-initialized, the notes the agent chose to
 * keep are re-surfaced verbatim instead of being lost to the summary.
 *
 * Backend-only: notes reach the model through the pinned context block and the
 * tool-result transcript, so there is no UI event to emit and no `bus` dependency
 * — the tool needs only the working-memory service.
 */
export function createNotesTools(workingMemory?: IWorkingMemoryService): Tool[] {
  const updateNotes: Tool = {
    name: 'update_notes',
    description:
      'Save durable NOTES for THIS task — decisions made, key facts, file paths, unresolved bugs, next ' +
      'steps — to a private scratchpad that is shown back to you every turn and survives a context ' +
      'compaction or restart. mode "append" (default) adds to what is there; "replace" overwrites it all. ' +
      'Record anything you must not forget during long, multi-step work; the oldest lines are trimmed when ' +
      'the scratchpad is full.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note text to save.' },
        mode: { type: 'string', enum: ['append', 'replace'], description: '"append" (default) or "replace".' }
      },
      required: ['text']
    },
    async run(input): Promise<ToolResult> {
      if (!workingMemory) return { text: 'Notes are unavailable (no working-memory service).', isError: true }
      const text = typeof input.text === 'string' ? input.text : ''
      const addition = text.trim()
      if (!addition) return { text: 'Provide `text` — the note to save.', isError: true }
      const replace = input.mode === 'replace'
      const scope = resolveScope(input)
      const before = workingMemory.notesFor(scope).length
      const after = replace ? workingMemory.setNotes(scope, text) : workingMemory.appendNote(scope, text)
      // Detect the size-cap trim so the model knows the scratchpad didn't store
      // everything verbatim (it can then consolidate rather than assume growth).
      const expected = replace ? addition.length : before > 0 ? before + 1 + addition.length : addition.length
      const trimmed = after < Math.min(expected, MAX_NOTES_CHARS)
      return {
        text:
          `Notes ${replace ? 'replaced' : 'updated'} (${after} chars)` +
          `${trimmed ? '; oldest lines trimmed to fit the size cap' : ''}.`
      }
    }
  }

  const readNotes: Tool = {
    name: 'read_notes',
    description:
      'Read back your durable NOTES scratchpad for this task. It is also shown automatically each turn; ' +
      'call this to re-check the exact saved text (e.g. right after a compaction).',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      if (!workingMemory) return { text: 'Notes are unavailable (no working-memory service).', isError: true }
      const notes = workingMemory.notesFor(resolveScope(input))
      return {
        text: notes || 'Your notes scratchpad is empty for this task. Use update_notes to record something.'
      }
    }
  }

  return [updateNotes, readNotes]
}

/**
 * The scope the ContextAssembler reads (the orchestrator injects `__scope` =
 * memKey, i.e. workspace#session, giving PER-SESSION isolation). Mirrors the
 * resolution in TodoTools: fall back to the bare workspace only when the
 * orchestrator did not stamp a scope.
 */
function resolveScope(input: Record<string, unknown>): string {
  if (typeof input.__scope === 'string' && input.__scope) return input.__scope
  const workspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
  return workspace
}
