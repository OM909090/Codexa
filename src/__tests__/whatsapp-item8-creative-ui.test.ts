/**
 * WHATSAPP ITEM 8 — creative UI updates (renderer, WhatsApp only).
 *
 * Pins the Item 8 batch (NOT RUN — no node_modules in this extracted copy,
 * so these are source/behavioural guards for the owner's side to run with
 * `npm test`):
 *
 *   (a) Per-chat Memory panel: dossier facts, per-chat knowledge count,
 *       memory-book entries, with the scope label derived from the JID
 *       ('per group' for @g.us, else 'per user'). Dossier facts + books
 *       render from the Learning fetch the view already has; the
 *       per-chat knowledge count comes from its own
 *       `whatsapp:knowledge-count` IPC (Item 4 (a)) — a live COUNT(*) over
 *       the chat's exact KG scope — and renders as '—' only when the
 *       store cannot count, rather than an invented number.
 *   (b) Media Library strip per chat, built ONLY from the messages the
 *       view already renders (no invented paths), with a 'saved by Codexa'
 *       badge, download state, and click-to-view through the existing
 *       image-viewer path (openImage). Strip items never auto-download.
 *   (c) Quoted-reply rendering above a reply, ONLY when the message
 *       carries a quote reference (WhatsAppMessage.quoted — populated by
 *       the bridge since Item 4, on the live emit paths).
 *   (d) Reaction chips, ONLY for reactions present on the message
 *       (WhatsAppMessage.reactions — populated by the bridge since Item 4:
 *       in-memory reactions, re-emitted by waId).
 *   (e) 'Saved in Codexa' indicator, driven by the
 *       `whatsapp:media-saved` IPC (Item 4 (b)) — a ukg_assets read for
 *       THIS message — with the loaded branch kept only as fallback when
 *       the IPC is unavailable. Item 2's fetchMedia durably stores on
 *       download, so `loaded` remains the observable proof in that case.
 *   Theme/responsive/access: the new CSS uses --cdx-* tokens only (no
 *   hardcoded dark colours), the memory drawer goes full-width below
 *   1000px, the strip stacks below 860px, and the panel returns focus to
 *   its button on Escape/close.
 *
 * KNOWN LIMITS (Item 4 superseded the three below — see the Item 4 report;
 *   the pins in this file were updated to the new behaviour):
 *   • quoted/reactions are now populated by the bridge (Item 4): live
 *     quotes on the emit paths, reactions in memory + re-emitted by waId.
 *   • The per-chat knowledge count is real now (`whatsapp:knowledge-count`).
 *   • The 'Saved in Codexa' badge is IPC-driven (`whatsapp:media-saved`),
 *     with the loaded-branch proxy kept only when the IPC is unavailable.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isGroupJid, waScopeLabel } from '../renderer/main/lib/waChatScope'
import type { WhatsAppMessage } from '../shared/types'

const here = dirname(fileURLToPath(import.meta.url))
const view = readFileSync(join(here, '..', 'renderer', 'main', 'views', 'WhatsAppView.tsx'), 'utf8')
const css = readFileSync(join(here, '..', 'renderer', 'main', 'views', 'WhatsAppView.css'), 'utf8')
const types = readFileSync(join(here, '..', 'shared', 'types.ts'), 'utf8')
const item8Css = css.slice(css.indexOf('Item 8: creative UI'))

// ── (a) scope label — behaviour (pure helper, no React) ────────────────────

describe('waScopeLabel — per user vs per group, derived from the JID', () => {
  it('labels a @g.us JID as per group', () => {
    expect(isGroupJid('123456789012345@g.us')).toBe(true)
    expect(waScopeLabel('123456789012345@g.us')).toBe('per group')
  })

  it('labels a phone DM JID as per user', () => {
    expect(isGroupJid('12125551212@s.whatsapp.net')).toBe(false)
    expect(waScopeLabel('12125551212@s.whatsapp.net')).toBe('per user')
  })

  it('labels a LID JID as per user (it is a person, not a group)', () => {
    expect(isGroupJid('12125559999@lid')).toBe(false)
    expect(waScopeLabel('12125559999@lid')).toBe('per user')
  })

  it('treats anything that is not @g.us as per user — no invented group', () => {
    expect(waScopeLabel('')).toBe('per user')
    expect(waScopeLabel('weird-jid')).toBe('per user')
  })
})

// ── (a) Memory panel — source guards ───────────────────────────────────────

describe('Memory panel — dossier, knowledge count, books, scope label', () => {
  it('renders a Memory chip that toggles a labelled dialog panel', () => {
    expect(view).toContain('className="cdx-wa__memory-chip"')
    expect(view).toContain('aria-label="Memory for this chat — opens the per-chat memory panel"')
    expect(view).toContain('aria-expanded={memoryOpen}')
    expect(view).toContain('className="cdx-wa__memory-drawer" role="dialog"')
    expect(view).toContain('aria-label={`Memory for ${selectedContact.name}`}')
  })

  it('derives the scope label from the chat JID via waScopeLabel', () => {
    expect(view).toContain("import { waScopeLabel } from '../lib/waChatScope'")
    expect(view).toContain('Scope: <strong>{waScopeLabel(selectedContact.jid)}</strong>')
  })

  it('reuses the Learning fetch for dossier/books; the count has its own IPC (Item 4 (a))', () => {
    expect(view).toContain('if (!hasBridge || (!learningOpen && !memoryOpen) || !selected) return')
    expect(view).toContain('}, [learningOpen, memoryOpen, selected, getContactLearning, getKnowledgeCount])')
    expect(view).toContain('getKnowledgeCount(selected)')
    expect(view).not.toMatch(/codexa\.\w*[Mm]emory\w*\(/)
  })

  it('shows dossier facts (profile + scoped notes) and memory-book entries', () => {
    expect(view).toContain('<h4>Dossier facts</h4>')
    expect(view).toContain('learning.notes.map((n) => (')
    expect(view).toContain('<h4>Memory-book entries</h4>')
    expect(view).toContain('learning.books.map((b) => (')
    expect(view).toContain('{b.title} ({b.entryCount})')
  })

  it("renders the real per-chat knowledge count (Item 4 (a)) — '—' only when the store cannot count", () => {
    expect(view).toContain("Knowledge nodes in this chat: {knowledgeCount === null ? '—' : knowledgeCount.toLocaleString()}.")
    expect(view).not.toContain('no per-chat knowledge count is exposed to the renderer yet')
  })

  it('returns focus to the Memory button on Escape and on close', () => {
    expect(view).toContain("if (e.key === 'Escape') closeAndReturnFocus()")
    expect(view).toContain('memoryBtnRef.current?.focus()')
    expect(view).toContain('aria-label="Close memory panel"')
  })
})

// ── (b) Media Library strip — source guards ────────────────────────────────

describe('Media Library strip — chat media only, no invented paths', () => {
  it('builds the strip from the messages the view already renders', () => {
    expect(view).toContain('() => selectedMsgs.filter((m) => m.media && m.waId),')
    expect(view).toContain('className="cdx-wa__media-lib-strip" role="list"')
    expect(view).toContain('aria-label={`Media library for ${selectedContact.name}`}')
  })

  it('labels the empty state instead of rendering an empty strip', () => {
    expect(view).toContain('No media in this chat yet — files Codexa saves from here will appear in this strip.')
  })

  it('never auto-downloads strip items (tap to load, like every other row)', () => {
    const strip = view.slice(view.indexOf('cdx-wa__media-lib-strip'))
    expect(strip).toContain('autoDownload={false}')
    expect(strip).toContain('thumb')
  })

  it('click-to-view reuses the existing image-viewer path', () => {
    expect(view).toContain("import { openImage } from '../lib/imageViewer'")
    expect(view).toContain('onClick={() => openImage(blob.dataUrl)}')
    expect(view).toContain('title="Click to view full size"')
  })
})

// ── (c)+(d) quote + reactions — only when present ──────────────────────────

describe('quoted replies and reactions render only when present', () => {
  it('the shared message type carries optional quoted + reactions fields', () => {
    expect(types).toContain('quoted?: { id: string; text?: string; senderName?: string; sender?: string }')
    expect(types).toContain('reactions?: Array<{ emoji: string; count: number }>')
  })

  it('a message without them carries no quote or reactions (the common case today)', () => {
    const plain: WhatsAppMessage = {
      jid: '12125551212@s.whatsapp.net',
      direction: 'inbound',
      text: 'hi',
      createdAt: 1
    }
    expect(plain.quoted).toBeUndefined()
    expect(plain.reactions).toBeUndefined()
  })

  it('a message WITH them holds the quote reference and the reaction counts', () => {
    const replied: WhatsAppMessage = {
      jid: '123456789012345@g.us',
      direction: 'inbound',
      text: 'agreed',
      createdAt: 2,
      quoted: { id: '3EB0ABC123', text: 'ship it?', senderName: 'Ravi' },
      reactions: [
        { emoji: '👍', count: 2 },
        { emoji: '❤️', count: 1 }
      ]
    }
    expect(replied.quoted?.id).toBe('3EB0ABC123')
    expect(replied.quoted?.senderName).toBe('Ravi')
    expect(replied.reactions).toHaveLength(2)
    expect(replied.reactions?.[0]).toEqual({ emoji: '👍', count: 2 })
  })

  it('the quote block renders only inside a quoted conditional', () => {
    expect(view).toContain('{m.quoted ? (')
    expect(view.indexOf('{m.quoted ? (')).toBeLessThan(view.indexOf('cdx-wa__msg-quote'))
    expect(view).toContain('aria-label={`Replying to ${m.quoted.senderName ?? \'an earlier message\'}`}')
  })

  it('reaction chips render only inside a non-empty-reactions conditional', () => {
    expect(view).toContain('{m.reactions && m.reactions.length > 0 ? (')
    expect(view.indexOf('{m.reactions && m.reactions.length > 0 ? (')).toBeLessThan(
      view.indexOf('cdx-wa__msg-reaction')
    )
    expect(view).toContain('aria-label={`Reactions: ${m.reactions.map((r) => `${r.emoji} ${r.count}`).join(\', \')}`}')
  })
})

// ── (e) 'saved in Codexa' — only for durably stored media ──────────────────

describe("'saved in Codexa' indicator — IPC-driven, loaded branch as fallback (Item 4 (b))", () => {
  it('renders the badge from the media-saved IPC — loaded branch and idle button', () => {
    // Three occurrences in the view source: the explaining comment above the
    // loaded branch, plus the badge JSX in the loaded branch and in the
    // idle/error button.
    expect(view.split('Saved in Codexa')).toHaveLength(4)
    expect(view).toContain('whatsappMediaSaved')
    const loaded = view.slice(
      view.indexOf("if (status === 'loaded' && blob) {"),
      view.indexOf('  return (\n    <button\n      className={`cdx-wa__media-btn')
    )
    expect(loaded).toContain('Saved in Codexa')
    expect(loaded).toContain('className="cdx-wa__media-saved"')
    // IPC-driven: the badge shows unless the IPC answered "not saved"
    // (`saved !== false`); the loaded branch is the fallback only when the
    // IPC is unavailable (`saved === null`).
    expect(loaded).toContain('saved !== false')
    // The idle/error button shows the badge too — but ONLY when the IPC
    // said saved (`saved === true`): media Item 2 prefetched on arrival
    // needs no (re-)load in this session to prove it is stored.
    const idle = view.slice(view.indexOf('  return (\n    <button\n      className={`cdx-wa__media-btn'))
    expect(idle).toContain('Saved in Codexa')
    expect(idle).toContain('saved === true')
  })

  it('documents that the loaded branch is fallback only when the IPC is unavailable', () => {
    expect(view).toContain("Item 2's fetchMedia")
    expect(view).toContain('FALLBACK only when the IPC is unavailable')
  })
})

// ── theme / responsive / a11y — new CSS only ───────────────────────────────

describe('Item 8 CSS — theme tokens, responsive breakpoints, no hardcoded dark', () => {
  it('the Item 8 section exists', () => {
    expect(item8Css.length).toBeGreaterThan(0)
    expect(item8Css).toContain('.cdx-wa__memory-drawer')
    expect(item8Css).toContain('.cdx-wa__media-lib-strip')
    expect(item8Css).toContain('.cdx-wa__msg-quote')
    expect(item8Css).toContain('.cdx-wa__msg-reaction')
    expect(item8Css).toContain('.cdx-wa__media-saved')
  })

  it('uses only --cdx-* theme tokens — no hex colours, no rgb()/rgba() literals', () => {
    expect(item8Css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(item8Css).not.toMatch(/rgba?\(/)
    expect(item8Css).not.toMatch(/hsla?\(/)
    expect(item8Css).toContain('var(--cdx-ws-whatsapp)')
    expect(item8Css).toContain('var(--cdx-state-success-text)')
    expect(item8Css).toContain('var(--cdx-gradient-card)')
  })

  it('drawer inspector goes full-width below 1000px; strip stacks below 860px', () => {
    expect(item8Css).toContain('@media (max-width: 1000px)')
    expect(item8Css).toContain('@media (max-width: 860px)')
    const drawer1000 = item8Css.slice(item8Css.indexOf('@media (max-width: 1000px)'))
    expect(drawer1000).toContain('.cdx-wa__memory-drawer { width: calc(100% - 24px); }')
    const stack860 = item8Css.slice(item8Css.indexOf('@media (max-width: 860px)'))
    expect(stack860).toContain('.cdx-wa__media-lib-head { flex-wrap: wrap; }')
  })
})
