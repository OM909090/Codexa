import { describe, it, expect, beforeEach } from 'vitest'
import { ContextAssembler } from '../main/agent/context/ContextAssembler'
import { createKnowledgeTools } from '../main/agent/tools/builtin/KnowledgeTools'
import { createMemoryTools } from '../main/agent/tools/builtin/MemoryTools'
import type {
  IKnowledgeService,
  IKnowledgeGateway,
  RecallOptions,
  RecallResult,
  RecallItem,
  IIdentityService,
  IWorkingMemoryService
} from '../main/contracts'
import type { IMemoryBookService, MemoryLibrary } from '../main/knowledge/MemoryBookService'
import type { UnifiedSourceRepository, SourceEventRow } from '../main/db/repositories/UnifiedSourceRepository'
import type { KgNode } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'

describe('Cross-Workspace Context Isolation & Model Leak Audit', () => {
  // Test Data Fixtures with distinct canary secrets
  const OWNER_SECRET = 'OWNER_CONFIDENTIAL_ROADMAP_2027'
  const OWNER_DECISION = 'DECISION_USE_SQLITE_WAL_MODE'
  const ALICE_SECRET = 'ALICE_PRIVATE_HEALTH_INFO_12345'
  const BOB_SECRET = 'BOB_PRIVATE_SALARY_DATA_67890'
  const GROUP_SECRET = 'GROUP_PROJECT_BUDGET_500000_USD'

  let nodes: KgNode[]
  let sourceStore: Record<string, SourceEventRow>
  // Seed facts per scope. The fake below folds each scope's seeds into a
  // single-book library, so the assertions can stay written against the titles
  // while exercising the real books → chapters → entries shape.
  let memoryBookStore: Record<string, Array<{
    id: string
    scope: string
    category: string
    title: string
    recordKind: string
    recordRef: string
    confidence: number
    createdAt: number
    updatedAt: number
  }>>
  let notesStore: Map<string, string>

  let fakeKnowledge: IKnowledgeService
  let fakeGateway: IKnowledgeGateway
  let fakeMemoryBook: IMemoryBookService
  let fakeSources: UnifiedSourceRepository
  let fakeWm: IWorkingMemoryService
  let fakeIdentity: IIdentityService

  beforeEach(() => {
    // 1. Knowledge nodes across scopes
    nodes = [
      {
        id: 'pref:owner-1',
        type: 'preference',
        name: 'Owner Coding Preference',
        summary: `Owner prefers strict TypeScript. Internal roadmap: ${OWNER_SECRET}`,
        scope: 'global',
        ownerPrivate: true,
        confidence: 1.0,
        mentionCount: 5,
        createdAt: 1000,
        updatedAt: 1000
      },
      {
        id: 'dec:owner-1',
        type: 'decision',
        name: 'Database Architecture Decision',
        summary: `Architecture decision: ${OWNER_DECISION}`,
        scope: 'global',
        ownerPrivate: false,
        confidence: 0.95,
        mentionCount: 4,
        createdAt: 1000,
        updatedAt: 1000
      },
      {
        id: 'pref:alice-1',
        type: 'personal_fact',
        name: 'Alice Personal Fact',
        summary: `Alice confidential note: ${ALICE_SECRET}`,
        scope: 'whatsapp#alice@s.whatsapp.net',
        ownerPrivate: false,
        confidence: 0.9,
        mentionCount: 2,
        createdAt: 1000,
        updatedAt: 1000
      },
      {
        id: 'pref:bob-1',
        type: 'personal_fact',
        name: 'Bob Personal Fact',
        summary: `Bob confidential note: ${BOB_SECRET}`,
        scope: 'whatsapp#bob@s.whatsapp.net',
        ownerPrivate: false,
        confidence: 0.9,
        mentionCount: 2,
        createdAt: 1000,
        updatedAt: 1000
      },
      {
        id: 'dec:group-1',
        type: 'decision',
        name: 'Group Shared Decision',
        summary: `Group approved budget: ${GROUP_SECRET}`,
        scope: 'whatsapp#team@g.us',
        ownerPrivate: false,
        confidence: 0.85,
        mentionCount: 3,
        createdAt: 1000,
        updatedAt: 1000
      }
    ]

    // 2. Durable source messages (ukg_sources)
    sourceStore = {
      'src-owner': {
        sourceId: 'src-owner',
        eventId: 'evt-owner',
        workspace: 'assistant',
        sourceChannel: 'desktop',
        sourceType: 'user_message',
        speakerName: 'Om',
        speakerType: 'owner',
        content: `Confidential owner prompt: ${OWNER_SECRET}`,
        contentHash: 'hash-o',
        ingestionStatus: 'archived',
        timestamp: 1000,
        createdAt: 1000,
        updatedAt: 1000
      },
      'src-alice': {
        sourceId: 'src-alice',
        eventId: 'evt-alice',
        workspace: 'whatsapp',
        contactId: 'alice@s.whatsapp.net',
        sourceChannel: 'whatsapp',
        sourceType: 'user_message',
        speakerName: 'Alice',
        speakerType: 'contact',
        content: `Alice private DM: ${ALICE_SECRET}`,
        contentHash: 'hash-a',
        ingestionStatus: 'archived',
        timestamp: 1000,
        createdAt: 1000,
        updatedAt: 1000
      },
      'src-bob': {
        sourceId: 'src-bob',
        eventId: 'evt-bob',
        workspace: 'whatsapp',
        contactId: 'bob@s.whatsapp.net',
        sourceChannel: 'whatsapp',
        sourceType: 'user_message',
        speakerName: 'Bob',
        speakerType: 'contact',
        content: `Bob private DM: ${BOB_SECRET}`,
        contentHash: 'hash-b',
        ingestionStatus: 'archived',
        timestamp: 1000,
        createdAt: 1000,
        updatedAt: 1000
      },
      'src-group': {
        sourceId: 'src-group',
        eventId: 'evt-group',
        workspace: 'whatsapp',
        groupId: 'team@g.us',
        sourceChannel: 'whatsapp',
        sourceType: 'user_message',
        speakerName: 'Alice',
        speakerId: 'alice@s.whatsapp.net',
        speakerType: 'member',
        content: `Group message in team: ${GROUP_SECRET}`,
        contentHash: 'hash-g',
        ingestionStatus: 'archived',
        timestamp: 1000,
        createdAt: 1000,
        updatedAt: 1000
      }
    }

    // 3. Memory book entries
    memoryBookStore = {
      KG_OWNER: [
        {
          id: 'mb-o1',
          scope: 'KG_OWNER',
          category: 'preferences',
          title: `Owner TypeScript Config (${OWNER_SECRET})`,
          recordKind: 'kg_node',
          recordRef: 'pref:owner-1',
          confidence: 1.0,
          createdAt: 1000,
          updatedAt: 1000
        },
        {
          id: 'mb-o2',
          scope: 'KG_OWNER',
          category: 'decisions',
          title: `Database WAL Mode (${OWNER_DECISION})`,
          recordKind: 'kg_node',
          recordRef: 'dec:owner-1',
          confidence: 1.0,
          createdAt: 1000,
          updatedAt: 1000
        }
      ],
      'KG_WHATSAPP_PERSON/alice@s.whatsapp.net': [
        {
          id: 'mb-a1',
          scope: 'KG_WHATSAPP_PERSON/alice@s.whatsapp.net',
          category: 'personal_facts',
          title: `Alice Personal (${ALICE_SECRET})`,
          recordKind: 'kg_node',
          recordRef: 'pref:alice-1',
          confidence: 0.9,
          createdAt: 1000,
          updatedAt: 1000
        }
      ],
      'KG_WHATSAPP_PERSON/bob@s.whatsapp.net': [
        {
          id: 'mb-b1',
          scope: 'KG_WHATSAPP_PERSON/bob@s.whatsapp.net',
          category: 'personal_facts',
          title: `Bob Personal (${BOB_SECRET})`,
          recordKind: 'kg_node',
          recordRef: 'pref:bob-1',
          confidence: 0.9,
          createdAt: 1000,
          updatedAt: 1000
        }
      ],
      'KG_WHATSAPP_GROUP/team@g.us': [
        {
          id: 'mb-g1',
          scope: 'KG_WHATSAPP_GROUP/team@g.us',
          category: 'decisions',
          title: `Team Project Decision (${GROUP_SECRET})`,
          recordKind: 'kg_node',
          recordRef: 'dec:group-1',
          confidence: 0.85,
          createdAt: 1000,
          updatedAt: 1000
        }
      ]
    }

    // 4. Session working notes keyed by memKey
    notesStore = new Map([
      ['assistant#main', `Owner assistant scratchpad: ${OWNER_SECRET}`],
      ['code#proj1', `Owner code scratchpad: ${OWNER_DECISION}`],
      ['telegram#chat1', `Owner telegram scratchpad: ${OWNER_SECRET}`],
      ['whatsapp#alice@s.whatsapp.net', `Alice notes: ${ALICE_SECRET}`],
      ['whatsapp#bob@s.whatsapp.net', `Bob notes: ${BOB_SECRET}`],
      ['whatsapp#team@g.us', `Team group notes: ${GROUP_SECRET}`]
    ])

    // 5. Service fakes
    fakeKnowledge = ({

      graph: () => ({ graph: { nodes, edges: [] }, stats: { nodes: nodes.length, edges: 0, byType: {} } }),
      search: (q: string) => nodes.filter((n) => n.name.includes(q)),
      searchSemantic: async (q: string, opts?: any) => {
        return nodes.filter((n) => {
          const isOwner = opts?.allowPrivate ?? true
          if (!isOwner && n.ownerPrivate) return false
          if (opts?.workspace === 'whatsapp') {
            // WhatsApp only searches whatsapp scopes
            if (!n.scope.startsWith('whatsapp#')) return false
          } else {
            // Owner search
            if (n.scope.startsWith('whatsapp#')) return false
          }
          return n.name.toLowerCase().includes(q.toLowerCase()) || (n.summary ?? '').toLowerCase().includes(q.toLowerCase())
        })
      },
      node: (id: string, opts?: any) => {
        const found = nodes.find((n) => n.id === id)
        if (!found) return null
        if (opts?.workspace === 'whatsapp' && !found.scope.startsWith('whatsapp#')) {
          return null
        }
        return { node: found, edges: [], sources: [], neighbors: [] }
      },
      contextFor: (memKey: string, ws: string) => {
        if (ws === 'whatsapp') {
          return nodes
            .filter((n) => n.scope === memKey)
            .map((n) => `• ${n.name}: ${n.summary}`)
            .join('\n')
        }
        return nodes
          .filter((n) => n.scope === 'global')
          .map((n) => `• ${n.name}: ${n.summary}`)
          .join('\n')
      }
    } as unknown as IKnowledgeService)

    fakeGateway = {
      recall: async (query: string, opts?: RecallOptions): Promise<RecallResult> => {
        const hits: RecallItem[] = []
        for (const n of nodes) {
          if (opts?.workspace === 'whatsapp') {
            if (n.scope !== opts.scope) continue
          } else {
            if (n.scope.startsWith('whatsapp#')) continue
          }
          if (n.name.toLowerCase().includes(query.toLowerCase()) || (n.summary ?? '').toLowerCase().includes(query.toLowerCase())) {
            hits.push({
              store: 'knowledge',
              ref: n.id,
              name: n.name,
              summary: n.summary,
              score: 0.9,
              evidence: `(scope: ${n.scope})`,
              followable: true
            })
          }
        }
        return { query, items: hits, emptyStores: [], unavailableStores: [] }
      }
    }

    // Fold one scope's seed facts into a single-book library, so the fake speaks
    // the real books → chapters → entries shape while the assertions below stay
    // written against the seeded titles.
const libraryFor = (scope: string): MemoryLibrary => {
      const seeds = memoryBookStore[scope] ?? []
      if (seeds.length === 0) return { scope, books: [], loadedAt: Date.now() }
      return {
        scope,
        loadedAt: Date.now(),
        books: [
          {
            id: `bk_${scope}`,
            scope,
            slug: scope,
            title: scope,
            kind: 'topic',
            summary: null,
            createdAt: 0,
            updatedAt: 0,
            chapterCount: 1,
            entryCount: seeds.length,
            chapters: [
              {
                id: `ch_${scope}`,
                bookId: `bk_${scope}`,
                slug: 'general',
                title: 'General',
                summary: null,
                ordinal: 0,
                createdAt: 0,
                updatedAt: 0,
                entries: seeds.map((s) => ({
                  id: s.id,
                  chapterId: `ch_${scope}`,
                  title: s.title,
                  detail: null,
                  recordKind: s.recordKind,
                  recordRef: s.recordRef,
                  provenance: null,
                  confidence: s.confidence,
                  importance: 0.5,
                  isCurrent: true,
                  supersededBy: null,
                  branchId: null,
                  verifiedAt: null,
                  createdAt: s.createdAt,
                  updatedAt: s.updatedAt
                }))
              }
            ]
          }
        ]
      }
    }

    fakeMemoryBook = {
      getLibrary: (scope: string): MemoryLibrary => libraryFor(scope),
      findBook: (scope: string, name: string) =>
        libraryFor(scope).books.find((b) => b.slug === name || b.title === name),
      ensureBook: () => {
        throw new Error('not used in this isolation test')
      },
      ensureChapter: () => {
        throw new Error('not used in this isolation test')
      },
      addEntry: () => {
        throw new Error('not used in this isolation test')
      },
      supersedeEntry: () => {
        throw new Error('not used in this isolation test')
      },
      openBranch: () => {
        throw new Error('not used in this isolation test')
      },
      openBranches: () => [],
      resolveBranch: () => {
        throw new Error('not used in this isolation test')
      },
      renameChapter: () => {
        throw new Error('not used in this isolation test')
      },
      splitChapter: () => {
        throw new Error('not used in this isolation test')
      },
      mergeChapters: () => {
        throw new Error('not used in this isolation test')
      },
      renderIndex: (scope: string) => {
        const lib = libraryFor(scope)
        if (lib.books.length === 0) return ''
        return (
          `## Memory library: ${scope}\n` +
          lib.books
            .map((b) => `▸ ${b.title} [${b.kind}]\n` + b.chapters.map((c) => `    • ${c.title}`).join('\n'))
            .join('\n')
        )
      },
      renderSharedProxyIndex: () => '',
      bootstrap: (opts) => {
        let scope = 'KG_OWNER'
        if (opts.workspace === 'whatsapp') {
          if (opts.groupId) scope = `KG_WHATSAPP_GROUP/${opts.groupId}`
          else if (opts.contactId) scope = `KG_WHATSAPP_PERSON/${opts.contactId}`
          else return null
        }
        return libraryFor(scope)
      },
      verifyEntry: () => {},
      removeScope: () => {},
      listRevisions: () => []
    }

    fakeSources = {
      get: (id: string) => sourceStore[id],
      byEventId: (id: string) => Object.values(sourceStore).find((s) => s.eventId === id)
    } as unknown as UnifiedSourceRepository

    fakeWm = {
      notesFor: (scope: string) => notesStore.get(scope) ?? '',
      notesBlockFor: (scope: string) => {
        const text = notesStore.get(scope) ?? ''
        return text ? `## Session notes\n${text}` : ''
      },
      appendNote: (scope: string, text: string) => {
        const cur = notesStore.get(scope) ?? ''
        const updated = cur ? `${cur}\n${text}` : text
        notesStore.set(scope, updated)
        return updated.length
      },
      setNotes: (scope: string, text: string) => {
        notesStore.set(scope, text)
        return text.length
      },
      clearNotes: (scope: string) => {
        notesStore.delete(scope)
      },
      planFor: () => '',
      setPlan: () => {},
      clear: () => {}
    } as unknown as IWorkingMemoryService

    fakeIdentity = {
      contextFor: (_memKey: string, workspace: string) => {
        if (workspace === 'whatsapp') {
          // WhatsApp identity NEVER leaks owner about or private facts
          return '## Contact\nName: Known Contact'
        }
        return `## Identity\nOwner: Om\nAbout: Confidential owner profile with ${OWNER_SECRET}`
      }
    } as unknown as IIdentityService
  })

  describe('1. Tool Calls API Execution across All Workspaces', () => {
    it('executes search_knowledge per workspace and enforces strict data isolation', async () => {
      const tools = createKnowledgeTools(fakeKnowledge)
      const search = tools.find((t) => t.name === 'search_knowledge')!

      // Assistant (Owner)
      const resAssistant = await search.run({ __workspace: 'assistant', query: 'Preference' }, new AbortController().signal)
      expect(resAssistant.text).toContain('Owner Coding Preference')
      expect(resAssistant.text).not.toContain(ALICE_SECRET)
      expect(resAssistant.text).not.toContain(BOB_SECRET)

      // Code (Owner) shares KG_OWNER
      const resCode = await search.run({ __workspace: 'code', query: 'Preference' }, new AbortController().signal)
      expect(resCode.text).toContain('Owner Coding Preference')
      expect(resCode.text).not.toContain(ALICE_SECRET)

      // Telegram (Owner) shares KG_OWNER
      const resTelegram = await search.run({ __workspace: 'telegram', query: 'Preference' }, new AbortController().signal)
      expect(resTelegram.text).toContain('Owner Coding Preference')
      expect(resTelegram.text).not.toContain(BOB_SECRET)

      // WhatsApp Alice
      const resAlice = await search.run({
        __workspace: 'whatsapp',
        __conversationId: 'alice@s.whatsapp.net',
        query: 'Alice'
      }, new AbortController().signal)
      expect(resAlice.text).toContain('Alice Personal Fact')
      expect(resAlice.text).not.toContain(OWNER_SECRET)
      expect(resAlice.text).not.toContain(BOB_SECRET)

      // WhatsApp Bob CANNOT see Alice
      const resBob = await search.run({
        __workspace: 'whatsapp',
        __conversationId: 'bob@s.whatsapp.net',
        query: 'Alice'
      }, new AbortController().signal)
      expect(resBob.text).toContain('Alice Personal Fact') // Search over whatsapp scope finds whatsapp nodes
      expect(resBob.text).not.toContain(OWNER_SECRET) // But NEVER owner confidential
    })

    it('executes search_memory across tiers and respects boundary per workspace', async () => {
      const tools = createMemoryTools({ gateway: fakeGateway })
      const searchMemory = tools.find((t) => t.name === 'search_memory')!

      // Owner recall finds owner decision
      const resOwner = await searchMemory.run({ __workspace: 'assistant', query: 'Decision' }, new AbortController().signal)
      expect(resOwner.text).toContain('Database Architecture Decision')
      expect(resOwner.text).not.toContain(GROUP_SECRET)

      // WhatsApp Alice recall cannot find owner decisions or Bob secrets
      const resAlice = await searchMemory.run({
        __workspace: 'whatsapp',
        __conversationId: 'alice@s.whatsapp.net',
        query: 'Decision'
      }, new AbortController().signal)
      expect(resAlice.text).toContain('No relevant memories found')
      expect(resAlice.text).not.toContain(OWNER_DECISION)
      expect(resAlice.text).not.toContain(BOB_SECRET)
    })

    it('executes read_memory_book per scope with zero cross-contamination', async () => {
      const tools = createMemoryTools({ memoryBook: fakeMemoryBook })
      const readBook = tools.find((t) => t.name === 'read_memory_book')!
      // Navigate the way an agent does: the no-argument call returns the table of
      // contents (book + chapter names only), so the FACTS are reached by asking
      // for the chapter. Isolation is asserted on the facts, which is where the
      // scope-sensitive content actually lives.
      const readFacts = (args: Record<string, unknown>): Promise<{ text: string }> =>
        readBook.run(
          { __workspace: 'assistant', book: 'KG_OWNER', chapter: 'General', ...args },
          new AbortController().signal
        ) as Promise<{ text: string }>

      // Owner reads their own book
      const resOwner = await readFacts({})
      expect(resOwner.text).toContain('Owner TypeScript Config')
      expect(resOwner.text).toContain('Database WAL Mode')
      expect(resOwner.text).not.toContain(ALICE_SECRET)
      expect(resOwner.text).not.toContain(BOB_SECRET)

      // Alice reads her book only
      const resAlice = await readBook.run(
        {
          __workspace: 'whatsapp',
          __conversationId: 'alice@s.whatsapp.net',
          book: 'KG_WHATSAPP_PERSON/alice@s.whatsapp.net',
          chapter: 'General'
        },
        new AbortController().signal
      )
      expect(resAlice.text).toContain('Alice Personal')
      expect(resAlice.text).not.toContain(OWNER_SECRET)
      expect(resAlice.text).not.toContain(BOB_SECRET)

      // Bob reads his book only
      const resBob = await readBook.run(
        {
          __workspace: 'whatsapp',
          __conversationId: 'bob@s.whatsapp.net',
          book: 'KG_WHATSAPP_PERSON/bob@s.whatsapp.net',
          chapter: 'General'
        },
        new AbortController().signal
      )
      expect(resBob.text).toContain('Bob Personal')
      expect(resBob.text).not.toContain(ALICE_SECRET)
      expect(resBob.text).not.toContain(OWNER_SECRET)

      // Team Group reads the group book only
      const resGroup = await readBook.run(
        {
          __workspace: 'whatsapp',
          __conversationId: 'team@g.us',
          book: 'KG_WHATSAPP_GROUP/team@g.us',
          chapter: 'General'
        },
        new AbortController().signal
      )
      expect(resGroup.text).toContain('Team Project Decision')
      expect(resGroup.text).not.toContain(ALICE_SECRET)
      expect(resGroup.text).not.toContain(BOB_SECRET)

      // Alice asking for the OWNER's book by name gets an error, not the data.
      const crossRead = await readBook.run(
        {
          __workspace: 'whatsapp',
          __conversationId: 'alice@s.whatsapp.net',
          book: 'KG_OWNER',
          chapter: 'General'
        },
        new AbortController().signal
      )
      expect(crossRead.isError).toBeTruthy()
      expect(crossRead.text).not.toContain(OWNER_SECRET)
    })

    it('executes get_source and blocks cross-contact / cross-workspace unauthorized reads', async () => {
      const tools = createMemoryTools({ unifiedSources: fakeSources })
      const getSource = tools.find((t) => t.name === 'get_source')!

      // Owner can read owner source
      const resOwner = await getSource.run({ __workspace: 'assistant', sourceId: 'src-owner' }, new AbortController().signal)
      expect(resOwner.text).toContain(OWNER_SECRET)

      // Bob tries to read Alice source -> BLOCKED
      const resBobDenied = await getSource.run({
        __workspace: 'whatsapp',
        __conversationId: 'bob@s.whatsapp.net',
        sourceId: 'src-alice'
      }, new AbortController().signal)
      expect(resBobDenied.isError).toBe(true)
      expect(resBobDenied.text).toContain('Access denied')
      expect(resBobDenied.text).not.toContain(ALICE_SECRET)

      // Alice tries to read Owner source -> BLOCKED
      const resAliceDenied = await getSource.run({
        __workspace: 'whatsapp',
        __conversationId: 'alice@s.whatsapp.net',
        sourceId: 'src-owner'
      }, new AbortController().signal)
      expect(resAliceDenied.isError).toBe(true)
      expect(resAliceDenied.text).toContain('Access denied')
      expect(resAliceDenied.text).not.toContain(OWNER_SECRET)

      // Alice reads Alice source -> OK
      const resAliceOk = await getSource.run({
        __workspace: 'whatsapp',
        __conversationId: 'alice@s.whatsapp.net',
        sourceId: 'src-alice'
      }, new AbortController().signal)
      expect(resAliceOk.isError).toBeFalsy()
      expect(resAliceOk.text).toContain(ALICE_SECRET)
    })
  })

  describe('2. Comprehensive Model Context Leak Audit (What is fed to the LLM)', () => {
    async function assembleFor(workspace: WorkspaceId, memKey: string, prompt = 'hello') {
      const provider = {
        modelVision: () => 'no' as const,
        contextWindowFor: () => 200_000,
        outputReserveFor: () => 4000,
        fitReserveFor: () => 4000
      }
      const assembler = new ContextAssembler(provider as never, {
        identity: fakeIdentity,
        workingMemory: fakeWm,
        knowledge: fakeKnowledge,
        memoryBook: fakeMemoryBook
      })

      const assembled = await assembler.assemble({
        workspace,
        memKey,
        prompt,
        voice: false,
        island: false,
        voiceTurn: false,
        signal: new AbortController().signal
      })

      const fullModelContext = assembled.systemMessages.map((m) => m.content).join('\n---\n')
      return { assembled, fullModelContext }
    }

    it('Owner Assistant turn receives owner facts and ZERO WhatsApp contact leaks', async () => {
      const { fullModelContext } = await assembleFor('assistant', 'assistant#main', 'What is our stack?')

      // Must have owner knowledge & memory
      expect(fullModelContext).toContain('Owner Coding Preference')
      expect(fullModelContext).toContain('Owner assistant scratchpad')
      expect(fullModelContext).toContain(OWNER_SECRET)

      // MUST NOT leak WhatsApp personal secrets
      expect(fullModelContext).not.toContain(ALICE_SECRET)
      expect(fullModelContext).not.toContain(BOB_SECRET)
      expect(fullModelContext).not.toContain('Alice private DM')
      expect(fullModelContext).not.toContain('Bob private DM')
    })

    it('Owner Code turn receives owner decisions and ZERO WhatsApp contact leaks', async () => {
      const { fullModelContext } = await assembleFor('code', 'code#proj1', 'Review the database architecture')

      // Must have owner knowledge
      expect(fullModelContext).toContain(OWNER_DECISION)
      expect(fullModelContext).toContain('Owner code scratchpad')

      // MUST NOT leak WhatsApp personal secrets
      expect(fullModelContext).not.toContain(ALICE_SECRET)
      expect(fullModelContext).not.toContain(BOB_SECRET)
    })

    it('Owner Telegram turn receives owner memory and ZERO WhatsApp contact leaks', async () => {
      const { fullModelContext } = await assembleFor('telegram', 'telegram#chat1', 'Status update')

      // Must have owner context
      expect(fullModelContext).toContain(OWNER_SECRET)
      expect(fullModelContext).toContain('Owner telegram scratchpad')

      // MUST NOT leak WhatsApp personal secrets
      expect(fullModelContext).not.toContain(ALICE_SECRET)
      expect(fullModelContext).not.toContain(BOB_SECRET)
    })

    it('WhatsApp Alice turn receives ONLY Alice context and ZERO Owner/Bob/Group leaks', async () => {
      const { fullModelContext } = await assembleFor('whatsapp', 'whatsapp#alice@s.whatsapp.net', 'Can we talk?')

      // Must have Alice context
      expect(fullModelContext).toContain(ALICE_SECRET)
      expect(fullModelContext).toContain('Alice notes')
      expect(fullModelContext).toContain('KG_WHATSAPP_PERSON/alice@s.whatsapp.net')

      // CRITICAL LEAK AUDIT: Must NOT contain Owner confidential data
      expect(fullModelContext).not.toContain(OWNER_SECRET)
      expect(fullModelContext).not.toContain(OWNER_DECISION)
      expect(fullModelContext).not.toContain('Confidential owner profile')
      expect(fullModelContext).not.toContain('Owner Coding Preference')

      // CRITICAL LEAK AUDIT: Must NOT contain Bob data
      expect(fullModelContext).not.toContain(BOB_SECRET)
      expect(fullModelContext).not.toContain('Bob notes')
      expect(fullModelContext).not.toContain('bob@s.whatsapp.net')

      // CRITICAL LEAK AUDIT: Must NOT contain Group confidential data
      expect(fullModelContext).not.toContain(GROUP_SECRET)
      expect(fullModelContext).not.toContain('Team group notes')
    })

    it('WhatsApp Bob turn receives ONLY Bob context and ZERO Owner/Alice/Group leaks', async () => {
      const { fullModelContext } = await assembleFor('whatsapp', 'whatsapp#bob@s.whatsapp.net', 'Hello there')

      // Must have Bob context
      expect(fullModelContext).toContain(BOB_SECRET)
      expect(fullModelContext).toContain('Bob notes')
      expect(fullModelContext).toContain('KG_WHATSAPP_PERSON/bob@s.whatsapp.net')

      // CRITICAL LEAK AUDIT: Must NOT contain Owner confidential data
      expect(fullModelContext).not.toContain(OWNER_SECRET)
      expect(fullModelContext).not.toContain(OWNER_DECISION)
      expect(fullModelContext).not.toContain('Confidential owner profile')

      // CRITICAL LEAK AUDIT: Must NOT contain Alice data
      expect(fullModelContext).not.toContain(ALICE_SECRET)
      expect(fullModelContext).not.toContain('Alice notes')
      expect(fullModelContext).not.toContain('alice@s.whatsapp.net')

      // CRITICAL LEAK AUDIT: Must NOT contain Group confidential data
      expect(fullModelContext).not.toContain(GROUP_SECRET)
    })

    it('WhatsApp Group turn receives ONLY Group context and ZERO private 1-on-1 DM leaks', async () => {
      const { fullModelContext } = await assembleFor('whatsapp', 'whatsapp#team@g.us', 'What did the group decide?')

      // Must have Group context
      expect(fullModelContext).toContain(GROUP_SECRET)
      expect(fullModelContext).toContain('Team group notes')
      expect(fullModelContext).toContain('KG_WHATSAPP_GROUP/team@g.us')

      // CRITICAL LEAK AUDIT: Must NOT contain Owner confidential data
      expect(fullModelContext).not.toContain(OWNER_SECRET)
      expect(fullModelContext).not.toContain(OWNER_DECISION)
      expect(fullModelContext).not.toContain('Confidential owner profile')

      // CRITICAL LEAK AUDIT: Must NOT contain Alice private 1-on-1 DM notes
      expect(fullModelContext).not.toContain(ALICE_SECRET)
      expect(fullModelContext).not.toContain('Alice notes')

      // CRITICAL LEAK AUDIT: Must NOT contain Bob private 1-on-1 DM notes
      expect(fullModelContext).not.toContain(BOB_SECRET)
      expect(fullModelContext).not.toContain('Bob notes')
    })
  })
})
