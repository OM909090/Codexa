import { useAgentRuntimeStore } from '../store/agentRuntimeStore'
import { useSessionStore } from '../store/sessionStore'
import { useUIStore } from '../store/uiStore'
import type { ChatMessage, ContentBlock, ModelInfo, ThinkingLevel } from '../llm/types'
import { scheduleFlush } from './streamFlush'
import { coerceThinkingLevelForModel, isThinkingEnabled } from '../utils/thinking'

async function refreshSessionsSilently() {
  try {
    const res = await window.agentAPI.listSessions()
    if (res.success && Array.isArray(res.data)) {
      useSessionStore.getState().setSessions(res.data)
    }
  } catch (e) {
    console.error('Failed to refresh sessions:', e)
  }
}

function updateActiveSessionMessages(
  sessionId: string,
  updater: (messages: ChatMessage[], active: NonNullable<ReturnType<typeof useSessionStore.getState>['activeSession']>) => ChatMessage[],
) {
  useSessionStore.setState((s) => {
    if (!s.activeSession || s.activeSession.id !== sessionId) return s
    const updated = updater(s.activeSession.messages, s.activeSession)
    if (updated === s.activeSession.messages) return s
    return {
      sessions: s.sessions.map((sess) =>
        sess.id === sessionId ? { ...sess, messages: updated } : sess,
      ),
      activeSession: { ...s.activeSession, messages: updated },
    }
  })
}

function initialAssistantContent(thinkingLevel: ThinkingLevel, model: ModelInfo): ContentBlock[] {
  return isThinkingEnabled(thinkingLevel, model)
    ? [{ type: 'thinking', text: '' }]
    : [{ type: 'text', text: '' }]
}

function ensureAssistantDraft(sessionId: string, draftId: string) {
  updateActiveSessionMessages(sessionId, (messages, active) => {
    if (messages.some((m) => m.id === draftId)) return messages
    const draft: ChatMessage = {
      id: draftId,
      role: 'assistant',
      content: initialAssistantContent(active.thinkingLevel, active.model),
      rawText: '',
      timestamp: Date.now(),
      model: active.model.id,
      thinkingLevel: active.thinkingLevel,
    }
    return [...messages, draft]
  })
}

function upsertMessage(sessionId: string, message: ChatMessage, beforeId?: string) {
  updateActiveSessionMessages(sessionId, (messages) => {
    if (messages.some((m) => m.id === message.id)) return messages
    const next = [...messages]
    const beforeIdx = beforeId ? next.findIndex((m) => m.id === beforeId) : -1
    if (beforeIdx >= 0) next.splice(beforeIdx, 0, message)
    else next.push(message)
    return next
  })
}

function patchDraft(
  sessionId: string,
  draftId: string,
  updater: (message: ChatMessage) => ChatMessage,
) {
  updateActiveSessionMessages(sessionId, (messages) =>
    messages.map((m) => (m.id === draftId ? updater(m) : m)),
  )
}

export async function runTask(
  task: string,
  editorContext: Record<string, unknown>,
  workingMode: 'chat' | 'plan' | 'agent' | 'autopilot' = 'agent',
) {
  const activeSession = useSessionStore.getState().activeSession
  const projectRoot = useUIStore.getState().projectRoot

  useAgentRuntimeStore.getState().patch({
    status: 'running',
    startedAt: Date.now(),
    steps: [],
    currentThought: '',
    currentAction: '',
    currentCommand: '',
    lastError: null,
    finishedAt: null,
    pendingQuestion: null,
  })
  useSessionStore.getState().setStreaming(true)

  try {
    const root = projectRoot || (editorContext?.projectRoot as string) || ''
    const result = await window.agentAPI.runTask(
      task,
      editorContext || {},
      root,
      undefined,
      activeSession?.id,
      workingMode,
    )
    if (result.success) {
      const taskData = result.data
      useAgentRuntimeStore.getState().patch({
        status: taskData?.status === 'error' ? 'error' : 'done',
        currentThought: taskData?.result ?? useAgentRuntimeStore.getState().currentThought,
        lastError: taskData?.status === 'error' ? taskData?.error ?? null : null,
        finishedAt: Date.now(),
      })
      await refreshSessionsSilently()
    } else {
      useAgentRuntimeStore.getState().patch({
        status: 'error',
        lastError: result.error ?? 'Unknown error',
        currentThought: result.error ?? 'Unknown error',
        finishedAt: Date.now(),
      })
    }
  } catch (err: any) {
    useAgentRuntimeStore.getState().patch({
      status: 'error',
      lastError: err.message,
      currentThought: err.message,
      finishedAt: Date.now(),
    })
  } finally {
    useSessionStore.getState().setStreaming(false)
  }
}

export async function runChat(
  text: string,
  mode: 'chat' | 'agent' | 'plan' | 'autopilot',
) {
  const activeSession = useSessionStore.getState().activeSession
  if (!text.trim() || !activeSession) return

  useSessionStore.getState().setStreaming(true)
  useAgentRuntimeStore.getState().patch({ status: 'running', startedAt: Date.now() })

  const thinkingLevel = coerceThinkingLevelForModel(activeSession.thinkingLevel, activeSession.model)
  const userMessageId = `user-${crypto.randomUUID()}`
  const draftId = `draft-${crypto.randomUUID()}`
  const userMessage: ChatMessage = {
    id: userMessageId,
    role: 'user',
    content: [{ type: 'text', text }],
    rawText: text,
    timestamp: Date.now(),
  }
  const assistantDraft: ChatMessage = {
    id: draftId,
    role: 'assistant',
    content: initialAssistantContent(thinkingLevel, activeSession.model),
    rawText: '',
    timestamp: Date.now(),
    model: activeSession.model.id,
    thinkingLevel,
  }

  updateActiveSessionMessages(activeSession.id, (messages) => {
    const withoutDuplicates = messages.filter((m) => m.id !== userMessageId && m.id !== draftId)
    return [...withoutDuplicates, userMessage, assistantDraft]
  })

  const sessionId = activeSession.id
  let textBuf = ''
  let thinkBuf = ''

  const flushTextNow = () => {
    const batch = textBuf
    textBuf = ''
    if (!batch) return
    patchDraft(sessionId, draftId, (m) => {
      const newContent = [...m.content]
      const lastBlock = newContent[newContent.length - 1]
      if (lastBlock?.type === 'text') {
        newContent[newContent.length - 1] = { ...lastBlock, text: (lastBlock.text ?? '') + batch }
      } else {
        newContent.push({ type: 'text', text: batch })
      }
      return { ...m, content: newContent, rawText: m.rawText + batch }
    })
  }

  const flushThinkingNow = () => {
    const batch = thinkBuf
    thinkBuf = ''
    if (!batch) return
    patchDraft(sessionId, draftId, (m) => {
      const newContent = [...m.content]
      const existingIdx = newContent.findIndex((b) => b.type === 'thinking')
      if (existingIdx >= 0) {
        const block = newContent[existingIdx]
        newContent[existingIdx] = { ...block, text: (block.text ?? '') + batch }
      } else {
        newContent.unshift({ type: 'thinking', text: batch })
      }
      return { ...m, content: newContent }
    })
  }

  try {
    const api = (window as any).agentAPI
    if (!api?.streamChat) {
      throw new Error('Streaming chat IPC not registered yet — restart the app.')
    }
    await api.streamChat(
      {
        sessionId: activeSession.id,
        model: activeSession.model,
        thinkingLevel,
        text,
        userMessageId,
        workingMode: mode,
      },
      (event: any) => {
        switch (event.type) {
          case 'user_message': {
            const message = event.message as ChatMessage | undefined
            if (!message) break
            upsertMessage(sessionId, message, draftId)
            break
          }
          case 'text_delta': {
            ensureAssistantDraft(sessionId, draftId)
            textBuf += event.delta ?? ''
            scheduleFlush(`chat-text:${sessionId}`, () => {
              flushTextNow()
            })
            break
          }
          case 'thinking_delta': {
            ensureAssistantDraft(sessionId, draftId)
            thinkBuf += event.delta ?? ''
            scheduleFlush(`chat-think:${sessionId}`, () => {
              flushThinkingNow()
            })
            break
          }
          case 'tool_use_start': {
            ensureAssistantDraft(sessionId, draftId)
            flushThinkingNow()
            flushTextNow()
            const toolId = event.toolId ?? `tool-${Date.now()}`
            patchDraft(sessionId, draftId, (m) => {
              const exists = m.content.some((b) => b.type === 'tool_use' && b.toolId === toolId)
              if (exists) return m
              return {
                ...m,
                content: [
                  ...m.content,
                  { type: 'tool_use', toolId, toolName: event.toolName, toolInput: {} },
                ],
              }
            })
            break
          }
          case 'tool_use_delta': {
            ensureAssistantDraft(sessionId, draftId)
            flushThinkingNow()
            flushTextNow()
            const toolId = event.toolId ?? `tool-${Date.now()}`
            patchDraft(sessionId, draftId, (m) => {
              let found = false
              const content = m.content.map((b) => {
                if (b.type !== 'tool_use' || b.toolId !== toolId) return b
                found = true
                const currentDelta = (b as any).__inputDelta ?? ''
                const nextDelta = currentDelta + (event.toolInputDelta ?? '')
                let parsedInput = b.toolInput ?? {}
                try { parsedInput = JSON.parse(nextDelta) } catch { /* partial json */ }
                return {
                  ...b,
                  toolName: event.toolName ?? b.toolName,
                  toolInput: parsedInput,
                  __inputDelta: nextDelta,
                } as ContentBlock
              })
              if (!found) {
                content.push({
                  type: 'tool_use',
                  toolId,
                  toolName: event.toolName,
                  toolInput: {},
                  __inputDelta: event.toolInputDelta ?? '',
                } as ContentBlock)
              }
              return { ...m, content }
            })
            break
          }
          case 'tool_result': {
            ensureAssistantDraft(sessionId, draftId)
            flushThinkingNow()
            flushTextNow()
            const toolId = event.toolId ?? `tool-${Date.now()}`
            patchDraft(sessionId, draftId, (m) => {
              let found = false
              const content = m.content.map((b) => {
                if (b.type !== 'tool_use' || b.toolId !== toolId) return b
                found = true
                return {
                  ...b,
                  toolName: event.toolName ?? b.toolName,
                  toolInput: event.toolInput ?? b.toolInput,
                  toolResultContent: event.toolResult,
                  toolResultIsError: event.toolSuccess === false,
                  durationMs: event.durationMs,
                }
              })
              if (!found) {
                content.push({
                  type: 'tool_use',
                  toolId,
                  toolName: event.toolName,
                  toolInput: event.toolInput ?? {},
                  toolResultContent: event.toolResult,
                  toolResultIsError: event.toolSuccess === false,
                  durationMs: event.durationMs,
                })
              }
              return { ...m, content }
            })
            break
          }
          case 'tool_use_end':
            break
          case 'message_end':
            break
          case 'error':
            useAgentRuntimeStore.getState().patch({
              status: 'error',
              lastError: event.error,
              finishedAt: Date.now(),
            })
            break
        }
      },
    )
    flushThinkingNow()
    flushTextNow()
    useAgentRuntimeStore.getState().patch({ status: 'done', finishedAt: Date.now() })
    await refreshSessionsSilently()
    try {
      const ctx = await window.agentAPI.getContextState(activeSession.id)
      if (ctx.success) useSessionStore.getState().setContextWindowState(ctx.data)
    } catch (e) {
      console.error('Failed to get context state:', e)
    }
  } catch (err: any) {
    useAgentRuntimeStore.getState().patch({
      status: 'error',
      lastError: err.message,
      finishedAt: Date.now(),
    })
  } finally {
    useSessionStore.getState().setStreaming(false)
  }
}

export async function cancelTask() {
  const agent = useAgentRuntimeStore.getState()
  const activeSession = useSessionStore.getState().activeSession
  try {
    const cancelId = agent.taskId || activeSession?.id || ''
    await window.agentAPI.cancelTask(cancelId)
    useAgentRuntimeStore.getState().patch({ status: 'cancelled', finishedAt: Date.now() })
  } catch (err: any) {
    useAgentRuntimeStore.getState().patch({ lastError: err.message })
  } finally {
    useSessionStore.getState().setStreaming(false)
  }
}

export function cancelChat() {
  useSessionStore.getState().setStreaming(false)
  useAgentRuntimeStore.getState().patch({ status: 'cancelled', finishedAt: Date.now() })
}

export function answerQuestion(answer: string) {
  const requestId = useAgentRuntimeStore.getState().pendingQuestion?.requestId
  window.agentAPI.answerQuestion(requestId ?? '', answer)
  useAgentRuntimeStore.getState().patch({ pendingQuestion: null })
}

export async function setAgentApiKey(apiKey: string) {
  await window.agentAPI.setApiKey(apiKey)
}
