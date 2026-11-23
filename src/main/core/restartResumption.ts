import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './paths'
import type { WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'

const log = createLogger('restart-resumption')

export const RESTART_CHECKPOINT_FILE = 'pending-restart-resumptions.json'

export interface RestartResumptionEntry {
  workspace: WorkspaceId
  sessionId: string
  key: string
  taskId: string
  reason: string
  resumptionPrompt: string
  timestamp: number
}

export function restartCheckpointPath(): string {
  return join(dataDir(), RESTART_CHECKPOINT_FILE)
}

/**
 * Persist active workspace agent sessions to disk before a restart.
 */
export function saveRestartCheckpoint(entries: RestartResumptionEntry[]): void {
  const filePath = restartCheckpointPath()
  try {
    writeFileSync(filePath, JSON.stringify(entries, null, 2), 'utf8')
    log.info(`Saved ${entries.length} active agent resumption checkpoint(s) to ${filePath}`)
  } catch (err) {
    log.error('Failed to save restart checkpoint:', err)
  }
}

/**
 * Load and immediately clear any pending restart resumption checkpoint.
 * One-shot: clearing immediately ensures restarts cannot loop.
 */
export function loadAndClearRestartCheckpoint(): RestartResumptionEntry[] {
  const filePath = restartCheckpointPath()
  if (!existsSync(filePath)) return []
  try {
    const raw = readFileSync(filePath, 'utf8')
    unlinkSync(filePath)
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      log.info(`Loaded ${parsed.length} pending agent resumption(s) from restart checkpoint`)
      return parsed as RestartResumptionEntry[]
    }
    return []
  } catch (err) {
    log.warn('Failed to read restart checkpoint:', err)
    try {
      if (existsSync(filePath)) unlinkSync(filePath)
    } catch (unlinkErr) {
      log.debug('Failed to remove corrupt restart checkpoint:', unlinkErr)
    }
    return []
  }
}
