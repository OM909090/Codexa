import { z } from 'zod'

export function safeJsonParse<T>(
  text: string,
  schema?: z.ZodType<T>,
): { ok: true; value: T } | { ok: false; error: string } {
  const match = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/)
  if (!match) return { ok: false, error: 'No JSON object/array found in text' }
  try {
    const raw = JSON.parse(match[0])
    if (!schema) return { ok: true, value: raw as T }
    const parsed = schema.safeParse(raw)
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    return { ok: true, value: parsed.data }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

export function nowMs(): number {
  return Date.now()
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + '…'
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export function isErrnoException(e: unknown): e is NodeJS.ErrnoException {
  return typeof e === 'object' && e !== null && 'code' in e
}
