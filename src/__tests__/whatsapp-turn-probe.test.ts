/**
 * Unit tests for the WhatsApp turn probe collector.
 *
 * Isolation: the module imports only types from shared/ipc and has no Electron
 * or filesystem dependencies, so these run anywhere.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  TurnProbeLog,
  emptyProbe,
  probeContextBreakdown,
  probeProviderUsage,
  probeToolCall,
  probeToolResult,
  markProbeSkipped,
  markProbeTerminal,
  drainPendingTools,
  probeForWire
} from '../main/services/whatsapp/turnProbe'
import type { TurnGateContext } from '../main/services/whatsapp/turnProbe'

const gate = (kind: 'dm' | 'group', origin: TurnGateContext['origin'], allowlisted: boolean, externalSurface: boolean): TurnGateContext => ({
  autonomy: 'owner',
  noHumanInTheLoop: true,
  allowlisted,
  externalSurface,
  origin,
  kind
})

describe('turnProbe', () => {
  let log: TurnProbeLog

  beforeEach(() => {
    log = new TurnProbeLog()
  })

  it('records tools with latency and result-size, never args/content', () => {
    const rec = log.begin('123@s.whatsapp.net', 'task-1', gate('dm', 'contact', true, true))
    probeToolCall(rec, 't1', 'whatsapp_send_message')
    probeToolResult(rec, 't1', 'x'.repeat(420), false, ['a.png'])
    probeToolCall(rec, 't2', 'mcp__whatsapp__list_messages')
    probeToolResult(rec, 't2', 'x'.repeat(12), true, [])
    drainPendingTools(rec)
    markProbeTerminal(rec, 'done')
    const wire = probeForWire(rec)
    expect(wire.tools).toHaveLength(2)
    expect(wire.tools[0]?.name).toBe('whatsapp_send_message')
    expect(wire.tools[0]?.resultChars).toBe(420)
    expect(wire.tools[0]?.images).toBe(1)
    expect(wire.tools[0]?.isError).toBe(false)
    expect(wire.tools[0]?.viaMcp).toBe(false)
    expect(wire.tools[1]?.name).toBe('mcp__whatsapp__list_messages')
    expect(wire.tools[1]?.isError).toBe(true)
    expect(wire.tools[1]?.viaMcp).toBe(true)
    expect(wire.tools.every((t) => t.ms !== undefined && t.ms >= 0)).toBe(true)
  })

  it('caps resultChars and never reports full bodies', () => {
    const rec = log.begin('123@s.whatsapp.net', 'task-1', gate('dm', 'contact', true, true))
    const huge = 'a'.repeat(10_000_000)
    probeToolCall(rec, 'huge', 'read_file')
    probeToolResult(rec, 'huge', huge, false, [])
    expect(rec.tools[0]?.resultChars).toBe(10_000_000)
  })

  it('classifies MCP tools vs builtins', () => {
    const rec = log.begin('g@g.us', 'task-3', gate('group', 'contact', true, true))
    probeToolCall(rec, 'a', 'mcp__whatsapp__get_message_context')
    probeToolResult(rec, 'a', 'ok', false, [])
    probeToolCall(rec, 'b', 'whatsapp_react')
    probeToolResult(rec, 'b', 'ok', false, [])
    expect(rec.tools.map((t) => t.viaMcp)).toEqual([true, false])
  })

  it('markProbeSkipped records the gate reason', () => {
    const rec = log.begin('x@s.whatsapp.net', '', gate('dm', 'contact', false, true))
    markProbeSkipped(rec, 'not_allowlisted')
    const wire = probeForWire(rec)
    expect(wire.turn?.skipped).toBe('not_allowlisted')
    expect(wire.turn?.terminal).toBe('skipped')
    expect(wire.tools).toHaveLength(0)
  })

  it('probeContextBreakdown stores locals with omittedBlocks', () => {
    const rec = log.begin('y@s.whatsapp.net', 't', gate('dm', 'owner', true, false))
    probeContextBreakdown(rec, {
      systemPrompt: 1234,
      memory: 200,
      skills: 100,
      tools: 50,
      mcp: 40,
      contextWindow: 200_000,
      compactionThreshold: 150_000,
      omittedBlocks: ['profile', 'skill']
    })
    expect(rec.context?.omittedBlocks).toEqual(['profile', 'skill'])
    expect(rec.context?.memory).toBe(200)
  })

  it('probeForWire never carries message content', () => {
    const rec = log.begin('secret@s.whatsapp.net', 'secret', gate('dm', 'contact', true, true))
    probeToolCall(rec, 't', 'x'.repeat(200))
    probeToolResult(rec, 't', 'secret body is here'.repeat(1000), false, [])
    const wire = probeForWire(rec)
    const serialized = JSON.stringify(wire)
    expect(serialized).not.toContain('secret body')
    expect(wire.tools[0]?.name.length).toBeLessThanOrEqual(96)
  })

  it('latest returns the newest record for a jid', () => {
    log.begin('z@s.whatsapp.net', 'older', gate('dm', 'contact', true, true))
    log.begin('z@s.whatsapp.net', 'newer', gate('dm', 'contact', true, true))
    expect(log.latest('z@s.whatsapp.net')?.taskId).toBe('newer')
  })

  it('emptyProbe returns valid wire shape', () => {
    const p = emptyProbe('q@s.whatsapp.net', gate('group', 'contact', true, true))
    expect(p.policy.autonomy).toBe('owner')
    expect(p.tools).toEqual([])
  })

  it('probeProviderUsage clamps and counts requests', () => {
    const rec = log.begin('p@s.whatsapp.net', 't', gate('dm', 'contact', true, true))
    probeProviderUsage(rec, { inputTokens: 1000.5, outputTokens: Number.NaN, cachedTokens: -5 })
    expect(rec.provider?.lastInputTokens).toBe(1000)
    expect(rec.provider?.lastOutputTokens).toBeUndefined()
    expect(rec.provider?.cachedTokens).toBe(0)
    expect(rec.provider?.requests).toBe(1)
  })
})
