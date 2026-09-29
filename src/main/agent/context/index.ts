/**
 * The context engine: system-prompt assembly, volatile-block budgeting, and the
 * per-turn compaction seam. The Orchestrator depends on this barrel; nothing in
 * here reaches back into the ReAct loop.
 */
export { composeSystemPrompt, DIGEST_HEADING, type ComposeSystemPromptInput } from './systemPrompt'
export {
  ContextAssembler,
  // The context strategy, exported so the meter and the tests compute the SAME
  // numbers the seam does: fill to 85% of the usable context, compact to 10% of it.
  compactTriggerFor,
  compactTargetFor,
  compactThresholdFor,
  usableContextFor,
  historyRoomFor,
  COMPACT_TRIGGER_RATIO,
  COMPACT_TARGET_RATIO,
  type AssembledContext,
  type ContextAssemblerDeps,
  type ContextAssemblyInput
} from './ContextAssembler'
export {
  budgetVolatileBlocks,
  volatileBudgetFor,
  VOLATILE_CONTEXT_BUDGET_RATIO,
  type VolatileBlock,
  type VolatileBlockKind
} from './volatileBudget'
