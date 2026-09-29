export interface DisposableProcessOwner {
  dispose(): Promise<void>
  disposeBudgetMs(): number
}

export interface PreventableQuitEvent {
  preventDefault(): void
}

export interface ProcessLifecycleDependencies {
  removeIpcListeners(): void
  disposeFileLogging(): Promise<void>
  exit(code: number): void
  logError(message: string, error?: unknown): void
  shutdownMarginMs?: number
}

/**
 * Owns the process-level shutdown latch and deadline. Container disposal stays
 * strictly sequential; only this outer coordinator may stop waiting and let the
 * process exit when a disposer never settles.
 */
export class ProcessLifecycleCoordinator {
  private container: DisposableProcessOwner | null = null
  private shutdownPromise: Promise<void> | null = null
  private exitCode = 0

  constructor(private readonly dependencies: ProcessLifecycleDependencies) {}

  get isShuttingDown(): boolean {
    return this.shutdownPromise !== null
  }

  setContainer(container: DisposableProcessOwner): boolean {
    if (this.isShuttingDown) return false
    this.container = container
    return true
  }

  handleBeforeQuit(event: PreventableQuitEvent): void {
    // Electron may emit before-quit repeatedly while asynchronous teardown is
    // pending. Every event must remain deferred until our deliberate exit().
    event.preventDefault()
    this.shutdown(0).catch((err) => this.dependencies.logError('shutdown failed', err))
  }

  shutdown(exitCode: number): Promise<void> {
    this.exitCode = Math.max(this.exitCode, exitCode)
    if (!this.shutdownPromise) {
      // Defer the work by one microtask so the latch is assigned before any
      // cleanup dependency can re-enter shutdown or attempt new ownership.
      this.shutdownPromise = Promise.resolve().then(() => this.runShutdown())
    }
    return this.shutdownPromise
  }

  private async runShutdown(): Promise<void> {
    const container = this.container
    const budgetMs = Math.max(
      0,
      (container?.disposeBudgetMs() ?? 0) + (this.dependencies.shutdownMarginMs ?? 1_000)
    )
    let timer: ReturnType<typeof setTimeout> | undefined

    try {
      const deadline = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), budgetMs)
      })
      const cleanup = this.runCleanup(container).then(() => true)
      const completed = await Promise.race([cleanup, deadline])
      if (!completed) {
        this.dependencies.logError(
          `shutdown cleanup exceeded its ${budgetMs}ms global deadline — exiting while cleanup is still running`
        )
      }
    } finally {
      if (timer) clearTimeout(timer)
      if (this.container === container) this.container = null
      this.dependencies.exit(this.exitCode)
    }
  }

  private async runCleanup(container: DisposableProcessOwner | null): Promise<void> {
    this.removeIpcListeners()

    if (container) {
      try {
        await container.dispose()
      } catch (err) {
        this.dependencies.logError('dispose failed', err)
      }
    }

    try {
      await this.dependencies.disposeFileLogging()
    } catch (err) {
      this.dependencies.logError('dispose file logging failed', err)
    }
  }

  private removeIpcListeners(): void {
    try {
      this.dependencies.removeIpcListeners()
    } catch (err) {
      this.dependencies.logError('remove IPC listeners failed', err)
    }
  }
}
