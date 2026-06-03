/**
 * Antigravity Architecture Index
 * 
 * Layer 1: UI Shell        → src/components/
 * Layer 2: Core Engine      → src/lib/core/
 * Layer 3: Agent Infra      → src/lib/agent/
 * Layer 4: Model Gateway    → src/lib/gateway/
 * Layer 5: Code Intelligence → src/lib/intelligence/
 * Layer 6: Infrastructure   → src/lib/infra/
 */

// Layer 2: Core Engine
export { indexCodebase, searchCodebase, buildRAGContext, getCurrentIndex } from './core/context'
export { pushSnapshot, undo, redo, startSession, endSession, persistWorkspace, loadWorkspace } from './core/state'
export type { CodeChunk, CodebaseIndex } from './core/context'
export type { WorkspaceState, StateSnapshot } from './core/state'

// Layer 3: Agent Infrastructure
export { getToolPolicy, validateToolCall, recordToolUsage, getToolsByCategory, getToolDefinitions } from './agent/registry'
export { addMemory, searchMemory, buildContextMemory, clearMemory } from './agent/memory'
export type { MemoryEntry, CompressedSummary } from './agent/memory'

// Layer 4: Model Gateway
export { routeTask, detectTaskType, getFallbackProviders, estimateCost } from './gateway/router'
export { withRetry, checkRateLimit, cacheResponse, getCachedResponse, TokenStream } from './gateway/stream'
export { PROVIDERS } from './providers'

// Layer 5: Code Intelligence
export { computeDiff, applyDiff, formatDiff, fuzzyFindFile, extractSymbols, computeSimilarity } from './intelligence/search'

// Layer 6: Infrastructure
export { loadApiKeys, saveApiKey, getApiKey, deleteApiKey } from './infra'
export { initStorage, storeValue, getValue } from './infra'
export { track, trackError, trackPerformance, getTelemetryStats } from './infra'
export { checkForUpdates, installUpdate } from './infra'
