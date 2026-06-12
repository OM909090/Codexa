import { useState, useRef, useEffect } from 'react'

interface ThinkingBlockProps {
  content: string
  isStreaming?: boolean
  durationMs?: number
}

export function ThinkingBlock({ content, isStreaming, durationMs }: ThinkingBlockProps) {
  const [expanded, setExpanded] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const contentRef = useRef<HTMLPreElement>(null)

  const wordCount = content.trim().split(/\s+/).filter(Boolean).length
  const durationSec = durationMs ? (durationMs / 1000).toFixed(1) : null

  // Live elapsed timer during streaming
  useEffect(() => {
    if (!isStreaming) return
    const start = Date.now()
    const id = setInterval(() => {
      setElapsed(Math.floor((Date.now() - start) / 1000))
    }, 1000)
    return () => clearInterval(id)
  }, [isStreaming])

  return (
    <div
      className={`my-2 rounded-lg overflow-hidden transition-all duration-300 ${
        isStreaming
          ? 'gradient-border-mauve border border-[var(--accent-mauve)]/30'
          : 'border border-[var(--border-default)]'
      }`}
      style={{
        background: isStreaming
          ? 'linear-gradient(135deg, rgba(203,166,247,0.04) 0%, rgba(137,180,250,0.04) 100%)'
          : 'var(--bg-mantle)',
      }}
    >
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-2 px-3 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
      >
        {/* Brain icon with animation */}
        <span className={`text-sm ${isStreaming ? 'animate-breathe' : ''}`}>
          🧠
        </span>
        <span className="font-medium">
          {isStreaming ? 'Thinking…' : 'Thought process'}
        </span>

        {/* Live timer or duration */}
        {isStreaming ? (
          <span className="text-[10px] text-[var(--accent-mauve)] font-mono tabular-nums">
            {elapsed}s
          </span>
        ) : durationSec ? (
          <span className="text-[10px] text-[var(--text-faint)] font-mono">{durationSec}s</span>
        ) : null}

        {/* Word count pill */}
        <span className="pill text-[9px]">{wordCount} words</span>

        {/* Expand chevron */}
        <svg
          className={`w-3 h-3 ml-auto text-[var(--text-faint)] transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
          fill="none" viewBox="0 0 24 24" stroke="currentColor"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {/* Expandable content with smooth transition */}
      <div
        className="overflow-hidden transition-all duration-300"
        style={{
          maxHeight: expanded ? '320px' : '0',
          opacity: expanded ? 1 : 0,
        }}
      >
        <pre
          ref={contentRef}
          className="px-3 py-2 text-xs text-[var(--text-secondary)] font-mono whitespace-pre-wrap max-h-64 overflow-y-auto leading-relaxed scroll-hover"
        >
          {content}
          {isStreaming && (
            <span className="inline-block w-[3px] h-3.5 bg-[var(--accent-mauve)] ml-0.5 anim-typing-cursor rounded-sm" />
          )}
        </pre>
      </div>
    </div>
  )
}
