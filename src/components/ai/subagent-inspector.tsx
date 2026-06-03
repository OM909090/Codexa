"use client"

/**
 * SubAgent Inspector
 *
 * Live panel that shows every subagent currently tracked by the
 * SubAgentManager. Subscribes to manager events and refreshes every
 * second so durations stay accurate.
 *
 * Used inside the AgentPanel under the "Agents" tab.
 */

import { useEffect, useState, useMemo } from "react"
import { motion, AnimatePresence } from "framer-motion"
import {
  Activity,
  Bot,
  Brain,
  Code2,
  Search,
  ShieldCheck,
  TestTube2,
  Wrench,
  CheckCircle2,
  XCircle,
  Loader2,
  StopCircle,
  Coins,
  Clock,
  Zap,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import {
  getSubAgentManager,
  type AgentTelemetry,
  type AgentLifecycleStatus,
} from "@/lib/agent/registry/subagent-manager"
import type { AgentRole } from "@/lib/agent/subagent"
import { getToolDisplayName } from "@/lib/tool-names"

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

const roleIcon: Record<string, React.ElementType> = {
  orchestrator: Brain,
  planner: Brain,
  coder: Code2,
  researcher: Search,
  reviewer: ShieldCheck,
  tester: TestTube2,
  specialist: Wrench,
}

const roleColor: Record<string, string> = {
  orchestrator: "from-violet-500 to-fuchsia-500",
  planner: "from-violet-500 to-fuchsia-500",
  coder: "from-sky-500 to-cyan-500",
  researcher: "from-amber-500 to-orange-500",
  reviewer: "from-emerald-500 to-teal-500",
  tester: "from-rose-500 to-pink-500",
  specialist: "from-zinc-500 to-zinc-400",
}

const statusBadge: Record<AgentLifecycleStatus, { text: string; cls: string; icon: React.ElementType }> = {
  spawned:   { text: "spawned",   cls: "bg-zinc-500/15 text-zinc-300 border-zinc-500/30",    icon: Bot },
  thinking:  { text: "thinking",  cls: "bg-sky-500/15 text-sky-300 border-sky-500/30",      icon: Loader2 },
  executing: { text: "executing", cls: "bg-amber-500/15 text-amber-300 border-amber-500/30", icon: Activity },
  waiting:   { text: "waiting",   cls: "bg-zinc-500/15 text-zinc-300 border-zinc-500/30",   icon: Clock },
  done:      { text: "done",      cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30", icon: CheckCircle2 },
  error:     { text: "error",     cls: "bg-rose-500/15 text-rose-300 border-rose-500/30",   icon: XCircle },
  cancelled: { text: "cancelled", cls: "bg-zinc-500/15 text-zinc-400 border-zinc-500/30",   icon: StopCircle },
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${m}m ${rem}s`
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

function formatCost(usd: number): string {
  if (usd === 0) return "$0"
  if (usd < 0.0001) return "<$0.0001"
  if (usd < 1) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

/* ------------------------------------------------------------------ */
/* component                                                          */
/* ------------------------------------------------------------------ */

export function SubAgentInspector() {
  const manager = useMemo(() => getSubAgentManager(), [])
  const [agents, setAgents] = useState<AgentTelemetry[]>(() => manager.getAll())

  // Re-read on every event from the manager
  useEffect(() => {
    const unsubscribe = manager.subscribe(() => {
      setAgents(manager.getAll())
    })
    // Live ticker so duration / activity stay current
    const ticker = setInterval(() => {
      setAgents(manager.getAll())
    }, 1000)
    return () => {
      unsubscribe()
      clearInterval(ticker)
    }
  }, [manager])

  const stats = manager.getAggregateStats()

  /* ---------- empty state ---------- */
  if (agents.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-6 py-10">
        <div className="max-w-sm space-y-4 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-violet-500/20 to-fuchsia-500/20 ring-1 ring-violet-500/30">
            <Bot className="h-7 w-7 text-violet-300" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-zinc-200">No active subagents</h3>
            <p className="mt-1 text-xs leading-relaxed text-zinc-400">
              Subagents will appear here when the orchestrator decomposes a complex task.
              Enable <span className="font-medium text-zinc-200">Multi-Agent Mode</span> and ask for something
              that spans research, coding, review, or tests.
            </p>
          </div>
        </div>
      </div>
    )
  }

  /* ---------- main view ---------- */
  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Aggregate stats */}
      <div className="grid shrink-0 grid-cols-4 gap-2 border-b border-zinc-800/60 bg-zinc-950/40 px-4 py-3">
        <StatTile label="Active"    value={String(stats.active)}     icon={Activity}    color="text-sky-300" />
        <StatTile label="Completed" value={String(stats.completed)}  icon={CheckCircle2} color="text-emerald-300" />
        <StatTile label="Tokens"    value={formatTokens(stats.totalInputTokens + stats.totalOutputTokens)} icon={Zap} color="text-amber-300" />
        <StatTile label="Cost"      value={formatCost(stats.totalCostUsd)} icon={Coins} color="text-violet-300" />
      </div>

      {/* Agent list */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <ul className="space-y-2">
          <AnimatePresence initial={false}>
            {agents.map((a) => (
              <AgentCard key={a.agentId} telemetry={a} onCancel={() => manager.cancel(a.agentId)} />
            ))}
          </AnimatePresence>
        </ul>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* sub-components                                                     */
/* ------------------------------------------------------------------ */

function StatTile({
  label,
  value,
  icon: Icon,
  color,
}: {
  label: string
  value: string
  icon: React.ElementType
  color: string
}) {
  return (
    <div className="flex flex-col items-start rounded-md bg-zinc-900/50 px-2.5 py-1.5 ring-1 ring-zinc-800">
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-zinc-500">
        <Icon className={cn("h-3 w-3", color)} />
        {label}
      </div>
      <div className={cn("mt-0.5 text-sm font-semibold tabular-nums", color)}>{value}</div>
    </div>
  )
}

function AgentCard({
  telemetry,
  onCancel,
}: {
  telemetry: AgentTelemetry
  onCancel: () => void
}) {
  const RoleIcon = roleIcon[telemetry.role as AgentRole] ?? Bot
  const gradient = roleColor[telemetry.role as AgentRole] ?? "from-zinc-500 to-zinc-400"
  const status = statusBadge[telemetry.status]
  const StatusIcon = status.icon
  const isActive =
    telemetry.status !== "done" && telemetry.status !== "error" && telemetry.status !== "cancelled"

  return (
    <motion.li
      layout
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={{ duration: 0.18 }}
      className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 shadow-sm"
    >
      {/* header row */}
      <div className="flex items-start gap-3">
        <div
          className={cn(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-gradient-to-br ring-1 ring-white/10",
            gradient
          )}
        >
          <RoleIcon className="h-4.5 w-4.5 text-white" />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium capitalize text-zinc-100">{telemetry.role}</span>
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                status.cls
              )}
            >
              <StatusIcon className={cn("h-2.5 w-2.5", isActive && status.text === "thinking" ? "animate-spin" : "")} />
              {status.text}
            </span>
            <span className="ml-auto text-[10px] text-zinc-500 tabular-nums">
              {formatDuration(telemetry.durationMs)}
            </span>
          </div>

          {telemetry.taskTitle && (
            <p className="mt-0.5 truncate text-xs text-zinc-300" title={telemetry.taskTitle}>
              {telemetry.taskTitle}
            </p>
          )}

          {/* metric row */}
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-zinc-400 tabular-nums">
            <Metric label="steps" value={telemetry.steps} />
            <Metric label="tools" value={telemetry.toolCalls} warn={telemetry.toolFailures > 0 ? telemetry.toolFailures : 0} />
            <Metric label="in"  value={formatTokens(telemetry.inputTokens)} />
            <Metric label="out" value={formatTokens(telemetry.outputTokens)} />
            <span className="ml-auto inline-flex items-center gap-1 text-violet-300">
              <Coins className="h-2.5 w-2.5" />
              {formatCost(telemetry.estimatedCostUsd)}
            </span>
          </div>

          {/* live activity */}
          {(telemetry.lastTool || telemetry.lastThought) && (
            <div className="mt-2 space-y-1">
              {telemetry.lastTool && isActive && (
                <div className="flex items-center gap-1.5 text-[10px] text-amber-300/80">
                  <Wrench className="h-3 w-3" />
                  <span className="truncate font-medium">{getToolDisplayName(telemetry.lastTool)}</span>
                </div>
              )}
              {telemetry.lastThought && (
                <p className="line-clamp-2 text-[11px] leading-snug text-zinc-400">
                  {telemetry.lastThought}
                </p>
              )}
            </div>
          )}

          {telemetry.lastError && (
            <p className="mt-1 line-clamp-2 text-[11px] text-rose-300">
              {telemetry.lastError}
            </p>
          )}
        </div>

        {isActive && (
          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7 shrink-0 text-zinc-500 hover:text-rose-400"
            title="Cancel agent"
            onClick={onCancel}
          >
            <StopCircle className="h-4 w-4" />
          </Button>
        )}
      </div>
    </motion.li>
  )
}

function Metric({ label, value, warn }: { label: string; value: string | number; warn?: number }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="text-zinc-500">{label}</span>
      <span className="text-zinc-200">{value}</span>
      {warn ? <span className="text-rose-400">({warn} fail)</span> : null}
    </span>
  )
}
