/**
 * Pure WhatsApp JID + group-directive helpers.
 *
 * NO Baileys / Electron / Node imports — every function here is pure and
 * synchronous so it can be unit-tested in plain Node (like `groupOutboundRows`
 * in WhatsAppRepository). The bridge layers the stateful pieces (LID→phone map,
 * socket calls) on top of these primitives.
 *
 * JID forms seen on WhatsApp multi-device:
 *   <phone>@s.whatsapp.net              a real phone number (PN addressing)
 *   <phone>:<device>@s.whatsapp.net     a specific DEVICE of a phone number
 *   <phone>@c.us                        legacy phone host (treated as s.whatsapp.net)
 *   <id>@lid                            a privacy "LID" — an anonymous id, NOT a phone
 *   <id>-<ts>@g.us   /   <id>@g.us      a GROUP
 *   status@broadcast / <id>@broadcast   status / broadcast feed
 */

export type JidKind = 'phone' | 'lid' | 'group' | 'broadcast' | 'unknown'

/** The user part of a JID (everything before `@`), or the whole string if none. */
export function jidUser(jid: string): string {
  const i = jid.indexOf('@')
  return i >= 0 ? jid.slice(0, i) : jid
}

/** The host part of a JID (everything after `@`), lowercased, or '' if none. */
export function jidHost(jid: string): string {
  const i = jid.indexOf('@')
  return i >= 0 ? jid.slice(i + 1).toLowerCase() : ''
}

export function isGroupJid(jid: string): boolean {
  return typeof jid === 'string' && jid.endsWith('@g.us')
}

export function isBroadcastJid(jid: string): boolean {
  return typeof jid === 'string' && (jid.endsWith('@broadcast') || jid === 'status@broadcast')
}

export function isLidJid(jid: string): boolean {
  return typeof jid === 'string' && jid.endsWith('@lid')
}

export function isPhoneJid(jid: string): boolean {
  const h = jidHost(jid)
  return h === 's.whatsapp.net' || h === 'c.us'
}

export function classifyJid(jid: string): JidKind {
  if (!jid || typeof jid !== 'string' || !jid.includes('@')) return 'unknown'
  if (isGroupJid(jid)) return 'group'
  if (isBroadcastJid(jid)) return 'broadcast'
  if (isLidJid(jid)) return 'lid'
  if (isPhoneJid(jid)) return 'phone'
  return 'unknown'
}

/**
 * Normalize a JID into a STABLE routing key: lowercase the host, strip the
 * `:device` suffix from the user part, and canonicalize the legacy `@c.us`
 * phone host to `@s.whatsapp.net`. Mirrors Baileys' `jidNormalizedUser` for the
 * cases we route on, but stays pure (no import) so it's testable and can never
 * throw. A group/broadcast/lid jid is returned host-normalized with its user
 * part intact. Empty/invalid input is returned unchanged.
 */
export function normalizeJid(jid: string | undefined | null): string {
  if (!jid || typeof jid !== 'string') return ''
  if (!jid.includes('@')) return jid
  let user = jidUser(jid)
  const host = jidHost(jid)
  // Drop a `:device` suffix (e.g. `15551234567:12` → `15551234567`).
  const colon = user.indexOf(':')
  if (colon >= 0) user = user.slice(0, colon)
  const normHost = host === 'c.us' ? 's.whatsapp.net' : host
  return `${user}@${normHost}`
}

/** Bare phone digits of a phone JID (device suffix stripped), else ''. */
export function phoneDigits(jid: string | undefined | null): string {
  if (!jid || !isPhoneJid(jid)) return ''
  let user = jidUser(jid)
  const colon = user.indexOf(':')
  if (colon >= 0) user = user.slice(0, colon)
  return user.replace(/\D/g, '')
}

/**
 * Best human-facing identifier for a JID, used where we don't have (or don't
 * want) the saved name:
 *   phone      → `+<digits>`
 *   lid        → `WhatsApp user` (never a fake `+<lid>` — that's the wrong-country bug)
 *   group      → `Group chat` (the real subject is filled in by the caller)
 *   broadcast  → `Broadcast`
 * Never returns an empty string.
 */
export function displayJid(jid: string | undefined | null): string {
  if (!jid) return 'Unknown'
  switch (classifyJid(jid)) {
    case 'phone': {
      const d = phoneDigits(jid)
      return d ? `+${d}` : 'Unknown number'
    }
    case 'lid':
      return 'WhatsApp user'
    case 'group':
      return 'Group chat'
    case 'broadcast':
      return 'Broadcast'
    default:
      return jid
  }
}

/**
 * The result of scanning a GROUP message for an agent directive.
 *   mentioned — the agent's tag/handle appeared (the agent is being summoned)
 *   hold      — the message is a `@tag _hold` (pause the agent in this group)
 *   resume    — the message is a `@tag _resume` (lift a hold)
 *   cleaned   — the message text with the leading `@tag` token removed, so the
 *               agent sees the actual request, not its own handle
 */
export interface AgentDirective {
  mentioned: boolean
  hold: boolean
  resume: boolean
  cleaned: string
}

/** Escape a user-supplied string for safe use inside a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Detect an agent directive in a group message body given the configured tag
 * (e.g. "jarvis"). ACTIVATE with `@jarvis`, `jarvis`, `@jarvis <request>`, or the
 * explicit `@jarvis_message` / `@jarvis message`. STOP with `@jarvis_hold` /
 * `@jarvis _hold` / `@jarvis_stop`; RESUME with `@jarvis_resume` / `@jarvis _resume`
 * / `@jarvis_start`. Both the underscore-joined ("@jarvis_hold") and spaced
 * ("@jarvis _hold") forms work (case-insensitive, `@` optional, anywhere in the
 * text). A control verb is honored ONLY when underscore-prefixed and tied to the
 * tag, so a normal message that merely contains the word "hold" never pauses the
 * agent. A bare substring of a larger word ("jarvisson") never matches.
 *
 * `nativeMention` is set by the caller when WhatsApp's own mention metadata
 * (mentionedJid) already names the bot — in that case the agent is summoned even
 * if the text tag is absent (someone tapped the @-autocomplete). Even then a
 * leading `_hold`/`_resume` control is still honored.
 */
export function parseAgentDirective(text: string, tag: string, nativeMention = false): AgentDirective {
  const body = (text ?? '').trim()
  const cleanTag = (tag ?? '').trim().replace(/^@+/, '')
  if (!cleanTag) return { mentioned: nativeMention, hold: false, resume: false, cleaned: body }
  const core = escapeRegExp(cleanTag)

  // Tag mention: optional '@' + the tag as a whole token. The trailing lookahead
  // forbids only an ALPHANUMERIC (so "jarvisson" never matches) but ALLOWS '_'
  // and punctuation — this is the fix for the underscore-joined forms
  // ("@jarvis_hold" / "@jarvis_message"), where a plain `\b` failed because '_'
  // is a word char. The leading boundary stops a match inside a larger word.
  const tagRe = new RegExp(`(?:^|[^A-Za-z0-9])@?${core}(?![A-Za-z0-9])`, 'i')
  const mFound = tagRe.test(body)
  const mentioned = nativeMention || mFound

  // A control command is an underscore-prefixed verb tied to the tag, in EITHER
  // the underscore-joined ("@jarvis_hold") or spaced ("@jarvis _hold") form. A
  // BARE word after the tag ("@jarvis hold on") stays a normal message. `_message`
  // /`_msg` is an explicit ACTIVATE token (stripped, but not hold/resume).
  const ctrlAfterTag = new RegExp(`@?${core}(?![A-Za-z0-9])[\\s,:]*_(hold|resume|stop|start|message|msg)\\b`, 'i')
  const ctrlLead = /^_(hold|resume|stop|start|message|msg)\b/i
  const ctrl = ctrlAfterTag.exec(body) ?? (nativeMention ? ctrlLead.exec(body) : null)
  const word = ctrl?.[1]?.toLowerCase()
  const hold = word === 'hold' || word === 'stop'
  const resume = word === 'resume' || word === 'start'

  // Strip the tag + any control token so the agent sees only the real request.
  let cleaned = body
  if (mFound || ctrl) {
    if (ctrl) cleaned = cleaned.replace(ctrlAfterTag, ' ')
    cleaned = cleaned.replace(tagRe, ' ')
    if (!mFound && ctrl) cleaned = cleaned.replace(ctrlLead, ' ')
  }
  // Collapse whitespace and strip leading punctuation left by the strip.
  cleaned = cleaned.replace(/\s+/g, ' ').replace(/^[\s,:;.!?@_-]+/, '').trim()
  if (!mentioned && cleanTag.toLowerCase() !== 'codexa' && /(?:^|[^A-Za-z0-9])@codexa(?![A-Za-z0-9])/i.test(body)) {
    return parseAgentDirective(text, 'codexa', nativeMention)
  }
  return { mentioned, hold, resume, cleaned }
}
