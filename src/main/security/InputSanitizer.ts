import type { Settings } from '@shared/settings'

/** Strip control characters that could corrupt LLM tokenization or renderer display. */
export function sanitizeUserInput(text: string, maxLength = 100_000): string {
  let s = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\u200B-\u200F\uFEFF]/g, '')
  if (s.length > maxLength) {
    s = `${s.slice(0, maxLength)}\n[Message truncated from ${s.length} to ${maxLength} chars]`
  }
  return s
}

/** Check for prototype pollution keys recursively. */
export function hasForbiddenKeys(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false
  if ('__proto__' in obj || 'constructor' in obj || 'prototype' in obj) return true
  for (const value of Object.values(obj as Record<string, unknown>)) {
    if (hasForbiddenKeys(value)) return true
  }
  return false
}

/** Shell metacharacters that should never appear in MCP commands/args. */
export const MCP_ARG_META = /[\\`$(){}|;&<>!?\n\r]/

export function containsShellMetachar(text: string): boolean {
  return MCP_ARG_META.test(text)
}

export function redactSecret(value: string | undefined): string {
  return value ? `***${value.slice(-4)}` : ''
}

export function redactSettingsSecrets(s: Settings): Settings {
  return {
    ...s,
    provider: {
      ...s.provider,
      apiKey: redactSecret(s.provider.apiKey)
    },
    telegram: {
      ...s.telegram,
      botToken: redactSecret(s.telegram.botToken),
      webhookSecret: redactSecret(s.telegram.webhookSecret)
    }
  }
}
