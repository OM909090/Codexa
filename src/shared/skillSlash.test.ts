import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applySlashSelection,
  buildSlashCatalog,
  detectSlashQuery,
  extractSlashMentions,
  filterSlashSuggestions,
  normalizeSlashKey,
  resolveSlashReferences,
  toSlashSlug,
  type SlashSkillRecord
} from './skillSlash'

const SAMPLE_SKILLS: SlashSkillRecord[] = [
  {
    id: 'sk-1',
    name: 'linkedin-post-writer',
    summary: 'Draft high-retention LinkedIn posts with hooks',
    category: 'Social Media',
    topics: ['linkedin', 'copywriting']
  },
  {
    id: 'sk-2',
    name: 'reels-script',
    summary: 'Write short-form Instagram reels scripts',
    category: 'Social Media',
    topics: ['instagram', 'video']
  },
  {
    id: 'sk-3',
    name: 'cold-email-outreach',
    summary: 'Personalized outbound email sequences',
    category: 'sales_ops',
    topics: ['email', 'b2b']
  },
  {
    id: 'sk-4',
    name: 'pr-review-checklist',
    summary: 'Thorough code review checklist for TypeScript PRs',
    category: 'Engineering',
    topics: ['git', 'typescript']
  },
  {
    id: 'sk-5',
    name: 'sql-query-tuning',
    summary: 'Optimize slow PostgreSQL queries and indexes',
    category: 'Engineering',
    topics: ['postgres', 'performance']
  }
]

test('toSlashSlug preserves underscores and collapses spaces/punctuation', () => {
  assert.equal(toSlashSlug('Social Media'), 'social-media')
  assert.equal(toSlashSlug('sales_ops'), 'sales_ops')
  assert.equal(toSlashSlug('/linkedin-post-writer'), 'linkedin-post-writer')
  assert.equal(toSlashSlug('  My  Custom / Cat!  '), 'my-custom-cat')
  assert.equal(toSlashSlug(''), 'skill')
})

test('normalizeSlashKey treats spaces, hyphens, and underscores identically', () => {
  assert.equal(normalizeSlashKey('Social Media'), 'social-media')
  assert.equal(normalizeSlashKey('/social_media'), 'social-media')
  assert.equal(normalizeSlashKey('social-media'), 'social-media')
  assert.equal(normalizeSlashKey('/sales_ops'), 'sales-ops')
  assert.equal(normalizeSlashKey('Sales Ops'), 'sales-ops')
})

test('detectSlashQuery triggers at start, after whitespace, or after opening bracket', () => {
  assert.deepEqual(detectSlashQuery('/', 1), { fragment: '', start: 0, end: 1 })
  assert.deepEqual(detectSlashQuery('/soc', 4), { fragment: 'soc', start: 0, end: 4 })
  assert.deepEqual(detectSlashQuery('please use /sales_op', 20), { fragment: 'sales_op', start: 11, end: 20 })
  assert.deepEqual(detectSlashQuery('use (/eng', 9), { fragment: 'eng', start: 5, end: 9 })
  assert.deepEqual(detectSlashQuery('line1\n/reel', 11), { fragment: 'reel', start: 6, end: 11 })

  // Mid-text caret editing an earlier slash token
  assert.deepEqual(detectSlashQuery('use /soc for my launch', 8), { fragment: 'soc', start: 4, end: 8 })
})

test('detectSlashQuery ignores URLs, file paths, and completed tokens after spaces', () => {
  assert.equal(detectSlashQuery('https://example.com', 19), null)
  assert.equal(detectSlashQuery('https://example.com/path', 24), null)
  assert.equal(detectSlashQuery('check src/main/index.ts', 23), null)
  assert.equal(detectSlashQuery('check /usr/local/bin', 20), null)
  assert.equal(detectSlashQuery('/social-media write a post', 26), null)
  assert.equal(detectSlashQuery('hello world', 11), null)
})

test('applySlashSelection inserts /slug cleanly at end or middle without double spaces', () => {
  const m1 = detectSlashQuery('Use /soc', 8)!
  assert.deepEqual(applySlashSelection('Use /soc', m1, 'social-media'), {
    nextText: 'Use /social-media ',
    nextCaret: 18
  })

  // Existing space after caret should not be doubled
  const m2 = detectSlashQuery('Use /soc for launch', 8)!
  assert.deepEqual(applySlashSelection('Use /soc for launch', m2, 'social-media'), {
    nextText: 'Use /social-media for launch',
    nextCaret: 17
  })

  // Underscore category slug preserved
  const m3 = detectSlashQuery('/', 1)!
  assert.deepEqual(applySlashSelection('/', m3, 'sales_ops'), {
    nextText: '/sales_ops ',
    nextCaret: 11
  })
})

test('extractSlashMentions extracts valid mentions and ignores paths and URLs', () => {
  assert.deepEqual(
    extractSlashMentions('/social_media and /pr-review-checklist, check https://site.com/foo and /usr/bin/env'),
    ['social_media', 'pr-review-checklist']
  )
  // Deduplicates by normalized key preserving first-seen form
  assert.deepEqual(
    extractSlashMentions('/social_media then /social-media then (/Engineering).'),
    ['social_media', 'Engineering']
  )
})

test('buildSlashCatalog and filterSlashSuggestions return ALL decks and ALL skills on empty query', () => {
  const catalog = buildSlashCatalog(SAMPLE_SKILLS)
  assert.equal(catalog.categories.length, 3)
  assert.equal(catalog.skills.length, 5)

  // Empty fragment ("/") shows every category deck followed by every individual skill
  const allOnSlash = filterSlashSuggestions(catalog, '', 'all')
  assert.equal(allOnSlash.length, 8)
  assert.deepEqual(
    allOnSlash.slice(0, 3).map((x) => x.kind),
    ['category', 'category', 'category']
  )
  assert.deepEqual(
    allOnSlash.slice(3).map((x) => x.kind),
    ['skill', 'skill', 'skill', 'skill', 'skill']
  )

  // Filter modes narrow to decks only or skills only
  const decksOnly = filterSlashSuggestions(catalog, '', 'categories')
  assert.equal(decksOnly.length, 3)
  assert.ok(decksOnly.every((i) => i.kind === 'category'))

  const skillsOnly = filterSlashSuggestions(catalog, '', 'skills')
  assert.equal(skillsOnly.length, 5)
  assert.ok(skillsOnly.every((i) => i.kind === 'skill'))
})

test('filterSlashSuggestions ranks exact category & skill matches first and supports underscore/hyphen variants', () => {
  const catalog = buildSlashCatalog(SAMPLE_SKILLS)

  const socialMatches = filterSlashSuggestions(catalog, 'social_med', 'all')
  assert.ok(socialMatches.length >= 1)
  assert.equal(socialMatches[0]?.kind, 'category')
  assert.equal(socialMatches[0]?.slug, 'social-media')

  const skillMatches = filterSlashSuggestions(catalog, 'reels', 'all')
  assert.ok(skillMatches.length >= 1)
  assert.equal(skillMatches[0]?.kind, 'skill')
  assert.equal(skillMatches[0]?.slug, 'reels-script')

  const salesMatches = filterSlashSuggestions(catalog, 'sales-ops', 'all')
  assert.equal(salesMatches[0]?.kind, 'category')
  assert.equal(salesMatches[0]?.slug, 'sales_ops')

  assert.deepEqual(filterSlashSuggestions(catalog, 'nonexistent_xyz', 'all'), [])
})

test('resolveSlashReferences resolves categories, individual skills, and ignores unknown commands', () => {
  const res = resolveSlashReferences(
    SAMPLE_SKILLS,
    '/model /social_media and /sql-query-tuning please check /etc/hosts'
  )

  assert.equal(res.explicitCategories.length, 1)
  assert.equal(res.explicitCategories[0]?.category, 'Social Media')
  assert.deepEqual(
    res.explicitCategories[0]?.skills.map((s) => s.name),
    ['linkedin-post-writer', 'reels-script']
  )

  assert.equal(res.explicitSkills.length, 1)
  assert.equal(res.explicitSkills[0]?.skill.name, 'sql-query-tuning')
})
