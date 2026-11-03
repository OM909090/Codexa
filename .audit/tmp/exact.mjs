// Faithful copies of the production functions.
function slugify(s){return s.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'').slice(0,40)||'server'}
function nsPrefix(id){return `mcp__${id.replace(/[^a-zA-Z0-9_-]/g,'_')}__`}
function safeName(n){return n.replace(/[^a-zA-Z0-9_-]/g,'_')}
function registeredName(prefix, tool){return `${prefix}${safeName(tool)}`.slice(0,64)}
function startsWithPrefix(name, prefix){return name.startsWith(prefix)}

const names = [
  'GitHub',
  'Acme Corporate Internal Developer Tools Server',
  'My Very Long Custom MCP Server Name For Testing',
  'Internal Company Knowledge MCP Server',
  'Enterprise Knowledge Base MCP Server'
]
console.log('name'.padEnd(52), 'slugLen prefixLen  registeredName'.padEnd(70), 'collides orphan')
for (const n of names) {
  const slug = slugify(n)
  const id = `mcp.custom.${slug}.a1b2c3`
  const p = nsPrefix(id)
  const t1 = registeredName(p,'search_documents')
  const t2 = registeredName(p,'create_document')
  const collides = t1 === t2
  const orphan = !startsWithPrefix(t1, p)
  console.log(n.padEnd(52), String(slug.length).padEnd(7), String(p.length).padEnd(9), t1.padEnd(70), collides, orphan)
}
console.log()
console.log('--- threshold search (custom server id shape) ---')
for (let S=30; S<=40; S++){
  const slug='a'.repeat(S)
  const p=nsPrefix(`mcp.custom.${slug}.a1b2c3`)
  const t1=registeredName(p,'search_documents'), t2=registeredName(p,'create_document')
  console.log('slug',String(S).padEnd(3),'prefix',String(p.length).padEnd(3),
    'collision=',String(t1===t2).padEnd(6),
    'orphanOnDisconnect=',!startsWithPrefix(t1,p),
    'name=',JSON.stringify(t1))
}
