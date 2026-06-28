export class RateLimiter {
  private readonly limits = new Map<string, number>()
  private readonly defaultMs: number

  constructor(defaultMs = 500) {
    this.defaultMs = defaultMs
  }

  check(channel: string, limitMs?: number): void {
    const now = Date.now()
    const last = this.limits.get(channel) ?? 0
    const window = limitMs ?? this.defaultMs
    if (now - last < window) {
      throw new Error(`Rate limited: too many ${channel} calls. Please wait.`)
    }
    this.limits.set(channel, now)
  }

  reset(channel?: string): void {
    if (channel) this.limits.delete(channel)
    else this.limits.clear()
  }
}
