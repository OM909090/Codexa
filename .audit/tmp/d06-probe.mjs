import net from 'node:net'
import dns from 'node:dns/promises'

const cases = ['[::1]', '[::ffff:127.0.0.1]', '::1', '127.0.0.1']
for (const h of cases) {
  let out
  try {
    const r = await dns.lookup(h, { all: true })
    out = JSON.stringify(r)
  } catch (e) {
    out = 'ERR ' + (e.code || e.message)
  }
  console.log(`dns.lookup(${h}) net.isIP=${net.isIP(h)} -> ${out}`)
}
for (const u of ['http://[::1]:8080/', 'http://[::ffff:127.0.0.1]/', 'http://127.0.0.1/', 'http://[fe80::1]/']) {
  const p = new URL(u)
  console.log(`URL(${u}).hostname=${JSON.stringify(p.hostname)} port=${p.port} host=${p.host}`)
}
