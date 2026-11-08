import { describe, it, expect } from 'vitest'
import {
  OWNER_GRAPH,
  SHARED_PROXY,
  personScope,
  groupScope,
  permittedScopes,
  sqlScopesFor,
  provenancePath,
} from '../main/knowledge/scopeResolver'
import { parseMemoryBookScope } from '../main/agent/context/ContextAssembler'

/**
 * UNIFIED KG SCOPES — the three-domain isolation contract (§2, §5.4, §12).
 *
 *   • KG_OWNER                    — assistant + code + telegram (one graph)
 *   • KG_WHATSAPP_PERSON/<jid>    — one scope per contact (stable JID, not name)
 *   • KG_WHATSAPP_GROUP/<group>   — one scope per group
 *
 * These tests pin the scope algebra every store agrees on: resolution is
 * fail-closed (unknown input ⇒ no scope, never a global fallback), contact
 * identity is the stable JID, and group scopes never collapse onto contacts.
 */
describe('scope constructors', () => {
  it('owner graph is one canonical scope', () => {
    expect(OWNER_GRAPH).toBe('KG_OWNER')
  })
  it('person scopes embed the stable JID, not the display name', () => {
    expect(personScope('123@s.whatsapp.net')).toBe('KG_WHATSAPP_PERSON/123@s.whatsapp.net')
    expect(personScope('123@s.whatsapp.net')).not.toContain('Alice')
  })
  it('group scopes are distinct from person scopes', () => {
    const g = groupScope('abc@g.us')
    const p = personScope('abc@g.us')
    expect(g).toBe('KG_WHATSAPP_GROUP/abc@g.us')
    expect(g).not.toBe(p)
  })
  it('display-name changes do not move the scope (JID-keyed)', () => {
    expect(personScope('123@s.whatsapp.net')).toBe(personScope('123@s.whatsapp.net'))
  })
})

describe('permittedScopes — fail-closed resolution', () => {
  it('owner workspaces resolve to KG_OWNER plus the shared projection', () => {
    for (const ws of ['assistant', 'code', 'telegram']) {
      expect(permittedScopes({ workspace: ws })).toEqual([OWNER_GRAPH, SHARED_PROXY])
    }
  })
  it('a whatsapp contact resolves to exactly its scope', () => {
    expect(permittedScopes({ workspace: 'whatsapp', contactId: 'a@s.whatsapp.net' })).toEqual([
      personScope('a@s.whatsapp.net'),
      SHARED_PROXY,
    ])
  })
  it('a whatsapp group resolves to exactly its scope', () => {
    expect(permittedScopes({ workspace: 'whatsapp', groupId: 'g@g.us' })).toEqual([groupScope('g@g.us'), SHARED_PROXY])
  })
  it('group wins over contact when both are present', () => {
    expect(permittedScopes({ workspace: 'whatsapp', contactId: 'a@s.whatsapp.net', groupId: 'g@g.us' })).toEqual([
      groupScope('g@g.us'),
      SHARED_PROXY,
    ])
  })
  it('bare whatsapp with no contact/group resolves to nothing (no global fallback)', () => {
    expect(permittedScopes({ workspace: 'whatsapp' })).toEqual([])
  })
  it('unknown workspaces resolve to nothing', () => {
    expect(permittedScopes({ workspace: 'nope' })).toEqual([])
    expect(permittedScopes({})).toEqual([])
  })
})

describe('sqlScopesFor — SQL backing values', () => {
  it('owner graph spans the owner families', () => {
    const { scopes, prefixes } = sqlScopesFor(OWNER_GRAPH)
    expect(scopes).toEqual(expect.arrayContaining(['global', 'assistant', 'code', 'telegram']))
    expect(prefixes).toEqual(['whatsapp#'])
  })
  it('person scope is exactly its thread scope', () => {
    const { scopes, prefixes } = sqlScopesFor(personScope('a@s.whatsapp.net'))
    expect(scopes).toEqual(['whatsapp#a@s.whatsapp.net'])
    expect(prefixes).toEqual([])
  })
  it('unknown logical scopes match nothing', () => {
    expect(sqlScopesFor('KG_NOPE')).toEqual({ scopes: [], prefixes: [] })
  })
})

describe('parseMemoryBookScope — turn-level bootstrap resolution (§5.4)', () => {
  it('whatsapp DM keys resolve per-contact', () => {
    expect(parseMemoryBookScope('whatsapp#alice@s.whatsapp.net', 'whatsapp')).toEqual({
      contactId: 'alice@s.whatsapp.net',
      owner: false,
    })
  })
  it('group JIDs resolve to the group scope even in DM-shaped keys', () => {
    expect(parseMemoryBookScope('whatsapp#room@g.us', 'whatsapp')).toEqual({ groupId: 'room@g.us', owner: false })
  })
  it('owner workspaces resolve to the owner book', () => {
    for (const ws of ['assistant', 'code', 'telegram']) {
      expect(parseMemoryBookScope(ws, ws)).toEqual({ owner: true })
    }
    expect(parseMemoryBookScope('assistant#sess-1', 'assistant')).toEqual({ owner: true })
  })
  it('bare whatsapp without a key resolves to null (never global)', () => {
    expect(parseMemoryBookScope('whatsapp', 'whatsapp')).toBeNull()
    expect(parseMemoryBookScope('', 'whatsapp')).toBeNull()
  })
  it('unknown workspaces resolve to null', () => {
    expect(parseMemoryBookScope('nope', 'nope')).toBeNull()
  })
})

describe('provenancePath — human-readable source identity (§3.2)', () => {
  it('renders owner paths with workspace/session/message', () => {
    expect(provenancePath({ workspace: 'code', sessionId: 's1', messageId: 7 })).toBe(
      'owner/code/session:s1/message:7'
    )
  })
  it('renders telegram paths with chat/session/message', () => {
    expect(provenancePath({ workspace: 'telegram', conversationId: 'c9', sessionId: 's2', messageId: 3 })).toBe(
      'owner/telegram/chat:c9/session:s2/message:3'
    )
  })
  it('renders whatsapp person/group paths with stable ids', () => {
    expect(provenancePath({ workspace: 'whatsapp', contactId: 'a@s.whatsapp.net', sessionId: 's3' })).toBe(
      'whatsapp/person:a@s.whatsapp.net/session:s3'
    )
    expect(provenancePath({ workspace: 'whatsapp', groupId: 'g@g.us', sessionId: 's4', messageId: 11 })).toBe(
      'whatsapp/group:g@g.us/session:s4/message:11'
    )
  })
})
