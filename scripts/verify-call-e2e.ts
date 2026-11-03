/**
 * End-to-end gateway exercise — drives the gateway EXACTLY like the Android app does:
 * pair → stream → place call → answer → end. Uses the in-process gateway classes.
 */
import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { CallRepository } from '../src/main/calls/CallRepository'
import { CallOrchestrator, DEFAULT_CALL_POLICY, type CallDelivery } from '../src/main/calls/CallOrchestrator'
import { CallGatewayServer } from '../src/main/calls/CallGatewayServer'
import { GatewayDelivery } from '../src/main/calls/GatewayDelivery'
import { createAgentDirectory } from '../src/main/calls/defaults'

const SRC = readFileSync(fileURLToPath(new URL('../src/main/core/DatabaseService.ts', import.meta.url)), 'utf8')
function ddl(table: string): string {
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = SRC.indexOf(head)
  if (start < 0) throw new Error(`no DDL for ${table}`)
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
  throw new Error('unterminated DDL')
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  // ── in-memory database ─────────────────────────────────────────────────────
  const raw = new DatabaseSync(':memory:')
  for (const t of ['call_devices', 'calls', 'call_events', 'call_transcripts']) raw.exec(ddl(t))
  const db = { raw } as any
  const repo = new CallRepository(db)

  const bus = new EventEmitter()
  const deliveryTarget: { gw: CallGatewayServer | null } = { gw: null }
  const delivery: CallDelivery = new GatewayDelivery(
    (deviceId: string, payload: unknown) => deliveryTarget.gw?.sendToDevice(deviceId, payload) ?? false,
    () => deliveryTarget.gw?.connectedDeviceIds() ?? []
  ) as unknown as CallDelivery

  const orch = new CallOrchestrator(bus as any, repo, createAgentDirectory(), delivery, DEFAULT_CALL_POLICY)
  orch.reconcile()

  const gw = new CallGatewayServer({
    orchestrator: orch,
    repo,
    directory: createAgentDirectory(),
    bus: { emit: () => {} },
    host: '127.0.0.1',
    port: 0
  } as any)
  deliveryTarget.gw = gw
  const { port } = await gw.start()
  console.log(`GATEWAY on :${port}`)

  // ── 1. mint a pairing code (as the DESKTOP UI would) ───────────────────────
  const { code } = gw.createPairingCode('emulator-test')
  console.log(`PAIR CODE minted (${code.length} chars)`)

  // ── 2. redeem it over HTTP (as the ANDROID APP does) ──────────────────────
  const pairRes = await fetch(`http://127.0.0.1:${port}/v1/devices/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code })
  })
  const pair = (await pairRes.json()) as any
  if (!pair.deviceId || !pair.token) {
    console.error('PAIR FAILED:', JSON.stringify(pair))
    process.exit(1)
  }
  console.log(`PAIRED deviceId=${pair.deviceId}`)

  // ── 2b. register a push token (as the ANDROID APP does right after pairing).
  // Without this the device row has no pushToken; pickDevice still finds it via
  // lastSeenAt, but the register call is what marks the phone reachable.
  const auth = { 'x-codexa-device': pair.deviceId, authorization: `Bearer ${pair.token}` }
  const regRes = await fetch(`http://127.0.0.1:${port}/v1/devices/register`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ pushToken: 'e2e-fake-fcm-token', platform: 'android' })
  })
  console.log(`PUSH REGISTER status=${regRes.status}`)

  // ── 3. open the live stream (as the APP does) ─────────────────────────────
  const seen: string[] = []
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/v1/stream?deviceId=${pair.deviceId}&token=${pair.token}`
  )
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve())
    ws.on('error', reject)
  })
  ws.on('message', (raw: any) => {
    try {
      const msg = JSON.parse(String(raw))
      seen.push(msg.type + (msg.status ? `:${msg.status}` : ''))
    } catch { /* binary frame — ignore here */ }
  })
  console.log('STREAM open')

  // ── 4. place a call via the agent tool path (as an AGENT does) ─────────────
  const createRes = await fetch(`http://127.0.0.1:${port}/v1/calls`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      workspaceId: 'code',
      agentId: 'main:code',
      purpose: 'e2e verification call',
      idempotencyKey: `e2e-${Date.now()}`
    })
  })
  const created = (await createRes.json()) as any
  if (!created.call?.callId && !created.callId) {
    console.error('CREATE FAILED:', JSON.stringify(created).slice(0, 300))
    process.exit(1)
  }
  const callId = created.call?.callId ?? created.callId
  console.log(`CALL created ${callId}`)
  await sleep(800)

  // ── 5. the phone must have seen the ring push ──────────────────────────────
  const ringSeen = seen.some((s) => s.includes('call.incoming') || s.includes('ringing'))
  console.log(`RING PUSH seen on socket: ${ringSeen}  [${seen.slice(0, 6).join(', ')}]`)
  if (!ringSeen) {
    console.error('FAIL: no ring push reached the device')
    process.exit(1)
  }

  // ── 6. answer over HTTP (as the APP does) ──────────────────────────────────
  const ansRes = await fetch(`http://127.0.0.1:${port}/v1/calls/${callId}/answer`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: '{}'
  })
  const ans = (await ansRes.json()) as any
  console.log(`ANSWER status=${ansRes.status} call=${ans.call?.status ?? JSON.stringify(ans).slice(0, 120)}`)
  await sleep(800)

  // ── 7. active push must have arrived ───────────────────────────────────────
  const activeSeen = seen.some((s) => s.includes('active') || s.includes('connecting'))
  console.log(`ACTIVE PUSH seen: ${activeSeen}  [${seen.slice(0, 10).join(', ')}]`)

  // ── 8. claim audio + send a mic frame (as the AUDIO LAYER does) ────────────
  ws.send(JSON.stringify({ type: 'claim', callId }))
  await sleep(300)
  const micFrame = Buffer.alloc(641)
  micFrame[0] = 0x01
  ws.send(micFrame)
  await sleep(500)
  console.log('MIC FRAME sent (640B + opcode)')

  // ── 9. end the call ────────────────────────────────────────────────────────
  const endRes = await fetch(`http://127.0.0.1:${port}/v1/calls/${callId}/end`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: '{}'
  })
  console.log(`END status=${endRes.status}`)
  await sleep(600)
  const endedSeen = seen.some((s) => s.includes('ended') || s.includes('ending'))
  console.log(`END PUSH seen: ${endedSeen}`)

  ws.close()
  await gw.stop()
  await orch.dispose()

  const ok = ringSeen && ansRes.status === 200 && activeSeen && endedSeen
  console.log(ok ? 'E2E PASS' : 'E2E PARTIAL — see flags above')
  process.exit(ok ? 0 : 1)
}

main().catch((e) => {
  console.error('E2E ERROR:', e)
  process.exit(1)
})
