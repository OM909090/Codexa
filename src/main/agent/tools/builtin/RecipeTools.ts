import type { IRecipeService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import { OWNER_WORKSPACE_IDS, type WorkspaceId } from '@shared/types'

/**
 * Tier-4 procedural-memory tools: let the owner's agent SAVE a reusable
 * procedure ("recipe"), LIST what it has, and pull one to RE-RUN by following
 * its steps. OWNER surfaces only — a WhatsApp contact never authors or runs the
 * owner's automation. `run_recipe` returns the steps as a directive the agent
 * executes with its normal tools (adapting arguments to the live state), NOT a
 * blind replay of stale tool inputs.
 *
 * The workspace set is the SHARED {@link OWNER_WORKSPACE_IDS}, which is what
 * keeps these tools in lockstep with `RecipeService.ownerFacing` — the gate that
 * decides who is SHOWN the "saved procedures you can run" block. When the two
 * disagreed, `studio` was told (by a heading that names `run_recipe`) about
 * procedures it had no tool to run — the "never document a tool a workspace was
 * not offered" rule, broken in the direction that wastes tokens and teaches the
 * model to call a tool it will be refused.
 */
const OWNER_WORKSPACES: readonly WorkspaceId[] = OWNER_WORKSPACE_IDS

export function createRecipeTools(recipes: IRecipeService): Tool[] {
  const saveRecipe: Tool = {
    name: 'save_recipe',
    description:
      'Save a reusable, named PROCEDURE (a "recipe") — an ordered list of steps for a task you may do ' +
      'again, so you can re-run it later instead of figuring it out from scratch. WHEN: you just completed ' +
      '(or worked out) a repeatable multi-step workflow worth keeping (e.g. "deploy the app", "run the ' +
      'release checklist"). Pass the COMPLETE step list (overwrite semantics by name). Keep steps short and ' +
      'action-oriented; write them to be ADAPTED, not replayed verbatim. RETURNS: confirmation.',
    workspaces: [...OWNER_WORKSPACES],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short, unique name for the procedure (re-saving the same name overwrites it).' },
        description: { type: 'string', description: 'One line on what the procedure accomplishes and when to use it.' },
        steps: {
          type: 'array',
          description: 'The ordered steps, each a short action-oriented instruction.',
          items: { type: 'string' }
        },
        tags: { type: 'array', description: 'Optional short tags for discovery.', items: { type: 'string' } }
      },
      required: ['name', 'steps']
    },
    async run(input): Promise<ToolResult> {
      const name = opt(input.name)
      if (!name) return { text: 'Provide a `name` for the recipe.', isError: true }
      const steps = Array.isArray(input.steps)
        ? input.steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : []
      if (steps.length === 0) return { text: 'Provide `steps` as a non-empty array of short instructions.', isError: true }
      const tags = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string') : undefined
      const saved = recipes.save({ name, description: opt(input.description), steps, tags })
      return {
        text: `Saved recipe "${saved.name}" (${saved.steps} step${saved.steps === 1 ? '' : 's'}). Re-run it later with run_recipe("${saved.name}"), or see all with list_recipes.`
      }
    }
  }

  const listRecipes: Tool = {
    name: 'list_recipes',
    description:
      'List the saved PROCEDURES (recipes) you can re-run, most-used first. WHEN: you are about to do a task ' +
      'and want to check whether you already have a procedure for it, or the user asks what you can do. ' +
      'Optionally filter with `query`. RETURNS: one line per recipe as "name — description [N steps]"; pull ' +
      'the full steps with run_recipe(name).',
    workspaces: [...OWNER_WORKSPACES],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional filter over name / description / tags.' }
      }
    },
    async run(input): Promise<ToolResult> {
      const list = recipes.list({ query: opt(input.query), limit: 25 })
      if (list.length === 0) {
        return { text: opt(input.query) ? `No saved recipes match "${opt(input.query)}".` : 'No recipes saved yet. Use save_recipe to store a reusable procedure.' }
      }
      const lines = list.map((r) => {
        const desc = r.description ? ` — ${r.description}` : ''
        return `- ${r.name}${desc} [${r.steps} step${r.steps === 1 ? '' : 's'}]`
      })
      return { text: `Saved recipes:\n${lines.join('\n')}\n\nPull one with run_recipe(name) to follow its steps.` }
    }
  }

  const runRecipe: Tool = {
    name: 'run_recipe',
    description:
      'Pull a saved PROCEDURE by name and RE-RUN it — you get its ordered steps back and then execute them ' +
      'yourself with your normal tools, adapting each step to the CURRENT task and state. WHEN: a task matches ' +
      'a recipe you saved earlier (check list_recipes). This is guided replay, not a macro: re-derive any ' +
      'arguments from the live context — do not blindly reuse old values. RETURNS: the recipe steps to follow.',
    workspaces: [...OWNER_WORKSPACES],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The exact recipe name (from list_recipes).' }
      },
      required: ['name']
    },
    async run(input): Promise<ToolResult> {
      const name = opt(input.name)
      if (!name) return { text: 'Provide the `name` of the recipe to run (see list_recipes).', isError: true }
      const recipe = recipes.get(name)
      if (!recipe) return { text: `No recipe named "${name}". Use list_recipes to see what's saved.`, isError: true }
      recipes.markUsed(name)
      const stepLines = recipe.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')
      const desc = recipe.description ? ` — ${recipe.description}` : ''
      return {
        text:
          `Recipe "${recipe.name}"${desc}\n` +
          'Follow these steps now, adapting each to the CURRENT task and state (re-derive any arguments from ' +
          'the live context — do not blindly reuse old values):\n' +
          stepLines
      }
    }
  }

  return [saveRecipe, listRecipes, runRecipe]
}

function opt(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}
