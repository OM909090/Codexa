import { describe, it, expect, afterEach } from 'vitest'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { createFileTools } from '../main/agent/tools/builtin/FileTools'
import { createShellTools } from '../main/agent/tools/builtin/ShellTools'
import { createGitTools } from '../main/agent/tools/builtin/GitTools'
import { createDesktopTools } from '../main/agent/tools/builtin/DesktopTools'
import { toWire } from '../main/agent/types'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const projectRoot = homedir()

describe('ToolRegistry', () => {
  it('registers and lists tools', () => {
    const reg = new ToolRegistry()
    reg.registerAll([
      ...createFileTools(projectRoot),
      ...createShellTools(projectRoot),
      ...createGitTools(projectRoot),
      ...createDesktopTools()
    ])
    const names = reg.list().map((t) => t.name)
    expect(names).toContain('read_file')
    expect(names).toContain('write_file')
    expect(names).toContain('run_command')
    expect(names).toContain('git_status')
    expect(names).toContain('desktop_screenshot')
    expect(names.length).toBeGreaterThanOrEqual(15)
  })

  it('converts to Anthropic wire format', () => {
    const reg = new ToolRegistry()
    reg.registerAll(createFileTools(projectRoot))
    const wire = reg.toWireFormat()
    expect(wire[0]!).toHaveProperty('name')
    expect(wire[0]!).toHaveProperty('description')
    expect(wire[0]!).toHaveProperty('input_schema')
    expect(wire[0]!.input_schema.type).toBe('object')
  })

  it('returns error for unknown tool', async () => {
    const reg = new ToolRegistry()
    const result = await reg.execute('nonexistent', {}, { signal: new AbortController().signal, projectRoot })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('unknown tool')
  })

  it('unregisters tools by prefix and invalidates the wire cache', () => {
    const reg = new ToolRegistry()
    reg.register({ name: 'mcp__demo__one', description: 'one', inputSchema: { type: 'object', properties: {} }, execute: async () => ({ text: 'one' }) })
    reg.register({ name: 'mcp__demo__two', description: 'two', inputSchema: { type: 'object', properties: {} }, execute: async () => ({ text: 'two' }) })
    reg.register({ name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: async () => ({ text: 'read' }) })

    expect(reg.toWireFormat().map((t) => t.name)).toContain('mcp__demo__one')
    expect(reg.unregisterByPrefix('mcp__demo__')).toBe(2)
    expect(reg.list().map((t) => t.name)).toEqual(['read_file'])
    expect(reg.toWireFormat().map((t) => t.name)).toEqual(['read_file'])
  })

  it('passes real approval context before destructive tools execute', async () => {
    const reg = new ToolRegistry()
    let executed = false
    reg.register({
      name: 'run_command',
      description: 'run',
      inputSchema: { type: 'object', properties: {} },
      destructive: true,
      execute: async () => { executed = true; return { text: 'ran' } }
    })
    reg.setApprovalGate(async (req) => {
      expect(req.taskId).toBe('task-1')
      expect(req.toolId).toBe('tool-1')
      expect(req.toolName).toBe('run_command')
      expect(req.destructive).toBe(true)
      expect(req.scope?.workspace).toBe('code')
      return false
    })

    const result = await reg.execute('run_command', { command: 'echo ok' }, {
      signal: new AbortController().signal,
      projectRoot,
      taskId: 'task-1',
      toolId: 'tool-1',
      scope: { workspace: 'code', sessionId: 'ws:code' }
    })

    expect(result.isError).toBe(true)
    expect(executed).toBe(false)
  })

  it('can require approval for every tool in confirm-all mode', async () => {
    const reg = new ToolRegistry()
    let approvals = 0
    reg.register({ name: 'read_file', description: 'read', inputSchema: { type: 'object', properties: {} }, execute: async () => ({ text: 'read' }) })
    reg.setApprovalGate(async (req) => { approvals++; expect(req.destructive).toBe(false); return true }, 'all')

    const result = await reg.execute('read_file', { path: 'a.ts' }, { signal: new AbortController().signal, projectRoot })
    expect(result.text).toBe('read')
    expect(approvals).toBe(1)
  })
})

describe('FileTools', () => {
  let tmpDir: string | undefined

  afterEach(() => {
    // Clean up defensively: rmSync may throw if the dir was already removed
    // by the test body or by a teardown race with a watcher. The ENOTDIR we
    // were seeing on the previous run came from glob's readdir firing on a
    // path that had become a regular file in the meantime — moving cleanup to
    // afterEach with try/catch keeps the test deterministic.
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
      tmpDir = undefined
    }
  })

  it('creates temp dir, writes, reads, lists, deletes', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'codexa-test-'))
    const tools = createFileTools(tmpDir)
    const reg = new ToolRegistry()
    reg.registerAll(tools)

    // Write a file
    const writeResult = await reg.execute('write_file', {
      path: 'test.txt',
      content: 'Hello, World!\nLine 2'
    }, { signal: new AbortController().signal, projectRoot: tmpDir })
    expect(writeResult.isError).not.toBe(true)

    // Read it back
    const readResult = await reg.execute('read_file', {
      path: 'test.txt'
    }, { signal: new AbortController().signal, projectRoot: tmpDir })
    expect(readResult.text).toContain('Hello, World!')
    expect(readResult.text).toContain('Line 2')

    // List directory
    const listResult = await reg.execute('list_directory', {
      path: '.'
    }, { signal: new AbortController().signal, projectRoot: tmpDir })
    expect(listResult.text).toContain('test.txt')

    // Check exists
    const existsResult = await reg.execute('file_exists', {
      path: 'test.txt'
    }, { signal: new AbortController().signal, projectRoot: tmpDir })
    expect(existsResult.text).toContain('exists')

    // Delete
    const delResult = await reg.execute('delete_file', {
      path: 'test.txt'
    }, { signal: new AbortController().signal, projectRoot: tmpDir })
    expect(delResult.isError).not.toBe(true)
    // Cleanup is handled by afterEach.
  })

  it('handles missing required params', async () => {
    const tools = createFileTools(projectRoot)
    const reg = new ToolRegistry()
    reg.registerAll(tools)
    const result = await reg.execute('read_file', {}, { signal: new AbortController().signal, projectRoot })
    expect(result.isError).toBe(true)
  })
})

describe('ShellTools', () => {
  it('runs a simple command', async () => {
    const tools = createShellTools(projectRoot)
    const reg = new ToolRegistry()
    reg.registerAll(tools)
    const result = await reg.execute('run_command', {
      command: 'echo hello'
    }, { signal: new AbortController().signal, projectRoot })
    expect(result.text).toContain('hello')
  })

  it('blocks dangerous commands', async () => {
    const tools = createShellTools(projectRoot)
    const reg = new ToolRegistry()
    reg.registerAll(tools)
    const result = await reg.execute('run_command', {
      command: 'rm -rf /'
    }, { signal: new AbortController().signal, projectRoot })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('blocked')
  })
})

describe('toWire', () => {
  it('converts tool definitions to wire format', () => {
    const tools = createFileTools(projectRoot)
    const wire = toWire(tools)
    expect(wire.length).toBe(tools.length)
    expect(wire[0]!.input_schema.type).toBe('object')
  })
})
