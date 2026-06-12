import { useState, useRef, useCallback, useEffect } from 'react'
import type { ModelInfo, ThinkingLevel } from '../../llm/types'
import type { ChatMode } from '../../types/chat'
import { CHAT_MODES } from '../../types/chat'
import { ModelPicker } from './ModelPicker'
import { THINKING_LEVELS } from '../shared/modelConstants'
import { coerceThinkingLevelForModel } from '../../utils/thinking'

interface ChatInputProps {
  models: ModelInfo[]
  selectedModel: ModelInfo
  thinkingLevel: ThinkingLevel
  isStreaming: boolean
  onSend: (text: string, mode: ChatMode) => void
  onCancel: () => void
  onModelChange: (model: ModelInfo) => void
  onThinkingLevelChange: (level: ThinkingLevel) => void
  mode?: ChatMode
  onModeChange?: (mode: ChatMode) => void
  hasMessages?: boolean
}

const MODES = CHAT_MODES

export function ChatInput({
  models,
  selectedModel,
  thinkingLevel,
  isStreaming,
  onSend,
  onCancel,
  onModelChange,
  onThinkingLevelChange,
  mode: controlledMode,
  onModeChange,
  hasMessages = false,
}: ChatInputProps) {
  const [text, setText] = useState('')
  const [internalMode, setInternalMode] = useState<ChatMode>('agent')
  const mode = controlledMode ?? internalMode
  const visibleThinkingLevel = coerceThinkingLevelForModel(thinkingLevel, selectedModel)
  const supportsThinking = selectedModel?.capabilities.supportsThinking ?? false
  const setMode = (m: ChatMode) => {
    if (onModeChange) onModeChange(m)
    else setInternalMode(m)
  }
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const adjustHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 120) + 'px'
  }, [])

  useEffect(() => { adjustHeight() }, [text, adjustHeight])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (text.trim() && !isStreaming) {
        onSend(text.trim(), mode)
        setText('')
      }
    }
  }

  const placeholder = hasMessages
    ? 'Send follow-up…'
    : mode === 'plan'
      ? 'Describe the task for a structured plan…'
      : mode === 'agent' || mode === 'autopilot'
        ? 'Describe what you want the agent to do…'
        : 'Message the model…'

  return (
    <div className="shrink-0 p-3 border-t border-[var(--border-default)] bg-[var(--bg-mantle)]">
      <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
        <div className="flex bg-[var(--bg-crust)] rounded-lg p-[2px] gap-0.5">
          {MODES.map((m) => {
            const isActive = mode === m.key
            return (
              <button
                key={m.key}
                type="button"
                onClick={() => setMode(m.key)}
                title={m.hint}
                className={`px-2 py-0.5 rounded-md text-[10px] font-medium transition-colors ${
                  isActive
                    ? 'bg-[var(--bg-surface0)] text-white'
                    : 'text-[var(--text-faint)] hover:text-[var(--text-secondary)]'
                }`}
              >
                {m.label}
              </button>
            )
          })}
        </div>

        <div
          className="flex items-center gap-1 min-w-0"
          title={supportsThinking ? 'Thinking effort' : 'Selected model does not support configurable thinking'}
        >
          <span className="text-[10px] text-[var(--text-faint)] shrink-0">Effort</span>
          <div className="flex bg-[var(--bg-crust)] rounded-lg p-[2px] gap-0.5 overflow-hidden">
            {THINKING_LEVELS.map(({ level, label }) => {
              const isDefault = level === 'default'
              const disabled = !supportsThinking && !isDefault
              const active = visibleThinkingLevel === level || (!supportsThinking && isDefault)
              return (
                <button
                  key={level}
                  type="button"
                  onClick={() => onThinkingLevelChange(level)}
                  disabled={disabled || isStreaming}
                  title={disabled ? 'This model does not expose a thinking effort setting' : `${label} thinking effort`}
                  className={`px-2 py-0.5 rounded-md text-[10px] font-medium transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[var(--bg-surface0)] text-white'
                      : 'text-[var(--text-faint)] hover:text-[var(--text-secondary)]'
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </div>
      </div>

      <div
        className={`flex items-end gap-2 rounded-xl border bg-[var(--bg-crust)] px-2 py-1.5 transition-colors ${
          isStreaming
            ? 'border-white/30'
            : 'border-[var(--border-default)] focus-within:border-white/50'
        }`}
      >
        <span className="text-[var(--text-faint)] text-[14px] pl-1 pb-1.5 shrink-0">+</span>
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          rows={1}
          className="flex-1 resize-none bg-transparent text-[13px] text-white py-1.5 outline-none placeholder:text-[var(--text-faint)] leading-relaxed min-h-[28px] max-h-[120px]"
        />

        <div className="flex items-center gap-1.5 pb-0.5 shrink-0">
          <ModelPicker
            models={models}
            selectedModel={selectedModel}
            thinkingLevel={visibleThinkingLevel}
            onModelChange={onModelChange}
            onThinkingLevelChange={onThinkingLevelChange}
            compact
          />

          {isStreaming ? (
            <button
              type="button"
              onClick={onCancel}
              className="w-7 h-7 flex items-center justify-center rounded-lg border border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-white hover:border-white transition-colors"
              title="Stop"
            >
              <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 24 24">
                <rect x="6" y="6" width="12" height="12" rx="1" />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => { if (text.trim()) { onSend(text.trim(), mode); setText('') } }}
              disabled={!text.trim()}
              className="w-7 h-7 flex items-center justify-center rounded-lg bg-white text-black disabled:opacity-25 disabled:cursor-not-allowed transition-opacity"
              title="Send"
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M12 5l7 7-7 7" />
              </svg>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
