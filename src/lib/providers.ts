/**
 * Antigravity Provider System — 6 LLM providers unified interface
 *
 * Auth methods:
 *   - api_key: Standard API key in Authorization header
 *   - oauth: OAuth 2.0 token (auto-refresh supported)
 *   - both: Provider supports both API key and OAuth
 *
 * API formats:
 *   - openai-compat: Standard OpenAI chat completions format
 *   - claude-native: Anthropic Messages API format
 *   - gemini-native: Google Gemini generateContent format
 */

export type AuthMethod = 'api_key' | 'oauth' | 'both'
export type ApiFormat = 'openai-compat' | 'claude-native' | 'gemini-native'

export interface ProviderModel {
  id: string
  name: string
  contextWindow: number
  maxOutput: number
}

export interface Provider {
  id: string
  name: string
  description: string
  website: string
  authMethods: AuthMethod
  apiFormat: ApiFormat
  baseUrl: string
  defaultModel: string
  models: ProviderModel[]
  headers: (apiKey: string, oauthToken?: string) => Record<string, string>
  buildRequestBody: (
    model: string,
    messages: { role: string; content: string }[],
    tools: { name: string; description: string; input_schema: Record<string, unknown> }[],
    systemPrompt: string,
    stream: boolean,
    maxTokens: number,
  ) => Record<string, unknown>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parseStreamChunk: (chunk: any) => StreamChunk
}

export interface StreamChunk {
  type: 'text' | 'tool_start' | 'tool_delta' | 'tool_end' | 'done'
  text?: string
  toolId?: string
  toolName?: string
  toolInput?: string
  finishReason?: string
}

// ═══════════════════════════════════════════════
// PROVIDER DEFINITIONS
// ═══════════════════════════════════════════════

export const PROVIDERS: Provider[] = [

  // ── 1. Claude (Anthropic) ──
  {
    id: 'claude',
    name: 'Claude',
    description: 'Anthropic Claude — best for complex reasoning & code generation',
    website: 'https://console.anthropic.com',
    authMethods: 'api_key',
    apiFormat: 'claude-native',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    models: [
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', contextWindow: 200000, maxOutput: 8192 },
      { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet', contextWindow: 200000, maxOutput: 8192 },
      { id: 'claude-3-opus-20240229', name: 'Claude 3 Opus', contextWindow: 200000, maxOutput: 4096 },
      { id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', contextWindow: 200000, maxOutput: 8192 },
    ],
    headers: (key) => ({
      'Content-Type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    }),
    buildRequestBody: (model, msgs, tools, system, stream, maxTokens) => ({
      model,
      max_tokens: maxTokens,
      system,
      tools: tools.length > 0 ? tools : undefined,
      messages: msgs.map(m => ({ role: m.role, content: m.content })),
      stream,
    }),
    parseStreamChunk: (event) => {
      if (event.type === 'content_block_start') {
        if (event.content_block?.type === 'tool_use') {
          return { type: 'tool_start', toolId: event.content_block.id, toolName: event.content_block.name }
        }
        if (event.content_block?.type === 'text') {
          return { type: 'text', text: event.content_block.text || '' }
        }
        return { type: 'text', text: '' }
      }
      if (event.type === 'content_block_delta') {
        if (event.delta?.type === 'text_delta') return { type: 'text', text: event.delta.text }
        if (event.delta?.type === 'input_json_delta') return { type: 'tool_delta', toolInput: event.delta.partial_json }
      }
      if (event.type === 'content_block_stop') return { type: 'tool_end' }
      if (event.type === 'message_stop') return { type: 'done', finishReason: 'stop' }
      return { type: 'text', text: '' }
    },
  },

  // ── 2. OpenAI ──
  {
    id: 'openai',
    name: 'OpenAI',
    description: 'OpenAI GPT-4o — versatile, strong tool calling, large context',
    website: 'https://platform.openai.com',
    authMethods: 'api_key',
    apiFormat: 'openai-compat',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o',
    models: [
      { id: 'gpt-4o', name: 'GPT-4o', contextWindow: 128000, maxOutput: 16384 },
      { id: 'gpt-4-turbo', name: 'GPT-4 Turbo', contextWindow: 128000, maxOutput: 4096 },
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini', contextWindow: 128000, maxOutput: 16384 },
      { id: 'o3-mini', name: 'o3 Mini', contextWindow: 200000, maxOutput: 100000 },
    ],
    headers: (key) => ({
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`,
    }),
    buildRequestBody: (model, msgs, tools, system, stream, maxTokens) => ({
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'system', content: system }, ...msgs.map(m => ({ role: m.role, content: m.content }))],
      tools: tools.length > 0 ? tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) : undefined,
      tool_choice: tools.length > 0 ? 'auto' : undefined,
      stream,
    }),
    parseStreamChunk: (event) => {
      const delta = event.choices?.[0]?.delta
      if (delta?.content) return { type: 'text', text: delta.content }
      if (delta?.tool_calls) {
        const tc = delta.tool_calls[0]
        if (tc?.function?.name) return { type: 'tool_start', toolId: tc.id || tc.index, toolName: tc.function.name }
        if (tc?.function?.arguments) return { type: 'tool_delta', toolInput: tc.function.arguments, toolId: String(tc.index ?? 0) }
      }
      if (event.choices?.[0]?.finish_reason) return { type: 'done', finishReason: event.choices[0].finish_reason }
      return { type: 'text', text: '' }
    },
  },

  // ── 3. Groq ──
  {
    id: 'groq',
    name: 'Groq',
    description: 'Groq — fastest inference, open models (Llama, Mixtral, Qwen)',
    website: 'https://console.groq.com',
    authMethods: 'api_key',
    apiFormat: 'openai-compat',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    models: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', contextWindow: 131072, maxOutput: 8192 },
      { id: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B Instant', contextWindow: 131072, maxOutput: 8192 },
      { id: 'mixtral-8x7b-32768', name: 'Mixtral 8x7B', contextWindow: 32768, maxOutput: 4096 },
      { id: 'qwen-2.5-32b', name: 'Qwen 2.5 32B', contextWindow: 131072, maxOutput: 8192 },
      { id: 'gemma2-9b-it', name: 'Gemma 2 9B', contextWindow: 8192, maxOutput: 4096 },
      { id: 'deepseek-r1-distill-llama-70b', name: 'DeepSeek R1 70B', contextWindow: 131072, maxOutput: 32768 },
    ],
    headers: (key) => ({
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`,
    }),
    buildRequestBody: (model, msgs, tools, system, stream, maxTokens) => ({
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'system', content: system }, ...msgs.map(m => ({ role: m.role, content: m.content }))],
      tools: tools.length > 0 ? tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) : undefined,
      tool_choice: tools.length > 0 ? 'auto' : undefined,
      stream,
    }),
    parseStreamChunk: (event) => {
      const delta = event.choices?.[0]?.delta
      if (delta?.content) return { type: 'text', text: delta.content }
      if (delta?.tool_calls) {
        const tc = delta.tool_calls[0]
        if (tc?.function?.name) return { type: 'tool_start', toolId: tc.id || String(tc.index ?? 0), toolName: tc.function.name }
        if (tc?.function?.arguments) return { type: 'tool_delta', toolInput: tc.function.arguments }
      }
      if (event.choices?.[0]?.finish_reason) return { type: 'done', finishReason: event.choices[0].finish_reason }
      return { type: 'text', text: '' }
    },
  },

  // ── 4. Gemini (Google) ──
  {
    id: 'gemini',
    name: 'Gemini',
    description: 'Google Gemini — massive context (1M+), strong multimodal, function calling',
    website: 'https://aistudio.google.com',
    authMethods: 'both',
    apiFormat: 'gemini-native',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.0-flash',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1048576, maxOutput: 65536 },
      { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', contextWindow: 1048576, maxOutput: 8192 },
      { id: 'gemini-2.0-flash-lite', name: 'Gemini 2.0 Flash Lite', contextWindow: 1048576, maxOutput: 8192 },
      { id: 'gemini-1.5-pro', name: 'Gemini 1.5 Pro', contextWindow: 2097152, maxOutput: 8192 },
    ],
      headers: (key, oauth) => ({
        'Content-Type': 'application/json',
        ...(oauth ? { 'Authorization': `Bearer ${oauth}` } : {}),
        ...(key ? { 'X-Goog-Api-Key': key } : {}),
      }),
    buildRequestBody: (model, msgs, tools, system, stream, maxTokens) => {
      const geminiTools = tools.length > 0 ? [{
        functionDeclarations: tools.map(t => ({
          name: t.name,
          description: t.description,
          parameters: t.input_schema,
        })),
      }] : undefined

      const contents = msgs.map(m => {
        const isModel = m.role === 'assistant' || m.role === 'agent'
        return {
          role: isModel ? 'model' : 'user',
          parts: [{ text: m.content }],
        }
      })

      return {
        systemInstruction: { parts: [{ text: system }] },
        contents,
        tools: geminiTools,
        generationConfig: {
          maxOutputTokens: maxTokens,
          temperature: 0.3,
        },
      }
    },
    parseStreamChunk: (event) => {
      const candidate = event.candidates?.[0]
      if (!candidate) return { type: 'text', text: '' }
      const part = candidate.content?.parts?.[0]
      if (part?.text) return { type: 'text', text: part.text }
      if (part?.functionCall) return {
        type: 'tool_start',
        toolName: part.functionCall.name,
        toolInput: JSON.stringify(part.functionCall.args || {}),
      }
      if (candidate.finishReason) return { type: 'done', finishReason: candidate.finishReason }
      return { type: 'text', text: '' }
    },
  },

  // ── 5. OpenRouter ──
  {
    id: 'openrouter',
    name: 'OpenRouter',
    description: 'OpenRouter — unified API for 200+ models. Pay per token, no per-provider API keys.',
    website: 'https://openrouter.ai',
    authMethods: 'api_key',
    apiFormat: 'openai-compat',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    models: [
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4 (via OpenRouter)', contextWindow: 200000, maxOutput: 8192 },
      { id: 'openai/gpt-4o', name: 'GPT-4o (via OpenRouter)', contextWindow: 128000, maxOutput: 16384 },
      { id: 'google/gemini-2.0-flash', name: 'Gemini 2.0 Flash (via OpenRouter)', contextWindow: 1048576, maxOutput: 8192 },
      { id: 'deepseek/deepseek-chat', name: 'DeepSeek V3 (via OpenRouter)', contextWindow: 131072, maxOutput: 8192 },
      { id: 'meta-llama/llama-3.3-70b-instruct', name: 'Llama 3.3 70B (via OpenRouter)', contextWindow: 131072, maxOutput: 4096 },
      { id: 'qwen/qwen-2.5-72b-instruct', name: 'Qwen 2.5 72B (via OpenRouter)', contextWindow: 32768, maxOutput: 4096 },
    ],
    headers: (key) => ({
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`,
      'HTTP-Referer': 'https://antigravity.app',
      'X-Title': 'Antigravity Agent',
    }),
    buildRequestBody: (model, msgs, tools, system, stream, maxTokens) => ({
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'system', content: system }, ...msgs.map(m => ({ role: m.role, content: m.content }))],
      tools: tools.length > 0 ? tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) : undefined,
      tool_choice: tools.length > 0 ? 'auto' : undefined,
      stream,
    }),
    parseStreamChunk: (event) => {
      const delta = event.choices?.[0]?.delta
      if (delta?.content) return { type: 'text', text: delta.content }
      if (delta?.tool_calls) {
        const tc = delta.tool_calls[0]
        if (tc?.function?.name) return { type: 'tool_start', toolId: tc.id || String(tc.index ?? 0), toolName: tc.function.name }
        if (tc?.function?.arguments) return { type: 'tool_delta', toolInput: tc.function.arguments }
      }
      if (event.choices?.[0]?.finish_reason) return { type: 'done', finishReason: event.choices[0].finish_reason }
      return { type: 'text', text: '' }
    },
  },

  // ── 6. DeepSeek ──
  {
    id: 'deepseek',
    name: 'DeepSeek',
    description: 'DeepSeek — powerful coding models, OpenAI-compatible API, great value',
    website: 'https://platform.deepseek.com',
    authMethods: 'api_key',
    apiFormat: 'openai-compat',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek V3', contextWindow: 131072, maxOutput: 8192 },
      { id: 'deepseek-reasoner', name: 'DeepSeek R1', contextWindow: 131072, maxOutput: 32768 },
    ],
    headers: (key) => ({
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`,
    }),
    buildRequestBody: (model, msgs, tools, system, stream, maxTokens) => ({
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'system', content: system }, ...msgs.map(m => ({ role: m.role, content: m.content }))],
      tools: tools.length > 0 ? tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) : undefined,
      tool_choice: tools.length > 0 ? 'auto' : undefined,
      stream,
    }),
    parseStreamChunk: (event) => {
      const delta = event.choices?.[0]?.delta
      if (delta?.content) return { type: 'text', text: delta.content }
      if (delta?.reasoning_content) return { type: 'text', text: delta.reasoning_content }
      if (delta?.tool_calls) {
        const tc = delta.tool_calls[0]
        if (tc?.function?.name) return { type: 'tool_start', toolId: tc.id || String(tc.index ?? 0), toolName: tc.function.name }
        if (tc?.function?.arguments) return { type: 'tool_delta', toolInput: tc.function.arguments }
      }
      if (event.choices?.[0]?.finish_reason) return { type: 'done', finishReason: event.choices[0].finish_reason }
      return { type: 'text', text: '' }
    },
  },
]

// ═══════════════════════════════════════════════
// OAUTH SUPPORT (Gemini / Vertex AI)
// ═══════════════════════════════════════════════

/**
 * Google OAuth 2.0 for Gemini API (Vertex AI uses service accounts)
 * 
 * For Gemini API key: Get from https://aistudio.google.com/apikey
 * For Gemini OAuth: Use Google Identity Services to get access token
 * For Vertex AI OAuth: Use service account JSON key for token exchange
 * 
 * OAuth flow:
 * 1. User provides client_id + client_secret (or service account JSON)
 * 2. We exchange for access_token
 * 3. Access token used in Authorization: Bearer header
 * 4. Token auto-refreshes before expiry
 */

export interface OAuthConfig {
  provider: string
  grantType: 'api_key' | 'oauth_client' | 'service_account'
  // API key
  apiKey?: string
  // OAuth client
  clientId?: string
  clientSecret?: string
  redirectUri?: string
  // Service account
  serviceAccountJson?: string
  // Token state
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
}

export async function getOAuthToken(config: OAuthConfig): Promise<string> {
  // If API key mode, no OAuth needed
  if (config.grantType === 'api_key') {
    throw new Error('API key mode — no OAuth token needed')
  }

  // If we have a valid token, return it
  if (config.accessToken != null && config.expiresAt != null && Date.now() < config.expiresAt - 60000) {
    return config.accessToken
  }

  // Exchange client credentials for token
  if (config.grantType === 'oauth_client' && config.clientId && config.clientSecret) {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: config.refreshToken || '',
      }),
    })

    if (!response.ok) {
      // Try initial auth
      const authResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code: config.accessToken || '',
          redirect_uri: config.redirectUri || 'http://localhost',
        }),
      })

      if (!authResponse.ok) throw new Error('OAuth authentication failed. Please re-authenticate.')
      const data = await authResponse.json()
      config.accessToken = data.access_token
      config.refreshToken = data.refresh_token
      config.expiresAt = Date.now() + (data.expires_in || 3600) * 1000
      return data.access_token
    }

    const data = await response.json()
    config.accessToken = data.access_token
    config.expiresAt = Date.now() + (data.expires_in || 3600) * 1000
    return data.access_token
  }

  throw new Error('Invalid OAuth configuration')
}

// ═══════════════════════════════════════════════
// GOOGLE OAUTH 2.0 FLOW (for Gemini)
// ═══════════════════════════════════════════════

export async function startGoogleOAuthFlow(): Promise<OAuthConfig> {
  const clientId = prompt('Enter your Google OAuth Client ID (from Google Cloud Console):')
  if (!clientId) throw new Error('Client ID is required')

  const redirectUri = 'http://localhost:1420/callback'

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/cloud-platform')
  authUrl.searchParams.set('access_type', 'offline')
  authUrl.searchParams.set('prompt', 'consent')

  // Open browser window for OAuth
  const popup = window.open(authUrl.toString(), 'Google OAuth', 'width=600,height=700')
  if (!popup) throw new Error('Popup blocked. Please allow popups and try again.')

  const code = await new Promise<string>((resolve, reject) => {
    const interval = setInterval(() => {
      try {
        if (popup.closed) {
          clearInterval(interval)
          reject(new Error('OAuth window closed'))
          return
        }
        const url = popup.location?.href
        if (url?.includes('code=')) {
          clearInterval(interval)
          const code = new URL(url).searchParams.get('code')
          if (code) {
            popup.close()
            resolve(code)
          }
        }
      } catch { /* cross-origin, still waiting */ }
    }, 500)

    setTimeout(() => { clearInterval(interval); reject(new Error('OAuth timeout')) }, 120000)
  })

  const clientSecret = prompt('Enter your Google OAuth Client Secret:') || ''

  return {
    provider: 'gemini',
    grantType: 'oauth_client',
    clientId,
    clientSecret,
    redirectUri,
    accessToken: code, // temporary, will be exchanged
  }
}

// ═══════════════════════════════════════════════
// HELPER: Get provider by ID
// ═══════════════════════════════════════════════

export function getProvider(id: string): Provider | undefined {
  return PROVIDERS.find(p => p.id === id)
}

export function getProviderNames(): { id: string; name: string; description: string; authMethods: AuthMethod }[] {
  return PROVIDERS.map(p => ({
    id: p.id,
    name: p.name,
    description: p.description,
    authMethods: p.authMethods,
  }))
}
