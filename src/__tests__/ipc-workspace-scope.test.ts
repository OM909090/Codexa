import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { IPC } from '@shared/ipc'
import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'

const ipcSource = readFileSync(new URL('../main/backend/ipc.ts', import.meta.url), 'utf8')

interface WorkspaceScopeModule {
  /** Channels whose workspace argument is supplied by the CALLER and therefore
   *  must be validated strictly (a bad value is an error, never a default). */
  readonly WORKSPACE_SCOPED_CHANNELS: ReadonlySet<string>
  /** Channels that are genuinely unscoped — a permissive default is documented
   *  and correct there. Kept explicit so "permissive" is a decision, not a leak. */
  readonly UNSCOPED_WORKSPACE_CHANNELS: ReadonlySet<string>
  strictWorkspace(value: unknown, channel: string): WorkspaceId
  optionalWorkspaceFilter(value: unknown): WorkspaceId | undefined
}

async function loadWorkspaceScope(): Promise<WorkspaceScopeModule> {
  const modulePath = '../main/backend/workspaceScope'
  return import(modulePath) as Promise<WorkspaceScopeModule>
}

/**
 * Extract the source text of one `handle(IPC.<name>, …)` registration.
 * Slices from the registration to the next top-level `handle(IPC.` so the
 * assertion is scoped to that handler and cannot pass on a neighbour's code.
 */
function handlerSource(channelConst: string): string {
  const start = ipcSource.indexOf(`handle(IPC.${channelConst},`)
  if (start === -1) return ''
  const next = ipcSource.indexOf('handle(IPC.', start + 1)
  return ipcSource.slice(start, next === -1 ? ipcSource.length : next)
}

/** Every channel whose handler receives a caller-chosen workspace selector. */
const CALLER_SCOPED: ReadonlyArray<readonly [string, string]> = [
  ['whiteboardSave', IPC.whiteboardSave],
  ['whiteboardLoadDoc', IPC.whiteboardLoadDoc],
  ['whiteboardSaveDoc', IPC.whiteboardSaveDoc],
  ['whiteboardPullDraw', IPC.whiteboardPullDraw],
  ['artifactExport', IPC.artifactExport],
  ['chatSendToWorkspace', IPC.chatSendToWorkspace],
  ['chatCancelWorkspace', IPC.chatCancelWorkspace],
  ['chatRevertTo', IPC.chatRevertTo],
  ['workspaceSwitch', IPC.workspaceSwitch],
  ['sessionNew', IPC.sessionNew],
  ['sessionRestoreWorkspace', IPC.sessionRestoreWorkspace],
  ['compactionReport', IPC.compactionReport],
  ['fileGetOpen', IPC.fileGetOpen],
  ['permissionsSet', IPC.permissionsSet],
  ['workspaceFilesList', IPC.workspaceFilesList],
  ['workspaceOpenFile', IPC.workspaceOpenFile]
]

describe('strict workspace coercion', () => {
  it('accepts every known workspace id unchanged', async () => {
    const { strictWorkspace } = await loadWorkspaceScope()
    for (const id of WORKSPACE_IDS) {
      expect(strictWorkspace(id, 'test:channel')).toBe(id)
    }
  })

  it('throws — never defaults to the owner workspace — for anything unrecognized', async () => {
    const { strictWorkspace } = await loadWorkspaceScope()
    const rejected: unknown[] = [
      'whatsap',
      'assistant ',
      'ASSISTANT',
      '',
      undefined,
      null,
      0,
      1,
      true,
      {},
      [],
      ['assistant'],
      { workspace: 'assistant' },
      '__proto__',
      'constructor'
    ]
    for (const bad of rejected) {
      expect(() => strictWorkspace(bad, 'test:channel')).toThrow(/test:channel/)
    }
  })

  it('names the channel in the rejection so a denial is attributable', async () => {
    const { strictWorkspace } = await loadWorkspaceScope()
    expect(() => strictWorkspace('nope', IPC.workspaceSwitch)).toThrow(
      new RegExp(IPC.workspaceSwitch.replace(':', ':'))
    )
  })

  it('keeps an OPTIONAL filter permissive by returning undefined, not a default scope', async () => {
    const { optionalWorkspaceFilter } = await loadWorkspaceScope()
    expect(optionalWorkspaceFilter('code')).toBe('code')
    expect(optionalWorkspaceFilter('whatsap')).toBeUndefined()
    expect(optionalWorkspaceFilter(undefined)).toBeUndefined()
    expect(optionalWorkspaceFilter(null)).toBeUndefined()
    expect(optionalWorkspaceFilter({})).toBeUndefined()
    // Critically: it must NOT silently become the owner's surface.
    expect(optionalWorkspaceFilter('nope')).not.toBe('assistant')
  })
})

describe('workspace-scope policy completeness', () => {
  it('declares every caller-scoped channel and keeps the two sets disjoint', async () => {
    const { WORKSPACE_SCOPED_CHANNELS, UNSCOPED_WORKSPACE_CHANNELS } = await loadWorkspaceScope()
    const declared = [...WORKSPACE_SCOPED_CHANNELS].sort()
    expect(declared).toEqual(CALLER_SCOPED.map(([, channel]) => channel).sort())
    for (const channel of UNSCOPED_WORKSPACE_CHANNELS) {
      expect(WORKSPACE_SCOPED_CHANNELS.has(channel)).toBe(false)
    }
  })

  it('only names real IPC channels in the policy', async () => {
    const { WORKSPACE_SCOPED_CHANNELS, UNSCOPED_WORKSPACE_CHANNELS } = await loadWorkspaceScope()
    const known = new Set<string>(Object.values(IPC))
    for (const channel of [...WORKSPACE_SCOPED_CHANNELS, ...UNSCOPED_WORKSPACE_CHANNELS]) {
      expect(known.has(channel)).toBe(true)
    }
  })

  it.each(CALLER_SCOPED)(
    'validates the caller-supplied workspace strictly in handle(IPC.%s)',
    (constName) => {
      const body = handlerSource(constName)
      expect(body).not.toBe('')
      expect(body).toMatch(/wsStrict\(/)
    }
  )

  it('retires the fail-open permissive workspace helper from the IPC layer', () => {
    // `ws()` mapped anything unrecognized to `assistant` — the owner's most
    // privileged surface. No handler may reach it any more.
    expect(ipcSource).not.toMatch(/^\s*const ws = \(/m)
    expect(ipcSource).not.toMatch(/[^a-zA-Z_$.]ws\(\s*w\s*\)/)
    expect(ipcSource).not.toMatch(/[^a-zA-Z_$.]ws\(\s*input\.workspace\s*\)/)
  })

  it('routes optional workspace FILTERS through the shared helper too', () => {
    const episodes = handlerSource('episodesList')
    const generations = handlerSource('generationList')
    expect(episodes).toContain('optionalWorkspaceFilter(')
    expect(generations).toContain('optionalWorkspaceFilter(')
  })
})

describe('whiteboard:pull-draw rate limit', () => {
  it('carries an explicit per-window rate limit', () => {
    const body = handlerSource('whiteboardPullDraw')
    expect(body).not.toBe('')
    const call = /rl\(\s*e\s*,\s*'whiteboard:pull-draw'\s*,\s*(\d+)/.exec(body)
    expect(call).not.toBeNull()
    const limit = Number(call?.[1])
    expect(Number.isFinite(limit)).toBe(true)
    expect(limit).toBeGreaterThan(0)
    // Bounded: a poke-driven pull is frequent but never unbounded.
    expect(limit).toBeLessThanOrEqual(600)
  })

  it('leaves no default-exempt channel without its own explicit limit', () => {
    const exemptStart = ipcSource.indexOf('const RATE_EXEMPT')
    const exemptEnd = ipcSource.indexOf('])', exemptStart)
    expect(exemptStart).toBeGreaterThan(-1)
    const exempt = ipcSource.slice(exemptStart, exemptEnd)
    const named = [...exempt.matchAll(/IPC\.(\w+)/g)].map((m) => m[1] as string)
    expect(named.length).toBeGreaterThan(0)
    for (const constName of named) {
      const body = handlerSource(constName)
      expect(body, `handle(IPC.${constName}) must declare its own rl()`).toMatch(/rl\(\s*e\s*,/)
    }
  })
})
