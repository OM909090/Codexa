import type { AuthProviderInfo, ProviderType } from '../types'

export const AUTH_PROVIDERS: AuthProviderInfo[] = [
  {
    type: 'anthropic',
    label: 'Anthropic',
    supportsOAuth: false,
    supportsApiKey: true,
    apiKeyUrl: 'https://console.anthropic.com/settings/keys',
    hasBaseUrl: false,
    description: 'Claude models — Opus, Sonnet, Haiku. API key required.',
  },
  {
    type: 'openai',
    label: 'OpenAI',
    supportsOAuth: false,
    supportsApiKey: true,
    apiKeyUrl: 'https://platform.openai.com/api-keys',
    hasBaseUrl: false,
    description: 'GPT-4o, o3, o4-mini. API key required.',
  },
  {
    type: 'openrouter',
    label: 'OpenRouter',
    supportsOAuth: true,
    supportsApiKey: true,
    oauthClientId: 'antigravity',
    oauthAuthUrl: 'https://openrouter.ai/auth/authorize',
    oauthTokenUrl: 'https://openrouter.ai/api/v1/auth/token',
    oauthScopes: ['models:read', 'models:use'],
    apiKeyUrl: 'https://openrouter.ai/keys',
    hasBaseUrl: false,
    description: 'Access 100+ models via one API. OAuth or API key.',
  },
  {
    type: 'custom',
    label: 'Custom / Local',
    supportsOAuth: false,
    supportsApiKey: true,
    apiKeyUrl: '',
    hasBaseUrl: true,
    description: 'Any OpenAI-compatible endpoint. Requires base URL + API key.',
  },
]

export function getAuthProviderInfo(type: ProviderType): AuthProviderInfo {
  return AUTH_PROVIDERS.find((p) => p.type === type) ?? AUTH_PROVIDERS[AUTH_PROVIDERS.length - 1]
}
