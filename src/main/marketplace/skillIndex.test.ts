import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EXPLICIT_SKILL_BLOCK_MAX_CHARS,
  EXPLICIT_SKILL_HEADING,
  SKILL_BLOCK_MAX_CHARS,
  isExplicitSkillBlock,
  rankSkills,
  renderCategoryDeck,
  renderSkillIndex,
  type SkillEntry
} from './skillIndex'
import { budgetVolatileBlocks } from '../agent/context/volatileBudget'
import type { ITokenService } from '../provider/TokenService'

const MOCK_TOKENS: ITokenService = {
  countText: (t: string) => Math.ceil(t.length / 4)
} as unknown as ITokenService

const ENTRIES: SkillEntry[] = [
  {
    id: 's1',
    name: 'linkedin-post-writer',
    summary: 'Draft high-retention LinkedIn posts',
    category: 'Social Media',
    topics: ['linkedin', 'copywriting']
  },
  {
    id: 's2',
    name: 'reels-script',
    summary: 'Write short-form Instagram reels scripts',
    category: 'Social Media',
    topics: ['instagram', 'video']
  },
  {
    id: 's3',
    name: 'x-thread-builder',
    summary: 'Structure punchy multi-tweet threads',
    category: 'Social Media',
    topics: ['twitter', 'threads']
  },
  {
    id: 's4',
    name: 'cold-email-outreach',
    summary: 'Outbound email sequences',
    category: 'sales_ops',
    topics: ['sales', 'email']
  },
  {
    id: 's5',
    name: 'pr-review-checklist',
    summary: 'Code review checklist for TypeScript',
    category: 'Engineering',
    topics: ['typescript', 'review']
  }
]

test('renderSkillIndex preserves compact default behavior when no slash reference matches', () => {
  const block = renderSkillIndex(ENTRIES, 'Write an Instagram reel script for our launch')
  assert.ok(block.includes('## Installed skills'))
  assert.ok(!isExplicitSkillBlock(block))
  assert.ok(block.includes('reels-script'))
  assert.ok(block.length <= SKILL_BLOCK_MAX_CHARS)
})

test('renderSkillIndex emits explicit category deck when user types /category_name', () => {
  const block = renderSkillIndex(ENTRIES, '/social_media plan my content calendar for next week')
  assert.ok(isExplicitSkillBlock(block))
  assert.ok(block.includes(EXPLICIT_SKILL_HEADING))
  assert.ok(block.includes('Skill deck "Social Media" (3 skills)'))
  assert.ok(block.includes('linkedin-post-writer'))
  assert.ok(block.includes('reels-script'))
  assert.ok(block.includes('x-thread-builder'))
  assert.ok(block.includes('load_skill'))
  assert.ok(block.length <= EXPLICIT_SKILL_BLOCK_MAX_CHARS)
})

test('renderSkillIndex emits explicit skill directive when user types /skill-name', () => {
  const block = renderSkillIndex(ENTRIES, 'Please review this diff using /pr-review-checklist')
  assert.ok(isExplicitSkillBlock(block))
  assert.ok(block.includes('/pr-review-checklist → Skill "pr-review-checklist" [Engineering]'))
})

test('renderSkillIndex supports mixing a category deck and an individual skill in one prompt', () => {
  const block = renderSkillIndex(ENTRIES, '/sales_ops and /linkedin-post-writer launch campaign')
  assert.ok(isExplicitSkillBlock(block))
  assert.ok(block.includes('Skill deck "sales_ops" (1 skill)'))
  assert.ok(block.includes('cold-email-outreach'))
  assert.ok(block.includes('Skill "linkedin-post-writer" [Social Media]'))
})

test('renderSkillIndex ignores non-skill slash commands like /model or filesystem paths', () => {
  const block = renderSkillIndex(ENTRIES, '/model check /usr/local/bin/node')
  assert.ok(!isExplicitSkillBlock(block))
})

test('renderCategoryDeck lists all skills in a category with parallel load_skill guidance', () => {
  const social = ENTRIES.filter((e) => e.category === 'Social Media')
  const deck = renderCategoryDeck('Social Media', social)
  assert.ok(deck.includes('Skill deck "Social Media" (3 skills)'))
  assert.ok(deck.includes('- linkedin-post-writer — Draft high-retention LinkedIn posts'))
  assert.ok(deck.includes('- reels-script — Write short-form Instagram reels scripts'))
  assert.ok(deck.includes('- x-thread-builder — Structure punchy multi-tweet threads'))
})

test('rankSkills boosts exact normalized category and skill matches', () => {
  const hits = rankSkills(ENTRIES, '/sales_ops')
  assert.equal(hits[0]?.entry.name, 'cold-email-outreach')

  const skillHits = rankSkills(ENTRIES, '/pr-review-checklist')
  assert.equal(skillHits[0]?.entry.name, 'pr-review-checklist')
})

test('budgetVolatileBlocks guarantees explicit /slash skill block even under tight token budget', () => {
  const explicitBlock = renderSkillIndex(ENTRIES, '/social_media plan posts')
  assert.ok(isExplicitSkillBlock(explicitBlock))

  // Tight budget that cannot fit knowledge + skill; non-guaranteed skill would be dropped,
  // but guaranteed: true ensures explicit user /slash selection always survives.
  const hugeDigest = 'x'.repeat(8000)
  const droppedWhenUnmarked = budgetVolatileBlocks(
    [
      { kind: 'identity', text: 'owner profile' },
      { kind: 'digest', text: hugeDigest },
      { kind: 'skill', text: explicitBlock, guaranteed: false }
    ],
    200,
    MOCK_TOKENS
  )
  assert.equal(droppedWhenUnmarked.has('skill'), false)

  const keptWhenGuaranteed = budgetVolatileBlocks(
    [
      { kind: 'identity', text: 'owner profile' },
      { kind: 'digest', text: hugeDigest },
      { kind: 'skill', text: explicitBlock, guaranteed: isExplicitSkillBlock(explicitBlock) }
    ],
    200,
    MOCK_TOKENS
  )
  assert.equal(keptWhenGuaranteed.has('skill'), true)
})
