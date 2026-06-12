// src/llm/ChatRunner.ts
// Streams a chat completion through the LLMGateway with agentic tool execution loop.

import { v4 as uuidv4 } from 'uuid'
import { ChatMessage, LLMRequest, LLMStreamEvent, ModelInfo, ThinkingLevel, ContentBlock } from './types'
import { llmGateway } from './LLMGateway'
import { sessionManager } from '../session/SessionManager'
import { toolRegistry } from '../agent/tools/ToolRegistryInstance'
import { filterToolsForMode, type WorkingMode } from '../agent/tools/toolScope'

export interface ChatStreamInput {
  sessionId: string
  model: ModelInfo
  thinkingLevel: ThinkingLevel
  text: string
  systemPrompt?: string
  workingMode?: WorkingMode
}

export type ChatStreamCallback = (event: LLMStreamEvent & { sessionId: string }) => void

const MAX_AGENT_LOOPS = 10

export class ChatRunner {
  async run(input: ChatStreamInput, onEvent: ChatStreamCallback): Promise<{
    finalText: string
    finalThinking: string
    usage?: { inputTokens: number; outputTokens: number }
  }> {
    const session = sessionManager.getSession(input.sessionId)
    if (!session) throw new Error(`Session not found: ${input.sessionId}`)

    let allMessages = session.messages.filter((m) => m.role !== 'system')
    let totalUsage = { inputTokens: 0, outputTokens: 0 }

    const mode: WorkingMode = input.workingMode ?? 'chat'
    const allToolDefs = input.model.capabilities.supportsTools
      ? toolRegistry.getAllDefinitions().map((def) => ({
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema as any,
        }))
      : []

    const toolApiDefs = filterToolsForMode(allToolDefs, mode)

    for (let loop = 0; loop < MAX_AGENT_LOOPS; loop++) {
      const fullText: string[] = []
      const fullThinking: string[] = []
      const toolCalls = new Map<string, { id: string; name: string; input: string }>()
      let stopReason: string = 'end_turn'
      let usage: { inputTokens: number; outputTokens: number } | undefined

      try {
        await llmGateway.chat({
          model: input.model,
          messages: allMessages,
          systemPrompt: input.systemPrompt ?? session.systemPrompt,
          thinkingLevel: input.thinkingLevel,
          maxOutputTokens: input.model.capabilities.maxOutputTokens,
          tools: toolApiDefs.length > 0 ? toolApiDefs : undefined,
          stream: true,
        }, (event: LLMStreamEvent) => {
          if (event.type === 'text_delta' && event.delta) fullText.push(event.delta)
          else if (event.type === 'thinking_delta' && event.delta) fullThinking.push(event.delta)
          else if (event.type === 'tool_use_start' && event.toolId) {
            toolCalls.set(event.toolId, { id: event.toolId, name: event.toolName ?? '', input: '' })
          } else if (event.type === 'tool_use_delta' && event.toolId) {
            const existing = toolCalls.get(event.toolId)
            if (existing) {
              existing.input += event.toolInputDelta ?? ''
              if (event.toolName) existing.name = event.toolName
            } else {
              toolCalls.set(event.toolId, { id: event.toolId, name: event.toolName ?? '', input: event.toolInputDelta ?? '' })
            }
          }
          if (event.type === 'message_end') {
            stopReason = event.stopReason ?? 'end_turn'
            if (event.usage) usage = event.usage
          }
          onEvent({ ...event, sessionId: input.sessionId })
        })
      } catch (err: any) {
        onEvent({ type: 'error', error: err?.message ?? String(err), sessionId: input.sessionId })
        throw err
      }

      if (usage) {
        totalUsage.inputTokens += usage.inputTokens
        totalUsage.outputTokens += usage.outputTokens
      }

      const finalText = fullText.join('')
      const finalThinking = fullThinking.join('')

      // Build assistant message content blocks
      const assistantContent: ContentBlock[] = [
        ...(finalThinking ? [{ type: 'thinking' as const, text: finalThinking }] : []),
        ...(finalText ? [{ type: 'text' as const, text: finalText }] : []),
        ...Array.from(toolCalls.values()).map((tc) => {
          let parsed: any = {}
          try { parsed = JSON.parse(tc.input) } catch { /* keep empty */ }
          return { type: 'tool_use' as const, toolId: tc.id, toolName: tc.name, toolInput: parsed }
        }),
      ]

      // Add assistant message to session
      if (finalText || finalThinking || toolCalls.size > 0) {
        const assistantMsg: ChatMessage = {
          id: uuidv4(),
          role: 'assistant',
          content: assistantContent,
          rawText: finalText,
          timestamp: Date.now(),
          model: input.model.id,
          thinkingLevel: input.thinkingLevel,
          durationMs: 0,
          tokenCount: usage?.outputTokens,
        }
        await sessionManager.addMessage(input.sessionId, assistantMsg)
        allMessages = [...allMessages, assistantMsg]
      }

      // If no tool calls or stop_reason is not tool_use, we're done
      if (toolCalls.size === 0 || stopReason !== 'tool_use') {
        return { finalText, finalThinking, usage: totalUsage }
      }

      // Execute tool calls and build tool_result messages
      const toolResultContent: ContentBlock[] = []
      for (const [, tc] of toolCalls) {
        let parsedInput: Record<string, unknown> = {}
        try { parsedInput = JSON.parse(tc.input) } catch { /* empty */ }

        const startTime = Date.now()
        let output = ''
        let success = false

        try {
          const result = await toolRegistry.execute(
            {
              id: tc.id,
              toolName: tc.name,
              input: parsedInput,
              agentId: input.sessionId,
              conversationId: input.sessionId,
              timestamp: Date.now(),
            },
            { projectRoot: session.projectRoot || process.cwd() },
          )
          output = result.output
          success = result.success
        } catch (err: any) {
          output = `Error: ${err?.message ?? String(err)}`
          success = false
        }

        const durationMs = Date.now() - startTime

        onEvent({
          type: 'tool_result',
          toolId: tc.id,
          toolName: tc.name,
          toolInput: parsedInput,
          toolResult: output,
          toolSuccess: success,
          durationMs,
          sessionId: input.sessionId,
        })

        toolResultContent.push({
          type: 'tool_result',
          toolResultId: tc.id,
          toolResultContent: output,
          toolResultIsError: !success,
        })
      }

      // Add tool results as a user message (Anthropic convention)
      const toolResultMsg: ChatMessage = {
        id: uuidv4(),
        role: 'user',
        content: toolResultContent,
        rawText: '',
        timestamp: Date.now(),
      }
      await sessionManager.addMessage(input.sessionId, toolResultMsg)
      allMessages = [...allMessages, toolResultMsg]
    }

    // If we exhausted all loops the run is treated as failed: surface a clear
    // error so the UI doesn't appear to succeed silently when the model keeps
    // calling tools without ever producing a final answer.
    throw new Error(
      `Agent loop exhausted after ${MAX_AGENT_LOOPS} iterations without the model producing a final answer. ` +
      `Try a more specific request or a model with a higher tool-call budget.`,
    )
  }
}

export const chatRunner = new ChatRunner()
