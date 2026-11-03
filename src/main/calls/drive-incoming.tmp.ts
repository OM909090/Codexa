/** One-off incoming-call driver (deleted after the drive test). */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CallRepository } from './CallRepository'
import { CallGatewayServer } from './CallGatewayServer'
import { CallOrchestrator, DEFAULT_CALL_POLICY } from './CallOrchestrator'
import { GatewayDelivery } from './GatewayDelivery'
import { createAgentDirectory } from './defaults'
import { EventBus } from '../core/EventBus'

function ddl(table: string): string {
  const SRC = readFileSync(join(process.cwd(), 'src/main/core/DatabaseService.ts'), 'utf8')
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = SRC.indexOf(head)
  let depth = 0
  let out = ''
  for (let i = start; i < SRC.length; i++) {
    if (SRC.startsWith('--', i)) {
      i = SRC.indexOf('\n', i)
      out += '\n'
      continue
    }
    const ch = SRC[i]!
    out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error('no DDL')
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'codexa-incoming-'))
  const raw = new DatabaseSync(join(dir, 'calls.db'))
  for (const t of ['call_devices', 'calls', 'call_events', 'call_transcripts']) raw.exec(ddl(t))
  const repo = new CallRepository({ raw } as never)
  const bus = new EventBus() as never
  const target: { gw: CallGatewayServer | null } = { gw: null }
  const orch = new CallOrchestrator(
    bus,
    repo,
    createAgentDirectory(),
    new GatewayDelivery(
      (id: string, p: unknown) => target.gw?.sendToDevice(id, p) ?? false,
      () => target.gw?.connectedDeviceIds() ?? []
    ) as never,
    { ...DEFAULT_CALL_POLICY, cooldownMs: 0 }
  )
  orch.reconcile()
  const gw = new CallGatewayServer({
    orchestrator: orch,
    repo,
    directory: createAgentDirectory(),
    bus: { emit: (_event: string, _payload: unknown): void => { /* driver has no UI bus */ } },
    host: '0.0.0.0',
    port: 8798
  } as never)
  target.gw = gw
  const { port } = await gw.start()
  const CODE_FILE = '/tmp/codexa-incoming-code.txt'
  const mint = (): void => {
    const { code } = gw.createPairingCode('driver')
    writeFileSync(CODE_FILE, code)
    console.log(`[incoming-driver] CODE: ${code}`)
  }
  mint()
  setInterval(mint, 20_000).unref()
  console.log(`[incoming-driver] listening on ${port}`)

  // Wait for the phone's stream INDEFINITELY. A bounded wait (e.g. 50s) races
  // the owner's typing speed: they read the code, type it, tap Pair — easily a
  // minute on a real phone — and the gateway would exit (or the port would go
  // dead) a moment before the phone connected, so the pairing failed for a
  // reason that has nothing to do with the app. This driver exists to be
  // patient, not fast.
  process.stdout.write('[incoming-driver] waiting for the phone stream…\n')
  while (gw.connectedDeviceIds().length === 0) {
    await new Promise((r) => setTimeout(r, 1000))
  }
  console.log('[incoming-driver] phone stream open, placing agent→user call in 2s')
  await new Promise((r) => setTimeout(r, 2000))
  const res = await orch.requestCall({
    direction: 'agent_to_user',
    workspace: 'code',
    agentId: 'main:code',
    summary: 'Agent needs a decision: approve the database migration?',
    detail: 'The migration may delete obsolete records. Proceed only after backup.',
    priority: 'high'
  })
  console.log('[incoming-driver] requestCall:', JSON.stringify(res.ok ? (res as { call: { callId: string; status: string } }).call : res))
  setInterval(() => {
    const live = repo.listInFlight()
    console.log(
      '[incoming-driver] in-flight:',
      live.map((c) => `${c.callId.slice(0, 12)}:${c.status}`).join(', ') || 'none'
    )
    if (live.length === 0) {
      void gw.stop().finally(() => process.exit(0))
    }
  }, 3000).unref()
}

void main()
