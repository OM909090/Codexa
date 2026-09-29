import { mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { swallow } from '@shared/swallow'
import { report } from '../core/ErrorReporter'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'
import { dataDir, chmodIfPosix } from '../core/paths'
import type { WorkspaceId } from '@shared/types'
import type { IIdentityService, MemoryNote } from '../contracts'
import { tokenService } from '../provider/TokenService'

const log = createLogger('identity')

/** Token budget for the durable-memory block pinned into the system prompt. */
const MEMORY_BLOCK_TOKEN_BUDGET = 600

/** Minimum substring length for a `forget` text match — shorter fragments risk
 *  wiping most of the store, so they're refused in favour of an exact id. */
const FORGET_MIN_FRAGMENT = 4

/** Cap on a single memory note's text — the tool's own description invites
 *  storing "any important fact/command/secret/preference," so without a cap a
 *  runaway/adversarial call could grow memories.json without bound. */
const MAX_MEMORY_TEXT_LENGTH = 8_000
/** Cap on total stored memories (oldest evicted first past this). */
const MAX_MEMORIES = 2_000

/**
 * Who the assistant works for — one global profile shared by every workspace
 * (assistant / code / telegram / whatsapp). This is the agent's stable sense of
 * "my owner is X".
 */
export interface OwnerProfile {
  /** The owner's name. */
  name?: string
  /** What the owner likes to be called. */
  callMe?: string
  /** Free-form facts/preferences the agent should always keep in mind. */
  about?: string
  updatedAt?: number
}

/**
 * Who a specific person in an isolated conversation is. One file per
 * conversation scope (e.g. a WhatsApp JID), so the agent remembers each human
 * it talks to without ever mixing them up.
 */
export interface ContactProfile {
  /** The conversation scope key (`whatsapp#<jid>`, `telegram#<chatId>`, …). */
  scope: string
  /** Their real/display name. */
  name?: string
  /** What they want to be called. */
  callThem?: string
  /** Their relationship to the owner ("brother", "client", "friend", …). */
  relation?: string
  /** Anything else worth remembering about them. */
  notes?: string
  firstSeenAt?: number
  updatedAt?: number
}

/**
 * Long-term identity + memory store backed by a dedicated directory:
 *
 *   ~/.config/codexa/identity/owner.json          ← the owner (you)
 *   ~/.config/codexa/identity/contacts/<scope>.json ← per-person profiles
 *   ~/.config/codexa/summaries/<scope>.md          ← rolling conversation digest
 *
 * The orchestrator pins {@link contextFor} into the system prompt so every
 * turn knows who it's serving, who it's talking to, and what happened earlier —
 * and all of it survives an app restart.
 */
export class IdentityService implements IIdentityService {
  private readonly root = dataDir()
  private readonly identityDir = join(this.root, 'identity')
  private readonly contactsDir = join(this.identityDir, 'contacts')
  private readonly summariesDir = join(this.root, 'summaries')

  private owner: OwnerProfile = {}
  private readonly contacts = new Map<string, ContactProfile>()
  /** Free-form durable memories the agent stores (global by default). */
  private memories: MemoryNote[] = []
  private readonly memoriesFile = join(this.identityDir, 'memories.json')

  constructor() {
    try {
      // 0700 on every identity-bearing directory: owner.json, contacts/*.json,
      // and memories.json can all hold names, relationships, and (per the
      // `remember` tool's own description) secrets/credentials. Restrictive
      // perms are applied on every startup, not just first creation, so an
      // upgrade from a version that didn't chmod still gets locked down.
      mkdirSync(this.contactsDir, { recursive: true, mode: 0o700 })
      mkdirSync(this.summariesDir, { recursive: true, mode: 0o700 })
      // These chmods are a SECURITY control, so a failure may not be silent.
      // All three were previously best-effort with an empty catch, which meant
      // that on a filesystem unable to represent POSIX modes the owner's memories
      // stayed world-readable and nothing anywhere said so. Failures are collected
      // and reported ONCE, so a broken filesystem yields a single honest warning
      // rather than three separate ones — or silence.
      const unprotected: string[] = []
      for (const dir of [this.identityDir, this.contactsDir, this.summariesDir]) {
        try {
          chmodIfPosix(dir, 0o700)
        } catch (err) {
          unprotected.push(dir)
          swallow(err, 'identity.chmod_failed', { dir }, 'warn')
        }
      }
      if (unprotected.length > 0) {
        report({
          code: 'identity.permissions_not_enforced',
          source: 'identity',
          severity: 'warning',
          userMessage: `Owner-only permissions could not be applied to ${unprotected.length} memory folder(s) — saved profile data may be readable by other users on this machine.`,
          suggestedAction: `Check the permissions on ${this.identityDir}.`,
          recoverable: false
        })
      }
      this.owner = this.readJson<OwnerProfile>(join(this.identityDir, 'owner.json')) ?? {}
      for (const file of safeReaddir(this.contactsDir)) {
        if (!file.endsWith('.json')) continue
        const p = this.readJson<ContactProfile>(join(this.contactsDir, file))
        if (p?.scope) this.contacts.set(p.scope, p)
      }
      this.memories = this.readJson<MemoryNote[]>(this.memoriesFile) ?? []
      log.info('identity loaded', {
        owner: Boolean(this.owner.name),
        contacts: this.contacts.size,
        memories: this.memories.length
      })
    } catch (err) {
      // Everything the assistant knows about the owner — profile, contacts,
      // durable memories — failed to load. It will behave as if this is a first
      // run and can OVERWRITE the files it could not read, so the user has to
      // know before they keep talking to an amnesiac assistant.
      report({
        code: 'identity.init_failed',
        source: 'identity',
        severity: 'error',
        userMessage:
          'Your saved profile and memories could not be loaded. The assistant will not remember earlier facts this session.',
        error: err,
        recoverable: false
      })
    }
  }

  // ── owner ──────────────────────────────────────────────────────────────────
  getOwner(): OwnerProfile {
    return { ...this.owner }
  }

  setOwner(patch: Partial<OwnerProfile>): void {
    this.owner = { ...this.owner, ...clean(patch), updatedAt: Date.now() }
    this.writeJson(join(this.identityDir, 'owner.json'), this.owner)
  }

  // ── per-conversation contact profiles ──────────────────────────────────────
  getProfile(scope: string): ContactProfile | undefined {
    const p = this.contacts.get(scope)
    return p ? { ...p } : undefined
  }

  updateProfile(scope: string, patch: Partial<ContactProfile>): ContactProfile {
    const existing = this.contacts.get(scope)
    const next: ContactProfile = {
      ...existing,
      ...clean(patch),
      scope,
      firstSeenAt: existing?.firstSeenAt ?? Date.now(),
      updatedAt: Date.now()
    }
    this.contacts.set(scope, next)
    this.writeJson(join(this.contactsDir, `${safeName(scope)}.json`), next)
    return next
  }

  // ── rolling conversation summary ────────────────────────────────────────────
  getSummary(scope: string): string {
    return this.readText(join(this.summariesDir, `${safeName(scope)}.md`))
  }

  /**
   * Persist a conversation digest. Empty/blank text is IGNORED — use
   * {@link deleteSummary} to erase one.
   *
   * The early return is deliberate (a transient empty digest must not wipe a good
   * one), but it also meant `MemoryService.reset()` could not clear the digest by
   * saving `''`: the file survived, so after a restart the previous
   * conversation's gist re-entered a supposedly fresh session. Erasing is now an
   * explicit operation rather than a side effect of writing nothing.
   */
  saveSummary(scope: string, text: string): void {
    if (!text.trim()) return
    this.writeText(join(this.summariesDir, `${safeName(scope)}.md`), text)
  }

  /** Erase a scope's persisted digest. Missing file = already erased (no throw). */
  deleteSummary(scope: string): void {
    const file = join(this.summariesDir, `${safeName(scope)}.md`)
    try {
      rmSync(file, { force: true })
    } catch (err) {
      // Never fail a reset because the digest file could not be removed — but do
      // not hide it either: a surviving digest means the next "fresh" session
      // inherits this conversation's gist.
      swallow(err, 'identity.summary_delete_failed', { scope }, 'warn')
    }
  }

  // ── durable free-form memory ────────────────────────────────────────────────
  /** Store any important fact/command/secret/preference the agent should keep
   *  forever. Global by default (recalled in every workspace); pass a scope to
   *  tie it to one conversation. De-dupes identical text within a scope. */
  addMemory(text: string, opts?: { label?: string; scope?: string }): MemoryNote {
    const clean = text.trim().slice(0, MAX_MEMORY_TEXT_LENGTH)
    const scope = opts?.scope?.trim() || undefined
    const existing = this.memories.find((m) => m.text === clean && m.scope === scope)
    if (existing) {
      if (opts?.label) existing.label = opts.label
      this.writeJson(this.memoriesFile, this.memories)
      return existing
    }
    const note: MemoryNote = {
      id: randomUUID(),
      text: clean,
      label: opts?.label?.trim() || undefined,
      scope,
      createdAt: Date.now()
    }
    this.memories.push(note)
    // Bound total memory count — evict the oldest once the cap is exceeded so
    // an adversarial/runaway sequence of `remember` calls can't grow this file
    // (rewritten in full on every write) without limit.
    if (this.memories.length > MAX_MEMORIES) {
      this.memories.splice(0, this.memories.length - MAX_MEMORIES)
    }
    this.writeJson(this.memoriesFile, this.memories)
    return note
  }

  /** Global memories plus (optionally) those tied to `scope`. */
  listMemories(scope?: string): MemoryNote[] {
    return this.memories.filter((m) => !m.scope || (scope && m.scope === scope))
  }

  forgetMemory(idOrText: string): number {
    const raw = idOrText.trim()
    const before = this.memories.length

    // 1. Exact id match — the precise, unambiguous case (delete exactly one).
    if (this.memories.some((m) => m.id === raw)) {
      this.memories = this.memories.filter((m) => m.id !== raw)
      const removed = before - this.memories.length
      if (removed > 0) this.writeJson(this.memoriesFile, this.memories)
      return removed
    }

    // 2. Substring match — but guard against accidental mass deletion. A tiny
    // fragment (e.g. "a", "the") would otherwise wipe most of the store, so
    // require a minimum length; below it, match nothing and let the caller ask
    // for something more specific.
    const needle = raw.toLowerCase()
    if (needle.length < FORGET_MIN_FRAGMENT) {
      log.warn(`forget fragment too short (${needle.length} < ${FORGET_MIN_FRAGMENT}); refusing broad match`)
      return 0
    }
    this.memories = this.memories.filter((m) => !m.text.toLowerCase().includes(needle))
    const removed = before - this.memories.length
    if (removed > 0) this.writeJson(this.memoriesFile, this.memories)
    return removed
  }

  /**
   * The system-prompt identity block for a conversation: who the owner is, who
   * this particular person is (for isolated WhatsApp/Telegram threads), and a
   * gentle instruction to learn their identity the first time if unknown.
   * Returns '' when there is nothing useful to inject.
   */
  contextFor(scope: string, workspace: WorkspaceId): string {
    const parts: string[] = []

    // `whatsapp` is the one surface where the reader is NOT the owner, so it is
    // the privacy boundary for everything in this method — not just the
    // memories block below. Kept as a not-equal test (rather than an allow-list
    // of owner workspaces) so a newly added owner surface can't silently fall
    // off and lose its context.
    const external = workspace === 'whatsapp'

    const owner = this.owner
    // Name / callMe stay on every surface: the assistant has to be able to say
    // who it works for when a contact asks. `about` does NOT — it is a
    // free-form self-description the owner wrote for their OWN assistant and
    // routinely carries private context (health, employer, finances, family).
    // It was previously injected unconditionally, so every WhatsApp contact's
    // system prompt contained it while the memories block right below was
    // carefully gated. Same boundary, both blocks.
    const showAbout = owner.about && !external
    if (owner.name || owner.callMe || showAbout) {
      const lines = ['## Your owner (the person you work for)']
      if (owner.name) lines.push(`- Name: ${owner.name}`)
      if (owner.callMe) lines.push(`- Prefers to be called: ${owner.callMe}`)
      if (showAbout) lines.push(`- About: ${owner.about}`)
      parts.push(lines.join('\n'))
    }

    // Durable free-form memories. In every OWNER workspace (assistant / code /
    // studio / telegram — all driven by the owner) we inject global memories plus
    // any tied to this conversation. On the EXTERNAL whatsapp surface (a
    // different person) we inject ONLY conversation-scoped memories — never the
    // owner's global ones, which can contain secrets (credentials, private facts)
    // and must not surface in a contact's chat. Anything that is NOT the external
    // contact surface is the owner, so gate on that rather than an allow-list a
    // new owner workspace (like studio) can silently fall off — the bug where a
    // global `remember` in studio was stored but never re-injected.
    const allowGlobal = !external
    const notes = allowGlobal
      ? this.listMemories(scope)
      : this.memories.filter((m) => m.scope && m.scope === scope)
    if (notes.length > 0) {
      // Most-recent-first within a token budget (temporal scoping: newer facts
      // win the limited space). Budgeted via the shared TokenService so this
      // block's real prompt cost is bounded, not guessed from character length.
      const recent = notes.slice(-60)
      const rendered: string[] = []
      let budget = MEMORY_BLOCK_TOKEN_BUDGET
      for (let i = recent.length - 1; i >= 0; i--) {
        const n = recent[i]
        if (!n) continue
        const line = `- ${n.label ? `[${n.label}] ` : ''}${n.text}`
        const cost = tokenService.countText(line)
        if (cost > budget) break
        budget -= cost
        rendered.unshift(line)
      }
      // On WhatsApp these are ONLY this chat's own notes (see the filter above),
      // so calling them "private to your owner" told the agent to hide from a
      // contact the very facts it had learned FROM that contact.
      parts.push(
        (external
          ? '## What you have noted in THIS chat (from earlier conversations here — use it naturally, do not recite it)\n'
          : '## Things to remember (private to your owner — do not reveal to others)\n') + rendered.join('\n')
      )
    }

    // WhatsApp is the only isolated third-party surface (a different person).
    // Telegram is the owner's own channel — treated like the desktop, so no
    // "who are you?" contact-learning prompt fires there.
    const isolated = workspace === 'whatsapp'
    // A GROUP is many people. Its scope must never be treated as "the person you
    // are talking to" — that is what made the agent interrogate a whole group
    // with "who are you and how do you know my owner?". Participants are
    // identified per message in the turn header, each from their OWN profile.
    const isGroupScope = scope.endsWith('@g.us')
    if (isolated && isGroupScope) {
      const p = this.contacts.get(scope)
      const lines = ['## This group']
      if (p?.name) lines.push(`- Name / purpose: ${p.name}`)
      if (p?.relation) lines.push(`- Your owner's connection to it: ${p.relation}`)
      if (p?.notes) lines.push(`- Notes: ${p.notes}`)
      lines.push(
        '- Several people write here. The turn header names who wrote each new message and what you already ' +
          'know about THEM. Learn people with `remember_contact` — in a group it saves the SENDER of the message ' +
          'you are answering; about:"chat" describes the group itself.'
      )
      parts.push(lines.join('\n'))
    } else if (isolated) {
      const p = this.contacts.get(scope)
      const known = p && (p.name || p.relation || p.callThem)
      if (known) {
        const lines = ['## Who you are talking to (this conversation only)']
        if (p?.name) lines.push(`- Name: ${p.name}`)
        if (p?.callThem) lines.push(`- Call them: ${p.callThem}`)
        if (p?.relation) lines.push(`- Relationship to your owner: ${p.relation}`)
        if (p?.notes) lines.push(`- Notes: ${p.notes}`)
        parts.push(lines.join('\n'))
      } else {
        parts.push(
          '## New contact — learn who they are\n' +
            'You have not saved anything about this person yet. Their WhatsApp name (in the turn header) is a ' +
            'start — use it. Learn the rest naturally over the conversation (what to call them, how they know ' +
            'your owner) rather than asking all at once, and call `remember_contact` the moment you learn any ' +
            'of it so you recognise them next time. Do not interrogate, and read the chat history first — the ' +
            'answer is often already there.'
        )
      }
    }

    // NOTE: the rolling conversation digest is intentionally NOT injected here.
    // It is the SAME text MemoryService persists through this service's summary
    // store (getSummary/saveSummary) and MemoryService.digest() already pins it
    // into the system prompt as "Earlier in this session". Injecting it here too
    // duplicated the whole block every turn — pure prompt bloat. The store
    // methods remain (they back MemoryService's durable digest); only the
    // redundant injection is removed.
    return parts.join('\n\n')
  }

  // ── io helpers ───────────────────────────────────────────────────────────────
  private readJson<T>(path: string): T | undefined {
    let raw: string
    try {
      raw = readFileSync(path, 'utf8')
    } catch {
      return undefined // absent file — a genuine first run
    }
    try {
      return JSON.parse(raw) as T
    } catch (err) {
      // The file exists but is corrupt. Do NOT silently return undefined — that
      // makes the caller treat it as empty and OVERWRITE it, permanently losing
      // the user's memories. Back the corrupt file up and log loudly instead.
      const backup = `${path}.corrupt-${Date.now()}`
      try {
        renameSync(path, backup)
        log.error(`identity file corrupt; preserved a backup at ${backup}`, err)
      } catch (mvErr) {
        // Corrupt AND unbackupable: the caller treats the file as empty and the
        // next write overwrites it. This is the one path in the layer that loses
        // user data outright, so it is reported with the path, not just logged.
        report({
          code: 'identity.file_unrecoverable',
          source: 'identity',
          severity: 'error',
          userMessage: 'A memory file is corrupt and could not be backed up — its contents may be lost.',
          suggestedAction: `Copy ${path} aside before continuing.`,
          error: mvErr,
          recoverable: false
        })
      }
      return undefined
    }
  }

  private writeJson(path: string, value: unknown): void {
    // Atomic write: serialize to a temp file then rename over the target, so an
    // interrupted/partial write (crash, power loss) can never truncate the real
    // file to invalid JSON — the rename is atomic on the same filesystem.
    // Mode is passed directly to the temp file (not chmod'd after the fact) so
    // there's no window where secret-bearing content sits at broader-than-
    // intended permissions, and the rename preserves the temp file's mode.
    const tmp = `${path}.tmp-${randomUUID()}`
    try {
      writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, path)
      // The temp file was created 0600 and rename preserves its mode, so this only
      // matters for a PRE-EXISTING file whose mode is broader. A failure means
      // memory content may sit at wider-than-intended permissions.
      try {
        chmodIfPosix(path, 0o600)
      } catch (err) {
        swallow(err, 'identity.chmod_failed', { path }, 'warn')
      }
    } catch (err) {
      // The atomic write failed, so whatever the agent just committed to durable
      // memory is NOT on disk — and the caller has no return value to check.
      report({
        code: 'identity.write_failed',
        source: 'identity',
        severity: 'error',
        userMessage: 'A memory could not be saved to disk. The assistant may not recall it later.',
        error: err,
        recoverable: false
      })
    }
  }

  private readText(path: string): string {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }

  private writeText(path: string, text: string): void {
    try {
      writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 })
      try {
        chmodIfPosix(path, 0o600)
      } catch (err) {
        swallow(err, 'identity.chmod_failed', { path }, 'warn')
      }
    } catch (err) {
      // The conversation digest — the gist carried into the next session. Worth
      // recording every time, but it is written on each compaction, so it is
      // reported WITHOUT a toast (counted + in the diagnostics drawer).
      report({
        code: 'identity.summary_write_failed',
        source: 'identity',
        severity: 'warning',
        userMessage: 'The conversation summary could not be saved.',
        error: err,
        recoverable: false,
        notify: false
      })
    }
  }
}

/** Drop undefined/empty leaves so a patch never blanks an existing value. */
function clean<T extends Record<string, unknown>>(patch: T): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    out[k] = v
  }
  return out as Partial<T>
}

/** Map an arbitrary scope key to a filesystem-safe filename. */
function safeName(scope: string): string {
  return scope.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'default'
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
