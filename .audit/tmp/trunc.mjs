function slugify(s){return s.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'').slice(0,40)||'server'}
function nsPrefix(id){return `mcp__${id.replace(/[^a-zA-Z0-9_-]/g,'_')}__`}
function regName(prefix, tool){return `${prefix}${tool}`.slice(0,64)}
function selectorParse(name){const m=/^mcp__([^_](?:[^_]|_(?!_))*)__(.+)$/.exec(name);return m?{server:m[1],domain:m[2]}:undefined}

console.log('slugLen  prefixLen  registeredName(len)              startsWithPrefix  selectorParse')
for (const slugLen of [30,36,37,38,39,40]) {
  const slug = 'a'.repeat(slugLen)
  const id = `mcp.custom.${slug}.a1b2c3`
  const p = nsPrefix(id)
  const r1 = regName(p,'some_tool_name')
  const r2 = regName(p,'other_tool')
  console.log(String(slugLen).padEnd(8), String(p.length).padEnd(11), JSON.stringify(r1).padEnd(36), String(r1.startsWith(p)).padEnd(17), JSON.stringify(selectorParse(r1)))
  if (r1===r2) console.log('   >>> TWO DISTINCT TOOLS COLLIDE INTO ONE REGISTERED NAME:', JSON.stringify(r1))
}
console.log()
console.log('--- prefix exactly 64 (slugLen 38) ---')
{
  const p = nsPrefix('mcp.custom.'+'a'.repeat(38)+'.a1b2c3')
  console.log('prefix len', p.length, JSON.stringify(p))
  console.log('registered tool1:', JSON.stringify(regName(p,'some_tool_name')))
  console.log('registered tool2:', JSON.stringify(regName(p,'other_tool')))
  console.log('unregisterByPrefix(prefix) removes tool1?', regName(p,'some_tool_name').startsWith(p))
}
console.log()
console.log('--- prefix 65 (slugLen 39) ---')
{
  const p = nsPrefix('mcp.custom.'+'a'.repeat(39)+'.a1b2c3')
  console.log('prefix len', p.length, JSON.stringify(p))
  console.log('registered tool1:', JSON.stringify(regName(p,'some_tool_name')))
  console.log('registered tool2:', JSON.stringify(regName(p,'other_tool')))
  console.log('unregisterByPrefix(prefix) removes tool1?', regName(p,'some_tool_name').startsWith(p))
  console.log('selectorParse:', JSON.stringify(selectorParse(regName(p,'some_tool_name'))))
}
