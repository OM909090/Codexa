import React, { useCallback, useRef } from 'react'
import { useSessionStore } from '../../store/sessionStore'
import { useUIStore } from '../../store/uiStore'
import { useEditorStore } from '../../store/editorStore'
import { useAgentRuntimeStore } from '../../store/agentRuntimeStore'
import * as agentActions from '../../renderer/agentActions'
import { AgentPanelHeader } from './AgentPanelHeader'
import { MessageList } from './MessageList'
import { AgentStepLog } from './AgentStepLog'
import { ChatInput } from './ChatInput'
import { WelcomeScreen } from '../editor/WelcomeScreen'
import type { ModelInfo, ThinkingLevel } from '../../llm/types'
import type { ChatMode } from '../../types/chat'
import { coerceThinkingLevelForModel } from '../../utils/thinking'

export const ChatView: React.FC = () => {
  const emptyMessages = useRef([]).current
  const messages = useSessionStore((s) => s.activeSession?.messages ?? emptyMessages)
  const activeSession = useSessionStore((s) => s.activeSession)
  const availableModels = useSessionStore((s) => s.availableModels)
  const isStreaming = useSessionStore((s) => s.isStreaming)
  const switchModel = useSessionStore((s) => s.switchModel)
  const switchThinkingLevel = useSessionStore((s) => s.switchThinkingLevel)

  const projectRoot = useUIStore((s) => s.projectRoot)
  const chatMode = useUIStore((s) => s.chatMode)
  const setChatMode = useUIStore((s) => s.setChatMode)

  const openFiles = useEditorStore((s) => s.openFiles)
  const activeFilePath = useEditorStore((s) => s.activeFilePath)

  const steps = useAgentRuntimeStore((s) => s.steps)
  const agentStatus = useAgentRuntimeStore((s) => s.status)
  const currentThought = useAgentRuntimeStore((s) => s.currentThought)

  const selectedModel = activeSession?.model ?? availableModels[0]
  const thinkingLevel = coerceThinkingLevelForModel(activeSession?.thinkingLevel ?? 'default', selectedModel)

  const buildEditorContext = useCallback(() => {
    const activeFile = openFiles.find((f) => f.path === activeFilePath)
    return {
      projectRoot: projectRoot ?? activeSession?.projectRoot ?? '',
      activeFilePath: activeFile?.path ?? null,
      activeFileContent: activeFile?.content ?? null,
      activeFileLanguage: activeFile?.language ?? null,
      openFilePaths: openFiles.map((f) => f.path),
    }
  }, [openFiles, activeFilePath, projectRoot, activeSession?.projectRoot])

  const handleSend = useCallback(async (t: string, mode: ChatMode) => {
    if (!t.trim() || !activeSession) return
    if (mode === 'chat' || mode === 'plan') {
      await agentActions.runChat(t, mode)
    } else if (mode === 'agent' || mode === 'autopilot') {
      await agentActions.runTask(t, buildEditorContext(), mode)
    }
  }, [activeSession, buildEditorContext])

  const handleModelChange = useCallback(async (model: ModelInfo) => {
    if (!activeSession) return
    const nextThinkingLevel = coerceThinkingLevelForModel(activeSession.thinkingLevel, model)
    switchModel(activeSession.id, model, nextThinkingLevel)
    try {
      await window.agentAPI.switchModel(activeSession.id, model, nextThinkingLevel)
    } catch (e) {
      console.error('Failed to switch model:', e)
    }
  }, [activeSession, switchModel])

  const handleThinkingChange = useCallback(async (level: ThinkingLevel) => {
    if (!activeSession) return
    const nextLevel = coerceThinkingLevelForModel(level, activeSession.model)
    switchThinkingLevel(activeSession.id, nextLevel)
    try {
      await window.agentAPI.switchThinkingLevel(activeSession.id, nextLevel)
    } catch (e) {
      console.error('Failed to switch thinking level:', e)
    }
  }, [activeSession, switchThinkingLevel])

  const handleWelcomeSubmit = useCallback(async (text: string) => {
    await handleSend(text, chatMode)
  }, [handleSend, chatMode])

  if (!activeSession) {
    return (
      <div className="flex-1 flex flex-col min-h-0">
        <WelcomeScreen onSubmit={handleWelcomeSubmit} />
      </div>
    )
  }

  const showAgentLog = chatMode === 'agent' || chatMode === 'autopilot'

  return (
    <div className="flex-1 flex flex-col bg-[var(--bg-base)] min-h-0">
      <AgentPanelHeader />

      <MessageList messages={messages} isStreaming={isStreaming} />

      {showAgentLog && (steps.length > 0 || (isStreaming && agentStatus === 'running')) && (
        <AgentStepLog
          steps={steps}
          status={agentStatus}
          currentThought={currentThought}
          isStreaming={isStreaming}
        />
      )}

      <ChatInput
        models={availableModels}
        selectedModel={selectedModel ?? availableModels[0]}
        thinkingLevel={thinkingLevel}
        isStreaming={isStreaming}
        onSend={handleSend}
        onCancel={agentActions.cancelChat}
        onModelChange={handleModelChange}
        onThinkingLevelChange={handleThinkingChange}
        mode={chatMode}
        onModeChange={setChatMode}
        hasMessages={messages.length > 0}
      />
    </div>
  )
}
