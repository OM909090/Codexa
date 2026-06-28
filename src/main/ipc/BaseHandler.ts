import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import type { WorkspaceId } from '@shared/types'

interface RateLimitConfig {
  windowMs: number
  maxCalls: number
}

export interface HandlerContext {
  [key: string]: unknown
}

export class BaseHandler<Context extends HandlerContext = HandlerContext> {
  private readonly rateLimits = new Map<string, { count: number; resetAt: number }>()
  protected readonly ctx: Context

  constructor(ctx?: Context) {
    this.ctx = (ctx ?? {} as Context)
  }

  protected handle<P extends unknown[], R>(channel: string, handler: (event: IpcMainInvokeEvent, ...params: P) => R, rateLimit?: RateLimitConfig): void {
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...params: P) => {
      if (rateLimit) this.checkRateLimit(channel, rateLimit)
      try {
        return await handler(event, ...params)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        console.error(`[IPC:${channel}] Error:`, message)
        throw err
      }
    })
  }

  private checkRateLimit(channel: string, config: RateLimitConfig): void {
    const now = Date.now()
    const entry = this.rateLimits.get(channel)
    if (!entry || now > entry.resetAt) {
      this.rateLimits.set(channel, { count: 1, resetAt: now + config.windowMs })
      return
    }
    entry.count++
    if (entry.count > config.maxCalls) {
      throw new Error(`Rate limited: too many ${channel} calls. Please wait.`)
    }
  }

  protected assertType(value: unknown, type: string, name: string): void {
    if (typeof value !== type) {
      throw new TypeError(`${name} must be ${type}, got ${typeof value}`)
    }
  }

  protected assertDefined<T>(value: T | null | undefined, name: string): T {
    if (value == null) throw new Error(`${name} is not available`)
    return value
  }

  protected assertZod(value: unknown, schema: { safeParse: (v: unknown) => { success: boolean; error?: { message: string } } }, name: string): void {
    const result = schema.safeParse(value)
    if (!result.success) {
      throw new TypeError(`Invalid ${name}: ${result.error?.message ?? 'validation failed'}`)
    }
  }

  protected validate<T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { message: string } } }, value: unknown, name: string): T {
    const result = schema.safeParse(value)
    if (!result.success) {
      throw new TypeError(`Invalid ${name}: ${result.error?.message ?? 'validation failed'}`)
    }
    return result.data as T
  }

  protected assertWorkspaceOwnership(windowWorkspace: Map<number, WorkspaceId>, senderId: number, requiredWorkspace?: WorkspaceId, message?: string): void {
    if (!requiredWorkspace) return
    const windowWs = windowWorkspace.get(senderId)
    if (!windowWs || windowWs !== requiredWorkspace) {
      throw new TypeError(message ?? 'Access denied: workspace ownership mismatch')
    }
  }
}
