import type { ChildProcess } from 'node:child_process'
import type { WorkspaceId } from '@shared/types'
import type { BackgroundCommandView } from '@shared/ipc'
import { createLogger } from '@shared/logger'
import type { IEventBus } from '../contracts'

const log = createLogger('services:bgcmd')

/** One command that outlived its foreground timeout and is still running. */
export interface BackgroundCommand {
  /** Short id the agent and the owner use to address it (`cmd_1`). */
  id: string
  /** The command line, as the agent wrote it. */
  command: string
  /** The directory it runs in. */
  cwd: string
  /** The workspace that started it. */
  workspace?: WorkspaceId
  /**
   * The run (session) that started it. The owner only ever sees the commands
   * of the session they are looking at — a command left over from another
   * session must not appear in this one's strip.
   */
  taskId?: string
  /** When it started (unix ms). */
  startedAt: number
  /** The OS process id (for the owner's own awareness). */
  pid?: number
  /** True while the process is still alive. */
  running: boolean
  /** Set when the owner (or the agent) terminated it. */
  killed: boolean
  /** The exit code, once it finished. */
  exitCode: number | null
  /** The output captured so far. */
  output: () => string
  /** Stop the process tree (the shell tool's group kill). */
  kill?: () => void
}

/** What the UI strip needs — a snapshot, safe to send over IPC. */
export type { BackgroundCommandView }

/** How much of the output the preview keeps. */
const TAIL_BYTES = 4000
/** How many finished commands are remembered for a late look. */
const MAX_FINISHED = 20

/**
 * COMMANDS THAT OUTLIVED THEIR TIMEOUT.
 *
 * `run_command` used to KILL a command that passed its timeout, which was
 * useless for exactly the commands that need more time (a build, an install, a
 * long test). Instead the command is HANDED OVER: it keeps running in the
 * background, the agent is told its id, and both the agent (check_command /
 * terminate_command) and the owner (the strip above the composer) can watch it
 * and stop it.
 *
 * The registry is the single place that knows which commands are still alive,
 * so the agent's view and the owner's strip can never disagree.
 */
export class BackgroundCommands {
  private readonly running = new Map<string, BackgroundCommand>()
  private readonly finished: BackgroundCommand[] = []
  private seq = 0

  constructor(private readonly bus: IEventBus) {}

  /** Register a command that is still running. */
  start(info: {
    command: string
    cwd: string
    workspace?: WorkspaceId
    taskId?: string
    pid?: number
    child?: ChildProcess
    output: () => string
    detached: boolean
    /** Stop the process tree (used when the app shuts down). */
    kill?: () => void
  }): BackgroundCommand {
    const id = `cmd_${++this.seq}`
    const entry: BackgroundCommand = {
      id,
      command: info.command,
      cwd: info.cwd,
      workspace: info.workspace,
      taskId: info.taskId,
      startedAt: Date.now(),
      pid: info.pid,
      running: true,
      killed: false,
      exitCode: null,
      output: info.output,
      kill: info.kill
    }
    this.running.set(id, entry)

    // The command keeps running after the tool returned — watch it here, so
    // the owner sees it finish (and the strip updates) even though the agent
    // has moved on.
    const child = info.child
    if (child) {
      const finish = (code: number | null): void => {
        if (!entry.running) return
        entry.running = false
        entry.exitCode = code
        this.running.delete(id)
        this.finished.unshift(entry)
        while (this.finished.length > MAX_FINISHED) this.finished.pop()
        this.announce()
      }
      child.once('close', (code) => finish(code))
      child.once('exit', (code) => finish(code))
    }
    this.announce()
    return entry
  }

  /** One command by id (running or recently finished). */
  get(id: string): BackgroundCommand | undefined {
    return this.running.get(id) ?? this.finished.find((c) => c.id === id)
  }

  /** Every command still running. */
  list(): BackgroundCommand[] {
    return [...this.running.values()]
  }

  /**
   * The commands the owner should see: the ones of the session they are
   * looking at. A command left running by ANOTHER session stays alive (the
   * agent may still use it) but never shows up in this session's strip.
   */
  listFor(taskId?: string): BackgroundCommand[] {
    const all = this.list()
    if (!taskId) return all
    const mine = all.filter((c) => c.taskId === taskId)
    // A command with no known run (started before this session existed) is
    // still shown — hiding it would strand a process the owner cannot stop.
    return [...mine, ...all.filter((c) => !c.taskId)]
  }

  /** Stop a running command (the whole process group). Returns false when it
   *  was already gone. */
  terminate(id: string): boolean {
    const entry = this.running.get(id)
    if (!entry) return false
    entry.killed = true
    entry.running = false
    // STOP THE PROCESS, NOT JUST THE REGISTRY ENTRY.
    //
    // The registry is bookkeeping; the PROCESS is the thing that burns CPU,
    // holds the terminal, keeps its pipes open and keeps doing whatever it was
    // told to do after the owner asked for it to stop. Deleting the map entry
    // without calling the group-kill hook orphaned the whole process tree: it
    // kept running, and the owner had no way left to stop it — the id that
    // would have stopped it no longer resolved, and the UI strip (which lists
    // `running`) showed it as gone while it was very much alive.
    //
    // `kill` is best-effort and must never throw: a command that exited
    // between the lookup and the kill would otherwise turn "stop this" into
    // "the stop button throws". `entry.running` is already false, so the
    // child's own close/exit handler will not double-announce the finish.
    try {
      entry.kill?.()
    } catch {
      /* best-effort: the process may already be gone */
    }
    this.running.delete(id)
    this.finished.unshift(entry)
    while (this.finished.length > MAX_FINISHED) this.finished.pop()
    this.announce()
    return true
  }

  /** A UI-safe snapshot of everything still running. */
  views(taskId?: string): BackgroundCommandView[] {
    return this.listFor(taskId).map((c) => ({
      id: c.id,
      command: c.command,
      cwd: c.cwd,
      startedAt: c.startedAt,
      running: c.running,
      taskId: c.taskId,
      killed: c.killed,
      exitCode: c.exitCode,
      tail: c.output().slice(-TAIL_BYTES)
    }))
  }

  /**
   * STOP EVERYTHING — the app is going away. A command that outlived its
   * timeout is a real process tree (a dev server, a build); leaving it behind
   * when Codexa exits would strand it with no owner and no way to stop it.
   */
  dispose(): void {
    for (const c of [...this.running.values()]) {
      c.killed = true
      c.running = false
      try {
        c.kill?.()
      } catch (err) {
        log.warn('could not stop a background command on shutdown', err)
      }
    }
    this.running.clear()
    this.finished.length = 0
  }

  /** Tell the renderer the set of running commands changed. */
  private announce(): void {
    try {
      this.bus.emit('background:changed', { commands: this.views() })
    } catch (err) {
      log.warn('could not announce the background commands', err)
    }
  }
}
