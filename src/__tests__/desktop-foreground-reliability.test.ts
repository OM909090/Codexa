/**
 * FOREGROUND (xdotool) desktop-control reliability. Background is cua; foreground
 * is the 2nd option and its real-cursor actions must actually LAND on X11:
 *
 *  • click  — move (‑‑sync) then click with ‑‑clearmodifiers so a stuck modifier
 *             can't turn it into a ctrl/shift-click; double = ‑‑repeat 2.
 *  • scroll — wheel ticks spaced by ‑‑delay (apps coalesce/drop rapid ticks) +
 *             ‑‑clearmodifiers (a stuck ctrl would zoom instead of scroll).
 *  • drag   — mousedown, DWELL (cross the drag threshold), stepped ‑‑sync moves,
 *             DWELL, mouseup — all with ‑‑clearmodifiers — so it isn't seen as a
 *             plain click.
 *
 * execFile is mocked so we assert the exact argv without a live display.
 */
import { describe, it, expect, vi } from 'vitest'
import * as childProcess from 'node:child_process'
import { DesktopController } from '../main/system/DesktopController'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFile: vi.fn() }
})

/** Capture argv; answer getdisplaygeometry with 1920x1080 so toPixels resolves. */
function captureExecFile(): { calls: Array<{ cmd: string; args: string[] }> } {
  const calls: Array<{ cmd: string; args: string[] }> = []
  vi.mocked(childProcess.execFile).mockImplementation(
    // @ts-expect-error — (cmd, args, opts, cb) overload the controller uses
    (cmd: string, args: string[], _opts: unknown, cb: (e: unknown, out: string, err: string) => void) => {
      calls.push({ cmd, args })
      cb(null, args[0] === 'getdisplaygeometry' ? '1920 1080' : '', '')
      return {} as unknown
    }
  )
  return { calls }
}

const xdo = (calls: Array<{ cmd: string; args: string[] }>, verb: string) =>
  calls.filter((c) => c.cmd === 'xdotool' && c.args[0] === verb)

describe('DesktopController.click — reliable single/double click', () => {
  it('moves with --sync then clicks with --clearmodifiers at scaled pixels', async () => {
    const { calls } = captureExecFile()
    await new DesktopController().click(0.5, 0.5)
    const call = calls.find((c) => c.args.includes('click'))!
    expect(call.cmd).toBe('xdotool')
    // move-then-click in one invocation, pointer synced to 960,540 (1920x1080).
    expect(call.args.slice(0, 5)).toEqual(['mousemove', '--sync', '960', '540', 'click'])
    expect(call.args).toContain('--clearmodifiers')
    // button code is the LAST arg.
    expect(call.args[call.args.length - 1]).toBe('1')
    vi.restoreAllMocks()
  })

  it('maps the right button and repeats twice for a double-click', async () => {
    const { calls } = captureExecFile()
    await new DesktopController().click(0.1, 0.2, { button: 'right', double: true })
    const call = calls.find((c) => c.args.includes('click'))!
    expect(call.args).toContain('--clearmodifiers')
    expect(call.args).toContain('--repeat')
    expect(call.args[call.args.indexOf('--repeat') + 1]).toBe('2')
    expect(call.args[call.args.length - 1]).toBe('3') // right
    vi.restoreAllMocks()
  })
})

describe('DesktopController.scroll — ticks land (delay + clearmodifiers)', () => {
  it('moves to the point, then wheels DOWN with spaced, modifier-cleared ticks', async () => {
    const { calls } = captureExecFile()
    await new DesktopController().scroll(0.5, 0.5, 3)
    const move = xdo(calls, 'mousemove')[0]!
    expect(move.args.slice(0, 4)).toEqual(['mousemove', '--sync', '960', '540'])
    const click = xdo(calls, 'click')[0]!
    expect(click.args).toContain('--clearmodifiers')
    expect(click.args).toContain('--delay')
    expect(click.args[click.args.indexOf('--repeat') + 1]).toBe('3')
    expect(click.args[click.args.length - 1]).toBe('5') // down
    vi.restoreAllMocks()
  })

  it('wheels UP (button 4) for a negative amount', async () => {
    const { calls } = captureExecFile()
    await new DesktopController().scroll(0.5, 0.5, -2)
    const click = xdo(calls, 'click')[0]!
    expect(click.args[click.args.length - 1]).toBe('4') // up
    expect(click.args[click.args.indexOf('--repeat') + 1]).toBe('2')
    vi.restoreAllMocks()
  })
})

describe('DesktopController.drag — press, dwell, stepped move, release', () => {
  it('brackets stepped --sync moves with modifier-cleared mousedown/mouseup', async () => {
    const { calls } = captureExecFile()
    await new DesktopController().drag(0.1, 0.1, 0.9, 0.9)
    const seq = calls.filter((c) => c.cmd === 'xdotool').map((c) => c.args[0])
    const downIdx = seq.indexOf('mousedown')
    const upIdx = seq.lastIndexOf('mouseup')
    expect(downIdx).toBeGreaterThanOrEqual(0)
    expect(upIdx).toBeGreaterThan(downIdx)
    // mousedown/mouseup clear modifiers.
    expect(xdo(calls, 'mousedown')[0]!.args).toContain('--clearmodifiers')
    expect(xdo(calls, 'mouseup')[0]!.args).toContain('--clearmodifiers')
    // at least one intermediate move happens BETWEEN press and release.
    const movesBetween = calls
      .map((c, i) => ({ verb: c.args[0], i }))
      .filter((e) => e.verb === 'mousemove' && e.i > downIdx && e.i < upIdx)
    expect(movesBetween.length).toBeGreaterThanOrEqual(1)
    // final move lands on the destination (0.9,0.9 → 1728,972).
    const lastMove = xdo(calls, 'mousemove').at(-1)!
    expect(lastMove.args.slice(0, 4)).toEqual(['mousemove', '--sync', '1728', '972'])
    vi.restoreAllMocks()
  })
})
