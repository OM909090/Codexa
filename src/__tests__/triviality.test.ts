/**
 * Trivial-turn detection (the token-bloat fix): a bare greeting must be
 * recognized so the caller can skip the retrieval memory blocks + ship only the
 * core tool set, while ANY real request stays "not trivial" (full tools + full
 * memory). Also verifies ContextAssembler actually SKIPS gathering the
 * knowledge/experience/skill blocks on a trivial turn (no wasted SQLite work),
 * and still gathers them for a real request.
 */
import { describe, it, expect, vi } from 'vitest'
import { isTrivialTurn, CORE_TOOL_NAMES } from '../main/agent/context/triviality'
import { ContextAssembler } from '../main/agent/context/ContextAssembler'

describe('isTrivialTurn', () => {
  it('flags bare greetings / acknowledgements / smalltalk as trivial', () => {
    for (const p of [
      'hi', 'Hello', 'hey', 'yo', 'sup', 'hiya', 'howdy',
      'thanks', 'thank you so much', 'ty', 'cheers',
      'ok', 'okay', 'cool', 'nice', 'great', 'perfect', 'got it',
      'good morning', 'good evening', 'hey there', 'hi Codexa',
      'how are you', "what's up", 'are you there', 'you up?', 'ok thanks',
      'yes', 'no', 'yep', 'nope', 'sounds good', 'will do'
    ]) {
      expect(isTrivialTurn(p), `expected trivial: "${p}"`).toBe(true)
    }
  })

  it('treats any real request/question as NOT trivial (full tools + memory)', () => {
    for (const p of [
      'fix the bug', 'open chrome', 'read file src/index.ts', 'run npm test',
      'search the web for rust async', 'create a pdf of the report',
      'what is the capital of France', 'help me debug this crash',
      'refactor the auth module and add tests', 'summarize this repo',
      'click the submit button', 'send John a whatsapp message',
      'https://example.com', 'src/main/index.ts', 'ls -la', 'git status',
      'hi there, can you open chrome for me', // long greeting-prefixed request
      'why is my build failing'
    ]) {
      expect(isTrivialTurn(p), `expected NOT trivial: "${p}"`).toBe(false)
    }
  })

  it('handles empty / whitespace / overlong input safely', () => {
    expect(isTrivialTurn('')).toBe(false)
    expect(isTrivialTurn('   ')).toBe(false)
    expect(isTrivialTurn('hi '.repeat(20))).toBe(false) // too long / too many words
  })

  it('CORE_TOOL_NAMES is the lightweight set and EXCLUDES heavy surfaces', () => {
    for (const name of ['read_file', 'list_dir', 'search_files', 'run_command', 'parallel_web_search', 'search_knowledge', 'remember']) {
      expect(CORE_TOOL_NAMES.has(name), `core should include ${name}`).toBe(true)
    }
    for (const name of ['desktop_click', 'desktop_screenshot', 'browser_navigate', 'whatsapp_send_message', 'telegram_send_media', 'run_swarm', 'spawn_subagents', 'create_pdf', 'say']) {
      expect(CORE_TOOL_NAMES.has(name), `core should EXCLUDE ${name}`).toBe(false)
    }
  })
})

// ── ContextAssembler skips retrieval gather on trivial turns ─────────────────

function makeAssembler() {
  const knowledge = { contextFor: vi.fn(() => 'KNOWLEDGE: durable facts') }
  const episodes = { experienceFor: vi.fn(() => 'EXPERIENCE: past runs') }
  const identity = { contextFor: vi.fn(() => 'OWNER: a developer') }
  const getSkillContext = vi.fn(() => 'SKILL: playbook')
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
      getSkillContext
    }
  )
  return { assembler, knowledge, episodes, identity, getSkillContext }
}

const assembleInput = (prompt: string) => ({
  workspace: 'assistant' as const,
  memKey: 'assistant',
  prompt,
  voice: false,
  island: false,
  voiceTurn: false,
  signal: new AbortController().signal
})

describe('ContextAssembler — trivial turns skip retrieval gathering', () => {
  it('does NOT gather knowledge/experience/skill on a trivial "hi" (identity still gathered)', async () => {
    const { assembler, knowledge, episodes, identity, getSkillContext } = makeAssembler()
    await assembler.assemble(assembleInput('hi'))
    expect(knowledge.contextFor).not.toHaveBeenCalled()
    expect(episodes.experienceFor).not.toHaveBeenCalled()
    expect(getSkillContext).not.toHaveBeenCalled()
    // Identity (who you serve) is cheap + always gathered.
    expect(identity.contextFor).toHaveBeenCalledTimes(1)
  })

  it('gathers all blocks for a real request', async () => {
    const { assembler, knowledge, episodes, identity, getSkillContext } = makeAssembler()
    await assembler.assemble(assembleInput('refactor the auth module and add tests'))
    expect(knowledge.contextFor).toHaveBeenCalledTimes(1)
    expect(episodes.experienceFor).toHaveBeenCalledTimes(1)
    expect(getSkillContext).toHaveBeenCalledTimes(1)
    expect(identity.contextFor).toHaveBeenCalledTimes(1)
  })
})
