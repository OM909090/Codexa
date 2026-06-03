import type * as Monaco from 'monaco-editor'
import { getAgentConfig, getCurrentApiKey } from '@/lib/agent-engine'
import { PROVIDERS, type Provider } from '@/lib/providers'

let currentAbortController: AbortController | null = null

type Disposable = { dispose(): void }

function getCompletionModel(): string {
  const config = getAgentConfig()
  if (config.provider === 'claude') return 'claude-3-5-haiku-20241022'
  if (config.provider === 'openai') return 'gpt-4o-mini'
  if (config.provider === 'gemini') return 'gemini-2.0-flash-lite'
  return config.model
}

export function registerInlineCompletions(
  monaco: typeof Monaco,
): { dispose: () => void } {
  const provider = monaco.languages.registerInlineCompletionsProvider(
    { pattern: '**' },
    {
      provideInlineCompletions: async (model, position, _context, token) => {
        const apiKey = getCurrentApiKey()
        if (!apiKey) return { items: [] }
        if (token.isCancellationRequested) return { items: [] }

        const fullContent = model.getValue()
        const offset = model.getOffsetAt(position)
        const prefix = fullContent.slice(Math.max(0, offset - 2000), offset)
        const suffix = fullContent.slice(offset, Math.min(fullContent.length, offset + 500))

        const currentLinePrefix = prefix.split('\n').pop() ?? ''
        if (prefix.length < 10) return { items: [] }

        const filePath = model.uri.fsPath || model.uri.path || 'unknown'
        const language = model.getLanguageId()

        if (currentAbortController) {
          currentAbortController.abort()
        }
        const controller = new AbortController()
        currentAbortController = controller
        const { signal } = controller
        const timeoutId = setTimeout(() => controller.abort(), 800)

        token.onCancellationRequested(() => controller.abort())

        try {
          const completion = await fetchInlineCompletion({
            filePath, language, prefix, suffix,
          }, signal)
          if (!completion || token.isCancellationRequested || signal.aborted) return { items: [] }
          return {
            items: [{
              insertText: completion,
              range: new monaco.Range(
                position.lineNumber, position.column - currentLinePrefix.length,
                position.lineNumber, position.column,
              ),
            }],
          }
        } catch (err) {
          console.error('[InlineCompletion] Error:', err)
          return { items: [] }
        } finally {
          clearTimeout(timeoutId)
          if (currentAbortController === controller) {
            currentAbortController = null
          }
        }
      },
      disposeInlineCompletions: () => {},
    },
  )
  return { dispose: () => provider.dispose() }
}

async function fetchInlineCompletion(context: {
  filePath: string; language: string; prefix: string; suffix: string;
}, signal: AbortSignal): Promise<string | null> {
  const config = getAgentConfig()
  const apiKey = getCurrentApiKey()
  const provider = PROVIDERS.find((p) => p.id === config.provider)
  if (!provider || !apiKey) return null

  const prompt = `Complete the code at the cursor. Output ONLY the completion text.
No explanations. No markdown. No code fences. 1-5 lines maximum.

File: ${context.filePath}
Language: ${context.language}

<code>
${context.prefix}[CURSOR]${context.suffix}
</code>`

  try {
    const completion = await callCompletionAPI(provider, apiKey, prompt, signal)
    if (!completion) return null
    let cleaned = completion.trim()
      .replace(/^```[\w]*\n?/g, '')
      .replace(/\n?```$/g, '')
    const firstLine = cleaned.split('\n')[0] ?? ''
    const suffixFirstLine = context.suffix.split('\n')[0] ?? ''
    if (firstLine.trim() === suffixFirstLine.trim()) {
      cleaned = cleaned.split('\n').slice(1).join('\n')
    }
    if (!cleaned.trim()) return null
    // FIX: completion-sanitize: cap length and strip dangerous control
    // characters. The LLM could otherwise return a 50KB blob or embed
    // ANSI/terminal escape sequences that mess up the editor.
    const MAX_COMPLETION_LEN = 2_000
    if (cleaned.length > MAX_COMPLETION_LEN) {
      cleaned = cleaned.slice(0, MAX_COMPLETION_LEN)
    }
    // Drop all C0 control chars except common whitespace (tab, LF, CR).
    // eslint-disable-next-line no-control-regex
    cleaned = cleaned.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    if (!cleaned.trim()) return null
    return cleaned
  } catch (err) {
    console.error('[InlineCompletion] Fetch error:', err)
    return null
  }
}

async function callCompletionAPI(
  provider: Provider, apiKey: string, prompt: string, signal: AbortSignal,
): Promise<string | null> {
  try {
    if (provider.apiFormat === 'openai-compat') {
      const resp = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: getCompletionModel(),
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 256,
          temperature: 0.1,
          stream: false,
        }),
        signal,
      })
      if (!resp.ok) {
        console.error('[InlineCompletion] API error:', resp.status, resp.statusText)
        return null
      }
      const data = await resp.json()
      return data.choices?.[0]?.message?.content ?? null
    }

    if (provider.apiFormat === 'claude-native') {
      const resp = await fetch(`${provider.baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: getCompletionModel(),
          max_tokens: 256,
          messages: [{ role: 'user', content: prompt }],
          stream: false,
        }),
        signal,
      })
      if (!resp.ok) {
        console.error('[InlineCompletion] API error:', resp.status, resp.statusText)
        return null
      }
      const data = await resp.json()
      return data.content?.[0]?.text ?? null
    }

    return null
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return null
    }
    // FIX: completion-error-scrub: don't dump the full Error object — it may
    // include the request URL with the API key as a query param.
    const message = err instanceof Error ? err.message : String(err)
    console.error('[InlineCompletion] API call error:', message.slice(0, 200))
    return null
  }
}

export function createDebouncedCompletionTrigger(
  editor: Monaco.editor.IStandaloneCodeEditor,
): { dispose: () => void } {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  const disposables: Disposable[] = []
  const cursorDisposable = editor.onDidChangeCursorPosition(() => {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => { debounceTimer = null }, 400)
  })
  disposables.push(cursorDisposable)
  return {
    dispose: () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      disposables.forEach((d) => d.dispose())
    },
  }
}
