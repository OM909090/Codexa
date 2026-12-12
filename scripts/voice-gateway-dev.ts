/**
 * Standalone Voice Gateway runner.
 *
 * Starts the gateway on its own, with its own throwaway database, so the calling
 * path can be exercised against a REAL listener without booting Electron. This is
 * what proves "a phone on the network can actually reach Codexa" separately from
 * "the desktop app starts without throwing".
 *
 *   node --experimental-strip-types scripts/voice-gateway-dev.ts [--port 8787]
 *
 * Prints a pairing code to stdout. Short-lived by design — see
 * `CallGatewayServer.createPairingCode`.
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CallRepository } from '../src/main/calls/CallRepository'
import { CallGatewayServer } from '../src/main/calls/CallGatewayServer'
import { CallOrchestrator, DEFAULT_CALL_POLICY } from '../src/main/calls/CallOrchestrator'
import { createAgentDirectory } from '../src/main/calls/defaults'
import { EventBus } from '../src/main/core/EventBus'

const portFlagIdx = process.argv.indexOf('--port')
const argPort = portFlagIdx >= 0 ? Number(process.argv[portFlagIdx + 1] ?? 8787) : 8787
const host = process.argv.includes('--lan') ? '0.0.0.0' : (process.env.HOST?.trim() || '127.0.0.1')

/** The shipped v34 call DDL, kept in step with DatabaseService.ts. */
const DDL = `
CREATE TABLE IF NOT EXISTS call_devices (
  device_id TEXT PRIMARY KEY, label TEXT NOT NULL, platform TEXT NOT NULL DEFAULT 'android',
  push_token TEXT, push_token_at INTEGER, revoked_at INTEGER,
  created_at INTEGER NOT NULL, last_seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS calls (
  call_id TEXT PRIMARY KEY, correlation_id TEXT NOT NULL, direction TEXT NOT NULL,
  caller_type TEXT NOT NULL, caller_identity TEXT NOT NULL,
  recipient_type TEXT NOT NULL, recipient_identity TEXT NOT NULL,
  workspace TEXT NOT NULL, agent_id TEXT, session_id TEXT, task_id TEXT, device_id TEXT,
  purpose_summary TEXT NOT NULL, purpose_detail TEXT,
  requested_priority TEXT NOT NULL DEFAULT 'normal', effective_priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL, end_reason TEXT, detail TEXT,
  created_at INTEGER NOT NULL, ringing_at INTEGER, answered_at INTEGER, ended_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS call_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL, at INTEGER NOT NULL,
  type TEXT NOT NULL, from_status TEXT, to_status TEXT, payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS call_transcripts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL, at INTEGER NOT NULL,
  speaker TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL
);
`

const dir = mkdtempSync(join(tmpdir(), 'codexa-gateway-'))
const raw = new DatabaseSync(join(dir, 'calls.db'))
raw.exec(DDL)

const db = { raw } as never
const repo = new CallRepository(db)
repo.upsertDevice({
  deviceId: 'dev_local',
  label: 'local device',
  platform: 'android',
  pushToken: null,
  pushTokenAt: null,
  revokedAt: null,
  createdAt: Date.now(),
  lastSeenAt: Date.now()
})

const bus = new EventBus()
/**
 * A LOOPBACK delivery for the dev runner.
 *
 * The real transport is Firebase Cloud Messaging, which does not exist yet. This
 * stand-in reports the phone as reachable so the whole calling path — request,
 * ring, answer, media, hangup — can actually be exercised end to end against a
 * real listener. It says so loudly, because a dev runner that silently pretends
 * push works is worse than one that refuses to ring.
 */
const useLoopback = process.argv.includes('--loopback') || !process.argv.includes('--no-push')
const orchestrator = new CallOrchestrator(bus, repo, createAgentDirectory(), {
  async ring(device) {
    if (!useLoopback) {
      console.warn('[gateway] no push provider wired — this ring reports device_unreachable')
      return false
    }
    console.warn(`[gateway] LOOPBACK ring -> ${device.deviceId} (no real push: this runner is not FCM)`)
    return true
  },
  async cancelRing(device) {
    console.warn(`[gateway] LOOPBACK stop-ring -> ${device.deviceId}`)
  },
  async connect(call) {
    // No WebRTC yet either; a session that reports itself ESTABLISHED is what
    // lets the control plane be exercised. It carries no audio, which is exactly
    // what a caller must not mistake for a working call.
    console.warn(`[gateway] LOOPBACK media session for ${call.callId} (no real WebRTC media)`)
    return { sessionId: `loopback_${call.callId}`, established: true, async end() {} }
  }
}, DEFAULT_CALL_POLICY)

const gateway = new CallGatewayServer({
  orchestrator,
  repo,
  directory: createAgentDirectory(),
  bus,
  host,
  port: Number.isFinite(argPort) && argPort > 0 ? argPort : 8787
})

async function main(): Promise<void> {
  const { port } = await gateway.start()
  const { code, expiresAt } = gateway.createPairingCode('Paired phone')

  console.log('')
  console.log('  Codexa Voice Gateway')
  console.log(`  listening   http://${host}:${port}`)
  console.log(`  health      http://127.0.0.1:${port}/v1/health`)
  console.log(`  pair code   ${code}`)
  console.log(`  expires in  ${Math.round((expiresAt - Date.now()) / 1000)}s (single use)`)
  console.log(`  emulator    http://10.0.2.2:${port}`)
  console.log('')
}

// Wrapped rather than top-level `await` so this bundles to CJS too — esbuild
// rejects top-level await in that format, and the runner is invoked both ways.
void main().catch((err: unknown) => {
  console.error('gateway failed to start:', err)
  process.exit(1)
})

const shutdown = async (): Promise<void> => {
  await gateway.stop()
  await orchestrator.dispose()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
