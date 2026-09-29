import { randomUUID } from 'node:crypto'
import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { AskAnswer, AskOption, AskQuestion, AskRequest } from '@shared/ipc'
import type { IAskService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/** Bounds so one call can't flood the owner with an unusable form. */
const MAX_QUESTIONS = 10
const MAX_OPTIONS = 12

/**
 * `ask_questions` — the agent asks the OWNER one or more questions with optional
 * choices and waits for the answers before continuing.
 *
 * Each option may be flagged `recommended`; if the owner skips or does not answer
 * in time, the recommended options are chosen automatically (see AskService), so
 * the agent never hangs waiting on a human.
 *
 * UI-driven workspaces only (assistant/code). Telegram/WhatsApp turns come
 * from a phone with no form to answer, so the tool is not offered there — those
 * agents simply ask in a normal message.
 */
export function createAskTools(ask: IAskService): Tool[] {
  const askQuestions: Tool = {
    name: 'ask_questions',
    description:
      'Ask the OWNER one or more questions and WAIT for the answers before continuing (shown as a form). Use ' +
      'when you need a decision or clarification you cannot safely assume — which option, which files, yes/no, ' +
      'a value. Each question may offer choices, and you may mark choices `recommended`; if the owner does not ' +
      'answer, the recommended choices are auto-selected — so always set a sensible recommended option. Ask ' +
      'everything you need in ONE call, keep it concrete. RETURNS: the owner\u2019s answers (or the recommended defaults).',
    workspaces: ['assistant', 'code'],
    destructive: false,
    // Waits for a human — exempt from the registry's short timeout. AskService
    // has its own generous timeout that then auto-picks the recommended options.
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional one-line intro shown above the questions (why you are asking).' },
        questions: {
          type: 'array',
          description: 'The questions to ask (1-10). Ask everything in ONE call rather than many.',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'The question text.' },
              options: {
                type: 'array',
                description: 'Choices for this question. Omit for a free-text answer.',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: 'The choice text (also its returned value).' },
                    recommended: { type: 'boolean', description: 'Mark the choice you recommend — auto-selected if the owner does not answer.' }
                  },
                  required: ['label']
                }
              },
              multiple: { type: 'boolean', description: 'Allow selecting more than one choice.' },
              allowText: { type: 'boolean', description: 'Allow a free-text answer in addition to the choices.' }
            },
            required: ['question']
          }
        }
      },
      required: ['questions']
    },
    async run(input, signal): Promise<ToolResult> {
      const workspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
      const taskId = typeof input.__taskId === 'string' ? input.__taskId : ''
      const questions = parseQuestions(input.questions)
      if (questions.length === 0) {
        return { text: 'Provide `questions`: a non-empty list, each with a `question` and optional `options`.', isError: true }
      }
      const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 300) : undefined
      const req: AskRequest = {
        id: randomUUID(),
        taskId,
        workspace,
        ...(title ? { title } : {}),
        questions
      }
      const res = await ask.ask(req, signal)
      return { text: formatAnswers(req, res) }
    }
  }
  return [askQuestions]
}

function parseQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw)) return []
  const out: AskQuestion[] = []
  for (const q of raw.slice(0, MAX_QUESTIONS)) {
    if (!q || typeof q !== 'object') continue
    const rec = q as Record<string, unknown>
    const text = typeof rec.question === 'string' ? rec.question.trim() : ''
    if (!text) continue
    out.push({
      id: `q${out.length + 1}`,
      text: text.slice(0, 500),
      options: parseOptions(rec.options),
      ...(rec.multiple === true ? { multi: true } : {}),
      ...(rec.allowText === true ? { allowText: true } : {})
    })
  }
  return out
}

function parseOptions(raw: unknown): AskOption[] {
  if (!Array.isArray(raw)) return []
  const out: AskOption[] = []
  for (const o of raw.slice(0, MAX_OPTIONS)) {
    if (!o || typeof o !== 'object') continue
    const rec = o as Record<string, unknown>
    const label = typeof rec.label === 'string' ? rec.label.trim() : ''
    if (!label) continue
    const clamped = label.slice(0, 200)
    out.push({ value: clamped, label: clamped, ...(rec.recommended === true ? { recommended: true } : {}) })
  }
  return out
}

/** Render the resolved answers back to the agent as readable text. */
function formatAnswers(req: AskRequest, res: { answers: AskAnswer[]; auto?: boolean }): string {
  const byId = new Map(res.answers.map((a) => [a.id, a]))
  const lines = req.questions.map((q) => {
    const a = byId.get(q.id)
    const parts: string[] = []
    if (a && a.values.length > 0) parts.push(a.values.join(', '))
    if (a?.text) parts.push(a.text)
    return `Q: ${q.text}\nA: ${parts.length > 0 ? parts.join(' \u2014 ') : '(no answer)'}`
  })
  const header = res.auto
    ? 'The owner did not answer, so the RECOMMENDED options were auto-selected:'
    : 'The owner answered:'
  return `${header}\n\n${lines.join('\n\n')}`
}
