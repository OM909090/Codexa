import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  COMPUTER_USE_SKILL_MARKDOWN,
  COMPUTER_USE_SKILL_NAME,
  COMPUTER_USE_SKILL_SLUG,
  installComputerUseSkill
} from '../main/system/computerUseSkill'
import { scanSkillsDir } from '../main/marketplace/skillSources'

/**
 * The "Computer Use" playbook has to be DISCOVERABLE, not merely present: the
 * system prompt and `computer_use_start` tell the model to `load_skill "Computer
 * Use"`, and `load_skill` only finds a skill the scanner indexed under that
 * exact name. This test runs the app's own scanner over a real directory the
 * installer wrote, so a frontmatter or path change that would silently orphan
 * the playbook fails here instead of in a session.
 */
describe('Computer Use skill — install and discovery', () => {
  const dirs: string[] = []

  const tempRoot = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'codexa-skills-'))
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('writes a SKILL.md the scanner discovers under the name load_skill is told to use', async () => {
    const root = tempRoot()
    const res = installComputerUseSkill(root)
    expect(res.written).toBe(true)
    expect(res.path).toBe(join(root, COMPUTER_USE_SKILL_SLUG, 'SKILL.md'))

    const discovered = await scanSkillsDir(root, 'Local')
    const hit = discovered.find((s) => s.name === COMPUTER_USE_SKILL_NAME)
    expect(hit).toBeDefined()
    expect(hit?.slug).toBe(COMPUTER_USE_SKILL_SLUG)
    // The scanner strips the frontmatter into `doc` and keeps the prose in `body`.
    expect(hit?.doc.hadFrontmatter).toBe(true)
    expect(hit?.doc.name).toBe(COMPUTER_USE_SKILL_NAME)
    expect(hit?.body).toContain('# Computer Use')
    expect(hit?.body).toBe(COMPUTER_USE_SKILL_MARKDOWN.split('---').slice(2).join('---').trim())
    // The index shows a one-line summary, so the frontmatter needs a description.
    expect(hit?.summary.length ?? 0).toBeGreaterThan(20)
  })

  it('does not rewrite the file when the content is unchanged', () => {
    const root = tempRoot()
    expect(installComputerUseSkill(root).written).toBe(true)
    expect(installComputerUseSkill(root).written).toBe(false)
  })

  it('repairs a tampered or truncated file on the next install', () => {
    const root = tempRoot()
    const res = installComputerUseSkill(root)
    const file = res.path
    // Simulate a bad write (or a user edit that breaks the frontmatter).
    writeFileSync(file, 'garbage', 'utf8')
    expect(installComputerUseSkill(root).written).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(COMPUTER_USE_SKILL_MARKDOWN)
  })

  it('leaves a second skill in the same root alone', async () => {
    const root = tempRoot()
    installComputerUseSkill(root)
    const other = join(root, 'other-skill')
    mkdirSync(other, { recursive: true })
    writeFileSync(
      join(other, 'SKILL.md'),
      '---\nname: Other Skill\ndescription: another one\n---\nbody\n',
      'utf8'
    )
    const discovered = await scanSkillsDir(root, 'Local')
    expect(discovered.map((s) => s.name).sort()).toEqual(['Computer Use', 'Other Skill'])
  })
})
