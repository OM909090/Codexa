/**
 * The voice gateway, running for real against a persistent database.
 *
 * Same classes the desktop app composes, minus Electron — so a phone can pair
 * and a call can run end to end without the whole desktop UI. Short-lived by
 * design: it prints a pairing code and exits when killed.
 *
 *   npx tsx scripts/live-gateway.ts [--port 8788]
 */
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { CallRepository } from '../src/main/calls/CallRepository'
import { CallGatewayServer } from '../src/main/calls/CallGatewayServer'
import {
  CallOrchestrator,
  DEFAULT_CALL_POLICY,
  type CallDelivery
} from '../src/main/calls/CallOrchestrator'
import { GatewayDelivery } from '../src/main/calls/GatewayDelivery'
import { createAgentDirectory } from '../src/main/calls/defaults'
import { createLogger } from '../src/shared/logger'

const log = createLogger('live-gateway')

const port = Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7) ?? 8788)
const host = process.argv.includes('--lan') ? '0.0.0.0' : (process.env.HOST?.trim() || '127.0.0.1')
const dir = mkdtempSync(join(tmpdir(), 'codexa-live-gw-'))
chmodSync(dir, 0o700)

const raw = new DatabaseSync(join(dir, 'calls.db'))
for (const table of ['call_devices', 'calls', 'call_events', 'call_transcripts']) {
  const ddl = tableDdl(table)
  raw.exec(ddl)
}

function tableDdl(table: string): string {
  // The schema is the desktop's; borrow it rather than duplicating it here.
  const fs = require('node:fs') as typeof import('node:fs')
  const src = fs.readFileSync(
    join(process.cwd(), 'src/main/core/DatabaseService.ts'),
    'utf8'
  )
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = src.indexOf(head)
  if (start < 0) throw new Error(`no DDL for ${table}`)
  let depth = 0
  let out = ''
  for (let i = start; i < src.length; i++) {
    if (src.startsWith('--', i)) {
      i = src.indexOf('\n', i)
      out += '\n'
      continue
    }
    const ch = src[i]!
    out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error('unterminated DDL')
}

const repo = new CallRepository({ raw } as never)
const bus = new EventEmitter()
const deliveryTarget: { gw: CallGatewayServer | null } = { gw: null }

const orchestrator = new CallOrchestrator(
  bus as never,
  repo,
  createAgentDirectory(),
  new GatewayDelivery(
    (deviceId: string, payload: unknown) => deliveryTarget.gw?.sendToDevice(deviceId, payload) ?? false,
    () => deliveryTarget.gw?.connectedDeviceIds() ?? []
  ) as unknown as CallDelivery,
  DEFAULT_CALL_POLICY
)
orchestrator.reconcile()

const gateway = new CallGatewayServer({
  orchestrator,
  repo,
  directory: createAgentDirectory(),
  bus: { emit: () => {} },
  host,
  port,
  // Sessions are read live from the owner's REAL desktop database, so the
  // phone lists conversations that actually exist rather than a fixture. The
  // schema is the desktop's own (snake_case), read-only.
  sessions: {
    list: (limit: number) => {
      try {
        const db = new DatabaseSync(SESSIONS_DB, { readOnly: true })
        const rows = db
          .prepare(
            `SELECT id, title, workspace, platform, created_at FROM sessions
             WHERE parent_session_id IS NULL
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(limit) as Array<{
          id: string
          title: string | null
          workspace: string
          platform: string | null
          created_at: number
        }>
        db.close()
        return rows.map((r) => ({
          id: r.id,
          title: r.title ?? 'Untitled conversation',
          workspace: r.workspace,
          createdAt: r.created_at,
          platform: r.platform ?? undefined
        }))
      } catch (err) {
        log.warn('session list unavailable:', (err as Error).message)
        return []
      }
    }
  }
} as never)
deliveryTarget.gw = gateway

// Keep the process alive and print what a human needs. Wrapped (not top-level
// await) because this file is loaded as CommonJS.
// Keep a FRESH code available for the driver. The production path mints one
// code on demand from the desktop UI; for an unattended emulator run there is
// nobody to press that button, and a 60-second code routinely expires between
// two tool calls. Codes stay single-use and still expire server-side — this
// only removes the race, it does not weaken the check.
const CODE_FILE = process.env.CODEXA_PAIR_CODE_FILE?.trim() || join(dir, 'pair-code.txt')
/** The owner's real desktop DB — sessions are read from it, read-only. */
const SESSIONS_DB = join(
  process.env.CODEXA_DATA_DIR ?? join(process.env.HOME ?? '.', '.config/codexa'),
  'codexa.db'
)
const mint = (): void => {
  const { code } = gateway.createPairingCode('emulator')
  writeFileSync(CODE_FILE, code, { mode: 0o600 })
  console.log(`[live-gateway] PAIRING CODE: ${code} (written to ${CODE_FILE})`)
}
mint()
setInterval(mint, 20_000).unref()

async function main(): Promise<void> {
  const started = await gateway.start()
  console.log(`[live-gateway] listening on ${host}:${started.port}`)
  for (const url of gateway.address().urls) {
    console.log(`[live-gateway] phone should dial: ${url}`)
  }
  console.log('[live-gateway] a fresh single-use code is minted every 20s')
}

process.on('SIGINT', () => {
  void gateway.stop().finally(() => process.exit(0))
})
void main()