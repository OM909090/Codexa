function slugify(s){return s.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'').slice(0,40)||'server'}
function nsPrefix(id){return `mcp__${id.replace(/[^a-zA-Z0-9_-]/g,'_')}__`}
const names = [
  'Acme Corporate Internal Developer Tools Server',
  'My Very Long Custom MCP Server Name For Testing',
  'Internal Company Knowledge MCP Server',
  'Enterprise Knowledge Base MCP Server',
  'GitHub'
]
for (const n of names) {
  const slug = slugify(n)
  const id = `mcp.custom.${slug}.a1b2c3`
  const p = nsPrefix(id)
  const safe = 'some_tool_name'.replace(/[^a-zA-Z0-9_-]/g,'_')
  const reg = `${p}${safe}`.slice(0,64)
  console.log(JSON.stringify({name:n, slugLen:slug.length, prefixLen:p.length, registered:reg, startsWithPrefix:reg.startsWith(p), prefix: p.slice(0,70)}))
}
console.log('--- catalog ---')
for (const id of ['mcp.github','mcp.sequential-thinking','mcp.filesystem','whatsapp','browseros','cua-driver','remotion-studio']) {
  const p = nsPrefix(id)
  console.log(id, 'prefixLen', p.length, 'remaining for tool name:', 64-p.length)
}
