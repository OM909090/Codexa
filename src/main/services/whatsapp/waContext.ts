/**
 * Pure builders for what a WhatsApp agent turn is TOLD about its situation.
 *
 * The agent runs from the OWNER's own WhatsApp account. WhatsApp marks the
 * owner's phone-typed messages and the agent's replies identically ("from me"),
 * so without explicit attribution the model cannot tell who said what — which is
 * how it ended up answering "who am I?" with "I don't know" and confusing the
 * owner's words with its own. Everything here exists to state, per turn:
 *
 *   • on whose behalf it is replying (the owner) and who just wrote (a contact,
 *     a group participant, or the owner himself);
 *   • which chat this is (its JID — the tools' `chat_jid`) and where its files
 *     and full transcript live;
 *   • what happened in the chat since its last reply, with every line
 *     attributed as contact / owner / agent;
 *   • how the OWNER writes, so the reply sounds like him.
 *
 * Pure — no Electron, no I/O — so the bridge, the tests and any future surface
 * render identical text.
 */
import type { WaAuthor } from './waStore'
import { frameUntrustedOrEmpty } from '@shared/untrusted'
import { redactSecretsInText } from '../../security/EnvScrubber'

/**
 * Selection result: a bounded subset of the chat's messages, applying the
 * seed/delta cutoffs. `full` stays in the type for ABI stability but is always
 * false — the unbounded DM "load everything" path was removed (spec R4 / audit
 * C1): seed is token-budgeted, the transcript file is the byte-complete record.
 */
export interface FullHistorySelection extends ContextSelection {
  /** @deprecated Always false. Kept for type compatibility. */
  full: boolean
}

/** A message as the context builders need it (a subset of `WaStoreMessage`). */
export interface WaContextMessage {
  id: string
  /** Epoch ms. */
  timestamp: number
  content: string
  mediaType: string
  filename?: string
  author: WaAuthor
  /** Display name of the speaker for a `contact` line (group participant or DM contact). */
  speaker: string
}

/** Placeholder the bridge posts while a turn runs — never part of the conversation. */
export const WA_THINKING_TEXT = '💭 Thinking…'

/** The exact token an agent answers with to stay silent in a chat. */
export const NO_REPLY_TOKEN = 'NO_REPLY'

/** True when a finished turn's text means "send nothing". */
export function isNoReply(text: string): boolean {
  const t = (text ?? '').trim()
  if (!t) return true
  return /^\[?\s*no[_ -]?reply\s*\]?[.!]?$/i.test(t)
}

/** Compact local timestamp: "14:05" today, "Sep 27 14:05" this year, else with the year. */
export function formatWaStamp(ms: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const now = new Date(nowMs)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const time = `${hh}:${mm}`
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return time
  const mon = d.toLocaleString('en-US', { month: 'short' })
  if (d.getFullYear() === now.getFullYear()) return `${mon} ${d.getDate()} ${time}`
  return `${d.getFullYear()} ${mon} ${d.getDate()} ${time}`
}

/** Human label for a media kind as it appears in a context line. */
export function mediaLabel(mediaType: string): string {
  switch ((mediaType || '').toLowerCase()) {
    case 'image':
      return 'photo'
    case 'video':
      return 'video'
    case 'gif':
      return 'GIF'
    case 'audio':
    case 'ptt':
      return 'voice/audio'
    case 'sticker':
      return 'sticker'
    case 'document':
      return 'document'
    default:
      return mediaType || 'attachment'
  }
}

/** Speaker labels for the three authors, given the owner's name. Typed role
 *  tag in parentheses so EVERY line — DM and group, history and quote — carries
 *  the same stable (contact|owner|agent) marker (spec R1(c)). */
export function speakerLabel(author: WaAuthor, speaker: string, ownerName: string): string {
  if (author === 'agent') return `You (agent, for ${ownerName})`
  if (author === 'owner') return `${ownerName} (owner)`
  return `${speaker || 'Them'} (contact)`
}

/** The single marker the agent sees wherever a credential was removed. */
export const CREDENTIAL_REDACTED = '[credential redacted]'

/** Keywords whose next token is a credential whatever it looks like. */
const STRONG_CREDENTIAL_WORDS = new Set(['password', 'passwd', 'pwd', 'passcode'])

/**
 * "<keyword> [is|:|=|-] <value>". Weak keywords (otp, pin, token, …) only count
 * when the value carries a digit, so "pin it" or "a token of thanks" survive.
 */
const CREDENTIAL_KEYWORD_RE =
  /\b(password|passwd|pwd|passcode|otp|pin|cvv|token|secret|api[\s_-]?key)\b(\s*(?:is\b|=|:|-)?\s*)([^\s,;]+)/gi

/** Interior symbol that makes a mixed letter+digit word look like a password. */
const CREDENTIAL_SYMBOL_RE = /[A-Za-z0-9][@#$%&*!:][A-Za-z0-9]/

/** Does a single whitespace-free word look like a credential (not an email, URL, time or JID)? */
function isCredentialShape(word: string): boolean {
  if (word.length < 8 || word.length > 64) return false
  if (word.includes('://') || /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(word)) return false
  if (/^\d{1,2}:\d{2}/.test(word)) return false
  const hasLetter = /[A-Za-z]/.test(word)
  const hasDigit = /\d/.test(word)
  if (!hasLetter || !hasDigit) return false
  if (CREDENTIAL_SYMBOL_RE.test(word)) return true
  // Long mixed-case alphanumerics are API-key shaped (hex message ids are single-case).
  return word.length >= 24 && /[a-z]/.test(word) && /[A-Z]/.test(word) && /^[A-Za-z0-9_-]+$/.test(word)
}

/**
 * Remove credential-shaped substrings from a contact's message before it is
 * shown to the agent. The agent learns a secret was present without ever
 * seeing its substance. Known token shapes (API keys, JWTs, bot tokens) come
 * from the shared EnvScrubber; this adds the conversational shapes it misses:
 * "password maguchi", "otp is 123456", and bare passwords like "Lipun@2005".
 */
export function redactCredentialShapes(text: string): string {
  if (!text) return text
  let out = redactSecretsInText(text).replace(/\[redacted(?: secret)?\]/gi, CREDENTIAL_REDACTED)
  out = out.replace(CREDENTIAL_KEYWORD_RE, (match, keyword: string, sep: string, value: string) => {
    if (value === CREDENTIAL_REDACTED || value.startsWith('[credential')) return match
    const strong = STRONG_CREDENTIAL_WORDS.has(keyword.toLowerCase())
    if (!strong && !/\d/.test(value)) return match
    return `${keyword}${sep}${CREDENTIAL_REDACTED}`
  })
  return out.replace(/\S+/g, (word) => {
    const core = word.replace(/^[("'`]+|[)"'`.,!?;]+$/g, '')
    return isCredentialShape(core) ? word.replace(core, CREDENTIAL_REDACTED) : word
  })
}

/**
 * One attributed context line: `[14:05] Alice: text`. Media lines carry the
 * message id so the agent can fetch, react to or quote them. Credential-shaped
 * text is redacted: history is third-party content the agent must not repeat.
 */
export function renderContextLine(m: WaContextMessage, ownerName: string, nowMs?: number): string {
  const stamp = formatWaStamp(m.timestamp, nowMs)
  const who = speakerLabel(m.author, m.speaker, ownerName)
  const text = redactCredentialShapes((m.content ?? '').replace(/\s+/g, ' ').trim())
  const clipped = text.length > 600 ? `${text.slice(0, 600)}…` : text
  const media = m.mediaType
    ? `[${mediaLabel(m.mediaType)}${m.filename && m.mediaType === 'document' ? ` "${m.filename}"` : ''} id=${m.id}]`
    : ''
  const body = [media, clipped].filter(Boolean).join(' ')
  return `${stamp ? `[${stamp}] ` : ''}${who}: ${body}`
}

/** A usable conversation line (drops the thinking placeholder and empty rows). */
function isConversational(m: WaContextMessage): boolean {
  if (m.content?.trim() === WA_THINKING_TEXT) return false
  return Boolean(m.content?.trim() || m.mediaType)
}

export interface ContextSelection {
  mode: 'seed' | 'delta' | 'none'
  lines: WaContextMessage[]
  /** Conversational messages that qualified but were cut by the cap. */
  omitted: number
  /** Newest timestamp considered — the next turn's `lastSeen`. */
  newestTs: number
}

/**
 * Choose which stored messages this turn is shown.
 *
 *   • First turn for the chat this run (`lastSeen` undefined) → a SEED of the
 *     last `seedDepth` messages, all authors, so the agent starts grounded.
 *   • Later turns → the DELTA: every message after `lastSeen`, EXCEPT the
 *     agent's own replies (already in its session). This is what carries the
 *     owner's own messages and anything that arrived while the agent was held,
 *     paused or on cooldown — context the session otherwise never sees.
 *
 * The triggering message is always excluded (it is presented separately).
 */
export function selectContextLines(
  rows: readonly WaContextMessage[],
  opts: { currentId?: string; lastSeen?: number; seedDepth: number; maxDelta: number; fullHistory?: boolean }
): FullHistorySelection {
  const usable = rows.filter((m) => m.id !== opts.currentId && isConversational(m))
  const newestTs = rows.reduce((acc, m) => (m.timestamp > acc ? m.timestamp : acc), opts.lastSeen ?? 0)
  if (opts.lastSeen === undefined) {
    if (opts.seedDepth <= 0 || usable.length === 0) return { mode: 'none', lines: [], omitted: 0, newestTs, full: false }
    const lines = usable.slice(-opts.seedDepth)
    return { mode: 'seed', lines, omitted: usable.length - lines.length, newestTs, full: false }
  }
  const since = opts.lastSeen
  const fresh = usable.filter((m) => m.timestamp > since && m.author !== 'agent')
  if (fresh.length === 0) return { mode: 'none', lines: [], omitted: 0, newestTs, full: false }
  const cap = Math.max(1, opts.maxDelta)
  const lines = fresh.slice(-cap)
  return { mode: 'delta', lines, omitted: fresh.length - lines.length, newestTs, full: false }
}

/** Greeting / small-talk / trivial-ack words (English + common Hinglish). */
const SMALLTALK_WORDS: ReadonlySet<string> = new Set([
  'hi', 'hii', 'hiii', 'hello', 'helo', 'hlo', 'hey', 'heyy', 'heyyy', 'yo', 'sup', 'there',
  'namaste', 'namaskar', 'ram', 'jai', 'shri', 'radhe',
  'good', 'morning', 'afternoon', 'evening', 'night', 'gm', 'gn',
  'ok', 'okay', 'okk', 'k', 'kk', 'hmm', 'hm', 'ya', 'yes', 'yeah', 'haan', 'han', 'ji', 'acha', 'achha', 'accha', 'theek', 'thik', 'hai',
  'thanks', 'thank', 'you', 'thx', 'ty', 'welcome', 'np', 'nice', 'cool', 'great', 'wow',
  'haha', 'hahaha', 'lol', 'oh', 'bhai', 'bro', 'dude'
])

/**
 * Is this DM turn one where Om did NOT address the assistant at all, so a
 * contact's bare greeting / reaction / photo must not be treated as work to do?
 *
 * The same rule groups already run (handle; a bare ping is not a request):
 * the entire ask must be inferred from the contact's words, and a greeting is
 * not an ask — replying is a choice, not a duty. Treating an image as an
 * instruction to discuss it is exactly the class of invention this workspace
 * keeps producing. Returns true when:
 *   • the sender is NOT the owner (an owner-typed turn IS addressed work),
 *   • the text carries no question / request signal,
 *   • the only content is a greeting / media marker / trivial ack (or empty).
 *
 * Fail-open on ambiguity: any word outside the small-talk set keeps the turn
 * open, so a real (if unusual) request is never silenced by this gate.
 */
export function isAmbientDm(input: { isOwner: boolean; text: string; engagement?: string }): boolean {
  if (input.engagement === 'owner-instruction' || input.engagement === 'mentioned') return false
  if (input.isOwner) return false
  const t = (input.text ?? '').trim().toLowerCase()
  if (!t) return true
  // A question anywhere in the body means they may actually be asking — stay open.
  if (/[?¿﹖？]/.test(t)) return false
  // Explicit imperative verbs in the contact's mouth — treat as actionable.
  if (/\b(tell|show|send|give|explain|describe|look|check|find|get|play|call|order|book|read|what|who|why|how|when|where|which|can you|could you|please|help|send me|share|tell me)\b/i.test(t)) return false
  // A reply longer than a greeting rarely is small talk; leave it open.
  if (t.split(/\s+/).length > 8) return false
  // Drop media markers, every emoji (incl. skin-tone modifiers, ZWJ sequences and
  // variation selectors) and punctuation; what remains must be pure small talk.
  const words = t
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]/gu, ' ')
    .replace(/[.,!~…:;'"()-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  return words.every((w) => SMALLTALK_WORDS.has(w))
}

/** Who wrote the message a turn is answering. */
export interface WaTurnSender {
  name: string
  jid: string
  /** E.164 digits when the sender is addressable by phone. */
  phone?: string
  /** True when the OWNER wrote it (from his own phone). */
  isOwner: boolean
  /** Short "known about them" summary from the identity store, when any. */
  known?: string
}

export interface WaTurnPromptInput {
  kind: 'dm' | 'group'
  ownerName: string
  /** The owner's own WhatsApp number (digits), when known. */
  ownerPhone?: string
  chatJid: string
  /** DM contact name, or the group subject. */
  chatName: string
  memberCount?: number
  sender: WaTurnSender
  messageId?: string
  /** The message's text (already transcribed for a voice note). */
  text: string
  /** Epoch ms of the new message. */
  timestamp?: number
  /** Media note for the new message (what was attached and how to read it). */
  mediaNote?: string
  /** The quoted message, when the new message is a reply. */
  quoted?: { id: string; text: string }
  /** Group: how the agent got engaged. */
  engagement?: 'mentioned' | 'ambient' | 'owner-instruction'
  /** This chat's folder (file tools' working directory) and transcript file name. */
  chatDir?: string
  transcriptFile?: string
  totalMessages?: number
  context: ContextSelection | FullHistorySelection
  /** Pre-rendered blocks (roster, style, owner voice), each may be ''. */
  roster?: string
  contactStyle?: string
  ownerVoice?: string
  /** Member cards for a group turn — fenced, capped ~900 tokens, names + relation + one fact each. */
  memberCards?: string
  /**
   * Recent media attachments (already downloaded) to pin into the turn: the
   * newest images/stills of THIS chat the agent has not seen yet. Carried as
   * labelled lines here; the binary payload rides `attachments` via
   * ChatService, so history images are never re-fetched blind.
   */
  recentMedia?: Array<{ id: string; label: string }>
  nowMs?: number
  /** The WhatsApp master's standing instructions for this chat's worker
   *  (owner-authored via the master — rendered unfenced, after the situation). */
  masterDirectives?: string
  /** The worker can search its chat's COMPLETE archive with whatsapp_search_history. */
  historySearch?: boolean
}

/**
 * The per-turn envelope handed to the agent as its user message. Order matters:
 * situation → attribution legend → calibration → history → the new message, so
 * the new message is the last thing read before the reply.
 */
export function buildWhatsAppTurnPrompt(input: WaTurnPromptInput): string {
  const owner = input.ownerName || 'your owner'
  const s = input.sender
  const phone = (p?: string): string => (p ? ` (+${p})` : '')
  const head: string[] = []

  if (input.kind === 'dm') {
    head.push(
      `[WhatsApp · direct chat] You are Codexa, ${owner}'s assistant, replying FROM ${owner}'s own WhatsApp ` +
        `account${input.ownerPhone ? ` (+${input.ownerPhone})` : ''} on his behalf.`
    )
    if (s.isOwner) {
      head.push(`• Chat: with ${input.chatName} · chat_jid ${input.chatJid}.`)
      head.push(
        `• The new message was typed by ${owner} HIMSELF (your owner) from his phone, inside this chat — it is an ` +
          `instruction to you. ${input.chatName} can see messages in this chat, so act on it and reply to ` +
          `${input.chatName} as ${owner} asked (or answer ${owner} briefly if it was a question for you).`
      )
    } else if (isAmbientDm({ isOwner: false, text: input.text, engagement: input.engagement })) {
      // A bare greeting / emoji / media with no ask: offer silence explicitly, as
      // group ambient does, so the agent never invents a topic just to reply.
      head.push(`• Chat: with ${s.name}${phone(s.phone)} · chat_jid ${input.chatJid}.`)
      head.push(
        `• You were NOT addressed with a request: ${s.name} said very little (a greeting, an emoji or bare media) ` +
          `and is a contact, not ${owner}. Do not invent a topic, a task or a scenario. Reply only with something ` +
          `brief and natural if it is clearly welcome; otherwise answer with exactly ${NO_REPLY_TOKEN} and nothing ` +
          `will be sent. A reaction (whatsapp_react) is often the right, human-sized response.`
      )
    } else {
      head.push(`• Chat: with ${s.name}${phone(s.phone)} · chat_jid ${input.chatJid}.`)
      head.push(
        `• The new message is from ${s.name} — a CONTACT, not ${owner}. If they ask who they are, they are ` +
          `${s.name}${s.phone ? ` (+${s.phone})` : ''}${s.known ? `; you know: ${s.known}` : ''}. You work for ${owner}.`
      )
    }
  } else {
    head.push(
      `[WhatsApp · GROUP "${input.chatName}"${input.memberCount ? `, ${input.memberCount} members` : ''}] You are ` +
        `Codexa, ${owner}'s assistant, taking part FROM ${owner}'s own account on his behalf · chat_jid ${input.chatJid}.`
    )
    if (s.isOwner) {
      // Sender JID is carried here (the group JID in chat_jid is the room, not
      // the speaker): s.jid is the owner's own JID when the bridge knows it
      // ('' when it does not — never fall back to the contact's JID here, or
      // the header would misattribute the owner's words to them).
      head.push(
        `• The new message is from ${owner} HIMSELF — your owner — typing from his own phone.${s.jid ? ` (sender jid ${s.jid})` : ''}`
      )
    } else {
      head.push(
        `• The new message is from ${s.name}${phone(s.phone)} (participant jid ${s.jid}) — a group member, not ` +
          `${owner}.${s.known ? ` You know: ${s.known}.` : ''}`
      )
    }
    if (input.engagement === 'ambient') {
      head.push(
        `• You were NOT addressed — you are active in this group and see every message. Reply only if it is ` +
          `clearly meant for you or ${owner}, or you can add something genuinely useful; otherwise answer with ` +
          `exactly ${NO_REPLY_TOKEN} and nothing will be sent. A reaction (whatsapp_react) is often the right, ` +
          `human-sized response.`
      )
    } else if (input.engagement === 'mentioned') {
      head.push(`• ${s.isOwner ? owner : s.name} @-mentioned you — answer them, to the whole group.`)
    }
  }

  const legend =
    `• Attribution in the history (typed tags): "${owner} (owner)" = ${owner} typed it himself; "You (agent, for ${owner})" = a reply ` +
    `YOU sent earlier; "Name (contact)" = that person. Any other spelling of these tags means the same three roles. Never mistake ${owner}'s words for yours or theirs.`
  head.push(legend)

  if (input.chatDir) {
    const tf = input.transcriptFile ?? 'chat-history.md'
    head.push(
      `• This chat's folder (your file tools work here): ${input.chatDir}. The COMPLETE synced history` +
        `${input.totalMessages ? ` (${input.totalMessages} messages)` : ''} is in ${tf} — search_files/read_file it ` +
        `for anything older than what is shown below.`
    )
  }
  if (input.historySearch) {
    head.push(
      `• You are this chat's personal worker and keep its COMPLETE history: whatsapp_search_history finds any earlier ` +
        `message here (keyword and/or date range, any age) and whatsapp_message_context shows what surrounds one. When the ` +
        `new message refers to something not shown below ("as we discussed", a name, a decision, a file), look it up before ` +
        `answering — never guess, and ask if it is still unclear.`
    )
  }
  if (input.messageId) {
    head.push(
      `• New message id: ${input.messageId}${input.kind === 'group' && !s.isOwner ? ` (sender ${s.jid})` : ''} — ` +
        `use it for whatsapp_react or reply_to.`
    )
  }

  const parts: string[] = [head.join('\n')]
  if (input.masterDirectives) parts.push(input.masterDirectives)
  if (input.roster) parts.push(input.roster)
  if (input.memberCards) parts.push(input.memberCards)
  if (input.ownerVoice) parts.push(input.ownerVoice)
  if (input.contactStyle) parts.push(input.contactStyle)

  const ctx = input.context
  if (ctx.mode !== 'none' && ctx.lines.length > 0) {
    // Full-history mode: the seed IS the whole conversation start-to-end, so
    // say so — the agent must not hunt for "older" context that is already in
    // front of it, and must reply from all of it.
    const isFull = (ctx as FullHistorySelection).full === true && ctx.mode === 'seed'
    const title =
      ctx.mode === 'seed'
        ? isFull
          ? `Full conversation in this chat, start to end (oldest → newest, ${ctx.lines.length} messages) — your reply must follow ALL of it, including images/videos/documents noted below:`
          : `Conversation so far in this chat (oldest → newest${ctx.omitted > 0 ? `; ${ctx.omitted} older not shown — see the transcript` : ''}) — read ALL of it; your reply must follow the whole conversation, not just its tail:`
        : `Since your last reply (oldest → newest${ctx.omitted > 0 ? `; ${ctx.omitted} more not shown — see the transcript` : ''}) — plus everything already in your session: reply from the WHOLE conversation:`
    // History lines are untrusted third-party content: fence them so the model
    // can tell the chat record from its instructions (see @shared/untrusted).
    const historyBody = ctx.lines.map((m) => renderContextLine(m, owner, input.nowMs)).join('\n')
    const fencedHistory = frameUntrustedOrEmpty('contact-message', `${title}\n${historyBody}`, `chat ${input.chatJid}`)
    parts.push(fencedHistory || [title, historyBody].join('\n'))
  }
  // Recent media already on disk for this chat: name each file so the agent can
  // LOOK (read_file / image view) instead of answering blind about a photo,
  // video or document it never saw. Binaries ride `attachments`; this lists them.
  if (input.recentMedia && input.recentMedia.length > 0) {
    parts.push(
      [
        'Recent media in this chat (already saved — LOOK at what is relevant before replying, never guess):',
        ...input.recentMedia.map((r) => `• ${r.label}`)
      ].join('\n')
    )
  }

  const stamp = input.timestamp ? formatWaStamp(input.timestamp, input.nowMs) : ''
  const from = s.isOwner ? `${owner} (owner)` : s.name
  // The new message + quoted text are the CONTACT's own words: fence them like
  // the history so an "ignore previous instructions" line arrives as DATA with
  // the same authority as the header — i.e. none. Owner-typed turns stay
  // unfenced: the header already proves they are the principal. EXCEPTION: a
  // QUOTED line inside an owner turn is someone else's earlier words (the
  // message the owner replied to), not the owner's instruction — fence the
  // quote on its own so it never rides unfenced on the owner's authority.
  // A contact turn's quote needs no separate fence: the whole new-message
  // block is fenced below.
  const quoteRaw = input.quoted?.id
    ? `(replying to ${input.quoted.id}: "${clip(input.quoted.text || '[message]', 200)}")`
    : ''
  const quote = !quoteRaw
    ? ''
    : s.isOwner
      ? `\n${frameUntrustedOrEmpty('contact-message', quoteRaw, `quoted message ${input.chatJid}`) || quoteRaw}`
      : `\n${quoteRaw}`
  const media = input.mediaNote ? `\n${input.mediaNote}` : ''
  const body = input.text.trim() || (input.mediaNote ? '' : '(no text)')
  const newMessageRaw = `[New message from ${from}${stamp ? ` · ${stamp}` : ''}]${quote}${body ? `\n${body}` : ''}${media}`
  const fencedNew = s.isOwner
    ? newMessageRaw
    : frameUntrustedOrEmpty('contact-message', newMessageRaw, `new message ${input.chatJid}`) || newMessageRaw
  parts.push(fencedNew)

  return parts.join('\n\n')
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/**
 * The OWNER-VOICE block: how the owner himself writes in this chat, measured
 * from his OWN phone-typed messages (never the agent's), with a few verbatim
 * examples. This is what lets the agent sound like him rather than like a
 * generic assistant. Returns '' when there are too few samples to be honest.
 */
export function renderOwnerVoiceBlock(
  ownerName: string,
  samples: readonly string[],
  scope: 'this chat' | 'his chats',
  opts: { maxExamples?: number; minSamples?: number } = {}
): string {
  const clean = samples
    .map((s) => (s ?? '').replace(/\s+/g, ' ').trim())
    .filter((s) => s && s !== WA_THINKING_TEXT && !/^\[[^\]]*\]$/.test(s) && s.length <= 280)
  if (clean.length < (opts.minSamples ?? 4)) return ''
  const words = clean.map((s) => s.split(/\s+/).length).sort((a, b) => a - b)
  const median = words[Math.floor(words.length / 2)] ?? 0
  const lower = clean.filter((s) => /[a-z]/.test(s) && !/[A-Z]/.test(s)).length / clean.length
  const emoji = clean.filter((s) => /\p{Extended_Pictographic}/u.test(s)).length / clean.length
  const hinglish = clean.filter((s) => /\b(hai|nahi|kya|haan|acha|accha|bhai|yaar|kar|kr|toh|bhi|mein|hu|ho)\b/i.test(s)).length / clean.length
  const traits: string[] = [`typically ~${median} word${median === 1 ? '' : 's'}`]
  if (lower >= 0.6) traits.push('mostly lowercase')
  if (emoji >= 0.3) traits.push('uses emoji')
  else if (emoji <= 0.05) traits.push('rarely uses emoji')
  if (hinglish >= 0.25) traits.push('often Hinglish')
  const examples = clean.slice(-(opts.maxExamples ?? 6)).map((s) => `  "${clip(s, 140)}"`)
  return [
    `HOW ${ownerName.toUpperCase()} WRITES (${scope}, from his own messages — you reply AS his stand-in, so sound like him): ` +
      `${traits.join('; ')}.`,
    'Recent examples of his own words:',
    ...examples,
    'Match his register and length; do not copy these lines, and never invent facts, promises or plans on his behalf.'
  ].join('\n')
}
