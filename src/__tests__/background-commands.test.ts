import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createShellTools } from '../main/agent/tools/builtin/ShellTools'
import { BackgroundCommands } from '../main/services/BackgroundCommands'
import { EventBus } from '../main/core/EventBus'

/**
 * BACKGROUND COMMANDS — a command that passes its timeout is HANDED OVER, not
 * killed.
 *
 * The old behaviour killed the process tree at the timeout, which was useless
 * for exactly the commands that need longer (a build, an install, a test). Now
 * the command keeps running, the agent is told its id, and both the agent and
 * the owner can watch it and stop it.
 */
describe('background commands', () => {
  let root: string
  let background: BackgroundCommands
  let bus: EventBus

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-bgcmd-'))
    bus = new EventBus()
    background = new BackgroundCommands(bus)
  })

  afterEach(() => {
    for (const c of background.list()) background.terminate(c.id)
    rmSync(root, { recursive: true, force: true })
  })

  const tools = () =>
    createShellTools(
      () => root,
      // A one-second cap, so the handover happens inside the test.
      () => ({ commandTimeoutMs: 1000, commandOutputBytes: 65536 }) as never,
      undefined,
      undefined,
      background
    )

  /** A tool call with a never-aborted signal (the tool's second argument). */
  const runTool = async (tool: { run: (i: Record<string, unknown>, s: AbortSignal) => Promise<{ text: string; isError?: boolean }> }, input: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> =>
    tool.run(input, new AbortController().signal)

  it('keeps a timed-out command running and reports its id', async () => {
    const run = tools().find((t) => t.name === 'run_command')!
    const res = await runTool(run, { command: 'sleep 30; echo done' })
    // The tool result is NOT an error: the command is still going.
    expect(res.isError).toBeFalsy()
    expect(res.text).toMatch(/BACKGROUND/)
    expect(res.text).toMatch(/cmd_1/)
    expect(res.text).toMatch(/check_command/)
    expect(res.text).toMatch(/terminate_command/)
    // The command is registered and still running.
    expect(background.list()).toHaveLength(1)
    expect(background.list()[0]?.running).toBe(true)
  }, 20000)

  it('lets the agent check a running command and read its output', async () => {
    const all = tools()
    const run = all.find((t) => t.name === 'run_command')!
    const check = all.find((t) => t.name === 'check_command')!
    await runTool(run, { command: 'sleep 30' })
    const res = await runTool(check, { id: 'cmd_1' })
    expect(res.isError).toBeFalsy()
    expect(res.text).toMatch(/still running/)
    expect(res.text).toMatch(/sleep 30/)
  }, 20000)

  it('lets the agent (and the owner) stop a running command', async () => {
    const all = tools()
    const run = all.find((t) => t.name === 'run_command')!
    const stop = all.find((t) => t.name === 'terminate_command')!
    await runTool(run, { command: 'sleep 30' })
    const res = await runTool(stop, { id: 'cmd_1' })
    expect(res.isError).toBeFalsy()
    expect(res.text).toMatch(/Stopped/)
    expect(background.list()).toHaveLength(0)
  }, 20000)

  it('reports an unknown id instead of pretending', async () => {
    const check = tools().find((t) => t.name === 'check_command')!
    const res = await runTool(check, { id: 'cmd_nope' })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/No background command/)
  })

  it('publishes the running set to the renderer when it changes', async () => {
    const seen: number[] = []
    bus.on('background:changed', (p: unknown) => {
      const commands = (p as { commands?: unknown[] })?.commands ?? []
      seen.push(commands.length)
    })
    const run = tools().find((t) => t.name === 'run_command')!
    await runTool(run, { command: 'sleep 30' })
    expect(seen[seen.length - 1]).toBe(1)
    background.terminate('cmd_1')
    expect(seen[seen.length - 1]).toBe(0)
  }, 20000)
})
