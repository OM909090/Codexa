import { describe, it, expect } from 'vitest'
import { createKnowledgeTools } from '../main/agent/tools/builtin/KnowledgeTools'
import { createMemoryTools } from '../main/agent/tools/builtin/MemoryTools'
import type {
  IKnowledgeService,
  IKnowledgeGateway,
  RecallOptions,
  RecallResult,
  RecallItem
} from '../main/contracts'
import type { IMemoryBookService } from '../main/knowledge/MemoryBookService'
import type { UnifiedSourceRepository, SourceEventRow } from '../main/db/repositories/UnifiedSourceRepository'
import type { IWorkingMemoryService } from '../main/contracts'
import type { KgNode, KgNodeDetail } from '@shared/ipc'

describe('Unified Knowledge & Memory Tools Suite', () => {
  describe('KnowledgeTools', () => {
    function fakeKnowledgeService(nodes: KgNode[], details: Record<string, KgNodeDetail> = {}) {
      const verifiedList: Array<{ id: string; outcome: string; note?: string }> = []
      const service = ({

        graph: () => ({ graph: { nodes, edges: [] }, stats: { nodes: nodes.length, edges: 0, byType: {} } }),
        search: (q: string) => nodes.filter((n) => n.name.toLowerCase().includes(q.toLowerCase())),
        searchSemantic: async (q: string, opts?: any) => {
          return nodes.filter((n) => {
            const matchesQuery = n.name.toLowerCase().includes(q.toLowerCase()) || (n.summary ?? '').toLowerCase().includes(q.toLowerCase())
            const isOwner = opts?.allowPrivate ?? true
            if (!isOwner && n.ownerPrivate) return false
            return matchesQuery
          })
        },
        node: (id: string) => details[id] ?? null,
        verify: (id: string, outcome: any, opts?: any) => {
          verifiedList.push({ id, outcome, note: opts?.note })
          return { ok: true, detail: `verified ${id} as ${outcome}` }
        }
      } as unknown as IKnowledgeService)
      return { service, verifiedList }
    }

    it('creates search_knowledge, knowledge_neighbors, and verify_knowledge', () => {
      const { service } = fakeKnowledgeService([])
      const tools = createKnowledgeTools(service)
      const names = tools.map((t) => t.name)
      expect(names).toContain('search_knowledge')
      expect(names).toContain('knowledge_neighbors')
      expect(names).toContain('verify_knowledge')
    })

    it('search_knowledge finds nodes in caller workspace scope', async () => {
      const nodes: KgNode[] = [
        {
          id: 'pref:ts',
          type: 'preference',
          name: 'TypeScript Strict Mode',
          summary: 'Always prefer TypeScript strict mode without any casts',
          scope: 'global',
          ownerPrivate: false,
          confidence: 0.95,
          mentionCount: 3,
          createdAt: 0,
          updatedAt: 0
        },
        {
          id: 'dec:rag',
          type: 'decision',
          name: 'Hybrid Graph RAG',
          summary: 'Adopted LightRAG + Qdrant hybrid vectors',
          scope: 'global',
          ownerPrivate: false,
          confidence: 0.9,
          mentionCount: 5,
          createdAt: 0,
          updatedAt: 0
        }
      ]
      const { service } = fakeKnowledgeService(nodes)
      const tools = createKnowledgeTools(service)
      const searchTool = tools.find((t) => t.name === 'search_knowledge')!

      // Assistant (owner) search
      const res = await searchTool.run({
        __workspace: 'assistant',
        query: 'TypeScript'
      }, new AbortController().signal)
      expect(res.isError).toBeFalsy()
      expect(res.text).toContain('TypeScript Strict Mode')
      expect(res.text).toContain('pref:ts')

      // Filter by type
      const resFiltered = await searchTool.run({
        __workspace: 'code',
        query: 'Hybrid',
        type: 'decision'
      }, new AbortController().signal)
      expect(resFiltered.text).toContain('Hybrid Graph RAG')
    })

    it('knowledge_neighbors traverses relationships and sources', async () => {
      const node: KgNode = {
        id: 'dec:rag',
        type: 'decision',
        name: 'Hybrid Graph RAG',
        summary: 'Decided on hybrid vector + graph RAG',
        scope: 'global',
        ownerPrivate: false,
        confidence: 0.9,
        mentionCount: 2,
        createdAt: 0,
        updatedAt: 0
      }
      const details: Record<string, KgNodeDetail> = {
        'dec:rag': {
          node,
          edges: [
            {
              id: 'edge:1',
              sourceId: 'dec:rag',
              targetId: 'proj:codexa',
              rel: 'PART_OF_PROJECT',
              scope: 'global',
              ownerPrivate: false,
              confidence: 0.9,
              weight: 1
            }
          ],
          neighbors: [
            {
              id: 'proj:codexa',
              type: 'project',
              name: 'Codexa AI IDE',
              scope: 'global',
              ownerPrivate: false,
              confidence: 1.0,
              mentionCount: 10,
              createdAt: 0,
              updatedAt: 0
            }
          ],
          sources: [
            {
              sourceKind: 'session',
              sourceRef: 'session:s-123',
              createdAt: 0
            } as any
          ]
        }
      }

      const { service } = fakeKnowledgeService([node], details)
      const tools = createKnowledgeTools(service)
      const neighborsTool = tools.find((t) => t.name === 'knowledge_neighbors')!

      const res = await neighborsTool.run({
        __workspace: 'code',
        nodeId: 'dec:rag'
      }, new AbortController().signal)
      expect(res.isError).toBeFalsy()
      expect(res.text).toContain('PART_OF_PROJECT')
      expect(res.text).toContain('proj:codexa')
      expect(res.text).toContain('session:s-123')
    })

    it('verify_knowledge confirms facts for owner and denies non-owner', async () => {
      const node: KgNode = {
        id: 'fact:1',
        type: 'fact',
        name: 'Database is SQLite',
        scope: 'global',
        ownerPrivate: false,
        confidence: 0.8,
        mentionCount: 1,
        createdAt: 0,
        updatedAt: 0
      }
      const { service, verifiedList } = fakeKnowledgeService([node], {
        'fact:1': { node, edges: [], neighbors: [], sources: [] }
      })
      const tools = createKnowledgeTools(service)
      const verifyTool = tools.find((t) => t.name === 'verify_knowledge')!

      // Non-owner (whatsapp) cannot verify
      const denied = await verifyTool.run({
        __workspace: 'whatsapp',
        __conversationId: '12345@s.whatsapp.net',
        nodeId: 'fact:1',
        outcome: 'confirmed'
      }, new AbortController().signal)
      expect(denied.isError).toBe(true)
      expect(denied.text).toContain('Permission denied')
      expect(verifiedList).toHaveLength(0)

      // Owner confirms
      const confirmed = await verifyTool.run({
        __workspace: 'assistant',
        nodeId: 'fact:1',
        outcome: 'confirmed',
        note: 'Verified in codebase'
      }, new AbortController().signal)
      expect(confirmed.isError).toBeFalsy()
      expect(confirmed.text).toContain('confirmed')
      expect(verifiedList).toEqual([{ id: 'fact:1', outcome: 'confirmed', note: 'Verified in codebase' }])
    })
  })

  describe('MemoryTools', () => {
    it('creates search_memory, read_memory_book, get_source, and update_notes', () => {
      const tools = createMemoryTools({
        gateway: { recall: async () => ({ query: '', items: [], emptyStores: [], unavailableStores: [] }) },
        memoryBook: { getIndex: () => ({ scope: '', entries: [], categoryCounts: {}, loadedAt: 0 }) } as never,
        unifiedSources: {} as never,
        workingMemory: {} as never
      })
      const names = tools.map((t) => t.name)
      expect(names).toContain('search_memory')
      expect(names).toContain('read_memory_book')
      expect(names).toContain('get_source')
      expect(names).toContain('update_notes')
    })

    it('search_memory performs fused recall across tiers', async () => {
      const fakeGateway: IKnowledgeGateway = {
        recall: async (query: string, _opts?: RecallOptions): Promise<RecallResult> => {
          const items: RecallItem[] = [
            {
              store: 'knowledge',
              ref: 'node:1',
              name: 'ESLint Rules',
              summary: 'Enforce TypeScript eslint rules on save',
              score: 0.88,
              evidence: '(conf 0.95 · ×3)',
              followable: true
            },
            {
              store: 'experience',
              ref: 'ep:1',
              name: 'Build Fix Experience',
              summary: 'Fixed broken module import in previous task',
              score: 0.75,
              evidence: '(success · 2d ago)',
              followable: false
            }
          ]
          return { query, items, emptyStores: [], unavailableStores: [] }
        }
      }

      const tools = createMemoryTools({ gateway: fakeGateway })
      const searchMemory = tools.find((t) => t.name === 'search_memory')!

      const res = await searchMemory.run({
        __workspace: 'assistant',
        query: 'ESLint'
      }, new AbortController().signal)
      expect(res.isError).toBeFalsy()
      expect(res.text).toContain('ESLint Rules')
      expect(res.text).toContain('Build Fix Experience')
      expect(res.text).toContain('[KNOWLEDGE]')
      expect(res.text).toContain('[EXPERIENCE]')
    })

    it('read_memory_book navigates books → chapters → facts without truncation', async () => {
      // The library replaced the flat category index: an agent opens a book,
      // then a chapter, then reads the facts filed under it.
      const library = {
        scope: 'KG_OWNER',
        loadedAt: Date.now(),
        books: [
          {
            id: 'bk-prefs',
            scope: 'KG_OWNER',
            slug: 'preferences',
            title: 'Preferences',
            kind: 'topic' as const,
            summary: null,
            createdAt: 0,
            updatedAt: 0,
            chapterCount: 1,
            entryCount: 1,
            chapters: [
              {
                id: 'ch-look',
                bookId: 'bk-prefs',
                slug: 'look-and-feel',
                title: 'Look and feel',
                summary: null,
                ordinal: 0,
                createdAt: 0,
                updatedAt: 0,
                entries: [
                  {
                    id: 'en-dark',
                    chapterId: 'ch-look',
                    title: 'Dark Mode Preferred',
                    detail: null,
                    recordKind: 'kg_node',
                    recordRef: 'node-dark-mode',
                    provenance: 'owner/assistant/session:1',
                    confidence: 0.95,
                    importance: 0.6,
                    isCurrent: true,
                    supersededBy: null,
                    verifiedAt: null,
                    createdAt: 0,
                    updatedAt: 0
                  }
                ]
              }
            ]
          },
          {
            id: 'bk-dec',
            scope: 'KG_OWNER',
            slug: 'decisions',
            title: 'Decisions',
            kind: 'decision' as const,
            summary: null,
            createdAt: 0,
            updatedAt: 0,
            chapterCount: 1,
            entryCount: 1,
            chapters: [
              {
                id: 'ch-testing',
                bookId: 'bk-dec',
                slug: 'testing',
                title: 'Testing',
                summary: null,
                ordinal: 0,
                createdAt: 0,
                updatedAt: 0,
                entries: [
                  {
                    id: 'en-vitest',
                    chapterId: 'ch-testing',
                    title: 'Use Vitest for Unit Testing',
                    detail: null,
                    recordKind: 'kg_node',
                    recordRef: 'node-vitest',
                    provenance: 'owner/code/session:2',
                    confidence: 1,
                    importance: 0.6,
                    isCurrent: true,
                    supersededBy: null,
                    verifiedAt: null,
                    createdAt: 0,
                    updatedAt: 0
                  }
                ]
              }
            ]
          }
        ]
      }

      const fakeBook = {
        getLibrary: () => library,
        findBook: (_scope: string, name: string) =>
          library.books.find((b) => b.slug === name || b.title === name),
        ensureBook: () => {
          throw new Error('not used in this read test')
        },
        ensureChapter: () => {
          throw new Error('not used in this read test')
        },
        addEntry: () => {
          throw new Error('not used in this read test')
        },
        supersedeEntry: () => {
          throw new Error('not used in this read test')
        },
        verifyEntry: () => {},
        removeScope: () => {},
        listRevisions: () => [],
        renderIndex: () => '',
        bootstrap: () => null,
      } as unknown as IMemoryBookService

      const tools = createMemoryTools({ memoryBook: fakeBook })
      const readBook = tools.find((t) => t.name === 'read_memory_book')!

      // No arguments → the table of contents (names the books, not the facts).
      const toc = await readBook.run({ __workspace: 'assistant' }, new AbortController().signal)
      expect(toc.isError).toBeFalsy()
      expect(toc.text).toContain('Preferences')
      expect(toc.text).toContain('Decisions')
      expect(toc.text).not.toContain('Dark Mode Preferred')

      // A book → its chapters.
      const bookRes = await readBook.run(
        { __workspace: 'assistant', book: 'Preferences' },
        new AbortController().signal
      )
      expect(bookRes.text).toContain('Look and feel')

      // A chapter → its facts, with the id needed to supersede later.
      const factRes = await readBook.run(
        { __workspace: 'assistant', book: 'Preferences', chapter: 'Look and feel' },
        new AbortController().signal
      )
      expect(factRes.text).toContain('Dark Mode Preferred')
      expect(factRes.text).toContain('en-dark')
      expect(factRes.text).not.toContain('Use Vitest for Unit Testing')
    })

    it('get_source retrieves untruncated sources and enforces privacy boundary', async () => {
      const sourceStore: Record<string, SourceEventRow> = {
        'src-owner': {
          sourceId: 'src-owner',
          eventId: 'evt-owner-1',
          workspace: 'assistant',
          sourceChannel: 'desktop',
          sourceType: 'user_message',
          speakerName: 'Om',
          speakerType: 'owner',
          content: 'Please make sure all database operations use transaction rollbacks on failure.',
          contentHash: 'hash1',
          ingestionStatus: 'archived',
          timestamp: Date.now(),
          createdAt: Date.now(),
          updatedAt: Date.now()
        },
        'src-alice': {
          sourceId: 'src-alice',
          eventId: 'evt-alice-1',
          workspace: 'whatsapp',
          contactId: 'alice@s.whatsapp.net',
          sourceChannel: 'whatsapp',
          sourceType: 'user_message',
          speakerName: 'Alice',
          speakerType: 'contact',
          content: 'Hey Om, can we meet tomorrow at 10am?',
          contentHash: 'hash2',
          ingestionStatus: 'archived',
          timestamp: Date.now(),
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
      }

      const fakeSources = {
        get: (id: string) => sourceStore[id],
        byEventId: (id: string) => Object.values(sourceStore).find((s) => s.eventId === id)
      } as unknown as UnifiedSourceRepository

      const tools = createMemoryTools({ unifiedSources: fakeSources })
      const getSource = tools.find((t) => t.name === 'get_source')!

      // Owner workspace can read owner source
      const resOwner = await getSource.run({
        __workspace: 'code',
        sourceId: 'src-owner'
      }, new AbortController().signal)
      expect(resOwner.isError).toBeFalsy()
      expect(resOwner.text).toContain('transaction rollbacks')

      // WhatsApp contact Bob CANNOT read Alice source
      const resDenied = await getSource.run({
        __workspace: 'whatsapp',
        __conversationId: 'bob@s.whatsapp.net',
        sourceId: 'src-alice'
      }, new AbortController().signal)
      expect(resDenied.isError).toBe(true)
      expect(resDenied.text).toContain('Access denied')

      // Alice CAN read her own source
      const resAlice = await getSource.run({
        __workspace: 'whatsapp',
        __conversationId: 'alice@s.whatsapp.net',
        sourceId: 'src-alice'
      }, new AbortController().signal)
      expect(resAlice.isError).toBeFalsy()
      expect(resAlice.text).toContain('Hey Om, can we meet tomorrow')
    })

    it('update_notes maintains durable session notes across operations', async () => {
      const notesMap = new Map<string, string>()
      const fakeWm: IWorkingMemoryService = {
        appendNote: (scope: string, text: string) => {
          const cur = notesMap.get(scope) ?? ''
          const updated = cur ? `${cur}\n${text}` : text
          notesMap.set(scope, updated)
          return updated.length
        },
        setNotes: (scope: string, text: string) => {
          notesMap.set(scope, text)
          return text.length
        },
        notesFor: (scope: string) => notesMap.get(scope) ?? '',
        clearNotes: (scope: string) => {
          notesMap.delete(scope)
        },
        planFor: () => '',
        setPlan: () => {},
        clear: () => {}
      } as unknown as IWorkingMemoryService

      const tools = createMemoryTools({ workingMemory: fakeWm })
      const updateNotes = tools.find((t) => t.name === 'update_notes')!

      // Append note 1
      const res1 = await updateNotes.run({
        __workspace: 'assistant',
        __scope: 'assistant#task-1',
        notes: 'Decision: Use SQLite WAL mode for concurrency.',
        mode: 'append'
      }, new AbortController().signal)
      expect(res1.isError).toBeFalsy()
      expect(res1.text).toContain('SQLite WAL mode')

      // Append note 2
      const res2 = await updateNotes.run({
        __workspace: 'assistant',
        __scope: 'assistant#task-1',
        notes: 'Gotcha: Must close prepared statements during disposal.',
        mode: 'append'
      }, new AbortController().signal)
      expect(res2.text).toContain('SQLite WAL mode')
      expect(res2.text).toContain('Must close prepared statements')

      // Replace note
      await updateNotes.run({
        __workspace: 'assistant',
        __scope: 'assistant#task-1',
        notes: 'Clean summary of findings only.',
        mode: 'replace'
      }, new AbortController().signal)
      expect(fakeWm.notesFor('assistant#task-1')).toBe('Clean summary of findings only.')

      // Clear note
      await updateNotes.run({
        __workspace: 'assistant',
        __scope: 'assistant#task-1',
        mode: 'clear'
      }, new AbortController().signal)
      expect(fakeWm.notesFor('assistant#task-1')).toBe('')
    })
    it('remember_contact stages multi-field writes and auto-applies single-field callThem', async () => {
      const staged: Array<{ scope: string; patch: Record<string, string>; id: string }> = []
      const accepted: Array<{ scope: string; id: string }> = []
      const fakeIdentity = {
        contextFor: () => '',
        getProfile: () => null,
        listMemories: () => [],
        getOwner: () => ({}),
        updateProfile: () => {
          throw new Error('direct writes are not permitted for remember_contact')
        },
        addMemory: () => ({}),
        removeMemory: () => false,
        forget: () => {},
        forgetProfile: () => false,
        stageProfileWrite: (scope: string, patch: Record<string, string>, provenance: string) => {
          const id = `staged:${staged.length + 1}`
          staged.push({ scope, patch, id })
          return id
        },
        acceptStagedWrite: (scope: string, stagedId: string) => {
          accepted.push({ scope, id: stagedId })
          return { ...staged.find((s) => s.id === stagedId)!.patch, scope }
        },
        rejectStagedWrite: () => true,
        listStagedWrites: () => [],
        forgetScope: () => 0
      } as never
      const tools = createMemoryTools({ identity: fakeIdentity })
      const remember = tools.find((t) => t.name === 'remember_contact')!
      // Single callThem → auto-applied (staged then immediately accepted).
      const r1 = await remember.run({ __workspace: 'whatsapp', __conversationId: 'alice@s.whatsapp.net', callThem: 'Alice' }, new AbortController().signal)
      expect(r1.text).toContain('callThem: Alice')
      expect(accepted).toEqual([{ scope: 'whatsapp#alice@s.whatsapp.net', id: 'staged:1' }])
      // Multi-field → staged, NOT applied.
      const r2 = await remember.run({ __workspace: 'whatsapp', __conversationId: 'bob@s.whatsapp.net', relation: "Om's designer", notes: 'Prefers concise updates' }, new AbortController().signal)
      expect(r2.text).toContain('Staged for owner review')
      expect(staged.find((s) => s.id === 'staged:2')?.scope).toBe('whatsapp#bob@s.whatsapp.net')
      expect(accepted).toHaveLength(1)
    })

    it('update_contact_book writes directly to the scoped book with agent provenance', async () => {
      const written: Array<Record<string, unknown>> = []
      const fakeBook = {
        ensureBook: () => ({ id: 'book-1', slug: 'book-for-x', title: 'Book for x', kind: 'collection' }),
        ensureChapter: () => ({ id: 'ch-1', title: 'General' }),
        addEntry: (input: Record<string, unknown>) => {
          written.push(input)
          return { id: 'entry:1', ...input }
        }
      } as unknown as IMemoryBookService
      const tools = createMemoryTools({ memoryBook: fakeBook })
      const update = tools.find((t) => t.name === 'update_contact_book')!
      const res = await update.run({
        __workspace: 'whatsapp',
        __conversationId: 'alice@s.whatsapp.net',
        title: 'Moved to Bengaluru next week',
        kind: 'commitment',
        importance: 0.8
      }, new AbortController().signal)
      expect(res.text).toContain('Filed')
      expect(written).toHaveLength(1)
      expect(written[0]!.scope).toBe('whatsapp#alice@s.whatsapp.net')
      expect(written[0]!.recordKind).toBe('commitment')
      expect(String(written[0]!.provenance)).toContain('alice@s.whatsapp.net')
    })
  })
})
