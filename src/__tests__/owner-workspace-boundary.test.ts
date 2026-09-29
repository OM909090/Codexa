import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  OWNER_WORKSPACE_IDS,
  WORKSPACE_IDS,
  isOwnerWorkspace,
  isWorkspaceId,
  parseSessionWorkspace,
  sessionBelongsToWorkspace,
  sessionIdFromScopeKey,
  type WorkspaceId
} from '@shared/types'

/**
 * The OWNER/EXTERNAL privacy boundary must have exactly ONE definition.
 *
 * WHY THIS EXISTS: the predicate was previously duplicated as four hand-written
 * lists (`KnowledgeService.contextFor`, `KnowledgeTools.allowsPrivate`,
 * `LongTermProfileService.ownerFacing`, `RecipeService.ownerFacing`) and they had
 * DRIFTED — every one omitted `studio` while `OWNER_WORKSPACE_SCOPES` included
 * it. The Content Studio was therefore trusted enough to receive cross-workspace
 * recall (including per-contact `whatsapp#` scopes) yet not trusted enough to
 * read an owner-private node, so recall behaved differently depending on which
 * gate a call happened to hit.
 *
 * These tests fail if that drift is ever reintroduced.
 */
describe('owner workspace boundary', () => {
  const src = (rel: string): string =>
    readFileSync(path.join(process.cwd(), 'src', rel), 'utf8')

  it('classifies exactly the three owner surfaces', () => {
    expect([...OWNER_WORKSPACE_IDS].sort()).toEqual(['assistant', 'code', 'telegram'])
  })

  it('no longer trusts the retired `studio` label, but still opens its legacy sessions as Assistant sessions', () => {
    // The built-in Content Studio was removed (video editing moved to MCP
    // servers). A bare `studio` value is not a workspace any more, so it fails
    // closed like any other unknown label…
    expect(WORKSPACE_IDS).not.toContain('studio' as WorkspaceId)
    expect(isWorkspaceId('studio')).toBe(false)
    expect(isOwnerWorkspace('studio')).toBe(false)
    // …while a persisted `ws:studio-<uuid>` session keeps its immutable id and
    // resolves to the Assistant, whose scopes its rows were migrated into (DB v31).
    const legacy = 'ws:studio-40f94234-7ab6-40e8-bed7-6045bb6901c6'
    expect(parseSessionWorkspace(legacy)).toBe('assistant')
    expect(sessionBelongsToWorkspace(legacy, 'assistant')).toBe(true)
    expect(sessionIdFromScopeKey(`assistant#${legacy}`)).toBe(legacy)
    // Any other unknown prefix still fails closed.
    expect(parseSessionWorkspace('ws:bogus-1234')).toBeUndefined()
  })

  it('never treats whatsapp as an owner surface', () => {
    // whatsapp is driven by a THIRD PARTY. This is the one row that must never
    // flip: owner-private memory must not be readable from a contact thread.
    expect(isOwnerWorkspace('whatsapp')).toBe(false)
    expect(OWNER_WORKSPACE_IDS).not.toContain('whatsapp' as WorkspaceId)
  })

  it('fails closed on unresolvable input', () => {
    // An untrusted caller that cannot resolve its own workspace must be denied,
    // never silently widened to the whole graph.
    for (const bad of ['', '  ', 'nope', undefined, null]) {
      expect(isOwnerWorkspace(bad as string | undefined | null)).toBe(false)
    }
  })

  it('covers every known workspace (owner ∪ external = all)', () => {
    const owners = WORKSPACE_IDS.filter((w) => isOwnerWorkspace(w))
    const external = WORKSPACE_IDS.filter((w) => !isOwnerWorkspace(w))
    expect(owners.length + external.length).toBe(WORKSPACE_IDS.length)
    expect(external).toEqual(['whatsapp'])
  })

  // ── Anti-drift: no gate may re-hardcode its own owner list ────────────────
  it('no privacy gate hardcodes the owner workspace list', () => {
    const files = [
      'main/knowledge/KnowledgeService.ts',
      'main/agent/tools/builtin/KnowledgeTools.ts',
      'main/memory/LongTermProfileService.ts',
      'main/memory/RecipeService.ts'
    ]
    // The exact shape of the four drifted gates that caused the bug.
    const hardcoded = /===\s*'assistant'\s*\|\|\s*\w+\s*===\s*'code'\s*\|\|\s*\w+\s*===\s*'telegram'/
    for (const rel of files) {
      expect(hardcoded.test(src(rel)), `${rel} re-hardcodes the owner list`).toBe(false)
    }
  })

  it('every privacy gate derives from the shared predicate', () => {
    for (const rel of [
      'main/knowledge/KnowledgeService.ts',
      'main/agent/tools/builtin/KnowledgeTools.ts',
      'main/memory/LongTermProfileService.ts',
      'main/memory/RecipeService.ts'
    ]) {
      expect(src(rel), `${rel} must import the shared owner predicate`).toMatch(
        /isOwnerWorkspace|OWNER_WORKSPACE_IDS/
      )
    }
  })

  /**
   * Recipes are the one subsystem where the privacy gate and the TOOL grant must
   * agree: `RecipeService.ownerFacing` decides who is shown a block whose heading
   * names `run_recipe`, so a workspace shown that block must actually hold the
   * tool. Otherwise the prompt documents a tool the workspace was never offered.
   */
  it('recipe tools are offered to exactly the workspaces shown the recipe block', () => {
    const tools = src('main/agent/tools/builtin/RecipeTools.ts')
    expect(tools).toMatch(/OWNER_WORKSPACE_IDS/)
    expect(/OWNER_WORKSPACES:\s*\(?'assistant'/.test(tools), 'RecipeTools re-hardcodes its list').toBe(false)
  })
})
