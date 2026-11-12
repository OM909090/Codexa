import { describe, expect, it } from 'vitest'
import { escapeGitRegex, isSafeGitDate, parseGitSearch } from '@shared/gitSearch'

/** Tuesday 10 Nov 2026, noon, local time. */
const NOW = new Date(2026, 10, 10, 12, 0, 0).getTime()

describe('parseGitSearch — plain language becomes concrete git filters', () => {
  it('turns "last week" into a real since-date and says so', () => {
    const p = parseGitSearch('commits from last week', NOW)
    expect(p.filters.since).toMatch(/^2026-11-03T/)
    expect(p.chips.map((c) => c.label)).toContain('since')
    expect(p.filters.messageTerms).toBeUndefined()
  })

  it('maps bug-fix wording to a message regex', () => {
    const p = parseGitSearch('show commits containing bug fixes', NOW)
    expect(p.filters.messageRegex).toBe('fix|bug|hotfix')
    expect(p.filters.messageTerms).toBeUndefined()
  })

  it('keeps the remaining words as message terms, all of which must match', () => {
    const p = parseGitSearch('changes related to WhatsApp proxy', NOW)
    expect(p.filters.messageTerms).toEqual(['whatsapp', 'proxy'])
  })

  it('expands a modifying phrase into a path glob using the known stem', () => {
    const p = parseGitSearch('commits that modified authentication', NOW)
    expect(p.filters.path).toContain('auth')
    expect(p.filters.path).toContain('**/*')
  })

  it('does not invent an author from an article', () => {
    const p = parseGitSearch('find commits by a particular author', NOW)
    expect(p.filters.author).toBeUndefined()
  })

  it('honours explicit tokens exactly', () => {
    const p = parseGitSearch('path:src/auth.ts since:2026-01-01 msg:"release notes"', NOW)
    expect(p.filters.path).toBe('src/auth.ts')
    expect(p.filters.since).toBe('2026-01-01')
    expect(p.filters.messageTerms).toEqual(['release notes'])
  })

  it('recognises a SHA only when it mixes digits and letters', () => {
    expect(parseGitSearch('a1b2c3d', NOW).sha).toBe('a1b2c3d')
    expect(parseGitSearch('defaced', NOW).sha).toBeUndefined()
  })

  it('reports an empty query as empty', () => {
    expect(parseGitSearch('   ', NOW).empty).toBe(true)
  })
})

describe('git argument safety', () => {
  it('escapes regex metacharacters for --grep and --author', () => {
    expect(escapeGitRegex('a.b')).toBe('a\\.b')
    expect(escapeGitRegex('x(y)*')).toBe('x\\(y\\)\\*')
  })

  it('accepts only plain date expressions', () => {
    expect(isSafeGitDate('2026-01-01')).toBe(true)
    expect(isSafeGitDate('2 weeks ago')).toBe(true)
    expect(isSafeGitDate('2026-01-01; rm -rf /')).toBe(false)
  })
})
