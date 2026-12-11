import { createLogger } from '@shared/logger'
import { isOwnerWorkspace, isWorkspaceId, type WorkspaceId } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
import type {
  IIdentityService,
  IKnowledgeGateway,
  IWorkingMemoryService,
  RecallStore,
  ToolResult
} from '../../../contracts'
import { BOOK_KINDS, type BookKind, type IMemoryBookService } from '../../../knowledge/MemoryBookService'
import type { UnifiedSourceRepository } from '../../../db/repositories/UnifiedSourceRepository'
import type { Tool } from '../../types'
import { OWNER_GRAPH, personScope, groupScope } from '../../../knowledge/scopeResolver'
import { readEnumList } from '../toolInput'

const log = createLogger('tools:memory')

const MAX_RECALL_LIMIT = 20
const DEFAULT_RECALL_LIMIT = 8
const RECALL_STORES: readonly RecallStore[] = ['knowledge', 'experience', 'recipe', 'profile']

/** Strip local filesystem paths, SQLite internal codes, and stack frames before
 *  returning a tool error message to the model context. */
export function sanitizeMemoryError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  const firstLine = raw.split(/\r?\n/)[0] ?? ''
  const cleaned = firstLine
    .replace(/\bSQLITE_[A-Z0-9_]+\b:?\s*/g, 'database error: ')
    .replace(/(?:[A-Za-z]:\\[^\s'",;)]+|(?:\/[A-Za-z0-9._-]+){2,})/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
  return cleaned || 'unexpected storage error'
}

function resolveScope(input: Record<string, unknown>): {
  scope: string
  workspace: WorkspaceId
  conversationId?: string
  isOwner: boolean
} {
  const rawWs = input.__workspace
  const conversationId = typeof input.__conversationId === 'string' ? input.__conversationId.trim() : undefined
  const scopeKey = typeof input.__scope === 'string' ? input.__scope.trim() : ''
  // Fail closed when __workspace is missing/unknown — never default to owner 'assistant'.
  if (!isWorkspaceId(rawWs)) {
    return { scope: 'whatsapp:unattributed', workspace: 'whatsapp', conversationId, isOwner: false }
  }
  const workspace: WorkspaceId = rawWs
  const isWaMaster =
    workspace === 'whatsapp' &&
    (isMasterConversation(conversationId) ||
      scopeKey === 'whatsapp#wa-master' ||
      scopeKey.endsWith('#wa-master') ||
      input.__ownerRelay === true)
  const isOwner = isOwnerWorkspace(workspace) || isWaMaster || input.__ownerRelay === true

  if (isOwner) {
    return { scope: OWNER_GRAPH, workspace, conversationId, isOwner: true }
  }

  if (conversationId?.endsWith('@g.us')) {
    return { scope: groupScope(conversationId), workspace, conversationId, isOwner: false }
  }
  if (conversationId) {
    return { scope: personScope(conversationId), workspace, conversationId, isOwner: false }
  }

  return { scope: 'whatsapp:unattributed', workspace, conversationId, isOwner: false }
}

export interface MemoryToolsDeps {
  gateway?: IKnowledgeGateway
  memoryBook?: IMemoryBookService
  unifiedSources?: UnifiedSourceRepository
  workingMemory?: IWorkingMemoryService
  identity?: IIdentityService
}

/**
 * Construct the Unified Memory tools:
 *   • search_memory — cross-store semantic+lexical recall (KG, episodes, recipes, profile)
 *   • read_memory_book — inspect and paginate memory book categories without prompt truncation
 *   • get_source — retrieve complete untruncated source messages from ukg_sources
 *   • update_notes — agent scratchpad tool for tracking multi-turn task state & decisions
 */
export function createMemoryTools(deps: MemoryToolsDeps): Tool[] {
  const tools: Tool[] = []

  // ── 1. search_memory ────────────────────────────────────────────────────────
  if (deps.gateway) {
    const gateway = deps.gateway
    tools.push({
      name: 'search_memory',
      description:
        'Unified recall across all memory tiers (Knowledge Graph, Past Task Experiences/Episodes, ' +
        'Procedural Recipes, and Long-Term Profile) using normalized 6-weight fusion ranking. ' +
        'Use this when you need cross-cutting recall about user preferences, previous similar tasks, ' +
        'or past solutions to similar problems.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: true,
      timeoutMs: 15_000,
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search query or topic to recall.'
          },
          stores: {
            type: 'array',
            items: { type: 'string', enum: ['knowledge', 'experience', 'recipe', 'profile'] },
            description: 'Optional subset of memory stores to search. Default: all permitted stores.'
          },
          limit: {
            type: 'number',
            description: `Maximum items to return (default ${DEFAULT_RECALL_LIMIT}, max ${MAX_RECALL_LIMIT}).`
          }
        },
        required: ['query']
      },
      async run(input): Promise<ToolResult> {
        const query = typeof input.query === 'string' ? input.query.trim() : ''
        if (!query) {
          return { text: 'Provide a non-empty `query` to search memory.', isError: true }
        }

        const { workspace, scope, isOwner } = resolveScope(input)
        const limit = Math.min(
          MAX_RECALL_LIMIT,
          Math.max(1, typeof input.limit === 'number' ? Math.floor(input.limit) : DEFAULT_RECALL_LIMIT)
        )
        const parsedStores = readEnumList(input.stores, RECALL_STORES, 'stores')
        if (!parsedStores.ok) {
          return { text: parsedStores.error, isError: true }
        }
        const stores = parsedStores.value

        try {
          const result = await gateway.recall(query, {
            workspace: isOwner ? (isOwnerWorkspace(workspace) ? workspace : 'assistant') : workspace,
            scope,
            stores,
            limit
          })

          if (result.items.length === 0) {
            return { text: `No relevant memories found across tiers for query: "${query}".` }
          }

          const lines = [
            `Recalled ${result.items.length} item(s) across memory tiers:\n`
          ]

          for (const item of result.items) {
            lines.push(`• [${item.store.toUpperCase()}] "${item.name}" (score: ${item.score.toFixed(2)}, ${item.evidence})`)
            if (item.summary) lines.push(`  Summary: ${item.summary}`)
            lines.push(`  Ref: [${item.ref}]`)
          }

          return { text: lines.join('\n') }
        } catch (err) {
          log.warn('search_memory failed:', err)
          return { text: `Memory search failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })
  }

  // ── 2. read_memory_book ────────────────────────────────────────────────────
  if (deps.memoryBook) {
    const memoryBook = deps.memoryBook
    tools.push({
      name: 'read_memory_book',
      description:
        'Navigate the Memory Library — a hierarchy of books → chapters → durable facts that you ' +
        'maintain yourself. With no arguments it returns the table of contents. Pass `book` to list ' +
        'that book\'s chapters, or `chapter` to read the facts filed under one. Use this when a ' +
        'prompt mentions something related to what you already know about this person or project.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: true,
      timeoutMs: 10_000,
      inputSchema: {
        type: 'object',
        properties: {
          book: {
            type: 'string',
            description: 'Book title or slug (e.g. "Projects", "reading"). Omit for the full table of contents.'
          },
          chapter: {
            type: 'string',
            description: 'Chapter title or slug within the book, to read its facts.'
          },
          limit: {
            type: 'number',
            description: 'Max facts to return (default 25, max 100).'
          }
        }
      },
      async run(input): Promise<ToolResult> {
        const { scope } = resolveScope(input)
        const limit = Math.min(100, Math.max(1, typeof input.limit === 'number' ? Math.floor(input.limit) : 25))
        const bookArg = typeof input.book === 'string' ? input.book.trim() : ''
        const chapterArg = typeof input.chapter === 'string' ? input.chapter.trim() : ''

        try {
          const lib = memoryBook.getLibrary(scope)
          if (lib.books.length === 0) {
            return { text: `The memory library for scope [${scope}] is empty. Create a book with \`create_book\` when you learn something worth keeping.` }
          }

          if (!bookArg) {
            const lines = [`Memory library [${scope}] — ${lib.books.length} book(s):`]
            for (const b of lib.books) {
              lines.push(`▸ ${b.title} [${b.kind}] — ${b.entryCount} fact(s)`)
              for (const c of b.chapters) lines.push(`    • ${c.title} (${c.entries.length})`)
            }
            lines.push(`\nPass \`book\` to open one, or \`chapter\` to read its facts.`)
            return { text: lines.join('\n') }
          }

          const book = memoryBook.findBook(scope, bookArg)
          if (!book) {
            const names = lib.books.map((b) => b.title).join(', ')
            return { text: `No book matching "${bookArg}" in [${scope}]. Available books: ${names}`, isError: true }
          }
          const full = lib.books.find((b) => b.id === book.id)

          if (!chapterArg) {
            const lines = [`Book "${book.title}" [${book.kind}] in [${scope}] — ${full?.chapters.length ?? 0} chapter(s):`]
            for (const c of full?.chapters ?? []) {
              lines.push(`▸ ${c.title} (${c.entries.length} fact(s))${c.summary ? ` — ${c.summary}` : ''}`)
            }
            lines.push(`\nPass \`chapter\` to read the facts in one.`)
            return { text: lines.join('\n') }
          }

          const chapter =
            (full?.chapters ?? []).find(
              (c) => c.slug.toLowerCase() === chapterArg.toLowerCase() || c.title.toLowerCase() === chapterArg.toLowerCase()
            ) ?? (full?.chapters ?? []).find((c) => c.title.toLowerCase().includes(chapterArg.toLowerCase()))
          if (!chapter) {
            const names = (full?.chapters ?? []).map((c) => c.title).join(', ')
            return { text: `No chapter matching "${chapterArg}" in book "${book.title}". Available chapters: ${names}`, isError: true }
          }
          const capped = chapter.entries.slice(0, limit)
          const lines = [`"${book.title}" → "${chapter.title}" (${chapter.entries.length} fact(s)) in [${scope}]:`]
          for (const e of capped) {
            lines.push(`• ${e.title}`)
            if (e.detail) lines.push(`  ${e.detail}`)
            lines.push(`  id: ${e.id} | confidence ${Math.round(e.confidence * 100)}% | importance ${Math.round(e.importance * 100)}%`)
            if (e.provenance) lines.push(`  provenance: ${e.provenance}`)
          }
          if (chapter.entries.length > limit) {
            lines.push(`\n… +${chapter.entries.length - limit} more fact(s). Raise \`limit\` for more.`)
          }
          lines.push(`\nEntry ids let you supersede a fact with \`supersede_fact\`.`)
          return { text: lines.join('\n') }
        } catch (err) {
          log.warn('read_memory_book failed:', err)
          return { text: `Failed to read memory library: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })

    // ── 2b. create_book ──────────────────────────────────────────────────────
    tools.push({
      name: 'create_book',
      description:
        'Create a book in the memory library — a durable subject worth keeping its own space (a ' +
        'person, a project, a topic, a document). Idempotent: returns the existing book if one with ' +
        'that title already exists. Add chapters with `add_chapter` and facts with `remember_fact`.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'The book title, e.g. "Projects" or "Rahul Sharma".' },
          kind: { type: 'string', enum: [...BOOK_KINDS], description: 'What the book is about. Default "topic".' },
          summary: { type: 'string', description: 'One line on what this book collects.' }
        },
        required: ['title']
      },
      async run(input): Promise<ToolResult> {
        const { scope } = resolveScope(input)
        const title = typeof input.title === 'string' ? input.title.trim() : ''
        if (!title) return { text: 'Provide a `title` for the book.', isError: true }
        try {
          const existed = memoryBook.findBook(scope, title) !== undefined
          const book = memoryBook.ensureBook(scope, title, {
            kind: typeof input.kind === 'string' ? (input.kind as BookKind) : 'topic',
            summary: typeof input.summary === 'string' ? input.summary : undefined
          })
          return {
            text: `${existed ? 'Book already exists' : 'Created book'}: "${book.title}" [${book.kind}] id=${book.id}. ` +
              'Now add a chapter with `add_chapter`.'
          }
        } catch (err) {
          return { text: `Failed to create book: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })

    // ── 2c. add_chapter ──────────────────────────────────────────────────────
    tools.push({
      name: 'add_chapter',
      description:
        'Add or open a chapter inside a book in the memory library. Idempotent on the chapter title. ' +
        'Use this when a subject has grown enough to need its own section, or when the existing ' +
        'chapters no longer fit what you learned.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          book: { type: 'string', description: 'The book title or slug the chapter belongs to.' },
          title: { type: 'string', description: 'The chapter title, e.g. "Reading habits".' },
          summary: { type: 'string', description: 'One line on what this chapter holds.' }
        },
        required: ['book', 'title']
      },
      async run(input): Promise<ToolResult> {
        const { scope } = resolveScope(input)
        const bookArg = typeof input.book === 'string' ? input.book.trim() : ''
        const title = typeof input.title === 'string' ? input.title.trim() : ''
        if (!bookArg || !title) return { text: 'Provide both `book` and `title`.', isError: true }
        try {
          const book = memoryBook.findBook(scope, bookArg)
          if (!book) return { text: `No book matching "${bookArg}". Create it with \`create_book\` first.`, isError: true }
          const chapter = memoryBook.ensureChapter(book.id, title, {
            summary: typeof input.summary === 'string' ? input.summary : undefined
          })
          return { text: `Chapter "${chapter.title}" is ready in book "${book.title}" (id=${chapter.id}). File facts with \`remember_fact\`.` }
        } catch (err) {
          return { text: `Failed to add chapter: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })

    // ── 2d. remember_fact ────────────────────────────────────────────────────
    tools.push({
      name: 'remember_fact',
      description:
        'Record one durable fact in the memory library, filed under a chapter. This is how YOU keep ' +
        'memory — do not rely on a background process. Use it for things that stay true beyond this ' +
        'conversation: preferences, decisions, facts about a person or project, and what you concluded ' +
        'while working. Scope comes from the conversation, so a WhatsApp contact only writes to their ' +
        'own book.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          book: { type: 'string', description: 'Book title or slug to file this under.' },
          chapter: { type: 'string', description: 'Chapter title or slug within the book. Created if missing.' },
          title: { type: 'string', description: 'The fact as a short standalone statement.' },
          detail: { type: 'string', description: 'Optional supporting detail.' },
          confidence: { type: 'number', description: 'How sure you are, 0–1 (default 0.8; 1 only when provenance/evidence is supplied).' },
          importance: { type: 'number', description: 'How much this matters long-term, 0–1 (default 0.5).' },
          provenance: { type: 'string', description: 'Where this came from, e.g. "user said", "file:src/x.ts".' }
        },
        required: ['book', 'chapter', 'title']
      },
      async run(input): Promise<ToolResult> {
        const { scope } = resolveScope(input)
        const bookArg = typeof input.book === 'string' ? input.book.trim() : ''
        const chapterArg = typeof input.chapter === 'string' ? input.chapter.trim() : ''
        const title = typeof input.title === 'string' ? input.title.trim() : ''
        if (!bookArg || !chapterArg || !title) {
          return { text: 'Provide `book`, `chapter` and `title`.', isError: true }
        }
        try {
          const book = memoryBook.findBook(scope, bookArg)
          const resolvedBook = book ?? memoryBook.ensureBook(scope, bookArg)
          const chapter = memoryBook.ensureChapter(resolvedBook.id, chapterArg)
          const provenance = typeof input.provenance === 'string' && input.provenance.trim() ? input.provenance.trim() : undefined
          const entry = memoryBook.addEntry({
            scope,
            chapterId: chapter.id,
            title,
            detail: typeof input.detail === 'string' ? input.detail : undefined,
            provenance,
            // An unevidenced assertion is not certain: default 0.8, not 1.0.
            // A caller that supplies provenance (evidence for the fact) may
            // still claim full confidence; an explicit `confidence` always wins.
            confidence: typeof input.confidence === 'number' ? input.confidence : (provenance ? 1 : 0.8),
            importance: typeof input.importance === 'number' ? input.importance : 0.5
          })
          return { text: `Remembered in "${book?.title ?? resolvedBook.title}" → "${chapter.title}": ${title} (id=${entry.id})` }
        } catch (err) {
          return { text: `Failed to record fact: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })

    // ── 2e. supersede_fact ───────────────────────────────────────────────────
    tools.push({
      name: 'supersede_fact',
      description:
        'Replace a fact that is no longer true, keeping the old version in the history. The entry id ' +
        'comes from `read_memory_book`. Use this when new evidence CONTRADICTS something you already ' +
        'recorded — not when you are merely adding a related detail (that is `remember_fact`).',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          entryId: { type: 'string', description: 'The id of the fact being replaced (from read_memory_book).' },
          title: { type: 'string', description: 'The corrected fact.' },
          detail: { type: 'string', description: 'Optional supporting detail for the correction.' },
          reason: { type: 'string', description: 'Why it changed, e.g. "owner confirmed on 12 Oct".' },
          provenance: { type: 'string', description: 'Evidence for the new value.' }
        },
        required: ['entryId', 'title']
      },
      async run(input): Promise<ToolResult> {
        const { scope } = resolveScope(input)
        const entryId = typeof input.entryId === 'string' ? input.entryId.trim() : ''
        const title = typeof input.title === 'string' ? input.title.trim() : ''
        if (!entryId || !title) return { text: 'Provide `entryId` and `title`.', isError: true }
        try {
          const { old, next } = memoryBook.supersedeEntry(
            scope,
            entryId,
            {
              title,
              detail: typeof input.detail === 'string' ? input.detail : undefined,
              provenance: typeof input.provenance === 'string' ? input.provenance : undefined
            },
            typeof input.reason === 'string' ? input.reason : undefined
          )
          return {
            text: `Superseded "${old.title}" with "${next.title}". The previous version is retained in the history (new id=${next.id}).`
          }
        } catch (err) {
          return { text: `Failed to supersede fact: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })
  // ── 2f. open_branch ──────────────────────────────────────────────────────
    tools.push({
      name: 'open_branch',
      description:
        'Record evidence that CONTRADICTS a stored fact WITHOUT resolving it. Use this when two ' +
        'sources disagree and you cannot yet tell which is right — the canonical fact stays ' +
        'true-as-known and the competing claim is held open for review. For a plain correction ' +
        '(you know the new value) use `supersede_fact` instead. Never open a branch for an ' +
        'ordinary update, and never open several on the same fact.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          entryId: { type: 'string', description: 'The canonical entry this contradicts (from read_memory_book).' },
          title: { type: 'string', description: 'The competing claim, as a standalone statement.' },
          detail: { type: 'string', description: 'Supporting detail for the competing claim.' },
          rationale: { type: 'string', description: 'Why this is unresolved rather than a straight correction.' },
          provenance: { type: 'string', description: 'Where the contradicting evidence came from.' }
        },
        required: ['entryId', 'title']
      },
      async run(input): Promise<ToolResult> {
        const { scope } = resolveScope(input)
        const entryId = typeof input.entryId === 'string' ? input.entryId.trim() : ''
        const title = typeof input.title === 'string' ? input.title.trim() : ''
        if (!entryId || !title) return { text: 'Provide `entryId` and `title`.', isError: true }
        try {
          const { branch } = memoryBook.openBranch({
            scope,
            baseEntryId: entryId,
            title,
            detail: typeof input.detail === 'string' ? input.detail : undefined,
            rationale: typeof input.rationale === 'string' ? input.rationale : undefined,
            provenance: typeof input.provenance === 'string' ? input.provenance : undefined
          })
          return {
            text: `Opened branch ${branch.id} on "${entryId}". The canonical fact still stands; ` +
              `the competing claim "${title}" is held for review. Settle it later with \`resolve_branch\`.`
          }
        } catch (err) {
          return { text: `Failed to open branch: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })

    // ── 2g. review_branches ──────────────────────────────────────────────────
    tools.push({
      name: 'review_branches',
      description:
        'List the memory facts that are currently CONTESTED — branches you opened earlier that no ' +
        'one has settled. Each shows the canonical fact, the competing evidence, and why it was ' +
        'unresolved. Check this when you have new evidence about something previously ambiguous.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: true,
      timeoutMs: 5_000,
      inputSchema: { type: 'object', properties: {} },
      async run(input): Promise<ToolResult> {
        const { scope } = resolveScope(input)
        try {
          const open = memoryBook.openBranches(scope)
          if (open.length === 0) return { text: `No contested facts in scope [${scope}] — everything recorded is settled.` }
          const lines = [`${open.length} contested fact(s) in [${scope}]:`]
          for (const b of open) {
            lines.push('')
            lines.push(`▸ branch ${b.branch.id} — ${b.branch.title}`)
            lines.push(`  canonical: ${b.base.title} (id=${b.base.id})`)
            for (const a of b.alternatives) lines.push(`  competing: ${a.title} (id=${a.id})`)
            if (b.branch.rationale) lines.push(`  why open: ${b.branch.rationale}`)
          }
          lines.push('\nSettle one with `resolve_branch(branchId, "promote" | "discard")`.')
          return { text: lines.join('\n') }
        } catch (err) {
          return { text: `Failed to review branches: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })

    // ── 2h. resolve_branch ───────────────────────────────────────────────────
    tools.push({
      name: 'resolve_branch',
      description:
        'Settle a contested fact. "promote" = the branch was right, so it replaces the canonical ' +
        'entry; "discard" = the canonical entry stands and the competing claim is retired. Both ' +
        'versions are kept in the history either way.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          branchId: { type: 'string', description: 'The branch to settle (from review_branches).' },
          decision: { type: 'string', enum: ['promote', 'discard'], description: 'Which side was right.' }
        },
        required: ['branchId', 'decision']
      },
      async run(input): Promise<ToolResult> {
        const { scope } = resolveScope(input)
        const branchId = typeof input.branchId === 'string' ? input.branchId.trim() : ''
        const decision = input.decision === 'promote' ? 'promote' : input.decision === 'discard' ? 'discard' : null
        if (!branchId || !decision) return { text: 'Provide `branchId` and `decision` ("promote" or "discard").', isError: true }
        try {
          const { branch } = memoryBook.resolveBranch(scope, branchId, decision)
          return {
            text: `Branch ${branchId} settled as ${branch.status}. ` +
              (decision === 'promote'
                ? 'Its claim now stands as the canonical fact; the old value is kept in the history.'
                : 'The canonical fact stands; the competing claim is retired but kept in the history.')
          }
        } catch (err) {
          return { text: `Failed to resolve branch: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })

    // ── 2i. restructure_chapter ──────────────────────────────────────────────
    tools.push({
      name: 'restructure_chapter',
      description:
        'Reshape a chapter when it no longer fits what you have learned: "rename" to retitle it, ' +
        '"split" to move some entries into a new chapter, or "merge" to fold it into a sibling. ' +
        'Entries are moved, never deleted, so every restructure is reversible. Read the chapter ' +
        'first to get its id and the entry ids you want to move.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 8_000,
      inputSchema: {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: ['rename', 'split', 'merge'], description: 'What to do.' },
          book: { type: 'string', description: 'Book title or slug holding the chapter.' },
          chapter: { type: 'string', description: 'The chapter to restructure.' },
          newTitle: { type: 'string', description: 'For rename/split: the new chapter title.' },
          entryIds: { type: 'array', items: { type: 'string' }, description: 'For split: the entry ids to move into the new chapter.' },
          intoChapter: { type: 'string', description: 'For merge: the chapter to fold into.' }
        },
        required: ['operation', 'book', 'chapter']
      },
      async run(input): Promise<ToolResult> {
        const { scope } = resolveScope(input)
        const op = input.operation
        const bookArg = typeof input.book === 'string' ? input.book.trim() : ''
        const chapterArg = typeof input.chapter === 'string' ? input.chapter.trim() : ''
        if (!bookArg || !chapterArg) return { text: 'Provide `book` and `chapter`.', isError: true }
        try {
          const book = memoryBook.findBook(scope, bookArg)
          if (!book) return { text: `No book matching "${bookArg}".`, isError: true }
          const lib = memoryBook.getLibrary(scope)
          const full = lib.books.find((b) => b.id === book.id)
          const findChapter = (name: string) =>
            (full?.chapters ?? []).find((c) => c.title.toLowerCase() === name.toLowerCase()) ??
            (full?.chapters ?? []).find((c) => c.slug === name || c.title.toLowerCase().includes(name.toLowerCase()))
          const target = findChapter(chapterArg)
          if (!target) return { text: `No chapter matching "${chapterArg}" in "${book.title}".`, isError: true }

          if (op === 'rename') {
            const newTitle = typeof input.newTitle === 'string' ? input.newTitle.trim() : ''
            if (!newTitle) return { text: 'Provide `newTitle` for a rename.', isError: true }
            const ch = memoryBook.renameChapter(book.id, target.id, newTitle)
            return { text: `Renamed "${target.title}" to "${ch.title}".` }
          }
          if (op === 'split') {
            const newTitle = typeof input.newTitle === 'string' ? input.newTitle.trim() : ''
            const ids = Array.isArray(input.entryIds) ? (input.entryIds as string[]).filter((s) => typeof s === 'string') : []
            if (!newTitle || ids.length === 0) return { text: 'Provide `newTitle` and `entryIds` for a split.', isError: true }
            const r = memoryBook.splitChapter(book.id, target.id, { title: newTitle, entryIds: ids })
            return { text: `Moved ${r.moved} entr(ies) from "${r.from.title}" into a new chapter "${r.to.title}".` }
          }
          if (op === 'merge') {
            const intoArg = typeof input.intoChapter === 'string' ? input.intoChapter.trim() : ''
            const into = findChapter(intoArg)
            if (!into) return { text: `No chapter matching "${intoArg}" to merge into.`, isError: true }
            const r = memoryBook.mergeChapters(book.id, target.id, into.id)
            return { text: `Merged ${r.moved} entr(ies) from "${target.title}" into "${r.into.title}".` }
          }
          return { text: 'Provide `operation` as "rename", "split" or "merge".', isError: true }
        } catch (err) {
          return { text: `Failed to restructure chapter: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })
  }

  // ── 3. get_source ──────────────────────────────────────────────────────────
  if (deps.unifiedSources) {
    const sources = deps.unifiedSources
    tools.push({
      name: 'get_source',
      description:
        'Retrieve the complete, untruncated original source event or message from durable storage ' +
        '(ukg_sources). Use this when an excerpt or chunk in a memory hit is insufficient and you need ' +
        'to view the exact original prompt, full transcript turn, or original document.',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: true,
      timeoutMs: 10_000,
      inputSchema: {
        type: 'object',
        properties: {
          sourceId: {
            type: 'string',
            description: 'The source_id or event_id of the durable record to fetch.'
          }
        },
        required: ['sourceId']
      },
      async run(input): Promise<ToolResult> {
        const id = typeof input.sourceId === 'string' ? input.sourceId.trim() : ''
        if (!id) {
          return { text: 'Provide a valid `sourceId`.', isError: true }
        }

        const { isOwner, conversationId } = resolveScope(input)

        try {
          // Look up by sourceId, falling back to eventId
          let row = sources.get(id)
          if (!row) row = sources.byEventId(id)

          if (!row) {
            return { text: `Source record "${id}" not found in durable storage.`, isError: true }
          }

          // Enforce strict scope boundary:
          // WhatsApp callers can ONLY read rows belonging to their own contact_id or group_id
          if (!isOwner) {
            const matchesContact = row.contactId && row.contactId === conversationId
            const matchesGroup = row.groupId && row.groupId === conversationId
            if (!matchesContact && !matchesGroup) {
              return { text: `Access denied: source "${id}" is outside permitted scope.`, isError: true }
            }
          }

          const lines = [
            `--- Source Record: ${row.sourceId} ---`,
            `Channel: ${row.sourceChannel} | Type: ${row.sourceType} | Workspace: ${row.workspace}`,
            `Timestamp: ${new Date(row.timestamp ?? row.createdAt).toISOString()}`,
            `Speaker: ${row.speakerName || row.speakerId || 'unknown'} (${row.speakerType || 'user'})`
          ]
          if (row.contactId) lines.push(`Contact: ${row.contactId}`)
          if (row.groupId) lines.push(`Group: ${row.groupId}`)
          if (row.attachmentIds && row.attachmentIds.length > 0) {
            lines.push(`Attachments: ${row.attachmentIds.join(', ')}`)
          }
          lines.push(`\nContent (${row.content.length} chars):\n${row.content}`)

          return { text: lines.join('\n') }
        } catch (err) {
          log.warn('get_source failed:', err)
          return { text: `Failed to retrieve source: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })
  }

  // ── 4. update_notes ────────────────────────────────────────────────────────
  if (deps.workingMemory) {
    const wm = deps.workingMemory
    tools.push({
      name: 'update_notes',
      description:
        'Maintain the durable task scratchpad (session notes). Record key decisions, active task state, ' +
        'investigation findings, or gotchas as you work. Notes survive restarts and context compaction. ' +
        'During context compaction, confirmed decisions and preferences from your notes are promoted to ' +
        'the permanent Knowledge Graph automatically. Modes: "append" (default), "replace", or "clear".',
      workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          notes: {
            type: 'string',
            description: 'The note text to append or set.'
          },
          mode: {
            type: 'string',
            enum: ['append', 'replace', 'clear'],
            description: 'Write mode: "append" (default) adds to existing notes; "replace" overwrites; "clear" resets notes.'
          }
        }
      },
      async run(input): Promise<ToolResult> {
        // A WhatsApp turn WITH a conversation id must never land in the shared
        // `whatsapp:unattributed` bucket: resolve the per-conversation scope
        // from `__conversationId` exactly as `resolveScope` does (group when
        // the id ends `@g.us`, person otherwise). Working memory is keyed by
        // the memKey form (`whatsapp#<jid>`) — the key ContextAssembler reads
        // back via `notesBlockFor(memKey)` — NOT the logical
        // `KG_WHATSAPP_PERSON/...` form the gateway/memory-book use, so the
        // scope is formatted here from the same `conversationId` rather than
        // reusing `resolveScope().scope`. Owner surfaces keep the existing
        // derivation untouched; without a conversation id the isolated
        // unattributed bucket is still the fail-closed fallback.
        const resolved = resolveScope(input)
        let scope: string
        if (!resolved.isOwner && resolved.workspace === 'whatsapp' && resolved.conversationId) {
          scope = `whatsapp#${resolved.conversationId}`
        } else {
          const rawScope = typeof input.__scope === 'string' && input.__scope ? input.__scope : input.__workspace
          // Unattributed call from the third-party WhatsApp surface must NOT fall into the
          // shared `assistant` scope (owner-visible) — pin it to an isolated bucket.
          scope = typeof rawScope === 'string' && rawScope
            ? (rawScope === 'whatsapp' || rawScope === 'telegram' ? `${rawScope}:unattributed` : rawScope)
            : 'assistant'
        }
        const mode = (input.mode as 'append' | 'replace' | 'clear') ?? 'append'
        const text = typeof input.notes === 'string' ? input.notes.trim() : ''

        try {
          let length = 0
          if (mode === 'clear') {
            wm.clearNotes(scope)
            return { text: `Session scratchpad notes cleared for scope [${scope}].` }
          } else if (mode === 'replace') {
            if (!text) {
              wm.clearNotes(scope)
              return { text: `Session scratchpad notes cleared for scope [${scope}].` }
            }
            length = wm.setNotes(scope, text)
          } else {
            // append
            if (!text) {
              const current = wm.notesFor(scope)
              return { text: current ? `Current scratchpad notes (${current.length} chars):\n${current}` : 'Scratchpad is currently empty.' }
            }
            length = wm.appendNote(scope, text)
          }

          const current = wm.notesFor(scope)
          return {
            text: `Scratchpad notes updated (${length} chars total in scope [${scope}]):\n${current}`
          }
        } catch (err) {
          log.warn('update_notes failed:', err)
          return { text: `Failed to update notes: ${sanitizeMemoryError(err)}`, isError: true }
        }
      }
    })
  }

  // ── 6. publish_shared_note (owner-only) ────────────────────────────────────
  // Writes into KG_SHARED_PROXY — the small, curated slice of YOUR life you
  // choose to make visible to your WhatsApp proxy (and any other isolated
  // surface). Owner-only: only assistant/code/telegram may publish. The proxy
  // reads this scope read-only; it is NEVER read by other contacts or groups.
  // Think of it as the "what my assistant should know so it can act for me on
  // WhatsApp" surface — not a dump of your memory.
  if (deps.memoryBook) {
    const book = deps.memoryBook
    tools.push({
      name: 'publish_shared_note',
      description:
        'Publish a fact about YOU (the owner) into the shared projection your WhatsApp proxy and other isolated assistants may READ (never write). ' +
        'Use this for the small slice of your life a remote assistant needs — your role/company, language preference, tone of voice, current priorities, ' +
        'hard boundaries — NOT a dump of your memory. The note lands in a curated book titled "Shared with my assistants"; the proxy sees its TOC and pulls ' +
        'an entry only when it matters. Do NOT publish credentials, secrets, PII beyond what is needed to act on your behalf, or clinical/legal content.',
      workspaces: ['assistant', 'code', 'telegram'],
      destructive: false,
      parallelSafe: true,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          chapter: { type: 'string', description: 'Chapter to file under (e.g. "About me", "My work", "My boundaries", "How I write"). Defaults to "General".' },
          title: { type: 'string', description: 'Short standalone statement of the fact, ≤120 chars.' },
          detail: { type: 'string', description: 'Optional supporting detail.' },
          importance: { type: 'number', description: 'How load-bearing this fact is for acting on your behalf, 0–1 (default 0.7).' }
        },
        required: ['title']
      },
      async run(input): Promise<ToolResult> {
        const chapter = typeof input.chapter === 'string' && input.chapter.trim() ? input.chapter.trim() : 'General'
        const title = typeof input.title === 'string' ? input.title.trim() : ''
        if (!title) return { text: 'Provide a non-empty `title`.', isError: true }
        if (title.length > 120) return { text: '`title` too long — keep it ≤ 120 chars; use `detail` for supporting context.', isError: true }
        const scope = 'shared-proxy'
        try {
          const cfg = book.ensureBook(scope, 'Shared with my assistants', { kind: 'collection', summary: 'Curated slice of the owner for isolated surfaces to read.' })
          const ch = book.ensureChapter(cfg.id, chapter)
          const entry = book.addEntry({
            scope,
            chapterId: ch.id,
            title,
            detail: typeof input.detail === 'string' ? input.detail : undefined,
            provenance: 'owner:published',
            confidence: 1,
            importance: typeof input.importance === 'number' ? Math.min(1, Math.max(0, input.importance)) : 0.7,
            recordKind: 'fact'
          })
          return { text: `Published to shared projection [${scope}] → ${cfg.title} > ${ch.title}: ${title} (id=${entry.id})` }
        } catch (err) {
          log.warn('publish_shared_note failed:', err)
          return { text: `Failed to publish: ${sanitizeMemoryError(err)}`, isError: true }
        }
      }
    })
  }
  // ── 5b. update_contact_book (WhatsApp-only scoped book write) ─────────────
  // Direct-but-scoped library write for the CURRENT conversation's contact or
  // group. Visible immediately in the Learning tab TOC (books + recent entries);
  // unlike remember_contact this does NOT stage — book content is the low-risk,
  // high-utility tier (design R3c). Undo path = the Learning tab Forget button.
  if (deps.memoryBook) {
    const book = deps.memoryBook
    tools.push({
      name: 'update_contact_book',
      description:
        'Write ONE durable fact/update into the per-contact (or per-group) memory book for THIS conversation. ' +
        'One call = one entry. Use \`kind\` = fact|preference|commitment|decision. The owner can see what you write in the Learning tab. ' +
        'Do NOT duplicate what remember_contact stages; this tool is for book-structured detail, not the profile header.',
      workspaces: ['whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'The fact, stated once, ≤120 chars.' },
          detail: { type: 'string', description: 'Optional narrow evidence/context, ≤240 chars.' },
          kind: { type: 'string', enum: ['fact', 'preference', 'commitment', 'decision'], description: 'Nature of the entry (default fact).' },
          importance: { type: 'number', description: '0–1; higher shows first in the TOC (default 0.5).' }
        },
        required: ['title']
      },
      async run(input): Promise<ToolResult> {
        const { conversationId } = resolveScope(input)
        const scope = conversationId ? `whatsapp#${conversationId}` : undefined
        if (!scope) {
          return { text: 'update_contact_book needs a per-conversation scope; none resolved for this turn.', isError: true }
        }
        const title = typeof input.title === 'string' ? input.title.trim() : ''
        if (!title) return { text: 'Provide a non-empty `title`.', isError: true }
        if (title.length > 120) return { text: '`title` too long — keep it ≤ 120 chars; use `detail`.', isError: true }
        const kind = (typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : 'fact') as 'fact' | 'preference' | 'commitment' | 'decision'
        const safeKind = ['fact', 'preference', 'commitment', 'decision'].includes(kind) ? kind : 'fact'
        try {
          const cfg = book.ensureBook(scope, `Book for ${conversationId}`, {
            kind: 'collection',
            summary: 'Auto-filed from this chat by the assistant.'
          })
          const ch = book.ensureChapter(cfg.id, 'General')
          const entry = book.addEntry({
            scope,
            chapterId: ch.id,
            title,
            detail: typeof input.detail === 'string' && input.detail.trim() ? input.detail.trim().slice(0, 240) : undefined,
            provenance: `agent:turn:${conversationId}`,
            confidence: 0.8,
            importance:
              typeof input.importance === 'number' ? Math.min(1, Math.max(0, input.importance)) : 0.5,
            recordKind: safeKind
          })
          return {
            text: `Filed [${scope}] ${safeKind}: ${entry.title} (id=${entry.id}). Written to this chat's book; owner can see it in the Learning tab.`
          }
        } catch (err) {
          log.warn('update_contact_book failed:', err)
          return { text: `Failed to update the contact book: ${sanitizeMemoryError(err)}`, isError: true }
        }
      }
    })
  }
  // ── 5. remember_contact (staged for owner review) ───────────────────────────
  // Writes land in the staged-writes queue (identity `stageProfileWrite`), NOT
  // the live profile — the owner approves or rejects each in the WhatsApp
  // Learning tab (acceptStagedWrite/rejectStagedWrite). Auto-apply ONLY a
  // single-field callThem/language delta (design R3c, O1); everything else —
  // any multi-field or interpretive patch — is staged.
  if (deps.identity) {
    const ident = deps.identity
    tools.push({
      name: 'remember_contact',
      description:
        'Stage a learned fact about the person in THIS conversation for the owner to accept or reject later ' +
        '(name, how they want to be addressed, relationship to the owner, a preference, a durable trait). ' +
        'Single-field high-value deltas (what to call them) may apply instantly; everything else reaches the owner first. ' +
        'Use this freely during the conversation — do NOT wait to be told twice.',
      workspaces: ['whatsapp'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Their real or preferred full name.' },
          callThem: { type: 'string', description: 'How they want to be addressed (nickname/title).' },
          relation: { type: 'string', description: 'Relationship to the owner (e.g. "brother", "client").' },
          notes: { type: 'string', description: 'One durable fact or preference about this person.' }
        }
      },
      async run(input): Promise<ToolResult> {
        const { conversationId } = resolveScope(input)
        const targetScope = conversationId ? `whatsapp#${conversationId}` : undefined
        if (!targetScope) {
          return { text: 'remember_contact needs a per-contact scope; no conversation id was resolved for this turn.', isError: true }
        }
        try {
          const patch: Record<string, string> = {}
          if (typeof input.name === 'string' && input.name.trim()) patch.name = input.name.trim()
          if (typeof input.callThem === 'string' && input.callThem.trim()) patch.callThem = input.callThem.trim()
          if (typeof input.relation === 'string' && input.relation.trim()) patch.relation = input.relation.trim()
          if (typeof input.notes === 'string' && input.notes.trim()) patch.notes = input.notes.trim()
          const keys = Object.keys(patch)
          if (keys.length === 0) {
            return { text: 'Nothing to stage — provide at least one of name, callThem, relation, notes.', isError: true }
          }
          // Auto-apply only the single simplest delta (what to call them).
          if (keys.length === 1 && keys[0] === 'callThem') {
            // Single-field safe write: stage, then immediately accept through the
            // staged path so the audit trail is preserved.
            const id = ident.stageProfileWrite(targetScope, patch, 'agent:remember_contact')
            const accepted = ident.acceptStagedWrite(targetScope, id)
            return accepted
              ? { text: `Applied [${targetScope}] callThem: ${accepted.callThem ?? patch.callThem} (single-field auto-apply).` }
              : { text: `Staged [${targetScope}] — the owner will confirm.`, }
          }
          const id = ident.stageProfileWrite(targetScope, patch, 'agent:remember_contact')
          return {
            text: `Staged for owner review [${targetScope}]: ` + keys.map((k) => `${k}=${patch[k]}`).join('; ') +
              `. The owner accepts or rejects it in the WhatsApp Learning tab. stagedId=${id}`
          }
        } catch (err) {
          return { text: `Failed to stage contact fact: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })
    // ── 6. remember_note ─────────────────────────────────────────────────────
    tools.push({
      name: 'remember_note',
      description:
        'Save a durable memory note about this user, this conversation, or the owner’s typical responses and instructions for this person. ' +
        'Use this to record facts, agreements, deadlines, or how the owner wants you to interact with this specific user. ' +
        'These notes persist permanently and are re-injected on future turns.',
      workspaces: ['whatsapp', 'telegram', 'assistant', 'code'],
      destructive: false,
      parallelSafe: false,
      timeoutMs: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The fact, preference, or behavioral note to remember.' },
          label: { type: 'string', description: 'Optional label or category (e.g. "preference", "owner_instruction", "fact").' }
        },
        required: ['text']
      },
      async run(input): Promise<ToolResult> {
        const text = typeof input.text === 'string' ? input.text.trim() : ''
        if (!text) return { text: 'Provide a non-empty `text` to remember.', isError: true }
        const label = typeof input.label === 'string' ? input.label.trim() : undefined
        const { workspace, isOwner, conversationId, scope } = resolveScope(input)
        const targetScope =
          workspace === 'whatsapp' && !isOwner
            ? (conversationId ? `whatsapp#${conversationId}` : scope)
            : undefined
        try {
          const note = ident.addMemory(text, { scope: targetScope, label })
          return { text: `Saved memory note ${note.label ? `[${note.label}] ` : ''}"${note.text}" for scope [${targetScope ?? 'global'}].` }
        } catch (err) {
          return { text: `Failed to save memory: ${err instanceof Error ? err.message : String(err)}`, isError: true }
        }
      }
    })
  }

  return tools
}
