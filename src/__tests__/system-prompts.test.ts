import { describe, it, expect } from 'vitest'
import { CONTROLLER_PROMPT, WORKSPACE_BASE_PROMPT, ROLE_PROMPTS, BUILTIN_SKILLS } from '../main/agent/core/SystemPrompts'

describe('SystemPrompts contract', () => {
  it('controller prompt is structured and not vague', () => {
    expect(CONTROLLER_PROMPT).toContain('Strict Rules')
    expect(CONTROLLER_PROMPT).toContain('Response Format')
    expect(CONTROLLER_PROMPT.toLowerCase()).toContain('honesty')
    // Must tell the model to say "I can\'t" when it can\'t.
    expect(CONTROLLER_PROMPT.toLowerCase()).toMatch(/i (can'?t|cannot)/)
  })

  it('workspace base prompt has depth-first discipline', () => {
    expect(WORKSPACE_BASE_PROMPT).toContain('Depth-First Discipline')
    expect(WORKSPACE_BASE_PROMPT).toContain('Tool-Selection Decision Tree')
    expect(WORKSPACE_BASE_PROMPT).toContain('Honesty Rules')
    expect(WORKSPACE_BASE_PROMPT).toContain('Response Format Contract')
  })

  it('workspace base prompt enforces "investigate before answering"', () => {
    expect(WORKSPACE_BASE_PROMPT.toLowerCase()).toContain('investigate')
    expect(WORKSPACE_BASE_PROMPT.toLowerCase()).toContain('never fabricate')
  })

  it('every role prompt is non-empty and has a workflow', () => {
    for (const [role, prompt] of Object.entries(ROLE_PROMPTS)) {
      expect(prompt.length, `${role} prompt too short`).toBeGreaterThan(60)
      // Each role prompt should describe its responsibility + structure
      expect(prompt.toLowerCase(), `${role} should mention its role`).toMatch(/role|sub-agent/)
    }
  })

  it('coder prompt requires read_file + diagnostics + tests', () => {
    expect(ROLE_PROMPTS.coder).toContain('read_file')
    expect(ROLE_PROMPTS.coder).toContain('get_diagnostics')
    expect(ROLE_PROMPTS.coder).toContain('run_tests')
  })

  it('researcher prompt requires web_search + fetch_page + citations', () => {
    expect(ROLE_PROMPTS.researcher).toContain('web_search')
    expect(ROLE_PROMPTS.researcher).toContain('fetch_page')
    expect(ROLE_PROMPTS.researcher.toLowerCase()).toContain('source')
  })

  it('built-in skills cover code + research workspaces', () => {
    expect(BUILTIN_SKILLS.find((s) => s.name === 'safe-edits')).toBeDefined()
    expect(BUILTIN_SKILLS.find((s) => s.name === 'plan-first')).toBeDefined()
    expect(BUILTIN_SKILLS.find((s) => s.name === 'depth-first-research')).toBeDefined()
  })
})
