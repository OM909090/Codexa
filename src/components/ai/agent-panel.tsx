"use client"

import React, { useState, useRef, useCallback, useEffect, useMemo, memo } from "react"
import {
  ArrowRight, Bot, Check, ChevronDown, Paperclip,
  Settings2, Trash2, StopCircle, Sparkles,
  Loader2, Copy, MessageSquare, Users, ListTree, Network,
  Send, AudioLines
} from "lucide-react"
import { motion, AnimatePresence } from "framer-motion"
import { Textarea } from "@/components/ui/textarea"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"
import { useAgentStore, type AgentMessage } from "@/stores/use-agent-store"
import { useFileTreeStore } from "@/stores/use-file-tree-store"
import { AgentSettings } from "./agent-settings"
import { ToolUseCard } from "./tool-use-card"
import { cancelAgent } from "@/lib/agent-engine"
import { getAgentConfig, saveAgentConfig } from "@/lib/agent-engine"
import { setMultiAgentMode, getMultiAgentMode } from "@/lib/agent-api"
import { isMultiAgentAvailable } from "@/lib/agent/api"
import { SubAgentInspector } from "./subagent-inspector"
import { getMentionSuggestions, resolveMention, type MentionSuggestion } from "@/lib/mentions"
import { getProviderIcon } from "@/components/ui/provider-icons"
import { fetchModelsForProvider, formatContextWindow, getPricingColor, getSpeedColor, type DynamicModel } from "@/lib/model-fetcher"
import { ShiningText } from "@/components/ui/shining-text"
import { getToolDisplayName, getToolCategory, getCategoryLabel, CATEGORY_COLORS } from "@/lib/tool-names"
import { VoiceOverlay } from "./voice-overlay"

// ── Auto-resize textarea hook ──

interface UseAutoResizeTextareaProps {
  minHeight: number
  maxHeight?: number
}

function useAutoResizeTextarea({ minHeight, maxHeight }: UseAutoResizeTextareaProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const adjustHeight = useCallback(
    (reset?: boolean) => {
      const textarea = textareaRef.current
      if (!textarea) return
      if (reset) {
        textarea.style.height = `${minHeight}px`
        return
      }
      textarea.style.height = `${minHeight}px`
      const newHeight = Math.max(minHeight, Math.min(textarea.scrollHeight, maxHeight ?? Number.POSITIVE_INFINITY))
      textarea.style.height = `${newHeight}px`
    },
    [minHeight, maxHeight]
  )

  useEffect(() => {
    const textarea = textareaRef.current
    if (textarea) textarea.style.height = `${minHeight}px`
  }, [minHeight])

  return { textareaRef, adjustHeight }
}

// ── Inline Markdown (keep existing but lightweight) ──

// FIX: xss-md-link: only allow http(s), mailto, and relative-protocol URLs
// in markdown link hrefs. Without this, an attacker (or a prompt-injected
// LLM) could write `[click](javascript:alert(1))` and get arbitrary script
// execution inside the agent chat bubble.
function isSafeHref(rawHref: string): boolean {
  if (!rawHref) return false
  // Strip control characters and whitespace from the start.
  const href = rawHref.trim()
  if (!href) return false
  // Allow http(s), mailto, tel, and root-relative / relative URLs.
  if (/^(https?:|mailto:|tel:|\/|\.\/|\.\.\/)/i.test(href)) return true
  // Allow bare anchors (#section)
  if (/^#[A-Za-z0-9_-]+$/.test(href)) return true
  return false
}

function safeHref(rawHref: string): string {
  return isSafeHref(rawHref) ? rawHref : '#'
}

const InlineMarkdown = memo(function InlineMarkdown({ text }: { text: string }) {
  const html = text
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, href: string) => {
      // FIX: xss-md-link-sanitize: rewrite dangerous hrefs to a safe placeholder.
      const safe = safeHref(href)
      return `<a href="${safe}" target="_blank" rel="noopener noreferrer" class="text-[#38bdf8] underline underline-offset-2 hover:text-[#38bdf8]/80">${label}</a>`
    })
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, '<code class="bg-muted/80 px-1 py-0.5 rounded text-[11px] font-mono">$1</code>')
  return <span dangerouslySetInnerHTML={{ __html: html }} />
})

function parseNonCodeSegment(seg: string, keyPrefix: number): { elements: React.ReactNode[], nextKey: number } {
  const lines = seg.split('\n')
  const elements: React.ReactNode[] = []
  let i = keyPrefix

  // Keep track of list items to group them under <ul> or <ol>
  let currentList: { type: 'ul' | 'ol', items: string[] } | null = null

  const flushList = () => {
    if (!currentList) return
    const listItems = currentList.items.map((item, idx) => (
      <li key={idx} className="ml-4 list-disc pl-1 text-[12px] leading-relaxed my-0.5 text-foreground/90">
        <InlineMarkdown text={item} />
      </li>
    ))
    if (currentList.type === 'ul') {
      elements.push(
        <ul key={i++} className="list-inside my-1.5 space-y-0.5">
          {listItems}
        </ul>
      )
    } else {
      elements.push(
        <ol key={i++} className="list-inside list-decimal my-1.5 space-y-0.5">
          {currentList.items.map((item, idx) => (
            <li key={idx} className="ml-4 list-decimal pl-1 text-[12px] leading-relaxed my-0.5 text-foreground/90">
              <InlineMarkdown text={item} />
            </li>
          ))}
        </ol>
      )
    }
    currentList = null
  }

  for (const line of lines) {
    const trimmed = line.trim()

    // Handle horizontal rule
    if (trimmed === '---' || trimmed === '***' || trimmed === '___') {
      flushList()
      elements.push(<hr key={i++} className="border-t border-border/60 my-3" />)
      continue
    }

    // Handle Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/)
    if (headingMatch) {
      flushList()
      const level = headingMatch[1].length
      const text = headingMatch[2]
      const headingClasses = 
        level === 1 ? "text-lg font-bold text-foreground mt-3 mb-1" :
        level === 2 ? "text-base font-semibold text-foreground mt-2.5 mb-1" :
        level === 3 ? "text-[14px] font-semibold text-foreground mt-2 mb-0.5" :
        "text-[12px] font-medium text-foreground mt-1.5 mb-0.5"
      
      if (level === 1) {
        elements.push(<h1 key={i++} className={headingClasses}><InlineMarkdown text={text} /></h1>)
      } else if (level === 2) {
        elements.push(<h2 key={i++} className={headingClasses}><InlineMarkdown text={text} /></h2>)
      } else if (level === 3) {
        elements.push(<h3 key={i++} className={headingClasses}><InlineMarkdown text={text} /></h3>)
      } else if (level === 4) {
        elements.push(<h4 key={i++} className={headingClasses}><InlineMarkdown text={text} /></h4>)
      } else if (level === 5) {
        elements.push(<h5 key={i++} className={headingClasses}><InlineMarkdown text={text} /></h5>)
      } else {
        elements.push(<h6 key={i++} className={headingClasses}><InlineMarkdown text={text} /></h6>)
      }
      continue
    }

    // Handle Blockquote
    const blockquoteMatch = line.match(/^>\s*(.*)$/)
    if (blockquoteMatch) {
      flushList()
      elements.push(
        <blockquote key={i++} className="border-l-2 border-[#bc8cff]/50 pl-3 italic text-muted-foreground my-1.5 text-[12px]">
          <InlineMarkdown text={blockquoteMatch[1]} />
        </blockquote>
      )
      continue
    }

    // Handle Unordered List Item
    const ulMatch = line.match(/^[-*+]\s+(.*)$/)
    if (ulMatch) {
      if (currentList && currentList.type !== 'ul') {
        flushList()
      }
      if (!currentList) {
        currentList = { type: 'ul', items: [] }
      }
      currentList.items.push(ulMatch[1])
      continue
    }

    // Handle Ordered List Item
    const olMatch = line.match(/^(\d+)\.\s+(.*)$/)
    if (olMatch) {
      if (currentList && currentList.type !== 'ol') {
        flushList()
      }
      if (!currentList) {
        currentList = { type: 'ol', items: [] }
      }
      currentList.items.push(olMatch[2])
      continue
    }

    // Handle Empty Line (Paragraph Spacing)
    if (!trimmed) {
      flushList()
      continue
    }

    // Standard line
    flushList()
    elements.push(
      <p key={i++} className="text-[12px] leading-relaxed my-0.5 text-foreground/90">
        <InlineMarkdown text={line} />
      </p>
    )
  }

  flushList()
  return { elements, nextKey: i }
}

function MarkdownContent({ content, isStreaming }: { content: string; isStreaming?: boolean }) {
  const elements: React.ReactNode[] = []

  let textToProcess = content
  let trailingIncompleteBlock: { lang: string; code: string } | null = null

  if (isStreaming) {
    const fences = [...content.matchAll(/```/g)]
    if (fences.length % 2 === 1) {
      const lastFenceIdx = fences[fences.length - 1].index!
      const afterFence = content.slice(lastFenceIdx + 3)
      const newlineIdx = afterFence.indexOf('\n')
      const lang = newlineIdx >= 0 ? afterFence.slice(0, newlineIdx).trim() : afterFence.trim()
      const code = newlineIdx >= 0 ? afterFence.slice(newlineIdx + 1) : ''
      trailingIncompleteBlock = { lang: lang || 'text', code }
      textToProcess = content.slice(0, lastFenceIdx)
    }
  }

  const segments = textToProcess.split(/(```[\s\S]*?```)/)

  let i = 0
  for (const seg of segments) {
    if (seg.startsWith("```")) {
      const m = seg.match(/```(\w+)?\n([\s\S]*?)```/)
      if (m) {
        const lang = m[1] || "text"
        const code = m[2]
        elements.push(
          <div key={i++} className="rounded-lg border border-border overflow-hidden my-1.5">
            <div className="flex items-center justify-between bg-muted/50 px-2.5 py-1 border-b border-border">
              <span className="text-[10px] uppercase tracking-wide font-semibold">{lang}</span>
              <div className="flex gap-0.5">
                <Button variant="ghost" size="icon" className="h-5 w-5" onClick={() => navigator.clipboard.writeText(code)} title="Copy code"><Copy className="size-3" /></Button>
                <Button variant="ghost" size="icon" className="h-5 w-5" onClick={async () => {
                  const { useEditorStore } = await import('@/stores/use-editor-store')
                  const store = useEditorStore.getState()
                  const active = store.getActiveTab()
                  if (active) {
                    const current = store.getContent(active.id)
                    store.updateContent(active.id, current + '\n' + code)
                  }
                }} title="Append to editor"><ArrowRight className="size-3" /></Button>
              </div>
            </div>
            <pre className="bg-card/50 p-3 overflow-x-auto"><code className="text-[11px] font-mono whitespace-pre">{code}</code></pre>
          </div>
        )
      } else {
        elements.push(
          <div key={i++} className="rounded-lg border border-border overflow-hidden my-1.5">
            <pre className="bg-card/50 p-3 overflow-x-auto"><code className="text-[11px] font-mono whitespace-pre">{seg}</code></pre>
          </div>
        )
      }
    } else if (seg.trim()) {
      const parsed = parseNonCodeSegment(seg, i)
      elements.push(...parsed.elements)
      i = parsed.nextKey
    }
  }

  if (trailingIncompleteBlock) {
    elements.push(
      <div key={i} className="rounded-lg border border-border overflow-hidden my-1.5 opacity-80">
        <div className="flex items-center justify-between bg-muted/50 px-2.5 py-1 border-b border-border">
          <span className="text-[10px] uppercase tracking-wide font-semibold">{trailingIncompleteBlock.lang}</span>
        </div>
        <pre className="bg-card/50 p-3 overflow-x-auto"><code className="text-[11px] font-mono whitespace-pre">{trailingIncompleteBlock.code}<span className="inline-block w-[2px] h-[1.1em] bg-[#38bdf8] ml-0.5 align-middle animate-pulse" /></code></pre>
      </div>
    )
  } else if (isStreaming) {
    elements.push(
      <span key={i} className="inline-block w-[2px] h-[1.2em] bg-[#38bdf8] ml-0.5 align-middle animate-pulse" />
    )
  }

  return <div className="space-y-0.5">{elements}</div>
}

// ── Detect Browser Vision Control execution steps ──

function isBrowserVisionStep(content: string): boolean {
  return content.includes('Browser Vision Control') || 
         content.includes('browser_vision_control') ||
         content.includes('Navigating to') && content.includes('http')
}

// ── Execution Step Card (for browser/desktop actions in left panel) ──

function ExecutionStepCard({ content }: { content: string }) {
  // Parse action details
  const isClick = content.includes('click')
  const isType = content.includes('type')
  const isNavigate = content.includes('navigate') || content.includes('Navigating')
  const isScroll = content.includes('scroll')
  const isWait = content.includes('wait')

  const icon = isClick ? '🖱️' : isType ? '⌨️' : isNavigate ? '🌐' : isScroll ? '📜' : isWait ? '⏳' : '⚡'

  return (
    <motion.div
      initial={{ opacity: 0, x: -8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.2 }}
      className="flex gap-2.5 pr-4"
    >
      <div className="size-6 rounded-md bg-blue-500/10 flex items-center justify-center shrink-0 mt-0.5">
        <span className="text-[12px]">{icon}</span>
      </div>
      <div className="flex-1 min-w-0">
        <div
          className={cn(
            "rounded-xl px-3 py-2 text-[11px] leading-relaxed border",
            "bg-blue-500/5 border-blue-500/15 text-blue-300/90"
          )}
        >
          <div className="flex items-center gap-1.5 mb-1">
            <span className="text-[10px] font-semibold text-blue-400 uppercase tracking-wider">Browser Vision Control</span>
          </div>
          <code className="font-mono text-[11px] text-blue-300/80 block">
            {content.replace('Browser Vision Control ', '')}
          </code>
          {/* If contains coordinates, show a mini indicator */}
          {content.includes('point=') && (
            <div className="mt-1.5 flex items-center gap-1.5">
              <div className="size-1.5 rounded-full bg-blue-400 animate-pulse" />
              <span className="text-[10px] text-blue-400/60">Coordinate-based action</span>
            </div>
          )}
        </div>
      </div>
    </motion.div>
  )
}

// ── Message Bubble ──

const AgentMessageBubble = React.memo(function AgentMessageBubble({ msg, isStreaming }: { msg: AgentMessage; isStreaming: boolean }) {
  const isAgent = msg.role === "agent"
  const isThinking = msg.type === "thinking"
  const isDone = msg.type === "done"
  const isToolUse = msg.type === "tool_use"
  const [expanded, setExpanded] = useState(!isThinking)

  // Tool results are collapsible; show collapsed by default for long ones
  const isToolResult = isDone && (msg.content.startsWith('✅') || msg.content.startsWith('❌'))
  const hasDetails = isToolResult && msg.content.length > 150

  // Check if this is a browser vision execution step
  const isVisionStep = isThinking && isBrowserVisionStep(msg.content)

  // Render execution step card for browser vision actions
  if (isVisionStep) {
    return <ExecutionStepCard content={msg.content} />
  }

  // Render structured tool use card
  if (isToolUse) {
    return <ToolUseCard msg={msg} />
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15 }}
      className={cn("flex gap-2.5", isAgent ? "pr-4" : "pl-4")}
    >
      {isAgent && (
        <div className={cn("size-6 rounded-md flex items-center justify-center shrink-0 mt-0.5",
          isThinking ? "bg-[#38bdf8]/20" : "bg-gradient-to-br from-[#38bdf8]/20 to-[#818cf8]/20"
        )}>
          {isThinking ? <Loader2 className="size-3.5 text-[#38bdf8] animate-spin" />
            : isDone ? <Check className="size-3.5 text-green-400" />
            : <Bot className="size-3.5 text-[#38bdf8]" />}
        </div>
      )}

      <div className="min-w-0 max-w-[90%]">
        <div className={cn("rounded-xl px-3 py-2 text-[12px] leading-relaxed",
          isAgent
            ? isThinking ? "bg-accent/40 text-foreground/70 italic"
            : isDone ? (msg.content.startsWith('✅') || msg.content.startsWith('❌') ? "bg-accent/30 text-foreground border border-border/50 font-mono text-[11px]" : "bg-green-500/10 text-green-400 border border-green-500/20")
            : "bg-accent/30 text-foreground border border-border/50"
          : "bg-gradient-to-br from-[#818cf8]/15 to-[#38bdf8]/10 text-foreground ml-auto border border-[#818cf8]/20"
        )}>
          {isThinking ? (
            <div className="flex items-center gap-1.5 mb-1 text-[10px] text-muted-foreground not-italic">
              <Loader2 className="size-3 animate-spin shrink-0" />
              <span className="truncate">{msg.content.includes('\n') ? msg.content.split('\n')[0] : msg.content}</span>
            </div>
          ) : (isToolResult && hasDetails) ? (
            <div>
              <button
                onClick={() => setExpanded(!expanded)}
                className="flex items-center gap-1.5 w-full text-left cursor-pointer group"
              >
                <ChevronDown className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-0", !expanded && "-rotate-90")} />
                <span className="truncate text-[11px]">{msg.content.split('\n')[0]}</span>
              </button>
              {expanded && (
                <div className="mt-1.5 pt-1.5 border-t border-border/40 whitespace-pre-wrap break-all">
                  {msg.content.split('\n').slice(1).join('\n')}
                </div>
              )}
            </div>
          ) : isDone ? (
            <div className="flex items-center gap-1.5 text-[11px]">{msg.content}</div>
          ) : (
            <div className="space-y-0.5">
              <MarkdownContent content={msg.content} isStreaming={isStreaming} />
            </div>
          )}
        </div>
        <div className={cn("flex items-center mt-0.5", isAgent ? "" : "justify-end")}>
          <MessageTimestamp timestamp={msg.timestamp} />
        </div>
      </div>

      {!isAgent && (
        <div className="size-6 rounded-md bg-muted flex items-center justify-center shrink-0 mt-0.5">
          <span className="text-[10px] font-bold text-muted-foreground">You</span>
        </div>
      )}
    </motion.div>
  )
}, (prev, next) => {
  return (
    prev.msg.id === next.msg.id &&
    prev.msg.content === next.msg.content &&
    prev.msg.type === next.msg.type &&
    prev.msg.role === next.msg.role &&
    prev.msg.timestamp === next.msg.timestamp &&
    prev.isStreaming === next.isStreaming
  )
})

function MessageTimestamp({ timestamp }: { timestamp: number }) {
  const time = new Date(timestamp).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
  return (
    <span className="text-[9px] text-muted-foreground/50 select-none ml-1">
      {time}
    </span>
  )
}

// ── TODO CHECKLIST ──

const TodoChecklist = React.memo(function TodoChecklist({ alwaysExpanded = false }: { alwaysExpanded?: boolean } = {}) {
  const todos = useAgentStore((s) => s.todos)
  const currentStep = useAgentStore((s) => s.currentStep)
  const totalSteps = useAgentStore((s) => s.totalSteps)

  if (todos.length === 0) {
    if (!alwaysExpanded) return null
    return (
      <div className="flex h-full items-center justify-center">
        <div className="max-w-sm space-y-3 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-500/20 to-violet-500/20 ring-1 ring-sky-500/30">
            <ListTree className="h-5 w-5 text-sky-300" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-foreground/90">No active plan</h3>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Send a complex request and the planner will populate this view with a structured execution plan.
            </p>
          </div>
        </div>
      </div>
    )
  }

  const done = todos.filter(t => t.status === 'completed').length
  const failed = todos.filter(t => t.status === 'failed').length

  return (
    <div className="mx-3 mt-2 mb-1 rounded-lg border border-border/40 bg-background/50 overflow-hidden">
      <div className="px-3 py-2 border-b border-border/30 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="size-3.5 rounded bg-blue-500/20 text-blue-400 flex items-center justify-center text-[8px] font-bold">✓</div>
          <span className="text-[10px] font-semibold uppercase tracking-wider text-foreground/70">Plan</span>
        </div>
        {totalSteps > 0 && (
          <div className="flex items-center gap-1.5 text-[9px] font-mono text-muted-foreground">
            <span className="text-green-400">{done}</span>
            <span className="text-foreground/30">/</span>
            <span className={cn(failed > 0 && "text-red-400")}>{failed > 0 ? `${totalSteps - failed} completed` : totalSteps}</span>
            {failed > 0 && <span className="text-red-400">({failed} failed)</span>}
          </div>
        )}
      </div>
      <div className="divide-y divide-border/20">
        {todos.map((todo) => {
          const isCurrent = todo.status === 'running' || (todo.status === 'pending' && currentStep === 0)
          return (
            <div
              key={todo.id}
              className={cn(
                "flex items-center gap-2 px-3 py-1.5 text-[11px] transition-colors",
                todo.status === 'completed' && "opacity-70",
                isCurrent && "bg-blue-500/5",
              )}
            >
              {todo.status === 'completed' ? (
                <span className="size-3.5 rounded-full bg-green-500/20 text-green-400 flex items-center justify-center text-[7px]">✓</span>
              ) : todo.status === 'failed' ? (
                <span className="size-3.5 rounded-full bg-red-500/20 text-red-400 flex items-center justify-center text-[7px]">✗</span>
              ) : todo.status === 'running' ? (
                <Loader2 className="size-3.5 text-blue-400 animate-spin shrink-0" />
              ) : (
                <span className="size-3.5 rounded-full border border-foreground/20 shrink-0" />
              )}
              <span className={cn(
                "truncate",
                todo.status === 'completed' && "line-through text-muted-foreground",
                todo.status === 'failed' && "text-red-400",
                isCurrent && "font-medium",
              )}>
                {todo.description}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
})

// ── CONTEXT HUD COMPONENT ──

const ContextWindowHUD = React.memo(function ContextWindowHUD({ selectedModel }: { selectedModel: string }) {
  const contextTokens = useAgentStore((s) => s.contextTokens)
  const contextLimit = useAgentStore((s) => s.contextLimit)
  const breakdown = useAgentStore((s) => s.contextBreakdown)

  const formatNumber = (num: number) => num.toLocaleString()

  // Use 1 decimal place so it never shows 0% on large context windows
  const percent = contextLimit > 0 ? Math.min(100, (contextTokens / contextLimit) * 100) : 0
  const percentStr = percent < 1 && percent > 0 ? percent.toFixed(1) : Math.round(percent).toString()

  return (
    <div className="px-3.5 py-2 border-b border-border/40 bg-black/5 dark:bg-white/5 backdrop-blur-md select-none">
      <div className="flex items-center justify-between text-[11px] font-medium text-foreground/80 mb-1.5">
        <div className="flex items-center gap-1">
          <span className="font-semibold text-[#bc8cff]">CTX</span>
          <span className="text-foreground/40">•</span>
          <span className="truncate max-w-[120px] text-foreground/60">{selectedModel.split('/').pop()?.replace(/-/g, ' ')}</span>
        </div>
        <div className="flex items-center gap-1.5 font-mono text-[10px]">
          <span>{formatNumber(contextTokens)}</span>
          <span className="text-foreground/30">/</span>
          <span className="text-foreground/50">{formatNumber(contextLimit)}</span>
          <span className="text-foreground/30">•</span>
          <span className={cn("font-bold text-[#38bdf8]", percent > 80 && "text-red-400 animate-pulse")}>{percentStr}%</span>
        </div>
      </div>

      {/* Segmented bar */}
      <div className="h-1.5 w-full rounded-full bg-black/10 dark:bg-white/10 overflow-hidden flex">
        {contextTokens > 0 && (
          <>
            {/* System segment */}
            <div
              style={{ width: `${Math.max(0.5, (breakdown.system / contextLimit) * 100)}%` }}
              className="h-full bg-purple-500/80 transition-all duration-300"
              title={`System: ${formatNumber(breakdown.system)} tokens`}
            />
            {/* Tools segment */}
            <div
              style={{ width: `${Math.max(0.5, (breakdown.tools / contextLimit) * 100)}%` }}
              className="h-full bg-orange-500/80 transition-all duration-300 border-l border-black/10"
              title={`Tools: ${formatNumber(breakdown.tools)} tokens`}
            />
            {/* Code segment */}
            <div
              style={{ width: `${Math.max(0.5, (breakdown.code / contextLimit) * 100)}%` }}
              className="h-full bg-blue-500/80 transition-all duration-300 border-l border-black/10"
              title={`Code: ${formatNumber(breakdown.code)} tokens`}
            />
            {/* History segment */}
            <div
              style={{ width: `${Math.max(0.5, (breakdown.history / contextLimit) * 100)}%` }}
              className="h-full bg-green-500/80 transition-all duration-300 border-l border-black/10"
              title={`History: ${formatNumber(breakdown.history)} tokens`}
            />
          </>
        )}
      </div>

      {/* Legend */}
      <div className="flex items-center gap-3 mt-1.5 text-[9px] text-muted-foreground">
        <span className="flex items-center gap-1">
          <span className="size-1.5 rounded-full bg-purple-500/80 shrink-0" />
          <span>Sys ({formatNumber(breakdown.system)})</span>
        </span>
        <span className="flex items-center gap-1">
          <span className="size-1.5 rounded-full bg-orange-500/80 shrink-0" />
          <span>Tools ({formatNumber(breakdown.tools)})</span>
        </span>
        <span className="flex items-center gap-1">
          <span className="size-1.5 rounded-full bg-blue-500/80 shrink-0" />
          <span>Files ({formatNumber(breakdown.code)})</span>
        </span>
        <span className="flex items-center gap-1">
          <span className="size-1.5 rounded-full bg-green-500/80 shrink-0" />
          <span>Hist ({formatNumber(breakdown.history)})</span>
        </span>
      </div>
    </div>
  )
})

// ── LIVE STATUS OVERLAY (shown in input area during agent work) ──

function LiveStatusOverlay() {
  const agentState = useAgentStore((s) => s.agentState)
  const orchestratorStatus = useAgentStore((s) => s.orchestratorStatus)
  const activeSubagents = useAgentStore((s) => s.activeSubagents)
  const currentPlan = useAgentStore((s) => s.currentPlan)
  const currentStep = useAgentStore((s) => s.currentStep)
  const totalSteps = useAgentStore((s) => s.totalSteps)

  const isActive = agentState !== 'idle' && agentState !== 'done'
  if (!isActive) return null

  return (
    <div className="px-3 py-1.5 border-b border-border/30 bg-background/50">
      <div className="flex items-center gap-2 text-[10px]">
        <Loader2 className="size-3 text-[#38bdf8] animate-spin shrink-0" />
        {orchestratorStatus !== 'idle' ? (
          <div className="flex items-center gap-2 flex-1 min-w-0">
            <span className="font-medium text-foreground/80 truncate">
              {orchestratorStatus === 'planning' ? '🧠 Planning task...' :
               orchestratorStatus === 'executing' ? `⚡ Executing plan (${currentStep}/${totalSteps})` :
               orchestratorStatus === 'completed' ? '✅ Done' :
               orchestratorStatus === 'failed' ? '❌ Failed' : 'Working...'}
            </span>
            {activeSubagents.length > 0 && (
              <div className="flex items-center gap-1">
                <Users className="size-3 text-violet-400" />
                <span className="text-violet-400 font-mono">{activeSubagents.length}</span>
              </div>
            )}
          </div>
        ) : (
          <span className="font-medium text-foreground/80 truncate">
            {agentState === 'thinking' ? 'Thinking...' :
             agentState === 'applying' ? 'Using tools...' :
             agentState === 'generating' ? 'Generating...' : 'Working...'}
          </span>
        )}
      </div>
      {currentPlan && currentPlan.steps.length > 0 && (
        <div className="mt-1 flex items-center gap-1 overflow-hidden">
          {currentPlan.steps.slice(0, 8).map((step) => (
            <div
              key={step.id}
              className={cn(
                "h-1 rounded-full transition-all",
                step.status === 'completed' ? "w-4 bg-green-500/60" :
                step.status === 'running' ? "w-4 bg-blue-500/60 animate-pulse" :
                step.status === 'failed' ? "w-4 bg-red-500/60" :
                "w-4 bg-foreground/10"
              )}
              title={step.title}
            />
          ))}
          {currentPlan.steps.length > 8 && (
            <span className="text-[9px] text-muted-foreground">+{currentPlan.steps.length - 8}</span>
          )}
        </div>
      )}
    </div>
  )
}

// ── TAB BUTTON ──

function TabButton({
  active,
  icon: Icon,
  label,
  onClick,
  badge,
}: {
  active: boolean
  icon: React.ElementType
  label: string
  onClick: () => void
  badge?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "relative flex items-center gap-1.5 px-3 py-2 text-[11px] font-medium transition-colors",
        active
          ? "text-foreground"
          : "text-foreground/50 hover:text-foreground/80"
      )}
    >
      <Icon className="size-3" />
      {label}
      {badge && (
        <span className="ml-0.5 rounded-full bg-violet-500/20 px-1.5 py-px text-[8px] font-semibold uppercase tracking-wide text-violet-300 ring-1 ring-violet-500/30">
          {badge}
        </span>
      )}
      {active && (
        <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-t bg-gradient-to-r from-[#38bdf8] via-[#818cf8] to-[#c084fc] shadow-[0_0_8px_rgba(129,140,248,0.5)]" />
      )}
    </button>
  )
}

// ── APPROVAL GATE BANNER (human-in-the-loop for dangerous tools) ──

const ApprovalBanner = React.memo(function ApprovalBanner() {
  const pending = useAgentStore((s) => s.pendingApproval)
  if (!pending) return null

  const riskColor =
    pending.risk === 'dangerous' ? 'red' : pending.risk === 'moderate' ? 'amber' : 'sky'

  const decide = async (approved: boolean) => {
    const { resolveApproval } = await import('@/lib/agent/approval')
    resolveApproval(approved)
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      className={cn(
        "mx-3 mt-2 mb-1 rounded-lg border overflow-hidden",
        riskColor === 'red' && "border-red-500/40 bg-red-500/5",
        riskColor === 'amber' && "border-amber-500/40 bg-amber-500/5",
        riskColor === 'sky' && "border-sky-500/40 bg-sky-500/5",
      )}
    >
      <div className="px-3 py-2 flex items-center gap-2 border-b border-border/30">
        <span className={cn(
          "text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded",
          riskColor === 'red' && "bg-red-500/20 text-red-400",
          riskColor === 'amber' && "bg-amber-500/20 text-amber-400",
          riskColor === 'sky' && "bg-sky-500/20 text-sky-400",
        )}>
          {pending.risk}
        </span>
        <span className="text-[11px] font-semibold text-foreground/80">Approval required</span>
        <span className={cn(
          "ml-auto text-[9px] font-medium px-1.5 py-0.5 rounded-full ring-1",
          CATEGORY_COLORS[getToolCategory(pending.toolName)].badge
        )}>
          {getCategoryLabel(getToolCategory(pending.toolName))}
        </span>
        <span className="text-[10px] font-medium text-foreground/70">{getToolDisplayName(pending.toolName)}</span>
      </div>
      <div className="px-3 py-2">
        <code className="block text-[11px] font-mono text-foreground/90 whitespace-pre-wrap break-all max-h-24 overflow-y-auto">
          {pending.summary}
        </code>
      </div>
      <div className="px-3 pb-2.5 flex items-center gap-2">
        <button
          type="button"
          onClick={() => decide(true)}
          className="flex-1 flex items-center justify-center gap-1.5 rounded-md py-1.5 text-[11px] font-semibold bg-green-500/15 text-green-400 hover:bg-green-500/25 transition-colors"
        >
          <Check className="size-3" /> Approve
        </button>
        <button
          type="button"
          onClick={() => decide(false)}
          className="flex-1 flex items-center justify-center gap-1.5 rounded-md py-1.5 text-[11px] font-semibold bg-red-500/15 text-red-400 hover:bg-red-500/25 transition-colors"
        >
          <StopCircle className="size-3" /> Reject
        </button>
      </div>
    </motion.div>
  )
})

// ── MAIN PANEL ──

export function AgentPanel() {
  const messages = useAgentStore((s) => s.messages)
  const agentState = useAgentStore((s) => s.agentState)
  const sendMessage = useAgentStore((s) => s.sendMessage)
  const clearMessages = useAgentStore((s) => s.clearMessages)
  const currentStep = useAgentStore((s) => s.currentStep)
  const totalSteps = useAgentStore((s) => s.totalSteps)
  const [value, setValue] = useState("")
  const [showSettings, setShowSettings] = useState(false)
  const [selectedModel, setSelectedModel] = useState(() => {
    const c = getAgentConfig()
    return c.model || "claude-sonnet-4-20250514"
  })
  const [selectedProvider, setSelectedProvider] = useState(() => getAgentConfig().provider)
  const [models, setModels] = useState<DynamicModel[]>([])
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelFilter, setModelFilter] = useState("")

  // UI tabs: chat / agents / plan
  const [activeTab, setActiveTab] = useState<"chat" | "agents" | "plan">("chat")

  // Multi-agent mode toggle (orchestrator vs single ReAct loop)
  const [multiAgent, setMultiAgent] = useState<boolean>(() => getMultiAgentMode())
  const multiAgentSupported = isMultiAgentAvailable()
  const toggleMultiAgent = useCallback(() => {
    const next = !multiAgent
    setMultiAgentMode(next)
    setMultiAgent(getMultiAgentMode())
    if (next && !getMultiAgentMode()) {
      // user toggled on but provider doesn't support orchestration
      console.warn("[AgentPanel] Multi-agent mode requires Claude or compatible provider")
    }
  }, [multiAgent])

  const filteredModels = useMemo(() => {
    if (!modelFilter) return models
    const term = modelFilter.toLowerCase()
    return models.filter(m =>
      m.name.toLowerCase().includes(term) ||
      m.id.toLowerCase().includes(term) ||
      m.description?.toLowerCase().includes(term) ||
      m.pricingTier.toLowerCase().includes(term)
    )
  }, [models, modelFilter])
  const scrollRef = useRef<HTMLDivElement>(null)
  const [isNearBottom, setIsNearBottom] = useState(true)
  const [mentions, setMentions] = useState<MentionSuggestion[]>([])
  const [selectedMentionIndex, setSelectedMentionIndex] = useState(0)
  const [showMentions, setShowMentions] = useState(false)
  const [voiceOpen, setVoiceOpen] = useState(false)
  const { textareaRef, adjustHeight } = useAutoResizeTextarea({ minHeight: 52, maxHeight: 200 })
  const fileTreeRootPath = useFileTreeStore((s) => s.rootPath)

  const isActive = agentState !== "idle" && agentState !== "done"

  // Lightweight voice support detection (for tooltip only — overlay handles the real check)
  const [voiceSupported] = useState(() => {
    if (typeof window === 'undefined') return true
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition
    return typeof SR === 'function'
  })

  const handleVoiceSend = useCallback(
    (text: string) => {
      if (!text.trim() || isActive) return
      sendMessage(text)
    },
    [sendMessage, isActive]
  )

  // Fetch models on provider change
  useEffect(() => {
    // FIX: fetch-models-race: track the latest in-flight request so a slow
    // earlier fetch can't overwrite the results of a newer one. Without
    // this, rapid provider switching could leave the UI showing the wrong
    // model list (and trigger N concurrent network calls).
    let cancelled = false
    const load = async () => {
      setModelsLoading(true)
      try {
        const config = getAgentConfig()
        const key = config.apiKeys[selectedProvider] || ''
        const fetched = await fetchModelsForProvider(selectedProvider, key)
        if (cancelled) return
        setModels(fetched)
      } catch (err) {
        if (cancelled) return
        console.error('[AgentPanel] Failed to fetch models:', err instanceof Error ? err.message : String(err))
        setModels([])
      } finally {
        if (!cancelled) setModelsLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [selectedProvider])

  const isProgrammaticScrollRef = useRef(false)

  const lastMsg = messages[messages.length - 1]
  const lastMsgContentLen = lastMsg?.content?.length ?? 0

  useEffect(() => {
    if (!scrollRef.current || !isNearBottom) return
    const el = scrollRef.current
    isProgrammaticScrollRef.current = true
    const raf = requestAnimationFrame(() => {
      if (el) el.scrollTop = el.scrollHeight
      requestAnimationFrame(() => {
        isProgrammaticScrollRef.current = false
      })
    })
    return () => {
      cancelAnimationFrame(raf)
      isProgrammaticScrollRef.current = false
    }
  }, [messages.length, lastMsgContentLen, lastMsg?.id, agentState, isNearBottom])

  const handleScroll = useCallback(() => {
    if (!scrollRef.current || isProgrammaticScrollRef.current) return
    const { scrollTop, scrollHeight, clientHeight } = scrollRef.current
    setIsNearBottom(scrollHeight - scrollTop - clientHeight < 150)
  }, [])

  const handleModelChange = (modelId: string) => {
    setSelectedModel(modelId)
    const matched = models.find(m => m.id === modelId)
    saveAgentConfig({ model: modelId, contextWindow: matched?.contextWindow })
  }

  const handleProviderChange = (providerId: string) => {
    setSelectedProvider(providerId)
    saveAgentConfig({ provider: providerId })
  }

  // Mentions handling
  const handleInputChange = async (val: string) => {
    setValue(val)
    adjustHeight()

    const cursorPos = textareaRef.current?.selectionStart ?? val.length
    const textBefore = val.slice(0, cursorPos)
    const match = textBefore.match(/@(\S*)$/)

    if (match && fileTreeRootPath) {
      const q = match[1] || ""
      const suggestions = await getMentionSuggestions(q, fileTreeRootPath)
      setMentions(suggestions)
      setShowMentions(suggestions.length > 0)
      setSelectedMentionIndex(0)
    } else {
      setShowMentions(false)
    }
  }

  const applyMention = (mention: MentionSuggestion) => {
    const cursorPos = textareaRef.current?.selectionStart ?? value.length
    const textBefore = value.slice(0, cursorPos)
    const textAfter = value.slice(cursorPos)
    const match = textBefore.match(/@(\S*)$/)
    if (match) {
      const before = textBefore.slice(0, match.index!)
      setValue(`${before}${mention.content} ${textAfter}`)
      setShowMentions(false)
      textareaRef.current?.focus()
    }
  }

  const handleSend = async () => {
    if (!value.trim() || isActive) return
    let final = value.trim()

    // Resolve @mentions
    const regex = /@(?:file|folder|git):\S+/g
    const found = final.match(regex)
    if (found && fileTreeRootPath) {
      let enriched = ""
      for (const m of found) {
        const r = await resolveMention(m, fileTreeRootPath)
        enriched += r.text
      }
      final = `${final.replace(regex, "").trim()}\n\n${enriched}`
    }

    sendMessage(final)
    setValue("")
    adjustHeight(true)
    setShowMentions(false)
    setIsNearBottom(true)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (showMentions && mentions.length > 0) {
      if (e.key === "ArrowDown") { e.preventDefault(); setSelectedMentionIndex(i => (i + 1) % mentions.length) }
      else if (e.key === "ArrowUp") { e.preventDefault(); setSelectedMentionIndex(i => (i - 1 + mentions.length) % mentions.length) }
      else if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); applyMention(mentions[selectedMentionIndex]) }
      else if (e.key === "Escape") { setShowMentions(false) }
      return
    }
    if (e.key === "Enter" && !e.shiftKey && value.trim()) {
      e.preventDefault()
      handleSend()
    }
  }

  const handleClear = () => clearMessages()
  const handleStop = () => cancelAgent()

  // Attach a file: read its text and inject it into the prompt as a fenced block.
  const handleAttachFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const text = await file.text()
      const MAX = 20000
      const body = text.length > MAX ? `${text.slice(0, MAX)}\n... (truncated, ${text.length} chars total)` : text
      const ext = file.name.split('.').pop() || ''
      setValue(v => `${v}${v ? "\n\n" : ""}Attached file \`${file.name}\`:\n\`\`\`${ext}\n${body}\n\`\`\`\n`)
      requestAnimationFrame(() => adjustHeight())
    } catch {
      setValue(v => `${v}${v ? "\n\n" : ""}[Could not read attached file: ${file.name} — it may be binary]`)
    } finally {
      e.target.value = "" // allow re-picking the same file
    }
  }

  const currentProvider = selectedProvider || "claude"
  const currentModelObj = models.find(m => m.id === selectedModel)

  return (
    <div className="h-full flex flex-col bg-card/50">
      {/* Header */}
      <div className="px-3 h-10 border-b border-border flex items-center gap-2 shrink-0 bg-gradient-to-b from-background/70 to-background/40 backdrop-blur-md">
        <div className={cn("relative size-6 rounded-lg bg-gradient-to-br from-[#38bdf8] to-[#818cf8] flex items-center justify-center shadow-md shadow-[#38bdf8]/20", isActive && "animate-pulse")}>
          {isActive ? <Sparkles className="size-3.5 text-white" /> : <Bot className="size-3.5 text-white" />}
        </div>
        <span className="text-[11px] font-semibold uppercase tracking-wider text-foreground/80">
          {isActive ? <ShiningText text="Agent Thinking..." /> : "Agent"}
        </span>

        {/* Step Counter */}
        {totalSteps > 0 && (
          <div className="flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-400 border border-blue-500/20">
            <span className="font-bold">{Math.min(currentStep, totalSteps)}</span>
            <span className="text-blue-400/50">/</span>
            <span>{totalSteps}</span>
          </div>
        )}

        <div className="ml-auto flex items-center gap-0.5">
          {/* Multi-agent mode toggle */}
          <Button
            variant="ghost"
            size="icon"
            className={cn(
              "h-7 w-7 transition-colors",
              multiAgent
                ? "text-violet-400 hover:text-violet-300 bg-violet-500/10 hover:bg-violet-500/20"
                : "text-foreground/50 hover:text-foreground/80",
              !multiAgentSupported && "opacity-50"
            )}
            onClick={toggleMultiAgent}
            disabled={!multiAgentSupported && !multiAgent}
            title={
              multiAgent
                ? "Multi-Agent Mode: ON (orchestrator coordinates subagents)"
                : multiAgentSupported
                  ? "Enable Multi-Agent Mode"
                  : "Multi-Agent Mode requires Claude provider"
            }
          >
            <Network className="size-3.5" />
          </Button>
          <Button variant="ghost" size="icon" className="h-7 w-7" onClick={handleClear} title="Clear chat">
            <Trash2 className="size-3.5" />
          </Button>
          <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setShowSettings(!showSettings)} title="Settings">
            <Settings2 className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Tab strip */}
      <div className="flex shrink-0 items-stretch border-b border-border bg-background/20">
        <TabButton
          active={activeTab === "chat"}
          icon={MessageSquare}
          label="Chat"
          onClick={() => setActiveTab("chat")}
        />
        <TabButton
          active={activeTab === "agents"}
          icon={Users}
          label="Agents"
          onClick={() => setActiveTab("agents")}
          badge={multiAgent ? "live" : undefined}
        />
        <TabButton
          active={activeTab === "plan"}
          icon={ListTree}
          label="Plan"
          onClick={() => setActiveTab("plan")}
        />
      </div>

      {showSettings && <AgentSettings onClose={() => setShowSettings(false)} />}

      {activeTab === "chat" && (
        <>
          <ContextWindowHUD selectedModel={selectedModel} />

          <TodoChecklist />

          {/* Messages */}
          <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-y-auto p-3 space-y-3">
            <AnimatePresence initial={false}>
              {messages.map((msg, index) => {
                // Find the last agent chat message for streaming indicator.
                // During tool execution the last message may be tool_use, but
                // the preceding chat message is still receiving tokens on the
                // next LLM turn — so we stream on the last chat msg whenever
                // the agent is active, not just when it's the absolute last.
                const isLastChatMsg = msg.role === "agent" && msg.type === "chat" &&
                  !messages.slice(index + 1).some(m => m.role === "agent" && m.type === "chat")
                const streaming = isActive && isLastChatMsg
                return <AgentMessageBubble key={msg.id} msg={msg} isStreaming={!!streaming} />
              })}
            </AnimatePresence>

            {isActive && messages.length > 0 && messages[messages.length - 1].role === "user" && (
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex items-center gap-2 px-2 py-1">
                <div className="size-5 rounded-md bg-gradient-to-br from-[#38bdf8]/20 to-[#818cf8]/20 flex items-center justify-center">
                  <Loader2 className="size-3 text-[#38bdf8] animate-spin" />
                </div>
                <ShiningText text="Agent is analyzing..." />
              </motion.div>
            )}
          </div>
        </>
      )}

      {activeTab === "agents" && (
        <div className="flex-1 min-h-0">
          <SubAgentInspector />
        </div>
      )}

      {activeTab === "plan" && (
        <div className="flex-1 min-h-0 overflow-y-auto p-3">
          <TodoChecklist alwaysExpanded />
        </div>
      )}

      {/* Input Area */}
      <div className="px-3 pt-2 pb-3 border-t border-border/50 shrink-0 bg-gradient-to-b from-background/40 to-background/80 backdrop-blur-md">
        {/* Human-in-the-loop approval gate */}
        <ApprovalBanner />
        {/* Live orchestrator/agent status overlay */}
        <LiveStatusOverlay />

        <div className="relative flex flex-col rounded-2xl border border-border/40 bg-card/70 shadow-[0_8px_30px_rgba(0,0,0,0.25)] overflow-hidden focus-within:border-[#818cf8]/40 focus-within:shadow-[0_8px_30px_rgba(129,140,248,0.15)] transition-all">
          {/* Textarea */}
          <div className="overflow-y-auto" style={{ maxHeight: "200px" }}>
            <Textarea
              ref={textareaRef}
              value={value}
              onChange={(e) => handleInputChange(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                isActive
                  ? "Agent is working..."
                  : "Ask anything — press Enter to send, click the mic to talk"
              }
              disabled={isActive}
              className={cn(
                "w-full px-4 pt-3 pb-2 bg-transparent border-none text-foreground",
                "placeholder:text-muted-foreground/60 resize-none text-[13px] leading-relaxed",
                "focus-visible:ring-0 focus-visible:ring-offset-0 min-h-[52px]"
              )}
            />
          </div>

          {/* Bottom toolbar */}
          <div className="flex items-center justify-between gap-1 px-1.5 py-1.5 border-t border-border/30 bg-black/20">
            <div className="flex items-center gap-0.5 min-w-0">
              {/* Model Selector */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button className="flex items-center gap-1.5 h-7 px-2 text-[11px] rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors">
                    <AnimatePresence mode="wait">
                      <motion.div
                        key={selectedModel}
                        initial={{ opacity: 0, y: -3 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 3 }}
                        transition={{ duration: 0.1 }}
                        className="flex items-center gap-1.5"
                      >
                        {getProviderIcon(currentProvider, "w-3.5 h-3.5")}
                        <span className="max-w-[80px] truncate">
                          {currentModelObj?.name ?? selectedModel.replace(/-/g, " ")}
                        </span>
                        <ChevronDown className="w-3 h-3 opacity-40" />
                      </motion.div>
                    </AnimatePresence>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  className="min-w-[320px] max-h-[60vh] overflow-y-auto border-border/50 bg-card shadow-xl"
                  align="start"
                >
                  {/* Provider tabs */}
                  <DropdownMenuLabel className="text-[10px] text-muted-foreground uppercase tracking-wider">Provider</DropdownMenuLabel>
                  <div className="flex gap-0.5 px-1 pb-1">
                    {["claude", "openai", "gemini", "groq", "deepseek", "openrouter"].map((pid) => (
                      <button
                        key={pid}
                        onClick={() => handleProviderChange(pid)}
                        className={cn(
                          "flex items-center gap-1 px-2 py-1 rounded text-[11px] transition-colors cursor-pointer",
                          selectedProvider === pid ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground hover:bg-accent/30"
                        )}
                      >
                        {getProviderIcon(pid, "w-3 h-3")}
                        {pid === "claude" ? "Claude" : pid === "openai" ? "OpenAI" : pid === "gemini" ? "Gemini" : pid === "groq" ? "Groq" : pid === "deepseek" ? "DeepSeek" : "Router"}
                      </button>
                    ))}
                  </div>
                  <DropdownMenuSeparator />

                  {/* Search filter */}
                  <div className="px-2 pb-1">
                    <input
                      type="text"
                      value={modelFilter}
                      onChange={(e) => setModelFilter(e.target.value)}
                      placeholder="Filter models..."
                      className="w-full bg-muted/50 text-[11px] px-2 py-1 rounded outline-none border border-border/50 focus:border-accent/50 transition-colors"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    />
                  </div>

                  {modelsLoading ? (
                    <div className="flex items-center gap-2 px-2 py-4 text-xs text-muted-foreground">
                      <Loader2 className="size-3 animate-spin" /> Loading models...
                    </div>
                  ) : filteredModels.length > 0 ? (
                    <>
                      {modelFilter && (
                        <div className="px-2 py-0.5 text-[10px] text-muted-foreground">
                          {filteredModels.length} of {models.length} models
                        </div>
                      )}
                      {filteredModels.map((model) => (
                        <DropdownMenuItem
                          key={model.id}
                          onSelect={() => handleModelChange(model.id)}
                          className="flex items-start gap-3 py-2 cursor-pointer"
                        >
                          <div className="shrink-0 mt-0.5">{getProviderIcon(model.providerId, "w-4 h-4")}</div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[12px] font-medium truncate">{model.name}</span>
                              {selectedModel === model.id && <Check className="size-3 text-blue-500 shrink-0" />}
                            </div>
                            {model.description && (
                              <p className="text-[10px] text-muted-foreground mt-0.5">{model.description}</p>
                            )}
                            <div className="flex items-center gap-2 mt-1">
                              <span className="text-[9px] text-muted-foreground">
                                {formatContextWindow(model.contextWindow)} ctx
                              </span>
                              <span className={cn("text-[9px]", getPricingColor(model.pricingTier))}>
                                {model.pricingTier}
                              </span>
                              <span className={cn("text-[9px]", getSpeedColor(model.speed))}>
                                {model.speed}
                              </span>
                            </div>
                          </div>
                        </DropdownMenuItem>
                      ))}
                    </>
                  ) : (
                    <div className="px-2 py-3 text-xs text-muted-foreground text-center">
                      {models.length === 0 ? "No models available" : `No models match "${modelFilter}"`}
                    </div>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>

              <div className="h-4 w-px bg-border/50 mx-0.5" />

              {/* Attach button */}
              <label
                className="rounded-md p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted/50 cursor-pointer transition-colors"
                aria-label="Attach file"
                title="Attach file"
              >
                <input type="file" className="hidden" onChange={handleAttachFile} />
                <Paperclip className="w-3.5 h-3.5" />
              </label>
            </div>

            <div className="flex items-center gap-1">
              {/* Stop button (only when agent is active) */}
              {isActive && (
                <button
                  type="button"
                  onClick={handleStop}
                  className="h-7 px-2 rounded-md text-[11px] font-medium flex items-center gap-1 bg-red-500/10 hover:bg-red-500/20 text-red-400 hover:text-red-300 transition-colors"
                  aria-label="Stop agent"
                  title="Stop agent"
                >
                  <StopCircle className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Stop</span>
                </button>
              )}

              {/* Voice button — opens the full-screen voice overlay */}
              <button
                type="button"
                onClick={() => setVoiceOpen(true)}
                disabled={isActive}
                className={cn(
                  "h-7 px-2 rounded-md text-[11px] font-medium flex items-center gap-1 transition-all",
                  "bg-gradient-to-r from-[#38bdf8]/10 via-[#818cf8]/10 to-[#c084fc]/10",
                  "border border-[#818cf8]/20 text-[#c7d2fe]",
                  "hover:from-[#38bdf8]/20 hover:via-[#818cf8]/20 hover:to-[#c084fc]/20",
                  "hover:border-[#818cf8]/40 hover:text-white",
                  "disabled:opacity-30 disabled:cursor-not-allowed"
                )}
                aria-label="Open voice mode"
                title={voiceSupported ? "Voice mode — say 'send' to dispatch" : "Voice not available in this browser"}
              >
                <AudioLines className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Voice</span>
              </button>

              {/* Send button — primary action */}
              <button
                type="button"
                onClick={handleSend}
                disabled={!value.trim() || isActive}
                className={cn(
                  "h-7 px-2.5 rounded-md text-[11px] font-semibold flex items-center gap-1 transition-all",
                  value.trim() && !isActive
                    ? "bg-gradient-to-r from-[#38bdf8] to-[#818cf8] text-white shadow-md shadow-[#818cf8]/30 hover:shadow-[#818cf8]/50 hover:scale-[1.02]"
                    : "bg-muted/30 text-muted-foreground/40 cursor-not-allowed"
                )}
                aria-label="Send message"
                title="Send (Enter)"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Send</span>
              </button>
            </div>
          </div>

          {/* Mentions dropdown */}
          <AnimatePresence>
            {showMentions && mentions.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                className="absolute bottom-full mb-2 left-2 right-2 bg-card border border-border/50 rounded-lg shadow-xl overflow-hidden z-30"
              >
                <div className="text-[10px] text-muted-foreground px-3 py-1.5 border-b border-border/30">
                  @mentions — files, folders, git
                </div>
                <div className="max-h-[140px] overflow-y-auto">
                  {mentions.map((m, i) => (
                    <button
                      key={m.id}
                      className={cn(
                        "w-full flex items-center gap-2.5 px-3 py-1.5 text-left transition-colors",
                        i === selectedMentionIndex ? "bg-accent text-foreground" : "hover:bg-accent/50 text-foreground/80"
                      )}
                      onClick={() => applyMention(m)}
                      onMouseEnter={() => setSelectedMentionIndex(i)}
                    >
                      <span className="text-sm shrink-0">{m.icon || (m.type === "folder" ? "" : "")}</span>
                      <div className="flex-1 min-w-0">
                        <div className="text-[12px] truncate">{m.label}</div>
                        <div className="text-[10px] text-muted-foreground truncate">{m.subtitle}</div>
                      </div>
                      <span className="text-[9px] text-muted-foreground uppercase tracking-wider shrink-0">{m.type}</span>
                    </button>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* Voice overlay (full screen) */}
      <VoiceOverlay
        open={voiceOpen}
        onClose={() => setVoiceOpen(false)}
        onSend={handleVoiceSend}
        disabled={isActive}
      />
    </div>
  )
}

