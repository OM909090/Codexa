import { afterEach, describe, expect, it } from 'vitest'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { groupDecision } from '../main/services/whatsapp/master/policies'
import type { IChatService } from '../main/contracts'
import { agentMentionSuggestions, canMentionAgent } from '../shared/waMaster'
import { FakeChat, GROUP_JID, JID_ANA, JID_BEN, makeConfig, makeMaster, openTempDb, type TempDb } from './whatsapp-master-fixture'

describe('@Codexa mention rules (pure)', () => {
  it('the mention exists only in groups', () => {
    expect(canMentionAgent(JID_ANA, 'dm')).toBe(false)
    expect(canMentionAgent(JID_ANA)).toBe(false)
    expect(canMentionAgent(GROUP_JID, 'group')).toBe(true)
    expect(canMentionAgent(GROUP_JID)).toBe(true)
  })

  it('a direct chat offers no suggestion for "@", and a group does', () => {
    expect(agentMentionSuggestions(JID_ANA, 'dm', 'jarvis', '')).toEqual([])
    expect(agentMentionSuggestions(JID_ANA, 'dm', 'jarvis', 'jar')).toEqual([])
    const group = agentMentionSuggestions(GROUP_JID, 'group', 'jarvis', '')
    expect(group).toHaveLength(1)
    expect(group[0]!.insert).toBe('@jarvis')
    expect(group[0]!.label).toBe('Codexa')
  })

  it('a group suggestion follows what was typed, and nothing matches an unrelated word', () => {
    expect(agentMentionSuggestions(GROUP_JID, 'group', 'jarvis', 'jar')).toHaveLength(1)
    expect(agentMentionSuggestions(GROUP_JID, 'group', 'jarvis', 'codexa')).toHaveLength(1)
    expect(agentMentionSuggestions(GROUP_JID, 'group', 'jarvis', 'xyz')).toEqual([])
  })
})

describe('group response policy (pure)', () => {
  it('under mention-only, an unaddressed group message never reaches the agent', () => {
    expect(groupDecision({ policy: 'mention-only', addressed: false, replyToAgent: false, fromOwner: false, active: true })).toBe('ignore')
  })

  it('an explicit tag or a reply to one of the agent\u2019s own messages is a response', () => {
    expect(groupDecision({ policy: 'mention-only', addressed: true, replyToAgent: false, fromOwner: false, active: false })).toBe('respond')
    expect(groupDecision({ policy: 'mention-only', addressed: false, replyToAgent: true, fromOwner: false, active: true })).toBe('respond')
  })

  it('only the active policy lets the agent see unaddressed traffic, and never the owner\u2019s own', () => {
    expect(groupDecision({ policy: 'active', addressed: false, replyToAgent: false, fromOwner: false, active: true })).toBe('ambient')
    expect(groupDecision({ policy: 'active', addressed: false, replyToAgent: false, fromOwner: true, active: true })).toBe('ignore')
    expect(groupDecision({ policy: 'active', addressed: false, replyToAgent: false, fromOwner: false, active: false })).toBe('ignore')
  })
})

describe('the bridge enforces the mention rules server-side', () => {
  let t: TempDb | undefined
  afterEach(() => {
    t?.close()
    t = undefined
  })

  function build(config = makeConfig()) {
    t = openTempDb()
    const { master, bus } = makeMaster(t)
    const chat = new FakeChat(bus)
    const bridge = new WhatsAppBridge(config, chat as unknown as IChatService, bus, undefined, undefined, { master })
    return { bridge, chat }
  }

  const inbound = (over: Record<string, unknown>) => ({
    type: 'message',
    id: `m-${Math.random().toString(36).slice(2)}`,
    chatJid: JID_ANA,
    sender: JID_ANA,
    senderUser: JID_ANA.split('@')[0],
    senderName: 'Ana',
    fromMe: false,
    isGroup: false,
    chatName: 'Ana',
    content: '',
    timestamp: Date.now(),
    mediaType: '',
    filename: '',
    mentions: [],
    ...over
  })

  it("the owner's agent tag in a direct chat does not summon the agent (no turn)", async () => {
    const { bridge, chat } = build()
    bridge.onInbound(inbound({ fromMe: true, sender: '', senderName: 'Om', content: '@jarvis tell her the price is 400' }) as never)
    await new Promise((r) => setTimeout(r, 20))
    expect(chat.starts).toHaveLength(0)
  })

  it('a contact\u2019s message in a direct chat is a normal contact turn, never a group summon', async () => {
    const { bridge, chat } = build()
    bridge.onInbound(inbound({ content: 'Hi, is the invoice settled?' }) as never)
    await new Promise((r) => setTimeout(r, 30))
    expect(chat.starts).toHaveLength(1)
    expect(chat.starts[0]!.conversationId).toBe(JID_ANA)
  })

  it('in a group, unaddressed chatter never produces a turn under the default policy', async () => {
    const { bridge, chat } = build()
    bridge.onInbound(
      inbound({ chatJid: GROUP_JID, isGroup: true, sender: JID_BEN, senderName: 'Ben', chatName: 'Trip', content: 'Anyone want pizza?' }) as never
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(chat.starts).toHaveLength(0)
  })

  it('in a group, only the owner can summon the agent by default', async () => {
    const { bridge, chat } = build()
    bridge.onInbound(
      inbound({ chatJid: GROUP_JID, isGroup: true, sender: JID_BEN, senderName: 'Ben', chatName: 'Trip', content: '@jarvis book a table' }) as never
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(chat.starts).toHaveLength(0)
  })

  it('in a group, the owner summons the agent, and the turn belongs to that group', async () => {
    const { bridge, chat } = build()
    bridge.onInbound(
      inbound({ chatJid: GROUP_JID, isGroup: true, fromMe: true, sender: '', senderName: 'Om', chatName: 'Trip', content: '@jarvis summarise the plan' }) as never
    )
    await new Promise((r) => setTimeout(r, 30))
    expect(chat.starts).toHaveLength(1)
    expect(chat.starts[0]!.conversationId).toBe(GROUP_JID)
  })

  it('a message the owner sends from the desktop is summoned only in a group', async () => {
    const { bridge, chat } = build()
    const dm = await bridge.ownerSend(JID_ANA, '@jarvis hello')
    expect(dm.mention).toBe(false)
    const group = await bridge.ownerSend(GROUP_JID, '@jarvis summarise the plan')
    expect(group.mention).toBe(true)
    await new Promise((r) => setTimeout(r, 30))
    expect(chat.starts.filter((c) => c.conversationId === GROUP_JID)).toHaveLength(1)
    expect(chat.starts.filter((c) => c.conversationId === JID_ANA)).toHaveLength(0)
  })
})

export type { IChatService }
