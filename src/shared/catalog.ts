import type { MarketplaceItem } from './ipc'

/**
 * Curated MCP-server seeds. MCP has no single public registry API (unlike
 * ClawHub for skills), so we ship a starter set of well-known official servers
 * users can one-click install, plus an "Add custom server" path for any other
 * stdio or remote (HTTP/SSE) MCP server from anywhere. Skills are NOT bundled —
 * they are browsed live from ClawHub (clawhub.ai).
 *
 * Launch specs use `npx -y <pkg>` / `uvx <pkg>` (allow-listed launchers), the
 * standard dependency-light way to run official servers without a global install.
 *
 * `mcp.workspaces` (optional) scopes a seed's tools to specific workspaces so a
 * heavy dev server doesn't inflate the per-turn tool catalog of every workspace
 * (assistant/telegram/whatsapp) when it's only useful in one. Omitted = all four
 * (backward-compatible). The dev-oriented seeds (filesystem, github) default to
 * `['code']`: the code workspace already carries builtin file tools, and the
 * messaging/assistant surfaces don't do repo/sandboxed-fs work — so this trims
 * tokens with no loss of real capability. Overridable per server via the stored
 * `workspaces` field (custom servers can set it at add-time in the Marketplace).
 */
export const MCP_CATALOG: MarketplaceItem[] = [
  {
    id: 'mcp.filesystem',
    type: 'mcp',
    name: 'Filesystem',
    description: 'Read, write, and search files in a sandboxed directory.',
    author: 'modelcontextprotocol',
    category: 'Files',
    capabilities: ['read', 'write', 'search'],
    requires: ['node'],
    mcp: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'], workspaces: ['code'] }
  },
  {
    id: 'mcp.github',
    type: 'mcp',
    name: 'GitHub',
    description: 'Search repos, read code, manage issues and pull requests.',
    author: 'modelcontextprotocol',
    category: 'Dev',
    capabilities: ['repos', 'issues', 'pulls', 'search'],
    requires: ['node', 'GITHUB_TOKEN'],
    mcp: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
      workspaces: ['code']
    }
  },
  {
    id: 'mcp.memory',
    type: 'mcp',
    name: 'Memory (Knowledge Graph)',
    description: 'A persistent knowledge-graph memory the agent can read/write.',
    author: 'modelcontextprotocol',
    category: 'Memory',
    capabilities: ['store', 'recall', 'graph'],
    requires: ['node'],
    mcp: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] }
  },
  {
    id: 'mcp.fetch',
    type: 'mcp',
    name: 'Fetch',
    description: 'Fetch a URL and return its content as clean markdown.',
    author: 'modelcontextprotocol',
    category: 'Web',
    capabilities: ['http', 'markdown'],
    requires: ['uvx'],
    mcp: { command: 'uvx', args: ['mcp-server-fetch'] }
  },
  {
    id: 'mcp.sqlite',
    type: 'mcp',
    name: 'SQLite',
    description: 'Query and explore a local SQLite database.',
    author: 'modelcontextprotocol',
    category: 'Database',
    capabilities: ['query', 'schema'],
    requires: ['uvx'],
    mcp: { command: 'uvx', args: ['mcp-server-sqlite', '--db-path', './data.db'] }
  },
  {
    id: 'mcp.time',
    type: 'mcp',
    name: 'Time',
    description: 'Current time and timezone conversions.',
    author: 'modelcontextprotocol',
    category: 'Utility',
    capabilities: ['time', 'timezone'],
    requires: ['uvx'],
    // Pin mcp to 1.x: mcp-server-time still imports `McpError`, which the mcp
    // SDK renamed to `MCPError` in 2.0, so a bare launch crashes on import.
    mcp: { command: 'uvx', args: ['--with', 'mcp==1.*', 'mcp-server-time'] }
  },
  {
    id: 'mcp.puppeteer',
    type: 'mcp',
    name: 'Puppeteer',
    description: 'Headless-browser automation: navigate, click, screenshot, scrape.',
    author: 'modelcontextprotocol',
    category: 'Web',
    capabilities: ['browser', 'scrape', 'screenshot'],
    requires: ['node'],
    mcp: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-puppeteer'] }
  },
  {
    id: 'mcp.sequential-thinking',
    type: 'mcp',
    name: 'Sequential Thinking',
    description: 'Structured step-by-step reasoning scratchpad for hard problems.',
    author: 'modelcontextprotocol',
    category: 'Reasoning',
    capabilities: ['planning', 'reasoning'],
    requires: ['node'],
    mcp: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'] }
  },
  // ── Content creation ────────────────────────────────────────────────────────
  // Research + fact-check the material a piece of content is built on. Needs a
  // free Exa API key (exa.ai) filled into env before it will connect.
  {
    id: 'mcp.exa',
    type: 'mcp',
    name: 'Exa Search',
    description: 'Real-time web search and research for writing, fact-checking, and content ideation.',
    author: 'exa-labs',
    category: 'Content',
    capabilities: ['web-search', 'research', 'crawl'],
    requires: ['node', 'EXA_API_KEY'],
    mcp: { command: 'npx', args: ['-y', 'exa-mcp-server'], env: { EXA_API_KEY: '' } }
  },
  // Turn source material (PDFs, Office docs, images, audio) into clean Markdown
  // the agent can quote, summarize, and repurpose into new content.
  {
    id: 'mcp.markitdown',
    type: 'mcp',
    name: 'MarkItDown',
    description: 'Convert PDFs, Office docs, images, and audio into clean Markdown for content workflows.',
    author: 'microsoft',
    category: 'Content',
    capabilities: ['convert', 'markdown', 'extract'],
    requires: ['node'],
    mcp: { command: 'npx', args: ['-y', 'markitdown-mcp-npx'] }
  },
  // Publish + manage Instagram content via the official Graph API (23 tools:
  // publish image/reel/carousel, comments, insights, hashtags, DMs). CONNECTING:
  // needs an Instagram BUSINESS/Creator account linked to a Facebook Page, then
  // a Meta long-lived access token + the account id filled into env below (see
  // the server's AUTHENTICATION_GUIDE). The agent AUTOMATES POSTS by calling its
  // publish_media / publish_reel / publish_carousel tools with a caption + media
  // URL; every publish is approval-gated like other destructive MCP tools.
  {
    id: 'mcp.instagram',
    type: 'mcp',
    name: 'Instagram',
    description:
      'Publish posts, Reels, and carousels, manage comments, read insights, and handle DMs on an Instagram ' +
      'Business/Creator account via the Instagram Graph API.',
    author: 'mcpware',
    category: 'Content',
    capabilities: ['publish', 'reels', 'carousel', 'comments', 'insights'],
    requires: ['node', 'INSTAGRAM_ACCESS_TOKEN'],
    mcp: {
      command: 'npx',
      args: ['-y', '@mcpware/instagram-mcp'],
      // INSTAGRAM_ACCESS_TOKEN = Meta long-lived token; INSTAGRAM_ACCOUNT_ID =
      // the Instagram business account id. Both required (fill in the Marketplace).
      env: { INSTAGRAM_ACCESS_TOKEN: '', INSTAGRAM_ACCOUNT_ID: '' }
    }
  }
]
