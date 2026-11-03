// Re-implementation of the exact regexes/logic from toolGroups.ts to prove the
// partitioned-server comparison behaviour. (Read-only verification; no source edits.)

const WORKSPACE_SERVICE_DOMAINS = ['gmail','drive','calendar','docs','sheets','chat','forms','slides','tasks','contacts','search','appscript']
const ALIASES = { sheet:'sheets', slide:'slides', doc:'docs', form:'forms', task:'tasks', contact:'contacts', event:'calendar', events:'calendar', spreadsheet:'sheets', presentation:'slides', message:'chat', space:'chat', script:'appscript', deployment:'appscript', trigger:'appscript' }

function serviceDomainOf(raw0){
  const raw=(raw0??'').trim().toLowerCase()
  if(!raw) return undefined
  for(const svc of WORKSPACE_SERVICE_DOMAINS){
    if(raw===svc||raw.startsWith(svc+'_')||raw.endsWith('_'+svc)||raw.includes('_'+svc+'_')) return svc
  }
  for(const t of raw.split('_')){ const h=ALIASES[t]; if(h) return h }
  return undefined
}
function prefixDomainOf(tool){ const us=tool.indexOf('_'); return (us<=0?'general':tool.slice(0,us)||'general').toLowerCase() }
function mcpSelectorOf(name){
  const m=/^mcp__([^_](?:[^_]|_(?!_))*)__(.+)$/.exec(name)
  if(!m) return undefined
  const tool=m[2]
  return { server:m[1], domain: serviceDomainOf(tool) ?? prefixDomainOf(tool) }
}
const nsPrefix=(id)=>`mcp__${id.replace(/[^a-zA-Z0-9_-]/g,'_')}__`

// Orchestrator.partitionedServers() -> new Set(mcp.partitionedServers())
// mcp.partitionedServers() -> Object.keys(domainInventory())  == RAW connect() ids
const RAW_IDS = ['mcp.github','mcp.filesystem','mcp.registry.github.a1b2c3','ws-gmail','ws-drive','workspace-mcp']
const partitioned = new Set(RAW_IDS)          // <-- what createBackend passes
const groups = new Set(['mcp'])                 // blanket `load_tools(["mcp"])`

console.log('RAW id'.padEnd(26),'| registered tool'.padEnd(38),'| sel.server'.padEnd(24),'| partitioned.has? | visible under blanket mcp?')
for(const id of RAW_IDS){
  const name = nsPrefix(id)+'some_tool'
  const sel = mcpSelectorOf(name)
  const inPartition = partitioned.has(sel.server)
  const visible = !inPartition ? true : (groups.has(`mcp:${sel.server}`)||groups.has(`mcp:${sel.server}:${sel.domain}`))
  console.log(id.padEnd(26),'|',name.padEnd(36),'|',sel.server.padEnd(22),'|',String(inPartition).padEnd(16),'|',visible)
}

console.log('\n--- normalizeGroups acceptance of the selector the domain index prints ---')
function normalizeGroups(input){
  const raw = Array.isArray(input)?input:(typeof input==='string'?[input]:[])
  const seen=new Set()
  for(const g of raw){
    const s=String(g).trim().toLowerCase()
    if(/^mcp:[a-z0-9_-]+(?::[a-z0-9-]+)?$/.test(s)) seen.add(s)
    else console.log('  REJECTED by normalizeGroups:',JSON.stringify(g))
  }
  return [...seen]
}
for(const id of RAW_IDS){
  const inv={ [id]: { general: 83 } }           // domainInventory() keyed by RAW id
  for(const [server,domains] of Object.entries(inv)){
    for(const d of Object.keys(domains)) normalizeGroups([`mcp:${server}:${d}`])
  }
}
