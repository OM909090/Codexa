/**
 * Validate and normalize microphone audio crossing the renderer -> main IPC
 * boundary. The renderer normally sends raw base64 (no data-URL prefix), but this
 * accepts audio data-URLs too so older callers fail safe instead of crashing STT.
 */
export function sanitizeVoiceAudioPayload(input: unknown, maxDecodedBytes: number): string | null {
  if (typeof input !== 'string') return null
  if (!Number.isFinite(maxDecodedBytes) || maxDecodedBytes <= 0) return null

  let raw = input.trim()
  if (!raw) return null

  const dataUrl = /^data:audio\/[a-z0-9.+-]+;base64,/i.exec(raw)
  if (dataUrl) raw = raw.slice(dataUrl[0].length)
  else if (/^data:/i.test(raw)) return null

  const normalized = raw.replace(/\s+/g, '')
  if (!normalized || normalized.length % 4 !== 0) return null
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(normalized)) {
    return null
  }

  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
  const decodedBytes = (normalized.length / 4) * 3 - padding
  if (decodedBytes <= 0 || decodedBytes > maxDecodedBytes) return null

  return normalized
}
