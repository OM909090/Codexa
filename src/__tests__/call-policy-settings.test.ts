import { describe, expect, it } from 'vitest'
import { CallPolicySettings, defaultSettings } from '@shared/settings'
import { policyFromSettings } from '../main/calls/defaults'

describe('call policy settings mapping', () => {
  it('defaults to the orchestrator defaults', () => {
    const p = policyFromSettings(CallPolicySettings.parse({}))
    expect(p.agentCallsEnabled).toBe(true)
    expect(p.allowedWorkspaces).toBe('all')
    expect(p.quietHours).toBeNull()
    expect(p.maxConcurrentCalls).toBe(1)
    expect(p.retainTranscripts).toBe(true)
  })
  it('maps an allow-list and quiet hours', () => {
    const p = policyFromSettings(CallPolicySettings.parse({
      allowedWorkspaces: ['code', 'bogus-ws'],
      quietHours: { start: 22, end: 7 },
      allowUrgentBypassQuietHours: true
    }))
    expect(p.allowedWorkspaces).toEqual(['code'])
    expect(p.quietHours).toEqual({ start: 22, end: 7 })
    expect(p.allowUrgentBypassQuietHours).toBe(true)
  })
  it('is present in the default settings object', () => {
    expect(defaultSettings().calls.agentCallsEnabled).toBe(true)
  })
})
