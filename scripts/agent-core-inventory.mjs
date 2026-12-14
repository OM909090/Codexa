// Run from the repository root: node scripts/agent-core-inventory.mjs > inventory.json
// Static declarations and call sites, not a claim that an integration is running.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import ts from 'typescript'

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return ['__tests__', 'evals', 'node_modules'].includes(entry.name) ? [] : sources(path)
    return /(?<!\.test)\.(?:ts|tsx|mjs)$/.test(path) ? [normalize(path).replaceAll('\\', '/')] : []
  })
}

const files = new Set([...sources('src'), ...sources('resources/remotion-mcp')].sort())
const imports = {}
const tools = []
const sites = []
const prompts = []
for (const file of files) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const line = node => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`
  const edges = new Set()
  const addEdge = spec => {
    const path = spec.startsWith('@shared/') ? spec.replace('@shared/', 'src/shared/')
      : spec.startsWith('.') ? join(dirname(file), spec).replaceAll('\\', '/') : spec
    edges.add(['', '.ts', '.tsx', '/index.ts', '/index.tsx'].map(ext => path + ext).find(f => files.has(f)) ?? spec)
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      addEdge(node.moduleSpecifier.text)
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source)
      const first = node.arguments[0]
      const arg = first && ts.isStringLiteral(first) ? first.text : undefined
      if (arg && (callee === 'import' || callee === 'require')) addEdge(arg)
      if (/\.(?:registerAll|registerTool|stream|execute|on|emit|once)$|(?:chat\.start|orchestrator\.run|tools\.register)$/.test(callee)) {
        sites.push([line(node), callee, arg ?? (first && ts.isCallExpression(first) ? first.expression.getText(source) : null)])
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      const fields = new Map(node.properties.filter(p => p.name).map(p => [p.name.getText(source), p]))
      const value = key => fields.get(key)?.initializer?.getText(source)
      if (fields.has('inputSchema') && fields.has('run')) {
        tools.push({
          name: value('name') ?? 'dynamic', source: line(node),
          description: fields.has('description') ? line(fields.get('description')) : null,
          schema: line(fields.get('inputSchema')), workspaces: value('workspaces') ?? 'dynamic',
          destructive: fields.has('destructiveFor') ? 'per input' : value('destructive') ?? 'dynamic',
          parallelSafe: value('parallelSafe') ?? 'false', readBack: fields.has('readBack'),
          timeout: value('longRunning') === 'true' ? 'tool managed' : value('timeoutMs') ?? 'registry default',
          handler: line(fields.get('run'))
        })
      }
      if (/^['"]system['"]$/.test(value('role') ?? '')) prompts.push([line(node), 'system message'])
    }
    if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
      const name = node.name.getText(source)
      const promptModule = /\/(systemPrompt|prompts|teamPrompts|masterPrompts)\.ts$/.test(file)
      if (ts.isIdentifier(node.name) && (
        /prompt|instruction|charter|brief|^system$|^systemText$/i.test(name) ||
        (promptModule && (/^[A-Z_]+$/.test(name) || ts.isFunctionDeclaration(node) ||
          (node.initializer && ts.isArrowFunction(node.initializer))))
      )) {
        prompts.push([line(node), name])
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  imports[file] = [...edges].sort()
}
if (process.argv.includes('--prompt-index')) {
  const grouped = new Map()
  for (const [location, name] of prompts) {
    const [file, line] = location.split(':')
    if (!grouped.has(file)) grouped.set(file, [])
    grouped.get(file).push(`\`${name}:${line}\``)
  }
  console.log(`## Static index (${prompts.length} candidates)\n`)
  console.log('| Module | Symbols or system message sites (line) |\n|---|---|')
  for (const [file, entries] of grouped) console.log(`| [${file}](${file}) | ${entries.join(', ')} |`)
} else {
  console.log(JSON.stringify({ imports, tools, prompts, sites }, null, 2))
}
