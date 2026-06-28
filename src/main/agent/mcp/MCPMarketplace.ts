/**
 * MCPMarketplace — curated catalog of well-known MCP servers.
 * These are surfaced as "presets" in the MCP Settings UI and
 * pre-populated into MCPRegistry on first run.
 */

export interface MarketplaceServer {
  id: string
  name: string
  description: string
  command: string
  args: string[]
  env?: Record<string, string>
  transport: 'stdio'
  /** Hint shown in the UI if the server needs extra setup. */
  setupHint?: string
  /** Category tag for grouping in the UI. */
  category: 'productivity' | 'creative' | 'devtools' | 'system'
}

export const MARKETPLACE_SERVERS: MarketplaceServer[] = [
  {
    id: 'mcp-filesystem',
    name: 'Filesystem',
    description: 'Read and write files anywhere on your machine via the agent.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/'],
    transport: 'stdio',
    category: 'system'
  },
  {
    id: 'mcp-github',
    name: 'GitHub',
    description: 'Search repos, read/write issues and PRs, manage code via GitHub API.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
    transport: 'stdio',
    setupHint: 'Set GITHUB_PERSONAL_ACCESS_TOKEN in the Env Settings tab.',
    category: 'devtools'
  },
  {
    id: 'mcp-blender',
    name: 'Blender',
    description: 'Control Blender 3D — create objects, materials, animations, and renders.',
    command: 'npx',
    args: ['-y', 'blender-mcp'],
    transport: 'stdio',
    setupHint: 'Open Blender and enable the BlenderMCP addon first.',
    category: 'creative'
  },
  {
    id: 'mcp-figma',
    name: 'Figma',
    description: 'Read Figma designs, inspect layers, export assets, and generate code.',
    command: 'npx',
    args: ['-y', '@figma/mcp-server'],
    env: { FIGMA_ACCESS_TOKEN: '' },
    transport: 'stdio',
    setupHint: 'Paste your Figma personal access token into the FIGMA_ACCESS_TOKEN env.',
    category: 'creative'
  },
  {
    id: 'mcp-postgres',
    name: 'PostgreSQL',
    description: 'Query and manage PostgreSQL databases with natural language.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://localhost/mydb'],
    transport: 'stdio',
    setupHint: 'Replace the connection string with your PostgreSQL URL.',
    category: 'devtools'
  },
  {
    id: 'mcp-puppeteer',
    name: 'Puppeteer',
    description: 'Browser automation — navigate, screenshot, fill forms, scrape pages.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-puppeteer'],
    transport: 'stdio',
    category: 'devtools'
  },
  {
    id: 'mcp-brave-search',
    name: 'Brave Search',
    description: 'Real-time web search via the Brave Search API.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-brave-search'],
    env: { BRAVE_API_KEY: '' },
    transport: 'stdio',
    setupHint: 'Get a free Brave Search API key at https://brave.com/search/api/ and paste it into the env.',
    category: 'productivity'
  },
  {
    id: 'mcp-slack',
    name: 'Slack',
    description: 'Send and read Slack messages, list channels and users.',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-slack'],
    env: { SLACK_BOT_TOKEN: '', SLACK_TEAM_ID: '' },
    transport: 'stdio',
    setupHint: 'Create a Slack app, install it to your workspace, and paste the Bot Token and Team ID.',
    category: 'productivity'
  }
]
