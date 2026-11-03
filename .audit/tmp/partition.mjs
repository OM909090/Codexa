// Faithful copies of the production functions (verbatim logic).
function nsPrefix(id){return `mcp__${id.replace(/[^a-zA-Z0-9_-]/g,'_')}__`}
function mcpSelectorOf(name){const m=/^mcp__([^_](?:[^_]|_(?!_))*)__(.+)$/.exec(name);if(!m)return undefined;const tool=m[2];return {server:m[1],domain:tool.split('_')[0]||'general'}}
function normalizeGroups(input){const raw=Array.isArray(input)?input:typeof input==='string'?[input]:[];const seen=new Set();for(const g of raw){const s=String(g).trim().toLowerCase();if(s==='mcp')seen.add(s);else if(/^mcp:[a-z0-9_-]+(?::[a-z0-9-]+)?$/.test(s))seen.add(s)}return [...seen]}

const rawIds = ['mcp.github','mcp.filesystem','mcp.sequential-thinking','mcp.custom.acme-tools.a1b2c3','ws-gmail','browseros','cua-driver']
console.log('rawId'.padEnd(34),'nsPrefix server segment'.padEnd(34),'partition.has(sanitized)?'.padEnd(24),'index selector'.padEnd(34),'normalizeGroups keeps it?')
for (const id of rawIds){
  const p = nsPrefix(id)
  const registered = `${p}some_tool`
  const sel = mcpSelectorOf(registered)
  const partitioned = new Set([id])      // partitionedServers() returns RAW ids
  const partitionedHit = partitioned.has(sel.server)
  const indexSelector = `mcp:${id}:some`   // domainIndexText() prints the RAW id
  const kept = normalizeGroups([indexSelector])
  console.log(id.padEnd(34), String(sel?.server).padEnd(34), String(partitionedHit).padEnd(24), indexSelector.padEnd(34), kept.length?'YES':'NO  <-- DROPPED')
}
