import React, { useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { ChevronDown, Loader2, Check, X, Eye, Globe, Monitor, ArrowRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { AgentMessage } from '@/stores/use-agent-store'
import {
  getShortVerb,
  getActionVerb,
  getToolEmoji,
  getToolCategory,
  getCategoryLabel,
  CATEGORY_COLORS,
} from '@/lib/tool-names'

interface ToolUseCardProps {
  msg: AgentMessage
}

export const ToolUseCard = React.memo(function ToolUseCard({ msg }: ToolUseCardProps) {
  const [expanded, setExpanded] = useState(false)
  const tool = msg.toolUse
  if (!tool) return null

  const category = getToolCategory(tool.name)
  const isBrowserTool = category === 'browser'
  const isDesktopTool = category === 'desktop'
  const isVisualTool = isBrowserTool || isDesktopTool
  const isRunning = tool.status === 'running'
  const colors = CATEGORY_COLORS[category]
  const hasScreenshot = isVisualTool && !!tool.result?.toLowerCase().includes('screenshot')

  const viewInPanel = async (kind: 'browser' | 'desktop') => {
    const { useSettingsStore } = await import('@/stores/use-settings-store')
    useSettingsStore.getState().setRightPanelView(kind)
  }

  const visualAccent = isBrowserTool
    ? { chip: 'bg-blue-500/10 text-blue-400 hover:bg-blue-500/20', live: 'bg-blue-500', ping: 'bg-blue-400', icon: 'text-blue-400' }
    : { chip: 'bg-orange-500/10 text-orange-400 hover:bg-orange-500/20', live: 'bg-orange-500', ping: 'bg-orange-400', icon: 'text-orange-400' }

  const containerBorder = () => {
    if (isBrowserTool && isRunning) return 'border-blue-500/30 bg-blue-500/10'
    if (isDesktopTool && isRunning) return 'border-orange-500/30 bg-orange-500/10'
    if (isRunning) return `${colors.border} ${colors.bg}`
    if (tool.status === 'success') return 'border-green-500/20 bg-green-500/5'
    if (tool.status === 'failed') return 'border-red-500/20 bg-red-500/5'
    return 'border-[#232731] bg-[#111215]'
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15 }}
      className="my-1"
    >
      <div
        className={cn(
          "group flex items-center gap-2 px-3 py-1.5 rounded-lg border transition-all",
          containerBorder()
        )}
      >
        <button
          onClick={() => setExpanded(!expanded)}
          className="flex-1 flex items-center gap-1.5 min-w-0 text-left cursor-pointer"
        >
          <span className="text-[13px] shrink-0 leading-none">{getToolEmoji(tool.name)}</span>
          <span className="text-[11px] font-medium text-slate-200 shrink-0">
            {getShortVerb(tool.name)}
          </span>
          <span className={cn(
            "text-[9px] font-medium px-1.5 py-px rounded-full ring-1 shrink-0",
            colors.badge
          )}>
            {getCategoryLabel(category)}
          </span>
          <span className="text-[11px] text-[#6b7280] truncate font-mono flex-1 min-w-0 ml-1">
            {tool.args}
          </span>
        </button>

        {isVisualTool && (
          <button
            onClick={() => viewInPanel(isBrowserTool ? 'browser' : 'desktop')}
            className={cn(
              "flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-medium shrink-0 transition-colors",
              visualAccent.chip
            )}
            title={`Open ${isBrowserTool ? 'browser' : 'desktop'} panel`}
          >
            view <ArrowRight className="size-2" />
          </button>
        )}

        {isRunning && isVisualTool && (
          <span className="relative flex size-2 shrink-0" title="Live">
            <span className={cn("absolute inline-flex h-full w-full rounded-full opacity-75 animate-ping", visualAccent.ping)} />
            <span className={cn("relative inline-flex rounded-full size-2", visualAccent.live)} />
          </span>
        )}
        {isRunning && !isVisualTool && (
          <Loader2 className="size-3.5 text-[#58a6ff] animate-spin shrink-0" />
        )}
        {tool.status === 'success' && (
          <div className="size-4 rounded-full bg-green-500/15 flex items-center justify-center shrink-0">
            <Check className="size-2.5 text-green-400" strokeWidth={3} />
          </div>
        )}
        {tool.status === 'failed' && (
          <div className="size-4 rounded-full bg-red-500/15 flex items-center justify-center shrink-0">
            <X className="size-2.5 text-red-400" strokeWidth={3} />
          </div>
        )}

        <button
          onClick={() => setExpanded(!expanded)}
          className="shrink-0 cursor-pointer"
          aria-label={expanded ? 'Collapse' : 'Expand'}
        >
          <ChevronDown
            className={cn(
              "size-3 text-[#4b5563] transition-transform duration-200",
              expanded && "rotate-180"
            )}
          />
        </button>
      </div>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: 'easeInOut' }}
            className="overflow-hidden"
          >
            <div className="mx-1 mt-1 rounded-lg bg-[#0d1117] border border-[#1c1e26]/40">
              <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-[#1c1e26]/40">
                <span className="text-[10px] font-semibold text-slate-300 uppercase tracking-wide shrink-0">
                  {getActionVerb(tool.name)}
                </span>
                <span className="text-[10px] text-[#6b7280] font-mono truncate">
                  {tool.args}
                </span>
              </div>
              {tool.result && (
                <pre className="text-[11px] font-mono text-[#9ca3af] whitespace-pre-wrap break-all leading-relaxed max-h-64 overflow-y-auto scrollbar-thin px-3 py-2">
                  {tool.result}
                </pre>
              )}
              {hasScreenshot && (
                <div className="flex items-center justify-between px-3 py-2 border-t border-[#1c1e26]/40">
                  <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
                    {isBrowserTool
                      ? <Globe className={cn("size-3", visualAccent.icon)} />
                      : <Monitor className={cn("size-3", visualAccent.icon)} />}
                    {isBrowserTool ? 'Browser screenshot captured' : 'Desktop screenshot captured'}
                  </div>
                  <button
                    onClick={() => viewInPanel(isBrowserTool ? 'browser' : 'desktop')}
                    className={cn(
                      "flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium transition-colors",
                      visualAccent.chip
                    )}
                  >
                    <Eye className="size-3" /> View in panel
                  </button>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
})
