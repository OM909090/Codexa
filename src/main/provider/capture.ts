/**
 * First-call capture sink — debugging only.
 *
 * When CODEXA_CAPTURE=1 (or CODEXA_CAPTURE_FILE is set), each provider chat
 * request's final wire body is appended as one JSON line to the capture file
 * so the initial context actually sent to the model can be inspected
 * offline. Never throws: a capture failure must never break a turn.
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { swallow } from '@shared/swallow'

export function captureFilePath(): string {
  const fromEnv = process.env.CODEXA_CAPTURE_FILE
  if (fromEnv && fromEnv.trim() !== '') return fromEnv.trim()
  return join(process.cwd(), 'artifacts', 'first-call-capture.jsonl')
}

export function captureEnabled(): boolean {
  return process.env.CODEXA_CAPTURE === '1' || Boolean(process.env.CODEXA_CAPTURE_FILE)
}

export function captureWireBody(entry: Record<string, unknown>): void {
  if (!captureEnabled()) return
  try {
    const file = captureFilePath()
    const dir = dirname(file)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8')
  } catch (err) {
    // Capture is best-effort debugging — never fail the turn.
    swallow(err, 'provider.capture_failed')
  }
}
