import { useAgentRuntimeStore, type StreamToolCall } from '../store/agentRuntimeStore'
import { useSessionStore } from '../store/sessionStore'
import { useUIStore } from '../store/uiStore'
import type { ChatMessage, ContentBlock } from '../llm/types'
import { scheduleFlush } from './streamFlush'
import { isThinkingEnabled } from '../utils/thinking'

const INITIAL_AGENT = {
  status: 'idle' as const,
  currentThought: '',
  currentAction: '',
  currentCommand: '',
  steps: [] as StreamToolCall[],
  taskId: null as string | null,
  lastError: null as string | null,
  startedAt: null as number | null,
  finishedAt: null as number | null,
  pendingQuestion: null as {
    requestId: string
    question: string
    options: string[]
  } | null,
}

let bridgeReady = false
const textDeltaBuffers = new Map<string, string>()
const thinkingDeltaBuffers = new Map<string, string>()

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

function flushAssistantTextDelta(sessionId: string) {
  const batch = textDeltaBuffers.get(sessionId) ?? ''
  textDeltaBuffers.delete(sessionId)
  if (!batch) return

  useAgentRuntimeStore.getState().patch({ currentThought: batch.slice(-200) })

  useSessionStore.setState((s) => {
    if (!s.activeSession || s.activeSession.id !== sessionId) return s
    const lastIdx = s.activeSession.messages.length - 1
    const updated = s.activeSession.messages.map((m, i) => {
      if (i !== lastIdx || m.role !== 'assistant') return m
      const newContent = [...m.content]
      const lastBlock = newContent[newContent.length - 1]
      if (lastBlock?.type === 'text') {
        if (lastBlock.text?.endsWith(batch)) return m
        newContent[newContent.length - 1] = { ...lastBlock, text: (lastBlock.text ?? '') + batch }
      } else {
        newContent.push({ type: 'text', text: batch })
      }
      return { ...m, content: newContent, rawText: m.rawText + batch }
    })
    return {
      sessions: s.sessions.map((sess) =>
        sess.id === sessionId ? { ...sess, messages: updated } : sess,
      ),
      activeSession: { ...s.activeSession, messages: updated },
    }
  })
}

function appendAssistantTextDelta(text: string) {
  if (!text) return
  const sessionId = useSessionStore.getState().activeSession?.id
  if (!sessionId) return

  const prev = textDeltaBuffers.get(sessionId) ?? ''
  textDeltaBuffers.set(sessionId, prev + text)

  scheduleFlush(`text:${sessionId}`, () => {
    flushAssistantTextDelta(sessionId)
  })
}

function flushThinkingDelta(sessionId: string) {
  const batch = thinkingDeltaBuffers.get(sessionId) ?? ''
  thinkingDeltaBuffers.delete(sessionId)
  if (!batch) return

  useAgentRuntimeStore.getState().patch({ currentThought: 'Thinking...' })

  useSessionStore.setState((s) => {
    if (!s.activeSession || s.activeSession.id !== sessionId) return s
    const lastIdx = s.activeSession.messages.length - 1
    const updated = s.activeSession.messages.map((m, i) => {
      if (i !== lastIdx || m.role !== 'assistant') return m
      const newContent = [...m.content]
      const lastBlock = newContent[newContent.length - 1]
      if (lastBlock?.type === 'thinking') {
        newContent[newContent.length - 1] = { ...lastBlock, text: (lastBlock.text ?? '') + batch }
      } else {
        newContent.push({ type: 'thinking', text: batch })
      }
      return { ...m, content: newContent }
    })
    return {
      sessions: s.sessions.map((sess) =>
        sess.id === sessionId ? { ...sess, messages: updated } : sess,
      ),
      activeSession: { ...s.activeSession, messages: updated },
    }
  })
}

function appendThinkingDelta(text: string) {
  if (!text) return
  const sessionId = useSessionStore.getState().activeSession?.id
  if (!sessionId) return

  const prev = thinkingDeltaBuffers.get(sessionId) ?? ''
  thinkingDeltaBuffers.set(sessionId, prev + text)

  scheduleFlush(`think:${sessionId}`, () => {
    flushThinkingDelta(sessionId)
  })
}

function handleUIEvent(event: any) {
  if (!event) return
  const agent = useAgentRuntimeStore.getState()
  const ui = useUIStore.getState()
  const eventSessionId = event.conversationId ?? useSessionStore.getState().activeSession?.id

  switch (event.type) {
    case 'agent_started':
      useAgentRuntimeStore.getState().patch({
        ...INITIAL_AGENT,
        status: 'running',
        startedAt: Date.now(),
        taskId: event.conversationId,
      })
      void refreshSessionsSilently()
      break
    case 'agent_stream_start': {
      const data = event.data as any
      const messageId = data.messageId
      useSessionStore.setState((s) => {
        if (!s.activeSession) return s
        if (s.activeSession.messages.some((m) => m.id === messageId)) return s
        const draft: ChatMessage = {
          id: messageId,
          role: 'assistant',
          content: isThinkingEnabled(s.activeSession.thinkingLevel, s.activeSession.model)
            ? [{ type: 'thinking', text: '' }]
            : [],
          rawText: '',
          timestamp: Date.now(),
          model: s.activeSession.model.id,
          thinkingLevel: s.activeSession.thinkingLevel,
        }
        const updated = [...s.activeSession.messages, draft]
        return {
          sessions: s.sessions.map((sess) =>
            sess.id === s.activeSession!.id ? { ...sess, messages: updated } : sess,
          ),
          activeSession: { ...s.activeSession, messages: updated },
        }
      })
      break
    }
    case 'agent_user_message': {
      const data = event.data as any
      const message = data?.message as ChatMessage | undefined
      if (!message) break
      useSessionStore.setState((s) => {
        if (!s.activeSession || s.activeSession.id !== eventSessionId) return s
        if (s.activeSession.messages.some((m) => m.id === message.id)) return s
        const updated = [...s.activeSession.messages, message]
        return {
          sessions: s.sessions.map((sess) =>
            sess.id === s.activeSession!.id ? { ...sess, messages: updated } : sess,
          ),
          activeSession: { ...s.activeSession, messages: updated },
        }
      })
      break
    }
    case 'agent_thinking':
      appendThinkingDelta((event.data as any)?.text ?? '')
      break
    case 'agent_message':
      appendAssistantTextDelta((event.data as any)?.text ?? '')
      break
    case 'agent_tool_call_start': {
      const data = event.data as any
      if (eventSessionId) {
        flushThinkingDelta(eventSessionId)
        flushAssistantTextDelta(eventSessionId)
      }
      useSessionStore.setState((s) => {
        if (!s.activeSession) return s
        const lastIdx = s.activeSession.messages.length - 1
        const updated = s.activeSession.messages.map((m, i) => {
          if (i !== lastIdx || m.role !== 'assistant') return m
          const existing = m.content.some((b) => b.type === 'tool_use' && b.toolId === data.toolId)
          const newContent = existing
            ? m.content.map((b) =>
                b.type === 'tool_use' && b.toolId === data.toolId
                  ? { ...b, toolName: data.toolName ?? b.toolName }
                  : b,
              )
            : [
                ...m.content,
                { type: 'tool_use', toolId: data.toolId, toolName: data.toolName, toolInput: {} as any },
              ] as ContentBlock[]
          return { ...m, content: newContent }
        })
        return {
          sessions: s.sessions.map((sess) =>
            sess.id === s.activeSession!.id ? { ...sess, messages: updated } : sess,
          ),
          activeSession: { ...s.activeSession, messages: updated },
        }
      })
      break
    }
    case 'agent_tool_call_delta': {
      const data = event.data as any
      if (eventSessionId) {
        flushThinkingDelta(eventSessionId)
        flushAssistantTextDelta(eventSessionId)
      }
      useSessionStore.setState((s) => {
        if (!s.activeSession) return s
        const lastIdx = s.activeSession.messages.length - 1
        const updated = s.activeSession.messages.map((m, i) => {
          if (i !== lastIdx || m.role !== 'assistant') return m
          const newContent = m.content.map((b) => {
            if (b.type === 'tool_use' && b.toolId === data.toolId) {
              const currentDelta = (b as any).__inputDelta || ''
              const newDelta = currentDelta + data.delta
              let parsedInput = {}
              try { parsedInput = JSON.parse(newDelta) } catch { /* partial json */ }
              return { ...b, toolInput: parsedInput, __inputDelta: newDelta }
            }
            return b
          }) as ContentBlock[]
          return { ...m, content: newContent }
        })
        return {
          sessions: s.sessions.map((sess) =>
            sess.id === s.activeSession!.id ? { ...sess, messages: updated } : sess,
          ),
          activeSession: { ...s.activeSession, messages: updated },
        }
      })
      break
    }
    case 'agent_tool_call': {
      const data = event.data as any
      if (eventSessionId) {
        flushThinkingDelta(eventSessionId)
        flushAssistantTextDelta(eventSessionId)
      }
      const toolId = data.toolId ?? String(Date.now())
      const newStep: StreamToolCall = {
        id: toolId,
        name: data.toolName,
        input: data.toolInput ?? {},
        startedAt: Date.now(),
      }
      useAgentRuntimeStore.getState().patch({
        currentAction: data.toolName,
        currentCommand: JSON.stringify(data.toolInput).slice(0, 200),
        steps: agent.steps.some((step) => step.id === toolId)
          ? agent.steps.map((step) => step.id === toolId ? { ...step, input: data.toolInput ?? step.input } : step)
          : [...agent.steps, newStep],
      })

      if (data.toolName.startsWith('browser_')) {
        ui.setBrowserMode(true)
      } else if (data.toolName.startsWith('desktop_')) {
        ui.setDesktopMode(true)
        ui.setDesktopState(
          `${data.toolName}(${JSON.stringify(data.toolInput ?? {}).slice(0, 120)})`,
          ui.desktopThought,
          true,
        )
      }

      let actionType: any = 'click'
      if (data.toolName === 'write_file' || data.toolName === 'browser_type') actionType = 'type'
      else if (data.toolName === 'browser_navigate') actionType = 'navigate'
      else if (data.toolName === 'browser_scroll') actionType = 'scroll'
      else if (data.toolName === 'browser_screenshot') actionType = 'screenshot'
      else if (data.toolName === 'read_file') actionType = 'read_file'
      else if (data.toolName === 'run_command') actionType = 'run_command'
      else if (data.toolName === 'search_codebase') actionType = 'search_codebase'
      else if (data.toolName === 'fetch_url') actionType = 'fetch_url'
      else if (data.toolName === 'list_directory') actionType = 'list_directory'
      else if (data.toolName === 'spawn_subagent') actionType = 'spawn_subagent'

      ui.addBrowserAction({
        id: toolId,
        type: actionType,
        description: `${data.toolName}(${JSON.stringify(data.toolInput).slice(0, 80)})`,
        status: 'running',
        timestamp: Date.now(),
      })

      useSessionStore.setState((s) => {
        if (!s.activeSession) return s
        const lastIdx = s.activeSession.messages.length - 1
        const updated = s.activeSession.messages.map((m, i) => {
          if (i !== lastIdx || m.role !== 'assistant') return m
          const newContent = m.content.map((b) => {
            if (b.type === 'tool_use' && b.toolId === data.toolId) {
              return { ...b, toolInput: data.toolInput }
            }
            return b
          }) as ContentBlock[]
          if (!newContent.some((b) => b.type === 'tool_use' && b.toolId === data.toolId)) {
            newContent.push({
              type: 'tool_use',
              toolId: data.toolId,
              toolName: data.toolName,
              toolInput: data.toolInput,
            })
          }
          return { ...m, content: newContent }
        })
        return {
          sessions: s.sessions.map((sess) =>
            sess.id === s.activeSession!.id ? { ...sess, messages: updated } : sess,
          ),
          activeSession: { ...s.activeSession, messages: updated },
        }
      })
      break
    }
    case 'agent_tool_result': {
      const data = event.data as any
      const toolId = data.toolId
      useAgentRuntimeStore.getState().patch({
        steps: agent.steps.map((step) =>
          step.id === toolId
            ? {
                ...step,
                result: data.output,
                isError: !data.success,
                durationMs: data.durationMs ?? Date.now() - step.startedAt,
              }
            : step,
        ),
      })

      const duration = data.durationMs ?? 0
      const resultStatus = data.success ? 'success' : 'error'
      ui.updateBrowserActionStatus(toolId, resultStatus, duration)
      if (String(data.toolName ?? '').startsWith('desktop_')) {
        ui.setDesktopState(
          `${data.toolName}: ${data.success ? 'done' : 'failed'}`,
          String(data.output ?? '').slice(0, 180),
          false,
        )
      }

      const step = ui.browserActions.find((a) => a.id === toolId)
      if (step?.type === 'screenshot' && data.output) {
        try {
          const parsed = JSON.parse(data.output)
          if (parsed?.type === 'image' && parsed.data) {
            ui.updateBrowserState(
              `data:image/png;base64,${parsed.data}`,
              ui.browserThought,
              ui.browserAction,
              ui.browserCommand,
            )
          }
        } catch { /* ignore */ }
      }

      useSessionStore.setState((s) => {
        if (!s.activeSession) return s
        const updatedMessages = s.activeSession.messages.map((m) => {
          if (m.role !== 'assistant') return m
          let modified = false
          const newContent = m.content.map((b) => {
            if (b.type === 'tool_use' && b.toolId === toolId) {
              modified = true
              return {
                ...b,
                toolResultContent: data.output,
                toolResultIsError: !data.success,
                durationMs: data.durationMs,
              }
            }
            return b
          })
          return modified ? { ...m, content: newContent } : m
        })
        return {
          sessions: s.sessions.map((sess) =>
            sess.id === s.activeSession!.id ? { ...sess, messages: updatedMessages } : sess,
          ),
          activeSession: { ...s.activeSession, messages: updatedMessages },
        }
      })
      break
    }
    case 'agent_subagent_spawned': {
      const data = event.data as any
      useAgentRuntimeStore.getState().patch({
        currentThought: `Spawning ${data.name} for: ${data.task}`,
      })
      break
    }
    case 'agent_subagent_done':
    case 'agent_done': {
      const data = event.data as any
      useAgentRuntimeStore.getState().patch({
        status: 'done',
        currentThought: data?.result ?? agent.currentThought,
        finishedAt: Date.now(),
      })
      useSessionStore.getState().setStreaming(false)
      break
    }
    case 'agent_error': {
      const data = event.data as any
      useAgentRuntimeStore.getState().patch({
        status: 'error',
        lastError: data?.error ?? 'Unknown error',
        currentThought: data?.error ?? 'Unknown error',
        finishedAt: Date.now(),
      })
      useSessionStore.getState().setStreaming(false)
      break
    }
    case 'agent_cancelled':
      useAgentRuntimeStore.getState().patch({ status: 'cancelled', finishedAt: Date.now() })
      useSessionStore.getState().setStreaming(false)
      break
    case 'agent_question': {
      const data = event.data as any
      useAgentRuntimeStore.getState().patch({
        pendingQuestion: {
          requestId: data.requestId ?? '',
          question: data.question,
          options: data.options || [],
        },
      })
      break
    }
  }
}

const cleanups: Array<() => void> = []

export function initAgentBridge() {
  if (bridgeReady) return
  bridgeReady = true

  const unsubUI = window.agentAPI.onUIEvent(handleUIEvent)
  if (typeof unsubUI === 'function') cleanups.push(unsubUI)

  const unsubFile = window.agentAPI.onFileChanged?.((data: any) => {
    if (!data) return
    const ui = useUIStore.getState()
    if (data.screenshot) {
      ui.updateBrowserState(
        data.screenshot,
        data.thought ?? ui.browserThought,
        data.action ?? ui.browserAction,
        data.command ?? ui.browserCommand,
      )
      ui.setBrowserMode(true)
    } else if (data.thought || data.action || data.command) {
      ui.updateBrowserState(
        ui.browserScreenshot ?? '',
        data.thought ?? ui.browserThought,
        data.action ?? ui.browserAction,
        data.command ?? ui.browserCommand,
      )
    }
  })
  if (typeof unsubFile === 'function') cleanups.push(unsubFile)

  const unsubQuestion = window.agentAPI.onQuestionAsked?.((data: {
    requestId: string
    question: string
    options: string[]
  }) => {
    useAgentRuntimeStore.getState().patch({
      pendingQuestion: {
        requestId: data.requestId,
        question: data.question,
        options: data.options,
      },
    })
  })
  if (typeof unsubQuestion === 'function') cleanups.push(unsubQuestion)
}

export function disposeAgentBridge() {
  for (const fn of cleanups) fn()
  cleanups.length = 0
  bridgeReady = false
}
