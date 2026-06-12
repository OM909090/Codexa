import { memo } from 'react'
import { useStickToBottom } from '../shared/useStickToBottom'
import type { ChatMessage } from '../../llm/types'
import { MessageBubble } from './MessageBubble'

interface MessageListProps {
  messages: ChatMessage[]
  isStreaming: boolean
}

function MessageListInner({ messages, isStreaming }: MessageListProps) {
  const tailLength = messages[messages.length - 1]?.rawText?.length ?? 0
  const { containerRef, bottomRef, onScrollHandler, stuck, scrollToBottom } = useStickToBottom(
    messages.length,
    tailLength,
    isStreaming,
  )

  const lastId = messages[messages.length - 1]?.id

  if (messages.length === 0) {
    return (
      <div className="flex-1 overflow-y-auto px-4 py-6 min-h-0 scroll-hover">
        <div className="flex flex-col items-center justify-center h-full text-center gap-2">
          <div className="w-12 h-12 rounded-xl border border-[var(--border-default)] flex items-center justify-center text-xl">
            ◇
          </div>
          <div className="text-[14px] text-white font-medium">Start a conversation</div>
          <div className="text-[12px] text-[var(--text-muted)]">Describe your task below</div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 relative">
      {!stuck && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute bottom-3 right-4 z-10 text-[10px] px-2 py-1 rounded-full border border-[var(--border-strong)] bg-black text-white hover:bg-[var(--bg-surface0)]"
        >
          ↓ Latest
        </button>
      )}
      <div
        ref={containerRef}
        onScroll={onScrollHandler}
        className="flex-1 overflow-y-auto px-3 py-3 min-h-0 scroll-hover"
      >
        <div className="space-y-3 max-w-none">
          {messages.map((msg) => (
            <MessageBubble
              key={msg.id}
              message={msg}
              isStreaming={isStreaming && msg.id === lastId}
            />
          ))}
          <div ref={bottomRef} className="h-1" />
        </div>
      </div>
    </div>
  )
}

export const MessageList = memo(MessageListInner)
