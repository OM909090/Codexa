import net from 'node:net'
import dns from 'node:dns/promises'
const hosts = ['2130706433','127.1','0x7f.0.0.1','0177.0.0.1','[::1]','[::ffff:127.0.0.1]','localhost','127.0.0.1.nip.io','localtest.me']
for (const h of hosts) {
  let out
  try { out = JSON.stringify(await dns.lookup(h, {all:true})) } catch (e) { out = 'ERR ' + (e.code||e.message) }
  let urlHost = null
  try { urlHost = new URL('http://'+h+'/').hostname } catch (e) { urlHost = 'URLERR '+(e.code||e.message) }
  console.log(`host=${h} isIP=${net.isIP(h)} url.hostname=${urlHost} lookup=${out}`)
}
