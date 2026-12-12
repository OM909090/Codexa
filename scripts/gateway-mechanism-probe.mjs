#!/usr/bin/env node
/**
 * MECHANISM PROBE — why does a taken port become an UNCAUGHT exception
 * instead of the promise rejection the app's `.catch()` expects?
 */
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'

const PORT = 45993
const HOST = process.argv.includes('--lan') ? '0.0.0.0' : (process.env.HOST?.trim() || '127.0.0.1')

process.on('uncaughtException', (err) => {
  console.log(`  UNCAUGHT_EXCEPTION: ${err.code ?? ''} ${err.message}`)
})

function build(withWs) {
  const http = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
  let wss = null
  if (withWs) {
    wss = new WebSocketServer({ server: http, path: '/v1/stream' })
    wss.on('connection', () => {})
  }
  return { http, wss }
}

const blocker = createServer()
await new Promise((r) => blocker.listen(PORT, HOST, r))
console.log(`port ${PORT} is held by the blocker\n`)

console.log('CASE A - http server alone, promise-style error handling')
{
  const { http } = build(false)
  let rejected = false
  const p = new Promise((resolve, reject) => {
    http.once('error', reject)
    http.listen(PORT, HOST, () => { http.off('error', reject); resolve() })
  })
  p.catch((err) => { rejected = true; console.log(`  promise REJECTED (caught): ${err.code}`) })
  await new Promise((r) => setTimeout(r, 500))
  console.log(`  => promise rejected: ${rejected}\n`)
}

console.log('CASE B - with WebSocketServer, exactly as CallGatewayServer.start()')
{
  const { http, wss } = build(true)
  console.log(`  http 'error' listeners before listen(): ${http.listenerCount('error')}`)
  console.log(`  wss  'error' listeners before listen(): ${wss.listenerCount('error')}`)
  let rejected = false
  const p = new Promise((resolve, reject) => {
    http.once('error', reject)
    http.listen(PORT, HOST, () => { http.off('error', reject); resolve() })
  })
  p.catch((err) => { rejected = true; console.log(`  promise REJECTED (caught): ${err.code}`) })
  await new Promise((r) => setTimeout(r, 500))
  console.log(`  http 'error' listeners after:  ${http.listenerCount('error')}`)
  console.log(`  wss  'error' listeners after:  ${wss.listenerCount('error')}`)
  console.log(`  => promise rejected: ${rejected}`)
}

await new Promise((r) => setTimeout(r, 400))
process.exit(0)
