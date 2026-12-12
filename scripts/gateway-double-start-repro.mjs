#!/usr/bin/env node
/**
 * FAITHFUL REPRO — CallGatewayServer.start() when the port is already bound.
 *
 * Question: does a second app instance's gateway failure surface as a caught
 * rejection (logged as "voice gateway did not start") or as an UNCAUGHT
 * exception (process-level crash report)?
 *
 * It reproduces the EXACT start() sequence from CallGatewayServer.ts:532-545.
 */
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'

const uncaught = []
process.on('uncaughtException', (err) => {
  uncaught.push(err)
  console.log(`UNCAUGHT_EXCEPTION: ${err.code ?? ''} ${err.message}`)
})
process.on('unhandledRejection', (reason) => {
  uncaught.push(reason)
  console.log(`UNHANDLED_REJECTION: ${reason?.code ?? ''} ${reason?.message ?? reason}`)
})

const PORT = 45991
const HOST = process.argv.includes('--lan') ? '0.0.0.0' : (process.env.HOST?.trim() || '127.0.0.1')

function makeGateway() {
  const http = createServer((_req, res) => {
    res.writeHead(200)
    res.end('ok')
  })
  const wss = new WebSocketServer({ server: http, path: '/v1/stream' })
  wss.on('connection', () => {})
  return {
    http,
    // Verbatim from CallGatewayServer.start()
    start() {
      return new Promise((resolve, reject) => {
        http.once('error', reject)
        http.listen(PORT, HOST, () => {
          http.off('error', reject)
          resolve({ port: PORT })
        })
      })
    }
  }
}

console.log('starting gateway #1 (should succeed)…')
const g1 = makeGateway()
await g1.start()
console.log('gateway #1 listening on', PORT)

console.log('starting gateway #2 on the SAME port (should reject cleanly)…')
const g2 = makeGateway()
let caught = null
try {
  await g2.start()
} catch (err) {
  caught = err
  console.log(`gateway #2 REJECTED (caught): ${err.code ?? ''} ${err.message}`)
}

await new Promise((r) => setTimeout(r, 800))
console.log('\n--- OUTCOME ---')
console.log('promise rejection caught by the caller :', caught ? 'YES' : 'NO')
console.log('process-level uncaught errors          :', uncaught.length)
for (const e of uncaught) console.log('   *', e?.code ?? '', e?.message ?? e)

console.log('\n--- APP-STYLE HANDLING (.catch on start()) ---')
const g3 = makeGateway()
let warned = false
g3.start()
  .then(() => console.log('unexpectedly started'))
  .catch((err) => {
    warned = true
    console.log(`would log: voice gateway did not start: ${err.message}`)
  })
await new Promise((r) => setTimeout(r, 800))
console.log('the .catch() handler ran:', warned)
console.log('process-level uncaught errors now:', uncaught.length)
for (const e of uncaught) console.log('   *', e?.code ?? '', e?.message ?? e)

process.exit(0)
