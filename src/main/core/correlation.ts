import { AsyncLocalStorage } from 'node:async_hooks'
import { setCorrelationProvider } from '@shared/logger'

/**
 * Correlation IDs (Wave 2.8).
 *
 * A failure deep in the provider/tool/memory stack used to log a line with no
 * way to tie it back to WHICH turn caused it. With 4 sub-agents running in
 * parallel and three channels feeding the same services, interleaved log lines
 * were unattributable — which is why "a sub-agent's result is lost" could sit in
 * the log for months without anyone being able to say whose result it was.
 *
 * An {@link AsyncLocalStorage} carries a small immutable context across every
 * `await` inside a turn, and `logEvent` auto-injects it, so EVERY structured log
 * line and every `swallow()` inside that turn is stamped without a single call
 * site passing an id down. Node's async_hooks propagate through promises,
 * timers and I/O callbacks, so a service ten frames deep needs no plumbing.
 *
 * Main-process only — the renderer keeps its own surface tag (see clientLog).
 */

export interface CorrelationContext {
  /** The root task id: a ChatService turn, or the PARENT turn for a sub-agent. */
  readonly taskId?: string
  /** Which surface drove it: assistant | code | telegram | whatsapp | voice. */
  readonly workspace?: string
  /** The sub-agent id, when the work is running inside one. */
  readonly subAgentId?: string
  /** The IPC channel, for renderer-initiated work. */
  readonly channel?: string
  /**
   * The project root PINNED for the duration of this turn.
   *
   * The shared `projectRoot` holder is mutable and `project:open` re-points it at
   * any time, while the builtin tools resolve their root FRESH on every call. So
   * opening a different folder mid-run silently re-targeted an in-flight agent's
   * next `read_file` / `write_file` / `run_command` — with no error, because the
   * previous root stays granted in the PathValidator. Snapshotting the root into
   * the turn's correlation scope makes the binding hold for the whole run: the
   * switch takes effect on the NEXT turn, which is what the user means by it.
   *
   * Not logged (unlike the other fields) — it is a filesystem path, and the log
   * deliberately never carries absolute paths.
   */
  readonly projectRoot?: string
  /**
   * The filesystem SANDBOX of a delegated background task (live runtime worker).
   *
   * A worker runs on autopilot — no approval prompt ever gates its tool calls —
   * so its safety comes from WHERE it may act rather than from a human check. The
   * policy rides the correlation scope for the same reason `projectRoot` does:
   * every builtin tool resolves its root per call through the composition root's
   * resolver, and this is the one context all of them already read. Inside a
   * sandboxed scope the resolver answers `root`, Full Access is always off, file
   * writes must land in `writeRoots`, reads in `writeRoots ∪ readRoots`, and the
   * shell runs in a strict OS sandbox where only `writeRoots` are writable.
   *
   * Not logged — it holds filesystem paths.
   */
  readonly sandbox?: SandboxPolicy
  /**
   * The Git WORKTREE a parallel coding agent works in.
   *
   * A delegated agent that shares the user's project directory with its peers can
   * overwrite their in-flight edits: two agents writing the same file resolve
   * to the same path, and whichever write lands last wins. Giving each agent
   * its own worktree makes the paths distinct, so the collision cannot happen
   * at the filesystem level at all.
   *
   * It rides the correlation scope for the same reason `projectRoot` does: the
   * workspace-root resolver is the ONE place every builtin tool asks "where do
   * I work", and it already reads this context. A tool call inside a worktree
   * scope therefore lands in the worktree, while the SAME call from a typed
   * turn (no scope) still lands in the user's project.
   *
   * Not logged — it holds a filesystem path.
   */
  readonly worktreeRoot?: string
}

/** Where a sandboxed run may act. All paths are absolute. */
export interface SandboxPolicy {
  /** Working directory: relative paths, the shell's cwd, and new files resolve here. */
  readonly root: string
  /** Every directory the run may WRITE. Always contains `root`. */
  readonly writeRoots: readonly string[]
  /** Extra directories the run may READ (the write roots are readable too). */
  readonly readRoots: readonly string[]
}

const storage = new AsyncLocalStorage<CorrelationContext>()

/** The context for the currently-executing async chain, if any. */
export function currentCorrelation(): CorrelationContext | undefined {
  return storage.getStore()
}

/**
 * Run `fn` with `ctx` merged over any enclosing context, so a nested scope can
 * refine (e.g. add `subAgentId`) without losing the parent's `taskId`.
 *
 * Synchronous and async both work: the return value is passed straight through,
 * so this never changes the caller's control flow or error propagation.
 */
export function withCorrelation<T>(ctx: CorrelationContext, fn: () => T): T {
  const merged: CorrelationContext = { ...storage.getStore(), ...prune(ctx) }
  return storage.run(merged, fn)
}

/** Drop undefined/empty keys so a partial refinement can't erase an inherited
 *  field — a sub-agent scope that only sets `subAgentId` must keep the parent's
 *  `taskId`, and a plain spread would overwrite it with undefined. */
function prune(ctx: CorrelationContext): CorrelationContext {
  const out: { -readonly [K in keyof CorrelationContext]?: CorrelationContext[K] } = {}
  if (ctx.taskId) out.taskId = ctx.taskId
  if (ctx.workspace) out.workspace = ctx.workspace
  if (ctx.subAgentId) out.subAgentId = ctx.subAgentId
  if (ctx.channel) out.channel = ctx.channel
  if (ctx.projectRoot) out.projectRoot = ctx.projectRoot
  if (ctx.sandbox && ctx.sandbox.root) out.sandbox = ctx.sandbox
  if (ctx.worktreeRoot) out.worktreeRoot = ctx.worktreeRoot
  return out
}

/**
 * The sandbox of the currently-executing run, if it is a sandboxed background
 * task. Read by the workspace-root resolver, the Full-Access predicate and the
 * file/search/shell tools. Undefined everywhere else (typed turns, IPC, wakes).
 */
export function currentSandbox(): SandboxPolicy | undefined {
  return storage.getStore()?.sandbox
}

/**
 * The project root pinned for the currently-executing turn, if any.
 *
 * Read by the composition root's workspace-root resolver so every tool call
 * inside one agent run resolves against the SAME root, even if the user opens a
 * different project while it is still running. Outside a pinned scope (an IPC
 * handler, a scheduled wake, a bare test) this returns undefined and the caller
 * falls back to the live mutable holder — the previous behaviour.
 */
export function pinnedProjectRoot(): string | undefined {
  return storage.getStore()?.projectRoot
}

/**
 * The Git worktree the currently-executing run works in, if any.
 *
 * Read by the composition root's workspace-root resolver, so every file, shell,
 * document and search tool inside a worktree-scoped run resolves against the
 * worktree instead of the user's project. Undefined outside such a scope.
 */
export function currentWorktreeRoot(): string | undefined {
  return storage.getStore()?.worktreeRoot
}

/**
 * A task id is a full UUID (36 chars) and would dominate every log line, so it
 * is shortened to its first segment — still unique enough to correlate within a
 * session, and it matches the `taskId` prefix the renderer's timeline shows.
 */
function shortId(id: string): string {
  const dash = id.indexOf('-')
  return dash > 0 ? id.slice(0, dash) : id.slice(0, 8)
}

/**
 * Install the AsyncLocalStorage-backed provider into the shared logger. Called
 * once from the main-process entry point; `shared/logger` stays free of any
 * `node:async_hooks` import so the renderer bundle is unaffected.
 */
export function installCorrelation(): void {
  setCorrelationProvider(() => {
    const ctx = storage.getStore()
    if (!ctx) return undefined
    const fields: Record<string, string> = {}
    if (ctx.taskId) fields.task = shortId(ctx.taskId)
    if (ctx.workspace) fields.ws = ctx.workspace
    if (ctx.subAgentId) fields.sub = ctx.subAgentId
    if (ctx.channel) fields.ch = ctx.channel
    return Object.keys(fields).length > 0 ? fields : undefined
  })
}
