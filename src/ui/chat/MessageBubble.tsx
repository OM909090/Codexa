import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { memo } from 'react'
import type { ChatMessage, ContentBlock } from '../../llm/types'
import { ThinkingBlock } from './ThinkingBlock'
import { ToolCallChip } from './ToolCallChip'

interface MessageBubbleProps {
  message: ChatMessage
  isStreaming?: boolean
}

function renderBlock(block: ContentBlock, key: number, streaming?: boolean) {
  switch (block.type) {
    case 'text':
      return (
        <div key={key} className="prose prose-invert max-w-none text-[13px] text-[var(--text-primary)] prose-p:my-1.5 prose-pre:bg-[var(--bg-mantle)] prose-pre:border prose-pre:border-[var(--border-default)] prose-pre:rounded-lg prose-code:text-[var(--accent-mauve)] prose-a:text-[var(--accent-blue)] prose-a:no-underline hover:prose-a:underline prose-headings:text-[var(--text-primary)] prose-strong:text-[var(--text-primary)] prose-li:marker:text-[var(--text-faint)] leading-relaxed">
          <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
            {block.text ?? ''}
          </ReactMarkdown>
          {streaming && (
            <span className="inline-block w-[3px] h-3.5 bg-[var(--accent-mauve)] ml-0.5 align-middle anim-typing-cursor rounded-sm" />
          )}
        </div>
      )
    case 'thinking':
      return (
        <ThinkingBlock
          key={key}
          content={block.text ?? ''}
          isStreaming={streaming}
        />
      )
    case 'tool_use':
      return (
        <ToolCallChip
          key={key}
          toolName={block.toolName ?? ''}
          toolInput={block.toolInput}
          toolResult={typeof block.toolResultContent === 'string' ? block.toolResultContent : block.toolResultContent ? JSON.stringify(block.toolResultContent) : undefined}
          isError={block.toolResultIsError}
          durationMs={block.durationMs}
        />
      )
    case 'tool_result':
      // The tool_use chip handles rendering the result when it's available.
      // We don't want to render a separate chip for the result block, otherwise
      // we get double tools in the UI (one for use, one for result).
      return null
    case 'image':
      return (
        <img
          key={key}
          src={block.imageBase64 ? `data:${block.imageMediaType ?? 'image/png'};base64,${block.imageBase64}` : block.imageUrl}
          alt=""
          className="max-w-xs rounded-lg my-2 border border-[var(--border-default)] shadow-lg shadow-black/20"
        />
      )
    default:
      return null
  }
}

export const MessageBubble = memo(function MessageBubble({ message, isStreaming }: MessageBubbleProps) {
  const isUser = message.role === 'user'
  const isLastBlock = (i: number) => i === message.content.length - 1

  const time = new Date(message.timestamp)
  const timeStr = time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

  return (
    <div className={`flex ${isUser ? 'justify-end' : 'justify-start'} group animate-slide-up w-full`}>
      <div
        className={`transition-all ${
          isUser
            ? 'max-w-[92%] rounded-2xl px-4 py-3 text-[13px] bg-[var(--bg-surface0)] text-white border border-[var(--border-default)]'
            : 'w-full text-[13px] text-[var(--text-primary)] py-1'
        }`}
      >
        {message.content.map((block, i) =>
          renderBlock(block, i, isStreaming && isLastBlock(i))
        )}
        <div className="flex items-center gap-2 mt-1.5 opacity-0 group-hover:opacity-100 transition-opacity duration-200">
          <span className="text-[10px] text-[var(--text-faint)]">{timeStr}</span>
          {message.model && (
            <span className="text-[9px] px-1.5 py-0.5 rounded-md bg-[var(--bg-surface0)] text-[var(--text-faint)] font-mono">
              {message.model}
            </span>
          )}
          {/* Copy button */}
          <button
            className="text-[10px] text-[var(--text-faint)] hover:text-[var(--accent-blue)] transition-colors"
            onClick={() => {
              const text = message.content.map(b => b.text ?? '').join('\n')
              navigator.clipboard.writeText(text)
            }}
            title="Copy"
          >
            📋
          </button>
        </div>
      </div>
    </div>
  )
})
