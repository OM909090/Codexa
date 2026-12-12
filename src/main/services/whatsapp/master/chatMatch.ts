/**
 * Find WhatsApp chats by the name the owner typed. Typed names are often
 * misspelled or shortened: "nilit classes" for the group
 * "NIELIT Data Annotation Internship Program".
 *
 * Names are normalised first: NFKC folds styled letters (𝐍𝐈𝐄𝐋𝐈𝐓 → NIELIT), then
 * lower case, with punctuation and emoji removed. Each typed word is compared
 * with each word of a chat name. Quality is 3 for the same word, 2 for part of a
 * word (a prefix, or contained for 4+ letters), and 1 for a close spelling (one
 * edit for 4–6 letters, two for longer words; a swap of neighbours is one edit).
 * A typed word that matches few chats weighs more than one that matches many,
 * so "nilit" decides the order over "classes".
 *
 * Pure: the caller supplies the chats. The caller decides what a match allows:
 * the master resolves only an exact or contained name on its own, and shows a
 * partial match as a candidate.
 */

export interface ChatNameEntry {
  jid: string
  name: string
  /** Epoch ms of the chat's last activity (tie-break: newer first). */
  lastAt?: number
}

/** exact: the whole name; contains: every typed word is in the name; partial: some words, or a close spelling. */
export type ChatMatchKind = 'exact' | 'contains' | 'partial'

export interface ChatMatch {
  jid: string
  name: string
  kind: ChatMatchKind
  lastAt?: number
  /** Typed words matched to a different name word ("nilit" → "nielit"), for partial matches. */
  near: Array<{ typed: string; found: string }>
}

/** Words that describe a chat rather than name it; ignored when other words are typed. */
const DESCRIPTIVE = new Set(['whatsapp', 'group', 'grp', 'chat', 'the', 'a', 'an', 'of', 'and', 'in', 'from', 'with'])

export function normalizeChatName(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\uFE00-\uFE0F\u200C\u200D]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()
}

const MAX_EDIT_WORD_LEN = 256

/** Optimal string alignment distance (adjacent swaps count as one edit), or cap + 1 when over the cap. */
function editDistance(aRaw: string, bRaw: string, cap: number): number {
  const a = aRaw.length > MAX_EDIT_WORD_LEN ? aRaw.slice(0, MAX_EDIT_WORD_LEN) : aRaw
  const b = bRaw.length > MAX_EDIT_WORD_LEN ? bRaw.slice(0, MAX_EDIT_WORD_LEN) : bRaw
  const m = a.length
  const n = b.length
  if (Math.abs(m - n) > cap) return cap + 1
  const stride = n + 1
  const d = new Int32Array((m + 1) * stride)
  for (let i = 0; i <= m; i++) d[i * stride] = i
  for (let j = 1; j <= n; j++) d[j] = j
  for (let i = 1; i <= m; i++) {
    const row = i * stride
    const prev = (i - 1) * stride
    const prev2 = (i - 2) * stride
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min((d[prev + j] ?? 0) + 1, (d[row + j - 1] ?? 0) + 1, (d[prev + j - 1] ?? 0) + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, (d[prev2 + j - 2] ?? 0) + 1)
      }
      d[row + j] = v
    }
  }
  return d[m * stride + n] ?? cap + 1
}

/** How well one typed word matches one name word: 3 same, 2 part of, 1 close spelling, 0 none. */
function wordQuality(typed: string, word: string): number {
  if (typed === word) return 3
  if (typed.length >= 3 && word.startsWith(typed)) return 2
  if (word.length >= 4 && typed.startsWith(word)) return 2
  if (typed.length >= 4 && word.includes(typed)) return 2
  if (typed.length < 4) return 0
  const cap = typed.length >= 7 ? 2 : 1
  return editDistance(typed, word, cap) <= cap ? 1 : 0
}

const KIND_ORDER: Record<ChatMatchKind, number> = { exact: 0, contains: 1, partial: 2 }

/** Chats whose name matches `query`, best first, one row per chat. */
export function matchChats(query: string, entries: readonly ChatNameEntry[], limit = 10): ChatMatch[] {
  const raw = query.trim().toLowerCase()
  const queryNorm = normalizeChatName(query)
  if (!raw) return []
  const all = queryNorm ? queryNorm.split(' ').filter((t) => t.length >= 2) : []
  const naming = all.filter((t) => !DESCRIPTIVE.has(t))
  const typed = naming.length > 0 ? naming : all

  type Scored = { entry: ChatNameEntry; nameNorm: string; quality: number[]; near: Array<{ typed: string; found: string }>; rawHit: boolean }
  const scored: Scored[] = []
  for (const entry of entries) {
    const nameNorm = normalizeChatName(entry.name)
    if (!nameNorm) continue
    const words = nameNorm.split(' ')
    const quality: number[] = []
    const near: Array<{ typed: string; found: string }> = []
    for (const t of typed) {
      let best = 0
      let found = ''
      for (const w of words) {
        const v = wordQuality(t, w)
        if (v > best) {
          best = v
          found = w
        }
        if (best === 3) break
      }
      quality.push(best)
      if (best > 0 && found !== t) near.push({ typed: t, found })
    }
    const rawHit = entry.name.toLowerCase().includes(raw) || (queryNorm !== '' && nameNorm.includes(queryNorm))
    if (rawHit || quality.some((v) => v > 0)) scored.push({ entry, nameNorm, quality, near, rawHit })
  }

  // A typed word that matches few chats says more about which chat is meant.
  const chatsPerWord = typed.map((_, i) => new Set(scored.filter((s) => (s.quality[i] ?? 0) > 0).map((s) => s.entry.jid)).size)
  const ranked = scored.map((s) => {
    const exact = (queryNorm !== '' && s.nameNorm === queryNorm) || s.entry.name.trim().toLowerCase() === raw
    const contains = s.rawHit || (s.quality.length > 0 && s.quality.every((v) => v >= 2))
    const kind: ChatMatchKind = exact ? 'exact' : contains ? 'contains' : 'partial'
    const allWords = s.quality.length > 0 && s.quality.every((v) => v > 0)
    const weight = s.quality.reduce((n, v, i) => n + (v > 0 ? 1 / Math.max(1, chatsPerWord[i] ?? 1) : 0), 0)
    const total = s.quality.reduce((n, v) => n + v, 0)
    return { s, kind, allWords, weight, total }
  })
  ranked.sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      Number(b.allWords) - Number(a.allWords) ||
      b.weight - a.weight ||
      b.total - a.total ||
      (b.s.entry.lastAt ?? 0) - (a.s.entry.lastAt ?? 0)
  )

  const seen = new Set<string>()
  const out: ChatMatch[] = []
  for (const r of ranked) {
    if (seen.has(r.s.entry.jid)) continue
    seen.add(r.s.entry.jid)
    out.push({
      jid: r.s.entry.jid,
      name: r.s.entry.name,
      kind: r.kind,
      ...(r.s.entry.lastAt ? { lastAt: r.s.entry.lastAt } : {}),
      near: r.kind === 'partial' ? r.s.near : []
    })
    if (out.length >= limit) break
  }
  return out
}
