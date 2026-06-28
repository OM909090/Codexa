import type { Settings } from '@shared/settings'
import type { WorkspaceId } from '@shared/types'
import { PathValidator } from './PathValidator'
import { RateLimiter } from './RateLimiter'
import {
  sanitizeUserInput,
  hasForbiddenKeys,
  containsShellMetachar,
  redactSecret,
  redactSettingsSecrets,
} from './InputSanitizer'
import { validateMcpCommand, validateMcpArgs, isAllowedCommand } from './McpCommandValidator'

export class SecurityGateway {
  readonly pathValidator: PathValidator
  readonly rateLimiter: RateLimiter

  constructor(
    pathValidator?: PathValidator,
    rateLimiter?: RateLimiter,
  ) {
    this.pathValidator = pathValidator ?? new PathValidator()
    this.rateLimiter = rateLimiter ?? new RateLimiter()
  }

  sanitize(text: string, maxLength?: number): string {
    return sanitizeUserInput(text, maxLength)
  }

  hasForbiddenKeys(obj: unknown): boolean {
    return hasForbiddenKeys(obj)
  }

  containsShellMetachar(text: string): boolean {
    return containsShellMetachar(text)
  }

  redactSecret(value: string | undefined): string {
    return redactSecret(value)
  }

  redactSettings(settings: Settings): Settings {
    return redactSettingsSecrets(settings)
  }

  resolvePath(projectRoot: string, p: string): string | null {
    return this.pathValidator.resolve(projectRoot, p)
  }

  grantRoot(p: string): void {
    this.pathValidator.grantRoot(p)
  }

  revokeRoot(p: string): void {
    this.pathValidator.revokeRoot(p)
  }

  isGranted(p: string): boolean {
    return this.pathValidator.isGranted(p)
  }

  verifyRealPath(filePath: string): string | null {
    return this.pathValidator.verifyRealPath(filePath)
  }

  rateLimit(channel: string, limitMs?: number): void {
    this.rateLimiter.check(channel, limitMs)
  }

  validateMcpCommand(command: string | undefined, allowedPrefixes: string[], label: string): void {
    validateMcpCommand(command, allowedPrefixes, label)
  }

  validateMcpArgs(args: string[] | undefined, label: string): void {
    validateMcpArgs(args, label)
  }

  isAllowedCommand(command: string, allowedPrefixes: string[]): boolean {
    return isAllowedCommand(command, allowedPrefixes)
  }

  isSafeProviderUrl(url: string): boolean {
    try {
      const parsed = new URL(url)
      if (['file:', 'data:', 'javascript:'].includes(parsed.protocol)) return false
      if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') return false
      const h = parsed.hostname
      if (h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.')) return false
      if (h.startsWith('172.')) {
        const second = parseInt(h.split('.')[1] ?? '', 10)
        if (second >= 16 && second <= 31) return false
      }
      return true
    } catch {
      return false
    }
  }

  checkWorkspaceOwnership(
    windowWorkspace: Map<number, WorkspaceId>,
    senderId: number,
    requiredWorkspace?: WorkspaceId
  ): boolean {
    if (!requiredWorkspace) return true
    const windowWs = windowWorkspace.get(senderId)
    if (!windowWs) return false
    return windowWs === requiredWorkspace
  }
}
