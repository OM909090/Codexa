import type { Tool } from '../../types'
import { KG_NODE_TYPES, WORKSPACE_IDS, isOwnerWorkspace, type WorkspaceId } from '@shared/types'
import type { IKnowledgeGateway, RecallItem, RecallStore, ToolResult } from '../../../contracts'
import { firstError, readEnum, readEnumList, readInt, readString } from '../toolInput'

/**
 * The `recall` tool — the agent's single door to every memory tier.
 *
 * `search_knowledge` reaches the knowledge graph and nothing else. The other
 * three persistent tiers (episodic experience, procedural recipes, the long-term
 * profile) were PUSH-only: they rendered a block into the system prompt and were
 * otherwise unreachable, so anything that missed the token budget was invisible
 * to the agent no matter how directly it was asked. This tool makes them
 * PULLABLE, and returns one list ranked on a scale that is comparable across
 * stores (see `fuse.ts`).
 *
 * `search_knowledge` stays exactly as it was — it remains the right call when the
 * agent specifically wants graph nodes with `type` filtering and followable ids.
 */

/** Same fail-closed workspace resolution the knowledge tools use. */
function callerWorkspace(input: Record<string, unknown>): WorkspaceId | undefined {
  const ws = String(input.__workspace ?? input.__scope ?? '')
  return WORKSPACE_IDS.find((w) => w === ws)
}

const STORE_LABEL: Record<RecallStore, string> = {
  knowledge: 'knowledge',
  experience: 'experience',
  recipe: 'recipe',
  profile: 'profile'
}

/** Human-readable store tag: `[knowledge:tool]`, `[experience]`, `[profile:command]`. */
function tag(item: RecallItem): string {
  const base = STORE_LABEL[item.store]
  // Don't repeat the store name as its own kind (`[recipe:recipe]`).
  return item.kind && item.kind !== base ? `[${base}:${item.kind}]` : `[${base}]`
}

function renderItem(item: RecallItem): string {
  const summary = (item.summary ?? '').trim().replace(/\s+/g, ' ')
  const clipped = summary.length > 180 ? `${summary.slice(0, 177)}…` : summary
  const also = item.alsoIn && item.alsoIn.length > 0 ? ` [also in: ${item.alsoIn.join(', ')}]` : ''
  const parts = [`- ${tag(item)} ${item.name}`]
  if (clipped) parts.push(` — ${clipped}`)
  if (item.evidence) parts.push(`  ${item.evidence}`)
  if (also) parts.push(also)
  return parts.join('')
}

const VALID_STORES: readonly RecallStore[] = ['knowledge', 'experience', 'recipe', 'profile']

/** Longest query worth embedding — beyond this the caller is pasting, not asking. */
const MAX_QUERY_CHARS = 2000

export function createRecallTools(gateway: IKnowledgeGateway): Tool[] {
  const recall: Tool = {
    name: 'recall',
    description:
      'Search ALL of your long-term memory at once and get one ranked list: your KNOWLEDGE GRAPH (people, ' +
      'decisions, preferences, projects, files, tools), your EXPERIENCE (past tasks you ran — what worked and ' +
      'what failed), your RECIPES (saved step-by-step procedures) and your PROFILE (the commands and coding ' +
      'style the owner actually uses). WHEN: start here for any "have I done / do I know / how do we usually do ' +
      'this" question — it is the only way to reach experience, recipes and profile, which are otherwise ' +
      'invisible unless they happened to fit in this turn\'s context. Use search_knowledge instead when you ' +
      'specifically want graph nodes of one type. RECALL only; remember_* and save_recipe write. RETURNS: lines ' +
      'like "[knowledge:tool] kokoro — local TTS (id: n1 · conf 0.80 · stale 20d)" or "[experience] set up ' +
      'voice (episode · FAILED · 12d)". WEIGH the evidence: `conf` is how established a fact is, `stale Nd` ' +
      'means it has outlived the shelf life of its kind and must be re-checked against the real source before ' +
      'you act on it, `×N` is corroboration, and "also in" means two independent tiers agree. Call ' +
      'knowledge_neighbors(id) on any knowledge result to see its relationships and where it came from.',
    workspaces: 'all',
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are trying to recall (topic, name, goal, keywords).' },
        stores: {
          type: 'array',
          items: { type: 'string', enum: [...VALID_STORES] },
          description:
            'Optional: restrict to some of knowledge | experience | recipe | profile. Omit to search all four ' +
            '(recommended — you usually do not know which tier holds the answer). Send a real array; an ' +
            'unrecognized store name is an error rather than a silently widened search.'
        },
        type: {
          type: 'string',
          enum: [...KG_NODE_TYPES],
          description:
            'Optional filter for the knowledge-graph leg only: ' +
            KG_NODE_TYPES.join(' | ') +
            '. An unrecognized value is an error, not a silent no-op.'
        },
        limit: { type: 'number', description: 'Max results to return (default 8, max 20).' }
      },
      required: ['query']
    },
    async run(input): Promise<ToolResult> {
      // Fail-CLOSED argument reads. `stores` and `type` NARROW the search, so a
      // value that cannot be understood must not fall back to "no restriction":
      // the old comma-split turned the common `stores: '["knowledge"]'` into zero
      // matches, which the caller read as "search every tier". A malformed
      // narrowing argument silently widened the query. See `toolInput.ts`.
      const q = readString(input.query, 'query', { max: MAX_QUERY_CHARS, min: 1 })
      const lim = readInt(input.limit, 'limit', { min: 1, max: 20 })
      const ty = readEnum(input.type, KG_NODE_TYPES, 'type')
      const st = readEnumList(input.stores, VALID_STORES, 'stores', VALID_STORES.length)
      const argError = firstError(q, lim, ty, st)
      if (argError) return { text: argError, isError: true }

      const query = (q.ok ? (q.value ?? '') : '').trim()
      if (!query) return { text: 'Provide a query describing what to recall.', isError: true }
      const limit = lim.ok ? (lim.value ?? 8) : 8
      const type = ty.ok ? ty.value : undefined
      const stores = st.ok ? st.value : undefined
      const workspace = callerWorkspace(input)
      const scope = typeof input.__scope === 'string' ? input.__scope.trim() : ''

      const result = await gateway.recall(query, {
        limit,
        ...(workspace ? { workspace } : {}),
        ...(scope ? { scope } : {}),
        ...(type ? { types: [type] } : {}),
        ...(stores ? { stores } : {})
      })

      if (result.items.length === 0) {
        // Distinguish "looked everywhere and found nothing" from "could not look",
        // so the agent doesn't report a confident absence it never established.
        const looked = result.emptyStores.length > 0 ? result.emptyStores.join(', ') : 'none'
        const blocked =
          result.unavailableStores.length > 0
            ? ` Not consulted (unavailable on this surface): ${result.unavailableStores.join(', ')}.`
            : ''
        return {
          text: `No memory found for "${query}". Searched: ${looked}.${blocked} It may simply not have been learned yet.`
        }
      }

      const lines = result.items.map(renderItem)
      const notes: string[] = []
      const stale = result.items.filter((i) => i.evidence.includes('stale'))
      if (stale.length > 0) {
        // verify_knowledge is lazy (`extras`) and owner-surface only, and it takes a
        // knowledge-graph id — so it is named only when a stale item is a graph node
        // the caller is allowed to re-verify.
        const canVerify = stale.some((i) => i.followable) && (workspace === undefined || isOwnerWorkspace(workspace))
        notes.push(
          'NOTE: an entry marked `stale` has outlived the shelf life of its kind (config, file and tool facts ' +
            'rot fastest). Treat it as a LEAD, not a fact: re-check it against the real source before acting.' +
            (canVerify
              ? ' Then record what you found on a knowledge id with verify_knowledge(id, outcome:"confirmed"|' +
                '"refuted") — extras group: load_tools(groups:["extras"]) if it is not in your tools.'
              : '')
        )
      }
      if (result.unavailableStores.length > 0) {
        notes.push(`Not searched (unavailable on this surface): ${result.unavailableStores.join(', ')}.`)
      }
      return {
        text: `Recall for "${query}":\n${lines.join('\n')}${notes.length > 0 ? `\n\n${notes.join('\n')}` : ''}`
      }
    }
  }

  return [recall]
}
