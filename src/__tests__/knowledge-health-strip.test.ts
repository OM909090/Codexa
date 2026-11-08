import { describe, it, expect } from 'vitest'
import type { KnowledgeHealth } from '@shared/ipc'
import {
  describeBackend,
  describeEmbedder,
  describeIngest,
  describeArchive,
  describeKnowledgeHealth,
  untilLabel
} from '../renderer/main/lib/knowledgeHealth'

const NOW = 1_000_000

describe('knowledge health descriptors', () => {
  it('formats relative retry times', () => {
    expect(untilLabel(undefined, NOW)).toBe('')
    expect(untilLabel(NOW + 30_000, NOW)).toBe('in 30s')
    expect(untilLabel(NOW + 5 * 60_000, NOW)).toBe('in 5m')
    expect(untilLabel(NOW - 1, NOW)).toBe('now')
  })

  it('explains an embedder cooldown with its auto-retry time and error', () => {
    const line = describeEmbedder(
      {
        enabled: true,
        state: 'cooldown',
        model: 'bge',
        dim: 384,
        queuedTexts: 0,
        busy: false,
        consecutiveFailures: 2,
        restarts: 3,
        completedJobs: 10,
        failedJobs: 2,
        cachedVectors: 2853,
        lastError: 'embed timed out',
        retryAt: NOW + 60_000
      },
      NOW
    )
    expect(line.tone).toBe('warn')
    expect(line.label).toContain('in 60s')
    expect(line.error).toBe('embed timed out')
    expect(line.detail).toContain('2,853 vectors')
  })

  it('reports semantic recall off without inventing an error', () => {
    const line = describeEmbedder(undefined, NOW)
    expect(line.tone).toBe('off')
    expect(line.error).toBeUndefined()
  })

  it('maps backend states to tones', () => {
    expect(describeBackend('vector', 'Vector index', { configured: true, state: 'ready' }, NOW).tone).toBe('ok')
    expect(describeBackend('graph', 'Graph RAG', { configured: true, state: 'backoff', retryAt: NOW + 15_000 }, NOW).label).toBe(
      'Retrying in 15s'
    )
    expect(describeBackend('graph', 'Graph RAG', { configured: true, state: 'unavailable', lastError: 'boom' }, NOW)).toMatchObject({
      tone: 'error',
      error: 'boom'
    })
    expect(describeBackend('graph', 'Graph RAG', { configured: false, state: 'off' }, NOW).tone).toBe('off')
  })

  it('shows a paused ingest leg and its progress', () => {
    const line = describeIngest(
      {
        running: false,
        sessionsPending: 7,
        vector: { enabled: true, indexed: 1200 },
        graph: { enabled: true, inserted: 40, duplicates: 3, rejected: 1, pausedUntil: NOW + 120_000, lastError: 'backlog full' }
      },
      NOW
    )
    expect(line.tone).toBe('warn')
    expect(line.label).toBe('Paused, resumes in 2m')
    expect(line.detail).toContain('1,200 indexed')
    expect(line.detail).toContain('1 skipped')
    expect(line.error).toBe('backlog full')
  })

  it('reports the unified source archive honestly (extraction is reported-only)', () => {
    const line = describeArchive(
      { sourcesTotal: 1234, sourcesLast24h: 7, assetsPending: 3, assetsCompleted: 1, assetsUnsupported: 9, assetsOther: 0, assetsExtraction: 'pending-only' },
      NOW
    )
    expect(line.key).toBe('archive')
    expect(line.tone).toBe('ok')
    expect(line.label).toBe('Recording')
    expect(line.detail).toContain('1,234 sources')
    expect(line.detail).toContain('7 in 24h')
    expect(line.detail).toContain('9 unsupported')
    expect(line.detail).toContain('3 unextracted')
    expect(describeArchive(undefined, NOW)).toMatchObject({ key: 'archive', tone: 'off', label: 'Off' })
  })

  it('hides the fabric pills when the fabric is switched off', () => {
    const h: KnowledgeHealth = {
      enabled: false,
      qdrant: { configured: false, state: 'off' },
      lightrag: { configured: false, state: 'off' }
    }
    expect(describeKnowledgeHealth(h, NOW).map((l) => l.key)).toEqual(['recall', 'archive'])
    expect(describeKnowledgeHealth({ ...h, enabled: true }, NOW).map((l) => l.key)).toEqual(['recall', 'vector', 'graph', 'ingest', 'archive'])
    expect(describeKnowledgeHealth(null, NOW)).toEqual([])
  })
})
