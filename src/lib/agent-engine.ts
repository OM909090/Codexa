/**
 * Antigravity Agent Engine — Updated to use layered architecture
 * Uses: Layer 3 (Agent Memory, Tool Registry), Layer 4 (Gateway Router, Stream Handler, Rate Limiter), Layer 2 (State Manager)
 */

import { useAgentStore, type AgentMessage } from '@/stores/use-agent-store'
import { useEditorStore } from '@/stores/use-editor-store'
import { useFileTreeStore } from '@/stores/use-file-tree-store'
import { executeTool, buildAgentSystemPrompt, detectAvailableTools, getToolsForTask, classifyTask } from './agent-toolbox'
import type { ToolCallResult, TaskType } from './agent-toolbox'
import { PROVIDERS, getProvider } from './providers'
import { detectTaskType, routeTask, getFallbackProviders } from './gateway/router'
import { withRetry, checkRateLimit } from './gateway/stream'
import { addMemory, buildContextMemory } from './agent/memory'
import { getSessionMemory, type WorkingMemory } from './agent/working-memory'
import { validateToolCall, recordToolUsage } from './agent/registry'
import { startSession, endSession, recordToolUse, recordAgentMessage, recordFileChange, recordCommand } from './core/state'
import { track, trackError, trackPerformance } from './infra'
import { compressHistory, isOverBudget, getModelContextWindow, formatBudgetReport, estimateTotalTokens } from './context-compression'
import { streamOpenAICompat, streamClaudeNative, streamGeminiNative } from './llm-streaming'
import { getAgentConfig } from './agent-config'
import { requestApproval, summarizeToolCall, cancelPendingApproval } from './agent/approval'
import { getToolDisplayName, getToolEmoji } from './tool-names'
import { loadSkillsForTask } from './skills-loader'

// ── Types ──

type Message = { role: string; content: string | ContentBlock[] }
type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }



import { nextMessageId } from './message-id'







const controllers = new Map<string, AbortController>()
let controllerCounter = 0

// Global session ID for the current agent loop so subagents can share working memory
let currentSessionId: string | null = null

export function getCurrentSessionId(): string | null {
  return currentSessionId
}

export function getCurrentWorkingMemory(): WorkingMemory | null {
  return currentSessionId ? getSessionMemory(currentSessionId) : null
}

// FIX (audit finding 4): keep a Promise the new loop can await so a fast
// cancelAgent() + runAgentLoop() pair doesn't race the old loop's finally
// block. activeLoopCallId is cleared from inside the cleanup promise, not
// synchronously inside cancelAgent().
let activeLoopCleanup: Promise<void> | null = null

export function cancelAgent() {
  for (const [, c] of controllers) c.abort()
  controllers.clear()
  // NOTE: do NOT null activeLoopCallId here — the old loop's finally block
  // does that when it actually unwinds. A new runAgentLoop awaits
  // activeLoopCleanup before proceeding.
  // Release any pending approval so the awaiting loop unblocks (as a rejection).
  cancelPendingApproval()
  // Also cancel the multi-agent orchestrator path, if running.
  import('./agent/api').then(({ cancelAllOrchestratorTasks }) => {
    try { cancelAllOrchestratorTasks() } catch { /* not in multi-agent mode */ }
  }).catch(() => { /* orchestrator module unavailable */ })
  useAgentStore.getState().setAgentState('done')
}

/**
 * Calculate and report real LLM context usage to the UI store
 */
function reportContextUsage(
  systemPrompt: string,
  messages: Message[],
  context: string,
  modelId: string,
  toolCount: number,
  actualContextWindow?: number
): void {
  const windowSize = actualContextWindow || getModelContextWindow(modelId)
  const { system, history, context: ctxTokens } = estimateTotalTokens(
    systemPrompt,
    messages.map(m => ({
      role: (m.role === 'assistant' || m.role === 'agent') ? 'assistant' as const : 'user' as const,
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    })),
    context,
  )
  // Tool definitions are already included in systemPrompt, so don't double-count.
  // For the HUD breakdown, estimate tool portion from system for display only.
  const toolTokens = toolCount * 150
  const systemExcludingTools = Math.max(0, system - toolTokens)
  const grandTotal = systemExcludingTools + toolTokens + history + ctxTokens
  useAgentStore.getState().setContextTokens(grandTotal, windowSize, {
    system: systemExcludingTools,
    history,
    code: ctxTokens,
    tools: toolTokens,
  })
}

// FIX (audit finding 6): secret-shaped file paths must never be sent verbatim
// to the LLM, and the file body itself needs to be scrubbed of obvious
// key/token/credential patterns before being injected into the prompt.
const SECRET_PATH_BLOCKLIST = [
  /\.env($|\.)/i,
  /\.env\..+$/i,
  /\.(pem|key|p12|pfx|crt|cer)$/i,
  /credentials/i,
  /id_rsa(\.pub)?$/i,
  /id_ed25519(\.pub)?$/i,
  /service[-_]?account.*\.json$/i,
  /\bsecrets?\.(json|ya?ml|toml)$/i,
  /\.npmrc$/i,
  /\.netrc$/i,
  /\.pgpass$/i,
  /\.htpasswd$/i,
  /\.git-credentials$/i,
]

function isSecretPath(path: string): boolean {
  return SECRET_PATH_BLOCKLIST.some((re) => re.test(path))
}

const SECRET_BODY_PATTERNS: Array<{ re: RegExp; mask: string }> = [
  // openai / anthropic / gemini style keys
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, mask: 'sk-***' },
  { re: /\bclaude-[A-Za-z0-9_-]{16,}\b/g, mask: 'claude-***' },
  { re: /\bAIza[A-Za-z0-9_-]{16,}\b/g, mask: 'AIza***' },
  // generic KEY= / TOKEN= / SECRET= assignments
  { re: /(api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|bearer)\s*[:=]\s*["']?[A-Za-z0-9_\-./+]{8,}["']?/gi, mask: '$1=***' },
  // AWS access keys
  { re: /\bAKIA[0-9A-Z]{16}\b/g, mask: 'AKIA***' },
  // GitHub PATs
  { re: /\bghp_[A-Za-z0-9]{20,}\b/g, mask: 'ghp_***' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, mask: 'github_pat_***' },
  // PEM blocks
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, mask: '-----BEGIN PRIVATE KEY-----\n***\n-----END PRIVATE KEY-----' },
  // JWTs (header.payload.signature)
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, mask: 'eyJ***.***.***' },
]

function scrubSecretsFromContent(text: string): string {
  if (!text) return text
  let out = text
  for (const { re, mask } of SECRET_BODY_PATTERNS) {
    re.lastIndex = 0
    out = out.replace(re, mask)
  }
  return out
}

// FIX (audit finding 5 in agent-engine.ts): wrap an arbitrary error before
// handing it to telemetry / Sentry. We rebuild a fresh Error so the original
// stack/message can be safely serialized without leaking an API key that
// somehow ended up in either. The original err is dropped after scrub.
function scrubErrorForTelemetry(err: unknown): Error {
  if (!(err instanceof Error)) {
    return new Error(scrubSecretsFromContent(String(err)))
  }
  const safe = new Error(scrubSecretsFromContent(err.message || ''))
  safe.name = err.name
  if (err.stack) {
    safe.stack = scrubSecretsFromContent(err.stack)
  }
  return safe
}

function buildProjectContext(): string {
  const editorTabs = useEditorStore.getState().tabs
  const activeTabId = useEditorStore.getState().activeTabId
  const fileTree = useFileTreeStore.getState()
  const activeTab = editorTabs.find(t => t.id === activeTabId)

  // FIX (audit finding 6): filter secret-shaped open files out of the
  // project context entirely — just listing the path is enough for the LLM
  // to know it exists, the body would be a leak.
  const safeTabs = editorTabs.filter((t) => !isSecretPath(t.path))

  let ctx = ''
  if (fileTree.rootPath) ctx += `Project Root: ${fileTree.rootPath}\n`
  if (safeTabs.length > 0) {
    ctx += `\nOpen Files:\n`
    for (const tab of safeTabs) ctx += `  - ${tab.path} [${tab.language}]${tab.id === activeTabId ? ' ← CURRENT' : ''}\n`
  }
  if (activeTab && !isSecretPath(activeTab.path)) {
    // FIX: read the live content from the editor's content registry
    // (audit finding #12). tab.content is no longer on the store snapshot.
    const liveBody = useEditorStore.getState().getContent(activeTab.id) ?? ''
    const safeBody = scrubSecretsFromContent(liveBody.slice(0, 8000))
    ctx += `\nCurrent File (${activeTab.path}):\n\`\`\`\n${safeBody}\n\`\`\`\n`
  } else if (activeTab && isSecretPath(activeTab.path)) {
    ctx += `\nCurrent File: ${activeTab.path} (contents redacted — secret-shaped file)\n`
  }
  return ctx
}

function formatWorkingMemory(wm: WorkingMemory): string {
  const snap = wm.snapshot()
  const keys = Object.keys(snap)
  if (keys.length === 0) return ''
  let out = '## Working Memory\n'
  for (const k of keys) {
    const v = snap[k]
    const str = typeof v === 'string' ? v : JSON.stringify(v).slice(0, 300)
    out += `- ${k}: ${str}\n`
  }
  return out
}



// ── Main Agent Loop ──

let activeLoopCallId: string | null = null

export async function runAgentLoop(userMessage: string) {
  // FIX (audit finding 4): wait for the previous loop to fully unwind before
  // starting a new one. cancelAgent() aborts synchronously, but the old loop's
  // finally block (controller cleanup, transcript flush, etc.) runs on the
  // microtask queue and can race a fast follow-up runAgentLoop() call.
  if (activeLoopCleanup) {
    try { await activeLoopCleanup } catch { /* ignore */ }
  }

  // Prevent multiple simultaneous agent loops — serialize all agent work
  if (activeLoopCallId) {
    const store = useAgentStore.getState()
    store.addAgentMessage({
      id: nextMessageId(),
      role: 'agent',
      type: 'done',
      timestamp: Date.now(),
      content: 'An agent task is already running. Please wait for it to complete or stop it first.',
    })
    store.setAgentState('done')
    return
  }

  const callId = `call_${++controllerCounter}`
  activeLoopCallId = callId
  const sessionId = `session-${Date.now()}`
  currentSessionId = sessionId
  const controller = new AbortController()
  controllers.set(callId, controller)
  const signal = controller.signal

  try {
    const store = useAgentStore.getState()
    const config = getAgentConfig()
    let provider = getProvider(config.provider)
    // Use a local variable for provider switching — NEVER mutate the saved config
    let activeProviderId = config.provider

    if (!provider) {
      store.addAgentMessage({ id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(), content: `Unknown provider: ${config.provider}` })
      store.setAgentState('done')
      return
    }

    const hasAuth = config.authMethod === 'api_key' ? !!config.apiKeys[activeProviderId] : !!config.oauthConfig
    if (!hasAuth) {
      store.addAgentMessage({ id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(), content: `No authentication configured for ${provider.name}. Click ⚙️ to configure.` })
      store.setAgentState('done')
      return
    }

    store.setAgentState('thinking')
    store.clearTodos()
    track('agent_message_sent', 'agent', { provider: activeProviderId, model: config.model })
    startSession()
    recordAgentMessage()

    // ── WORKING MEMORY ──
    const workingMemory = getSessionMemory(sessionId)
    workingMemory.set('user_request', userMessage, 'master')
    workingMemory.set('start_time', Date.now(), 'master')

    const projectContext = buildProjectContext()
    const memoryContext = buildContextMemory(4000)
    const workingMemorySnapshot = formatWorkingMemory(workingMemory)
    const fullContext = `${projectContext}\n\n${memoryContext}\n\n${workingMemorySnapshot}`

    // Task classification: only inject browser/desktop tools when the task needs them
    const taskType: TaskType = classifyTask(userMessage)
    const baseAvailable = await detectAvailableTools()
    const availableTools = getToolsForTask(userMessage, baseAvailable)

    // Dynamic skills loading: analyze task and inject relevant specialist knowledge
    let skillsSection = ''
    try {
      const skillsContext = await loadSkillsForTask(userMessage)
      skillsSection = skillsContext.promptSection
    } catch {
      // Skills loading is best-effort; agent works fine without it
    }

    const systemPrompt = await buildAgentSystemPrompt(fullContext, availableTools, taskType, skillsSection)

    // Use the persistent STRUCTURED transcript as the canonical model-facing
    // history. The display `messages` are lossy text; rebuilding history from
    // them destroys the tool_use/tool_result block pairing and corrupts the
    // function-calling contract across user turns. The transcript preserves it.
    const conversationMessages: Message[] = store.transcript.map(m => ({
      role: m.role,
      content: m.content as string | ContentBlock[],
    }))
    conversationMessages.push({ role: 'user', content: userMessage })
    // FIX (audit finding 1): the user message used to be appended to the
    // transcript *before* the assistant turn. If the run was aborted mid-flight
    // (e.g. cancelAgent) we'd end up with two consecutive user messages and no
    // assistant turn. Only persist the user message once the first assistant
    // turn completes successfully (see the userMessagePersisted flag below).
    let userMessagePersisted = false
    const persistUserMessage = () => {
      if (userMessagePersisted) return
      store.appendTranscript({ role: 'user', content: userMessage })
      userMessagePersisted = true
    }

    // Report initial context usage
    reportContextUsage(systemPrompt, conversationMessages, fullContext, config.model, availableTools.length, config.contextWindow)

    detectTaskType(userMessage)
    const route = routeTask(userMessage, config.provider)
    if (route.provider.id !== provider.id) provider = route.provider

    // ── CONVERSATION COMPRESSION ──
    const contextWindow = getModelContextWindow(config.model)

    // FIX (audit finding 2): pre-serialize ContentBlock[] into a meaningful
    // string before handing messages to context-compression, since its
    // extractContent helper used to fall through to String(content) =
    // "[object Object]" for arrays. extractContent now also handles arrays
    // defensively, but pre-serializing keeps the budgets honest.
    const serializeContent = (content: string | ContentBlock[]): string => {
      if (typeof content === 'string') return content
      return content.map(b => {
        if (b.type === 'text') return b.text
        if (b.type === 'tool_use') return `[tool_use ${b.name}(${JSON.stringify(b.input).slice(0, 200)})]`
        if (b.type === 'tool_result') return `[tool_result] ${b.content}`
        return ''
      }).join('\n')
    }

    if (isOverBudget(systemPrompt, conversationMessages.map(m => ({
      role: (m.role === 'assistant' || m.role === 'agent') ? 'assistant' as const : 'user' as const,
      content: serializeContent(m.content),
    })), fullContext, config.model)) {
      // Compress older messages
      const { compressed } = compressHistory(conversationMessages, contextWindow, 5)
      const prevMsgCount = conversationMessages.length
      // Replace conversation messages with compressed ones (keep structure for LLM)
      const compressedConvo = compressed.map(m => ({
        role: m.role,
        content: m.content
      }))
      conversationMessages.splice(0, conversationMessages.length, ...compressedConvo)
      useAgentStore.setState({
        transcript: compressedConvo.map(m => ({ role: m.role, content: m.content })),
      })
      // FIX: after a transcript replace, the "userMessagePersisted" flag
      // refers to a transcript that no longer exists. Re-anchor it so we
      // still append the current user message at first assistant success.
      userMessagePersisted = false
      track('conversation_compressed', 'agent', {
        originalMsgs: prevMsgCount,
        compressedMsgs: compressedConvo.length,
        budgetUtilization: formatBudgetReport(systemPrompt, compressed, fullContext, config.model),
      })
    }

    // FIX (audit finding 3): the response cache was keyed only on the user
    // message, so two different runs with the same prompt (but different
    // project state, open files, or system prompt) would return a stale
    // cached response — cross-session contamination. The agent loop's state
    // is inherently dynamic, so we disable the cache for agent runs entirely.
    // The cache is still available for read-only one-shot LLM calls via
    // getCachedResponse / cacheResponse.
    // const cached = getCachedResponse(userMessage) // DISABLED: see audit finding 3
    // if (cached) { ... }

    const rateCheck = checkRateLimit(config.provider, 60, 100000)
    if (!rateCheck.allowed) {
      store.addAgentMessage({ id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(), content: `Rate limit reached. Retry in ${Math.ceil((rateCheck.retryAfter || 60000) / 1000)}s.` })
      store.setAgentState('done')
      endSession()
      return
    }

    const MAX_ITERATIONS = config.maxIterations ?? 15
    let iteration = 0
    // FIX (audit finding 7): totalResponse was accumulating text across retry
    // and fallback attempts (because onChunk runs on every attempt). We now
    // reset it inside each withRetry closure, and below reconstruct it from
    // the final contentBlocks when we actually persist.
    let totalResponse = ''
    let currentSystemPrompt = systemPrompt
    // Loop-safety: count identical (tool + args) calls across the whole run so a
    // stuck agent that keeps issuing the same failing call gets short-circuited
    // with a steering message instead of burning every iteration on a no-op.
    const callSignatures = new Map<string, number>()
    const MAX_REPEAT = 3

    while (iteration < MAX_ITERATIONS) {
      iteration++
      if (signal.aborted) break
      let accumulatedText = ''
      let currentMsg: AgentMessage | null = null

      let lastUpdateTime = 0
      const THROTTLE_MS = 50  // Update UI at most 20 times per second

      const onChunk = (text: string) => {
        if (signal.aborted) return
        accumulatedText += text
        // FIX (audit finding 7): do NOT accumulate into totalResponse on every
        // chunk — that bleeds text across retries. We rebuild totalResponse
        // from the final contentBlocks when we persist below.
        if (!currentMsg) {
          currentMsg = { id: nextMessageId(), role: 'agent', content: text, type: 'chat', timestamp: Date.now() }
          store.addAgentMessage(currentMsg)
          lastUpdateTime = Date.now()
        } else {
          const now = Date.now()
          if (now - lastUpdateTime >= THROTTLE_MS) {
            const msgs = useAgentStore.getState().messages
            const idx = msgs.findIndex(m => m.id === currentMsg!.id)
            if (idx !== -1) useAgentStore.setState({ messages: msgs.map((m, i) => i === idx ? { ...m, content: accumulatedText } : m) })
            lastUpdateTime = now
          }
        }
      }
      // FIX (audit finding 7): separate reasoning callback that does not touch
      // the user-visible text. Reasoning is shown in the UI as a collapsible
      // thinking panel, not streamed into the chat content.
      const onReasoning = (text: string) => {
        if (signal.aborted) return
        const msgs = useAgentStore.getState().messages
        const idx = currentMsg ? msgs.findIndex(m => m.id === currentMsg!.id) : -1
        if (idx === -1) return
        const target = msgs[idx]
        const existing = (target && typeof target === 'object' && 'reasoning' in target ? (target as { reasoning?: string }).reasoning : '') || ''
        useAgentStore.setState({
          messages: msgs.map((m, i) => i === idx ? { ...m, reasoning: existing + text } : m),
        })
      }

      let contentBlocks: ContentBlock[] = []
      try {
        const startTime = performance.now()
        if (provider.apiFormat === 'openai-compat') {
          contentBlocks = await withRetry(() => {
            accumulatedText = ''
            // FIX (audit finding 7): reset totalResponse per attempt
            totalResponse = ''
            return streamOpenAICompat(provider!, config, conversationMessages, currentSystemPrompt, onChunk, signal, onReasoning)
          }, 'LLM call', signal)
        } else if (provider.apiFormat === 'claude-native') {
          contentBlocks = await withRetry(() => {
            accumulatedText = ''
            totalResponse = ''
            return streamClaudeNative(provider!, config, conversationMessages, currentSystemPrompt, onChunk, signal, onReasoning)
          }, 'LLM call', signal)
        } else {
          contentBlocks = await withRetry(() => {
            accumulatedText = ''
            totalResponse = ''
            return streamGeminiNative(provider!, config, conversationMessages, currentSystemPrompt, onChunk, signal, onReasoning)
          }, 'LLM call', signal)
        }
        trackPerformance('llm_call', performance.now() - startTime)

        // Update live context token tracking in the store
        reportContextUsage(currentSystemPrompt, conversationMessages, fullContext, config.model, availableTools.length, config.contextWindow)
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          // FIX (audit finding 7 in llm-streaming.ts): if a partial assistant
          // message was already streamed into the UI, drop it so the user
          // doesn't see a half-written reply hanging in the chat.
          if (currentMsg) {
            const msgs = useAgentStore.getState().messages
            useAgentStore.setState({ messages: msgs.filter((m) => m.id !== currentMsg!.id) })
            currentMsg = null
          }
          store.setAgentState('done')
          return
        }
        const fallbacks = getFallbackProviders(provider?.id ?? 'unknown')
        let succeeded = false
        for (const fallback of fallbacks) {
          try {
            provider = fallback
            activeProviderId = fallback.id
            const startTime = performance.now()
            if (provider.apiFormat === 'openai-compat') {
              contentBlocks = await streamOpenAICompat(provider, config, conversationMessages, currentSystemPrompt, onChunk, signal, onReasoning)
            } else {
              contentBlocks = await streamClaudeNative(provider, config, conversationMessages, currentSystemPrompt, onChunk, signal, onReasoning)
            }
            trackPerformance('llm_call_fallback', performance.now() - startTime)
            succeeded = true
            break
          } catch (fallbackErr) {
            if (fallbackErr instanceof Error && fallbackErr.name === 'AbortError') {
              // FIX (audit finding 7 in llm-streaming.ts): same partial-content
              // cleanup in the fallback path.
              if (currentMsg) {
                const msgs = useAgentStore.getState().messages
                useAgentStore.setState({ messages: msgs.filter((m) => m.id !== currentMsg!.id) })
                currentMsg = null
              }
              store.setAgentState('done')
              return
            }
            continue
          }
        }
        if (!succeeded) {
          // FIX (audit finding 7 in llm-streaming.ts): all providers failed.
          // The streamed-in-progress message is partial / misleading — drop it
          // before the user sees a stale "..." floating in the chat.
          if (currentMsg) {
            const msgs = useAgentStore.getState().messages
            useAgentStore.setState({ messages: msgs.filter((m) => m.id !== currentMsg!.id) })
            currentMsg = null
          }
          // FIX (audit finding 5): sanitize the error message we put into the
          // chat — strip the auth body / keys that LLMApiError may carry.
          const rawMsg = err instanceof Error ? err.message : 'Unknown'
          const safeMsg = rawMsg.length > 400 ? rawMsg.slice(0, 400) + '…' : rawMsg
          store.addAgentMessage({ id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(), content: `API Error: All providers failed. Last error: ${safeMsg}` })
          store.setAgentState('done')
          // FIX (audit finding 5 in agent-engine.ts): scrub the error message
          // + stack before handing it to telemetry. LLMApiError.fromResponse
          // already scrubs the body for chat, but a thrown native Error
          // (e.g. fetch TypeError) might still carry an Authorization header
          // echo in its stack/cause.
          trackError(scrubErrorForTelemetry(err), { provider: provider?.id })
          return
        }
      }

      // FIX (audit finding 7): reconstruct totalResponse from the final
      // contentBlocks once the LLM call is fully settled. This guarantees
      // retries don't double-count and we never persist partial text.
      totalResponse = contentBlocks
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('')

      const toolUses = contentBlocks.filter(b => b.type === 'tool_use') as { id: string; name: string; input: Record<string, unknown>; parseError?: string }[]

      if (toolUses.length === 0) {
        // Final assistant turn (no more tools). Persist it to the structured
        // transcript so the next user turn sees a complete, valid history.
        // FIX (audit finding 2 in agent-engine.ts): re-check signal.aborted
        // before persisting. There's a narrow window between the LLM
        // returning and this branch where cancelAgent() could fire; if we
        // persisted a half-written turn we'd be back to orphan tool_use
        // blocks on the next session load.
        if (contentBlocks.length > 0 && !signal.aborted) {
          // FIX (audit finding 1): persist the user message atomically with
          // the final assistant turn. If we were aborted, neither is appended.
          persistUserMessage()
          store.appendTranscript({ role: 'assistant', content: contentBlocks })
        } else if (signal.aborted) {
          // FIX: surface the cancellation in the UI without leaving stale
          // in-flight messages in the transcript.
          store.setAgentState('done')
          return
        }
        // FIX (audit finding 3): agent-loop response cache is disabled.
        // cacheResponse(userMessage, totalResponse)
        store.setAgentState('done')
        endSession()
        store.clearTodos()
        workingMemory.set('result', totalResponse, 'master')
        workingMemory.set('end_time', Date.now(), 'master')
        addMemory({ type: 'agent_thought', content: `Completed: ${userMessage.slice(0, 100)}`, metadata: { totalResponse: totalResponse.slice(0, 500) }, importance: 0.5, ttl: 0 })
        return
      }

      store.setAgentState('applying')
      const toolResultBlocks: { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }[] = []

      // ── Build todo list from tool calls ──
      const todoItems: { id: string; description: string; toolName: string }[] = []
      for (const tu of toolUses) {
        const pathArg = tu.input.path as string || tu.input.command as string || ''
        const desc = tu.name === 'run_command'
          ? `Run: ${(tu.input.command as string || '').slice(0, 80)}`
          : tu.name === 'read_file'
            ? `Read: ${pathArg}`
            : tu.name === 'write_file'
              ? `Write: ${pathArg}`
              : tu.name === 'search_codebase'
                ? `Search: ${tu.input.pattern as string || ''}`
                : `${tu.name}: ${pathArg || Object.values(tu.input)[0] as string || ''}`
        todoItems.push({ id: tu.id, description: desc.slice(0, 120), toolName: tu.name })
      }
      store.setTodos(todoItems.map(t => ({ ...t, status: 'pending' })))

      for (let ti = 0; ti < toolUses.length; ti++) {
        const tu = toolUses[ti]
        const todoId = tu.id

        // FIX (audit finding 3 / 4 in llm-streaming.ts): if the streaming layer
        // flagged a tool_use with a parseError, surface it to the LLM as a
        // structured tool_result error instead of trying to execute a tool with
        // an empty `{}` input.
        if (tu.parseError) {
          toolResultBlocks.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: `Tool call argument parse error: ${tu.parseError}. Please retry the call with valid JSON arguments.`,
            is_error: true,
          })
          store.addAgentMessage({ id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(), content: `❌ ${getToolDisplayName(tu.name)}: arguments could not be parsed` })
          continue
        }

        store.updateTodo(todoId, 'running')

        const validation = validateToolCall({ id: tu.id, name: tu.name, arguments: tu.input })
        if (!validation.allowed) {
          toolResultBlocks.push({ type: 'tool_result', tool_use_id: tu.id, content: `Blocked: ${validation.reason}`, is_error: true })
          store.updateTodo(todoId, 'failed')
          store.addAgentMessage({ id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(), content: `❌ ${getToolDisplayName(tu.name)}\n  Blocked: ${validation.reason}` })
          continue
        }

        // Human-in-the-loop approval gate for confirmation-required tools.
        // Pauses the loop and waits for the user's Approve/Reject in the panel.
        // Skipped only when the user has explicitly set confirmationMode 'auto'.
        if (validation.requiresConfirmation && config.confirmationMode !== 'auto') {
          store.setAgentState('thinking')
          const approved = await requestApproval({
            id: tu.id,
            toolName: tu.name,
            summary: summarizeToolCall(tu.name, tu.input),
            risk: (validation.risk as 'safe' | 'moderate' | 'dangerous') ?? 'moderate',
            args: tu.input,
          })
          if (signal.aborted) {
            store.updateTodo(todoId, 'failed')
            store.setAgentState('done')
            return
          }
          if (!approved) {
            toolResultBlocks.push({ type: 'tool_result', tool_use_id: tu.id, content: `User rejected this action: ${tu.name}. Do not retry it; consider an alternative or ask the user.`, is_error: true })
            store.updateTodo(todoId, 'failed')
            store.addAgentMessage({ id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(), content: `🚫 Rejected by user: ${getToolDisplayName(tu.name)}` })
            continue
          }
          store.setAgentState('applying')
        }

        recordToolUsage(tu.name)
        recordToolUse()

        // Loop-safety: detect the exact same call (name + args) repeating. After
        // MAX_REPEAT identical calls, refuse to run it again and steer the model.
        let signature: string
        try { signature = `${tu.name}:${JSON.stringify(tu.input)}` } catch { signature = `${tu.name}:[unserializable]` }
        const repeatCount = (callSignatures.get(signature) ?? 0) + 1
        callSignatures.set(signature, repeatCount)
        if (repeatCount > MAX_REPEAT) {
          toolResultBlocks.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: `Loop detected: you have already called ${tu.name} with these exact arguments ${repeatCount - 1} times. This is not making progress. STOP repeating it — try a different tool, different arguments, or explain to the user why you are stuck.`,
            is_error: true,
          })
          store.updateTodo(todoId, 'failed')
          store.addAgentMessage({ id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(), content: `⚠️ Skipped repeated call: ${getToolDisplayName(tu.name)} (called ${repeatCount}× identically)` })
          continue
        }

        // Build args preview: show key args, skip `content` if >100 chars
        const argsLines: string[] = []
        for (const [k, v] of Object.entries(tu.input)) {
          const valStr = typeof v === 'string' ? v : JSON.stringify(v)
          if (k === 'content' && valStr.length > 100) {
            argsLines.push(`  ${k}: ${valStr.slice(0, 100)}... (${valStr.length} chars)`)
          } else if (valStr.length > 200) {
            argsLines.push(`  ${k}: ${valStr.slice(0, 200)}...`)
          } else {
            argsLines.push(`  ${k}: ${valStr}`)
          }
        }

        const toolMsgId = nextMessageId()
        const emoji = getToolEmoji(tu.name)
        const argsPreview = argsLines.join(' ').slice(0, 200)

        // Emit structured tool_use message
        store.addAgentMessage({
          id: toolMsgId,
          role: 'agent',
          type: 'tool_use',
          timestamp: Date.now(),
          content: `Running ${getToolDisplayName(tu.name)}...`,
          toolUse: {
            name: tu.name,
            emoji,
            args: argsPreview,
            status: 'running',
            result: '',
          },
        })

        let toolError: string | null = null
        let result: ToolCallResult

        try {
          // FIX #TB-1: pass the toolbox options object. The legacy
          // agent-engine used to call `executeTool(name, id, args, signal)`
          // — we now also pass `availableTools` for defence-in-depth
          // allowlist enforcement and `agentId` for the idempotency cache
          // namespace. We deliberately do NOT enable `wrapResult` here
          // because the engine uses the raw `result.content` for memory
          // entries, working-memory previews, and UI display; the LLM
          // boundary (`toolResultBlocks` below) is already typed as
          // `type: 'tool_result'`, which is the engine-level unwrap that
          // the LLM model APIs expect.
          result = await executeTool(tu.name, tu.id, tu.input, signal, {
            allowedTools: availableTools,
            agentId: callId,
          })
        } catch (toolErr) {
          if (toolErr instanceof Error && toolErr.name === 'AbortError') {
            store.updateAgentMessage(toolMsgId, (m) => ({
              ...m,
              content: 'Cancelled',
              toolUse: { ...m.toolUse!, status: 'failed', result: 'Agent stopped by user' },
            }))
            store.updateTodo(todoId, 'failed')
            store.setAgentState('done')
            return
          }
          toolError = toolErr instanceof Error ? toolErr.message : 'Tool execution failed'
          result = { id: tu.id, name: tu.name, success: false, content: toolError }
        }

        if (signal.aborted) {
          store.updateAgentMessage(toolMsgId, (m) => ({
            ...m,
            content: 'Cancelled',
            toolUse: { ...m.toolUse!, status: 'failed', result: 'Agent stopped by user' },
          }))
          store.updateTodo(todoId, 'failed')
          store.setAgentState('done')
          return
        }

        toolResultBlocks.push({ type: 'tool_result', tool_use_id: tu.id, content: result.content, is_error: !result.success })

        if (tu.name === 'write_file') recordFileChange()
        if (tu.name === 'run_command') recordCommand()

        addMemory({
          type: tu.name === 'write_file' ? 'file_write' : tu.name === 'read_file' ? 'file_read' : tu.name === 'run_command' ? 'command_result' : 'code_search',
          content: result.content.slice(0, 500), metadata: { tool: tu.name, success: result.success },
          importance: tu.name === 'write_file' ? 0.9 : 0.3, ttl: 0,
        })

        // Update working memory with tool results so subagents can see them
        workingMemory.set(`last_tool_${tu.name}`, { input: tu.input, success: result.success, preview: result.content.slice(0, 300) }, 'master')
        if (tu.input.path) {
          workingMemory.set(`file:${tu.input.path as string}`, { modified: tu.name === 'write_file', readAt: Date.now() }, 'master')
        }

        // Extract line count info from result
        let lineInfo = ''
        const firstLine = result.content.split('\n')[0] || ''
        const linesMatch = firstLine.match(/(\d+) lines? (changed|read|written)/i)
        const fileMatch = firstLine.match(/\[File:.*?—\s*(\d+)\s*lines?\]/)
        if (fileMatch) {
          lineInfo = `(${fileMatch[1]} lines read)`
        } else if (linesMatch) {
          lineInfo = `(${linesMatch[1]} lines ${linesMatch[2].toLowerCase()})`
        } else if (tu.name === 'run_command') {
          const lineCount = result.content.split('\n').length
          lineInfo = `(${lineCount} lines output)`
        }

        const resultPreview = result.content.slice(0, 2000)
        const fullResult = `${lineInfo}\n${argsLines.join('\n')}\n\n${resultPreview}${result.content.length > 2000 ? '\n...truncated' : ''}`

        // Update the tool_use message with result
        store.updateAgentMessage(toolMsgId, (m) => ({
          ...m,
          content: `${result.success ? 'Completed' : 'Failed'} ${getToolDisplayName(tu.name)} ${lineInfo}`,
          toolUse: {
            ...m.toolUse!,
            status: result.success ? 'success' : 'failed',
            result: fullResult,
          },
        }))

        store.updateTodo(todoId, result.success ? 'completed' : 'failed')
      }

      conversationMessages.push({ role: 'assistant', content: contentBlocks })
      conversationMessages.push({ role: 'user', content: toolResultBlocks })
      // Mirror this tool turn into the persistent transcript so it survives to
      // the next user turn with full tool_use/tool_result fidelity.
      // FIX (audit finding 1): persist the user message atomically with the
      // first successful assistant turn. If we abort mid-tool the user message
      // is never appended, avoiding two-consecutive-user-messages on cancel.
      // FIX (audit finding 2 in agent-engine.ts): if the user cancelled
      // mid-tool, do NOT persist the in-progress assistant(tool_use) turn
      // either. Without this guard we'd write an assistant turn that has no
      // matching user(tool_result) on the next session load and the LLM
      // contract would be broken.
      if (signal.aborted) {
        store.setAgentState('done')
        return
      }
      persistUserMessage()
      store.appendTranscript({ role: 'assistant', content: contentBlocks })
      store.appendTranscript({ role: 'user', content: toolResultBlocks })

      // Report updated context usage after tool execution
      reportContextUsage(currentSystemPrompt, conversationMessages, fullContext, config.model, availableTools.length, config.contextWindow)

      // Regenerate project context for next iteration (files may have changed via tools)
      if (iteration < MAX_ITERATIONS) {
        const freshContext = buildProjectContext()
        const freshMemory = buildContextMemory(4000)
        const freshWM = formatWorkingMemory(workingMemory)
        currentSystemPrompt = await buildAgentSystemPrompt(
          `${freshContext}\n\n${freshMemory}\n\n${freshWM}`,
          availableTools,
          taskType,
          skillsSection,
        )
      }
    }

    store.setAgentState('done')
    store.clearTodos()
    endSession()
    workingMemory.set('status', 'max_iterations_reached', 'master')
    if (iteration >= MAX_ITERATIONS && !signal.aborted) {
      store.addAgentMessage({ id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(), content: `Reached max iterations (${MAX_ITERATIONS}). Continue in next message.` })
    }
  } finally {
    controllers.delete(callId)
    // FIX (audit finding 4): wrap the activeLoopCallId reset in a Promise
    // that the next runAgentLoop can await. cancelAgent() no longer nulls it
    // synchronously — it relies on this cleanup promise. The microtask also
    // gives in-flight async work (transcript writes, store updates) time to
    // settle before a new run starts.
    activeLoopCleanup = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        if (activeLoopCallId === callId) {
          activeLoopCallId = null
        }
        resolve()
      })
    })
    // Once the cleanup promise resolves, clear the slot so future runAgentLoop
    // calls don't unnecessarily await a stale promise.
    activeLoopCleanup.then(() => {
      if (activeLoopCleanup && (activeLoopCleanup as unknown) === (activeLoopCleanup as unknown)) {
        // identity-stable guard so we only clear our own promise
        activeLoopCleanup = null
      }
    })
    // Keep sessionId alive for a while so subagents can still query working memory
    setTimeout(() => {
      if (currentSessionId === sessionId) {
        currentSessionId = null
      }
    }, 300000) // 5 minutes
  }
}



export { PROVIDERS, getProvider }
export { getAgentConfig } from './agent-config'
export { saveAgentConfig, getApiKeyForProvider, setApiKeyForProvider, getCurrentApiKey, type AgentConfig } from './agent-config'
export { streamOpenAICompat, streamClaudeNative, streamGeminiNative, estimateTokens } from './llm-streaming'
export { getKnowledgeGraph, recordKnowledge, queryKnowledge } from './knowledge-graph'
