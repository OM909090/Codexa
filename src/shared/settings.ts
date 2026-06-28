import { z } from 'zod'

// Single source of truth for persisted settings. Validated in main, typed in
// renderer. Persisted to {userData}/settings.json.

export const ProviderSettingsSchema = z.object({
  baseURL: z.string().refine((value) => {
    try {
      const url = new URL(value)
      if (['file:', 'data:', 'javascript:'].includes(url.protocol)) return false
      if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return false
      const hostname = url.hostname
      if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname.startsWith('127.') || hostname.startsWith('10.') || hostname.startsWith('192.168.') || hostname.startsWith('169.254.')) return false
      if (hostname.startsWith('172.')) {
        const secondOctet = parseInt(hostname.split('.')[1] ?? '', 10)
        if (secondOctet >= 16 && secondOctet <= 31) return false
      }
      return true
    } catch {
      return false
    }
  }, { message: 'Invalid URL: must be https (except localhost), no file/data/javascript protocols, no private IPs' }).default('https://openrouter.ai/api/v1'),
  apiKey: z.string().default(''),
  apiKeyHeader: z.enum(['Authorization', 'x-api-key']).default('Authorization'),
  apiKeyPrefix: z.string().default('Bearer '),
  model: z.string().default('anthropic/claude-sonnet-4'),
  subagentModel: z.string().default('anthropic/claude-haiku-4.5'),
  optimizerModel: z.string().default('anthropic/claude-haiku-4.5'),
  maxTokens: z.number().int().positive().default(4096),
  temperature: z.number().min(0).max(2).default(0)
})

export const VoiceSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  wakeWord: z.boolean().default(true),
  sttModel: z.string().default('base.en'),
  ttsVoice: z.string().default('af_heart'),
  // How voice tasks handle tool calls:
  //  • 'auto' — execution mode: every tool call is auto-approved (no prompts),
  //    so a spoken request runs end-to-end hands-free.
  //  • 'plan' — read-only: the agent inspects with read-only tools and describes
  //    the steps it *would* take, but mutating/destructive tools are blocked
  //    until the user switches to auto ("execute").
  agentMode: z.enum(['auto', 'plan']).default('auto'),
})

export const AppearanceSettingsSchema = z.object({
  accent: z.string().default('#3b82f6'),
  glass: z.boolean().default(true)
})

export const IslandSettingsSchema = z.object({
  mode: z.enum(['docked', 'persistent']).default('docked'),
  x: z.number().nullable().default(null),
  y: z.number().nullable().default(null)
})

export const CodeWorkspaceSettingsSchema = z.object({
  arrangement: z.enum(['sidekick', 'commander', 'focus', 'reverse-focus', 'editor-first', 'agent-sandwich']).default('sidekick'),
  rememberLayout: z.boolean().default(true),
  panelSizes: z.object({
    fileTree: z.number().default(220),
    agent: z.number().default(380),
    terminal: z.number().default(180)
  }).default({ fileTree: 220, agent: 380, terminal: 180 }),
  editorOptions: z.object({
    fontSize: z.number().default(14),
    minimap: z.boolean().default(true),
    wordWrap: z.boolean().default(false),
    tabSize: z.number().default(2),
    formatOnSave: z.boolean().default(true),
    autoRefreshOnAgentWrite: z.boolean().default(true)
  }).default({ fontSize: 14, minimap: true, wordWrap: false, tabSize: 2, formatOnSave: true, autoRefreshOnAgentWrite: true })
})

export const PermissionsSettingsSchema = z.object({
  toolApprovalPolicy: z.enum(['auto', 'confirm-destructive', 'confirm-all']).default('confirm-destructive')
})

export const MCPSettingsSchema = z.object({
  /** Allowlist of MCP command prefixes that `addMCPServer` accepts (H-8). */
  allowedCommandPrefixes: z.array(z.string()).default(['npx', 'uvx', '/usr/bin/env'])
}).default({ allowedCommandPrefixes: ['npx', 'uvx', '/usr/bin/env'] })

export const TelegramSettingsSchema = z.object({
  /** Bot token from @BotFather. Empty = disabled. */
  botToken: z.string().default(''),
  /** Telegram user IDs allowed to control the agent. Empty = nobody. */
  allowedChatIds: z.array(z.string()).default([]),
  /** Connection mode: polling (local dev) or webhook (production). */
  mode: z.enum(['polling', 'webhook']).default('polling'),
  /** Webhook URL (only used when mode='webhook'). */
  webhookUrl: z.string().default(''),
  /** Webhook secret token for Telegram callback verification. */
  webhookSecret: z.string().default(''),
  /** Show tool call details in Telegram replies. */
  verboseToolCalls: z.boolean().default(true),
  /** Auto-approve all tool calls (no inline keyboard prompts). */
  autoApprove: z.boolean().default(false),
}).default({ botToken: '', allowedChatIds: [], mode: 'polling', webhookUrl: '', webhookSecret: '', verboseToolCalls: true, autoApprove: false })

export const WorkspaceCustomSettingsSchema = z.record(z.string(), z.object({
  accentOverride: z.string().optional(),
  customSystemPrompt: z.string().optional()
}).optional()).default({})

export const SettingsSchema = z.object({
  provider: ProviderSettingsSchema.default(ProviderSettingsSchema.parse({})),
  voice: VoiceSettingsSchema.default(VoiceSettingsSchema.parse({})),
  appearance: AppearanceSettingsSchema.default(AppearanceSettingsSchema.parse({})),
  island: IslandSettingsSchema.default(IslandSettingsSchema.parse({})),
  codeWorkspace: CodeWorkspaceSettingsSchema.default(CodeWorkspaceSettingsSchema.parse({})),
  permissions: PermissionsSettingsSchema.default(PermissionsSettingsSchema.parse({})),
  mcp: MCPSettingsSchema,
  telegram: TelegramSettingsSchema,
  workspaces: WorkspaceCustomSettingsSchema.default({})
})

export type ProviderSettings = z.infer<typeof ProviderSettingsSchema>
export type VoiceSettings = z.infer<typeof VoiceSettingsSchema>
export type AppearanceSettings = z.infer<typeof AppearanceSettingsSchema>
export type IslandSettings = z.infer<typeof IslandSettingsSchema>
export type CodeWorkspaceSettings = z.infer<typeof CodeWorkspaceSettingsSchema>
export type PermissionsSettings = z.infer<typeof PermissionsSettingsSchema>
export type MCPSettings = z.infer<typeof MCPSettingsSchema>
export type TelegramSettings = z.infer<typeof TelegramSettingsSchema>
export type WorkspaceCustomSettings = z.infer<typeof WorkspaceCustomSettingsSchema>
export type Settings = z.infer<typeof SettingsSchema>

export const defaultSettings = (): Settings => SettingsSchema.parse({})

export type SettingsPatch = {
  provider?: Partial<ProviderSettings>
  voice?: Partial<VoiceSettings>
  appearance?: Partial<AppearanceSettings>
  island?: Partial<IslandSettings>
  codeWorkspace?: Partial<CodeWorkspaceSettings>
  permissions?: Partial<PermissionsSettings>
  mcp?: Partial<MCPSettings>
  telegram?: Partial<TelegramSettings>
  workspaces?: WorkspaceCustomSettings
}
