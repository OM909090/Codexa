import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import type { Tool } from '../main/agent/types'

/**
 * TOOL WORKSPACE RESTRICTIONS ARE AUTHORIZATION, NOT DECORATION
 * ─────────────────────────────────────────────────────────────
 * A `Tool` declares `workspaces: WorkspaceId[] | 'all'`. That array was consulted
 * in exactly ONE place — `listFor`, which builds the tool list handed to the
 * model — and `execute()` did not take a workspace at all. So the array filtered
 * what the model was TOLD about and never checked what it was ALLOWED to run: any
 * tool_call naming a registered tool executed, from any surface.
 *
 * `ToolRegistry.visibleIn`'s own comment claimed the opposite — that
 * `computer_use_*` and the browser tools omitting `'whatsapp'` from their
 * `workspaces` is what stops "an external contact driving the owner's screen".
 * Visibility is not enforcement. A model only has to emit the name, which a
 * prompt-injected WhatsApp message can supply verbatim and a hallucinating model
 * produces by accident.
 *
 * The workspace is read from the orchestrator-injected `__workspace`. Both real
 * callers (`Orchestrator.execCall`) strip every
 * model-supplied `__` key BEFORE injecting it, so it cannot be forged from model
 * output — that is what makes it a trustworthy channel, and it is asserted below.
 */

function tool(name: string, workspaces: Tool['workspaces']): Tool {
  return {
    name,
    description: 'test tool',
    workspaces,
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    run: () => Promise.resolve({ text: `${name} RAN` })
  }
}

const sig = (): AbortSignal => new AbortController().signal

/** Did the tool body actually run? */
function ran(res: { text: string; isError?: boolean }): boolean {
  return res.text.endsWith('RAN') && !res.isError
}

describe('ToolRegistry.execute — workspace authorization', () => {
  it('runs a tool on a workspace it declares', async () => {
    const reg = new ToolRegistry()
    reg.register(tool('desktop_click', ['assistant', 'code']))
    expect(ran(await reg.execute('desktop_click', { __workspace: 'code' }, sig()))).toBe(true)
  })

  it('REFUSES a tool on a workspace it does not declare', async () => {
    // Naming a tool in a tool_call must not be enough to run it on a surface not
    // authorized for it. `code_only` is declared for `code` alone — and since
    // whatsapp now inherits the ASSISTANT toolset (owner opt-in), a tool that
    // excludes BOTH assistant and whatsapp is what proves the refusal still holds.
    const reg = new ToolRegistry()
    reg.register(tool('code_only', ['code']))
    const res = await reg.execute('code_only', { __workspace: 'whatsapp' }, sig())
    expect(res.isError).toBe(true)
    expect(res.text).toContain('not available in this workspace')
    expect(ran(res)).toBe(false)
  })

  it('runs an assistant-declared tool on whatsapp (owner opt-in — inherits the assistant toolset)', async () => {
    // Security boundary: external WhatsApp contact turns do NOT inherit assistant
    // mutation tools, whereas owner-privileged turns (wa-master / owner relay) do.
    const reg = new ToolRegistry()
    reg.register(tool('write_file', ['assistant', 'code']))
    expect(ran(await reg.execute('write_file', { __workspace: 'whatsapp' }, sig()))).toBe(false)
    expect(ran(await reg.execute('write_file', { __workspace: 'whatsapp', __ownerRelay: true }, sig()))).toBe(true)
  })

  it("still allows a tool declared 'all' everywhere, including whatsapp", async () => {
    // Hardening must not break the tools that are genuinely global.
    const reg = new ToolRegistry()
    reg.register(tool('read_file_global', 'all'))
    for (const ws of ['assistant', 'code', 'telegram', 'whatsapp']) {
      expect(ran(await reg.execute('read_file_global', { __workspace: ws }, sig()))).toBe(true)
    }
  })

  it('enforces the restriction for EVERY non-declared workspace', async () => {
    const reg = new ToolRegistry()
    reg.register(tool('code_only', ['code']))
    for (const ws of ['assistant', 'telegram', 'whatsapp']) {
      const res = await reg.execute('code_only', { __workspace: ws }, sig())
      expect(res.isError, `${ws} should be refused`).toBe(true)
    }
    expect(ran(await reg.execute('code_only', { __workspace: 'code' }, sig()))).toBe(true)
  })
})

describe('ToolRegistry.execute — fails CLOSED on a missing or bogus workspace', () => {
  it('refuses a restricted tool when no __workspace was injected', async () => {
    // A caller that cannot say which surface it is on does not get a restricted
    // tool. Both real callers always inject it.
    const reg = new ToolRegistry()
    reg.register(tool('restricted', ['code']))
    expect((await reg.execute('restricted', {}, sig())).isError).toBe(true)
  })

  it('refuses an UNRECOGNIZED workspace string rather than trusting it', async () => {
    const reg = new ToolRegistry()
    reg.register(tool('restricted', ['code']))
    for (const bogus of ['', 'CODE', 'code ', 'admin', 'code,whatsapp', '../code']) {
      const res = await reg.execute('restricted', { __workspace: bogus }, sig())
      expect(res.isError, `${JSON.stringify(bogus)} must not authorize`).toBe(true)
    }
  })

  it('refuses a non-string workspace', async () => {
    const reg = new ToolRegistry()
    reg.register(tool('restricted', ['code']))
    for (const bogus of [null, undefined, 42, true, ['code'], { workspace: 'code' }]) {
      const res = await reg.execute('restricted', { __workspace: bogus }, sig())
      expect(res.isError).toBe(true)
    }
  })

  it("does NOT require __workspace for an 'all' tool", async () => {
    // Fail-closed applies to the restriction, not to every dispatch — an 'all'
    // tool has no workspace precondition to check.
    const reg = new ToolRegistry()
    reg.register(tool('global_tool', 'all'))
    expect(ran(await reg.execute('global_tool', {}, sig()))).toBe(true)
  })
})

describe('ToolRegistry — listFor and execute agree', () => {
  it('a tool hidden from a workspace also cannot be executed there', async () => {
    // listFor and execute must agree. `code_only` is not visible to whatsapp
    // (whatsapp inherits the ASSISTANT toolset, not code-only tools), so it must
    // also be non-executable there.
    const reg = new ToolRegistry()
    reg.register(tool('code_only', ['code']))
    const listed = reg.listFor('whatsapp').map((d) => d.function.name)
    expect(listed).not.toContain('code_only')
    expect((await reg.execute('code_only', { __workspace: 'whatsapp' }, sig())).isError).toBe(true)
  })

  it('a tool visible to a workspace can be executed there', async () => {
    const reg = new ToolRegistry()
    reg.register(tool('owner_only', ['assistant', 'code']))
    const listed = reg.listFor('code').map((d) => d.function.name)
    expect(listed).toContain('owner_only')
    expect(ran(await reg.execute('owner_only', { __workspace: 'code' }, sig()))).toBe(true)
  })
})

describe('the __workspace channel cannot be forged from model output', () => {
  it('Orchestrator strips model-supplied __ keys before injecting its own', () => {
    // Asserted structurally against the real source: the authorization check
    // above is only sound because a model cannot set `__workspace` itself. If
    // this stripping is ever removed, a prompt-injected message could name any
    // workspace and re-open the hole, so it is pinned here next to the check
    // that depends on it.
    const src = readFileSync(join(__dirname, '../main/agent/Orchestrator.ts'), 'utf8')
    expect(src).toMatch(/if \(!k\.startsWith\('__'\)\) (?:modelInput|out)\[k\] = v/)
    // …and the injected value comes from the run's own workspace variable.
    expect(src).toContain('attachLegacyContextFields(modelInput, toolCtx)')
    const helpers = readFileSync(join(__dirname, '../main/agent/toolDispatchHelpers.ts'), 'utf8')
    expect(helpers).toContain('__workspace: ctx.workspace')
  })

})
