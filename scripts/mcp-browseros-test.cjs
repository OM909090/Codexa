/**
 * Connection test: proves Codexa's OWN MCP client stack (the same
 * @modelcontextprotocol/sdk build + StreamableHTTPClientTransport that
 * McpService uses) can reach the running BrowserOS MCP server, list its tools,
 * and call one.
 *
 *   node scripts/mcp-browseros-test.cjs [url]
 *
 * Default url: http://127.0.0.1:9200/mcp (BrowserOS's self-managed MCP port).
 */
async function main() {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')

  const url = new URL(process.argv[2] || 'http://127.0.0.1:9200/mcp')
  const transport = new StreamableHTTPClientTransport(url)
  const client = new Client({ name: 'codexa', version: '1.0.0' }, { capabilities: {} })

  await client.connect(transport)
  const listed = await client.listTools()
  const tools = Array.isArray(listed && listed.tools) ? listed.tools : []
  console.log('CONNECTED OK —', url.href)
  console.log('tool count:', tools.length)
  console.log('names:', tools.map((t) => t.name).join(', '))

  const res = await client.callTool({ name: 'tabs', arguments: { action: 'list' } })
  const text = (res && res.content ? res.content : [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n')
  console.log('tabs(list) →', text.slice(0, 400))

  await client.close()
  console.log('CLOSED OK')
}

main().catch((err) => {
  console.error('FAILED:', err && err.message ? err.message : err)
  process.exit(1)
})
