// Mirror of ToolRegistry.visibleIn (ToolRegistry.ts:300-330) + toolGroupOf (toolGroups.ts)
const LAZY_GROUPS_IDS = new Set(['browser','computer','video','swarm','documents','extras','skills','mcp'])
const DOCUMENTS_TOOLS = new Set(['create_pdf','create_docx','read_document','open_file','write_artifact','read_artifact','list_artifacts','whiteboard_draw','whiteboard_read'])
const MCP_DISCOVERY_TOOLS = new Set(['discover_mcp_servers','inspect_mcp_server','install_mcp_server'])
const SKILL_GROWTH_TOOLS = new Set(['search_skill_marketplace','install_marketplace_skill','discover_skill_repos','install_skill_repo'])
const EXTRAS_TOOLS = new Set(['report_issue','schedule_wake'])
function toolGroupOf(name){
  if(name.startsWith('mcp__browseros__')) return 'browser'
  if(name.startsWith('mcp__cua-driver__')) return 'computer'
  if(name.startsWith('mcp__remotion-studio__')) return 'video'
  if(name.startsWith('mcp__')) return 'mcp'
  if(name.startsWith('browser_')) return 'browser'
  if(name === 'browser_engines') return 'browser'
  if(name.startsWith('computer_use_')) return 'computer'
  if(name.startsWith('remotion_')) return 'video'
  if(name.startsWith('swarm_')) return 'swarm'
  if(MCP_DISCOVERY_TOOLS.has(name)) return 'mcp'
  if(DOCUMENTS_TOOLS.has(name)) return 'documents'
  if(EXTRAS_TOOLS.has(name)) return 'extras'
  if(SKILL_GROWTH_TOOLS.has(name)) return 'skills'
  return null
}
const WHATSAPP_WITHHELD = new Set(['message_agent','send_file','schedule_wake','ask_questions','report_issue'])
function isWhatsAppWithheld(name){
  const g = toolGroupOf(name)
  return g === 'computer' || g === 'swarm' || WHATSAPP_WITHHELD.has(name)
}
function visibleIn(tool, workspace){
  if(tool.workspaces === 'all') return true
  if(workspace === 'whatsapp'){
    if(!tool.workspaces.includes('whatsapp') && isWhatsAppWithheld(tool.name)) return false
    return tool.workspaces.includes('whatsapp') || tool.workspaces.includes('assistant')
  }
  return tool.workspaces.includes(workspace)
}
const BROWSER_WORKSPACE_IDS = ['assistant','code','telegram']   // shared/types.ts (whatsapp DELIBERATELY excluded)
const cases = [
  { name:'browser_engine_start',  workspaces:[...BROWSER_WORKSPACE_IDS] },   // BrowserEngineTools.ts
  { name:'browser_engine_stop',   workspaces:[...BROWSER_WORKSPACE_IDS] },
  { name:'browser_engines',       workspaces:[...BROWSER_WORKSPACE_IDS] },
  { name:'mcp__browseros__navigate', workspaces:[...BROWSER_WORKSPACE_IDS] }, // BROWSEROS_MCP_WORKSPACES
  { name:'mcp__browseros__read',      workspaces:[...BROWSER_WORKSPACE_IDS] },
  { name:'computer_use_start',    workspaces:['assistant','code','telegram'] },
  { name:'mcp__cua-driver__click',workspaces:['assistant','code','telegram'] },
  { name:'read_file',             workspaces:['assistant','code','telegram','whatsapp'] },
  { name:'swarm_dispatch',        workspaces:['assistant','code','telegram'] },
]
console.log('tool'.padEnd(30),'| group'.padEnd(9),'| withheld?'.padEnd(11),'| visible on WHATSAPP?')
for(const t of cases){
  const vis = visibleIn(t,'whatsapp')
  console.log(t.name.padEnd(30),'|',String(toolGroupOf(t.name)).padEnd(8),'|',String(isWhatsAppWithheld(t.name)).padEnd(10),'|',vis ? '*** YES ***' : 'no')
}
