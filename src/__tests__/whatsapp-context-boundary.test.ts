/**
 * WhatsApp context boundary — the external (contact-driven) workspace must not
 * receive owner-derived volatile blocks.
 *
 * The `whatsapp` surface is driven by THIRD-PARTY contacts, so Codexa keeps its
 * privacy boundary there: identity is scoped to `whatsapp#<jid>`, knowledge /
 * memory / episodes resolve under the same per-contact scope, and the owner
 * book never opens. The owner's personal workbench blocks ("how you work"
 * profile, installed skill playbooks, saved recipes) had no business in a
 * contact's prompt at all — they are now skipped on the external surface.
 *
 * An owner-relayed WhatsApp turn (`ownerRelay: true`) is treated as the
 * assistant workspace, so it KEEPS the owner workbench. Other workspaces keep
 * their normal behaviour.
 */
import { describe, it, expect, vi } from 'vitest'
import { ContextAssembler } from '../main/agent/context/ContextAssembler'

function makeAssembler() {
  const knowledge = { contextFor: vi.fn((_a: string, _b: string, _c?: string, _d?: unknown) => 'KNOWLEDGE: scoped recall') }
  const episodes = { experienceFor: vi.fn((_a: string, _b: string, _c?: string, _d?: unknown) => 'EXPERIENCE: past runs') }
  const identity = {
    contextFor: vi.fn((_a: string, _b: string) => 'IDENTITY: contact context'),
    getProfile: vi.fn((_scope: string) => ({ scope: 'whatsapp#123@s.whatsapp.net', name: 'Ravi', relation: 'a friend from IIT' })),
    listMemories: vi.fn((_scope?: string) => [
      { id: 'm1', text: 'Prefers async updates; no calls after 9pm', label: 'preference', scope: 'whatsapp#123@s.whatsapp.net', createdAt: 1 }
    ]),
    getOwner: vi.fn(() => ({ name: 'Om', callMe: 'Om', about: 'owner private about' })),
    updateProfile: vi.fn(),
    addMemory: vi.fn(),
    removeMemory: vi.fn(),
    forget: vi.fn(),
    renderMemoryBookIndex: vi.fn(() => ''),
    bootstrap: vi.fn(() => null)
  }
  const getSkillContext = vi.fn((_ws: string, _prompt: string) => 'SKILL: playbook')
  const getProfileContext = vi.fn((_ws: string) => 'PROFILE: owner style')
  const getRecipeContext = vi.fn((_ws: string) => 'RECIPE: saved procedures')
  const memory = {
    digest: vi.fn(() => ''),
    recall: vi.fn(() => []),
    compactToTokenBudget: vi.fn(() => ({ compactedMessages: 0, estimatedTokens: 0 }))
  }
  const provider = { modelVision: () => 'no', contextWindowFor: () => 200_000 }
  const assembler = new ContextAssembler(
    provider as unknown as ConstructorParameters<typeof ContextAssembler>[0],
    {
      memory: memory as never,
      identity: identity as never,
      knowledge: knowledge as never,
      episodes: episodes as never,
      getSkillContext,
      getProfileContext,
      getRecipeContext
    }
  )
  return {
    assembler,
    knowledge,
    episodes,
    identity,
    getSkillContext,
    getProfileContext,
    getRecipeContext
  }
}

const assembleInput = (workspace: string, ownerRelay = false) => ({
  workspace: workspace as 'whatsapp' | 'assistant',
  memKey: workspace === 'whatsapp' ? 'whatsapp#123@s.whatsapp.net' : 'assistant',
  prompt: 'summarize the invoice in this thread and tell me the due date',
  voice: false,
  island: false,
  voiceTurn: false,
  ...(ownerRelay ? { ownerRelay: true } : {}),
  signal: new AbortController().signal
})

describe('ContextAssembler — WhatsApp external surface boundary', () => {
  it('does NOT gather owner workbench blocks (profile/skill/recipe) on a contact turn', async () => {
    const { assembler, getProfileContext, getSkillContext, getRecipeContext } = makeAssembler()
    await assembler.assemble(assembleInput('whatsapp'))
    expect(getProfileContext).not.toHaveBeenCalled()
    expect(getSkillContext).not.toHaveBeenCalled()
    expect(getRecipeContext).not.toHaveBeenCalled()
  })

  it('still gathers contact-scoped blocks under the WhatsApp wall (identity/knowledge/episodes)', async () => {
    const { assembler, knowledge, episodes, identity } = makeAssembler()
    await assembler.assemble(assembleInput('whatsapp'))
    expect(identity.contextFor).toHaveBeenCalledTimes(1)
    expect(identity.contextFor).toHaveBeenCalledWith('whatsapp#123@s.whatsapp.net', 'whatsapp')
    expect(knowledge.contextFor).toHaveBeenCalledTimes(1)
    expect(knowledge.contextFor.mock.calls[0]?.[0]).toBe('whatsapp#123@s.whatsapp.net')
    expect(knowledge.contextFor.mock.calls[0]?.[1]).toBe('whatsapp')
    expect(episodes.experienceFor).toHaveBeenCalledTimes(1)
    expect(episodes.experienceFor.mock.calls[0]?.[0]).toBe('whatsapp#123@s.whatsapp.net')
    expect(episodes.experienceFor.mock.calls[0]?.[1]).toBe('whatsapp')
  })

  it('owner-relayed WhatsApp turns KEEP the owner workbench and run as assistant', async () => {
    const { assembler, getProfileContext, getSkillContext, getRecipeContext, identity, knowledge } =
      makeAssembler()
    await assembler.assemble(assembleInput('whatsapp', true))
    expect(getProfileContext).toHaveBeenCalledTimes(1)
    expect(getProfileContext).toHaveBeenCalledWith('assistant')
    expect(getSkillContext).toHaveBeenCalledTimes(1)
    expect(getSkillContext.mock.calls[0]?.[0]).toBe('assistant')
    expect(getRecipeContext).toHaveBeenCalledTimes(1)
    expect(getRecipeContext).toHaveBeenCalledWith('assistant')
    expect(identity.contextFor).toHaveBeenCalledWith('whatsapp#123@s.whatsapp.net', 'assistant')
    expect(knowledge.contextFor.mock.calls[0]?.[1]).toBe('assistant')
  })

  it('assistant workspace is unaffected (gathers all blocks)', async () => {
    const { assembler, getProfileContext, getSkillContext, getRecipeContext, knowledge, episodes, identity } =
      makeAssembler()
    await assembler.assemble(assembleInput('assistant'))
    expect(getProfileContext).toHaveBeenCalledTimes(1)
    expect(getProfileContext).toHaveBeenCalledWith('assistant')
    expect(getSkillContext).toHaveBeenCalledTimes(1)
    expect(getSkillContext.mock.calls[0]?.[0]).toBe('assistant')
    expect(getRecipeContext).toHaveBeenCalledTimes(1)
    expect(getRecipeContext).toHaveBeenCalledWith('assistant')
    expect(knowledge.contextFor).toHaveBeenCalledTimes(1)
    expect(episodes.experienceFor).toHaveBeenCalledTimes(1)
    expect(identity.contextFor).toHaveBeenCalledTimes(1)
  })
})
describe('ContextAssembler — dossier gates', () => {
  it('injects the per-contact dossier on the external surface and excludes owner about', async () => {
    const { assembler } = makeAssembler()
    const prompt = await assembler.assemble(assembleInput('whatsapp'))
    const full = prompt.systemMessages.map((m: { content: unknown }) => String((m as { content: unknown }).content ?? '')).join('\n')
    // Dossier names the counterparty they were talking to
    expect(full).toMatch(/Ravi/i)
    // Owner's own about/private text MUST NEVER appear on this surface
    expect(full).not.toMatch(/owner private about/i)
  })
  it('owner-relayed WhatsApp treats the turn as assistant (owner context allowed, contact dossier suppressed)', async () => {
    const { assembler } = makeAssembler()
    const prompt = await assembler.assemble(assembleInput('whatsapp', true))
    const full = prompt.systemMessages.map((m: { content: unknown }) => String((m as { content: unknown }).content ?? '')).join('\n')
    // Owner-relayed = OWNER acts; assistant scope. The dossier block (gated by externalSurface) never fires,
    // so the DM contact's record does not appear, and the owner context is allowed in.
    // The dossier block is omitted on relayed turns (owner is acting, not the contact).
    expect(full).not.toMatch(/Ravi/i)
    // Assistant/owner-relayed still renders the identity/plan/knowledge surfaces — not silently dropped.
    expect(full.length).toBeGreaterThan(1000)
  })
})
