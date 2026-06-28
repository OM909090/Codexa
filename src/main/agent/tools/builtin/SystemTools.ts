import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpathSync } from 'node:fs'
import type { ToolDefinition } from '../../types'
import type { AppIndexer } from '../../../system/AppIndexer'
import { PROTECTED_PATHS } from '@shared/path-utils'

const execFileAsync = promisify(execFile)

/** Run a command and return stdout/stderr. Never throws. */
async function run(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string; ok: boolean }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 8_000 })
    return { stdout: stdout.trim(), stderr: stderr.trim(), ok: true }
  } catch (e: unknown) {
    const err = e as { stdout?: string; stderr?: string; message?: string }
    return { stdout: err.stdout?.trim() ?? '', stderr: (err.stderr ?? err.message ?? String(e)).trim(), ok: false }
  }
}

/** Check if a binary is in PATH. */
async function hasBin(name: string): Promise<boolean> {
  const r = await run('which', [name])
  return r.ok && r.stdout.length > 0
}

export function createSystemTools(appIndexer: AppIndexer): ToolDefinition[] {
  const listApps: ToolDefinition = {
    name: 'list_apps',
    description:
      'List installed Linux applications. Output: one app per line: "- <app_name>". Optional query filters by name.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Optional name filter' } }
    },
    async execute(input) {
      const q = typeof input.query === 'string' ? input.query : ''
      const apps = appIndexer.search(q, 40)
      if (apps.length === 0) return { text: q ? `No apps match "${q}".` : 'No apps indexed.' }
      return { text: apps.map((a) => `- ${a.name}`).join('\n') }
    }
  }

  const launchApp: ToolDefinition = {
    name: 'launch_app',
    description:
      'Launch an application by name (fuzzy matched). Use list_apps first if unsure of exact name.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Application name to launch' } },
      required: ['name']
    },
    async execute(input) {
      const name = String(input.name ?? '').trim()
      if (!name) return { text: 'Error: name is required', isError: true }
      const app = appIndexer.launch(name)
      if (!app) {
        const near = appIndexer.search(name, 5).map((a) => a.name)
        return {
          text: `No app matching "${name}".` + (near.length ? ` Did you mean: ${near.join(', ')}?` : ''),
          isError: true
        }
      }
      return { text: `Launched ${app.name}.` }
    }
  }

  const openPath: ToolDefinition = {
    name: 'open_path',
    description:
      'Open an absolute local path with the system default handler (xdg-open). ' +
      'Refuses URLs and relative paths — use open_url for http(s).',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string', description: 'Absolute local path to open' } },
      required: ['target']
    },
    timeoutMs: 5_000,
    async execute(input) {
      const target = String(input.target ?? '').trim()
      if (!target) return { text: 'Error: target is required', isError: true }
      // H-4: must be an absolute path (no scheme). Refuses mailto:, javascript:,
      // smb://, intent:, custom protocols, and shell metacharacters.
      if (!/^\/[^\s;|&`<>$(){}!*?\n\r]*$/.test(target)) {
        return { text: `Error: open_path requires an absolute local path (no schemes, no shell metacharacters). Got: ${target.slice(0, 200)}`, isError: true }
      }
      // V9: Block .desktop files — xdg-open executes arbitrary desktop entries
      if (target.endsWith('.desktop')) {
        return { text: 'Error: open_path refused — .desktop files are blocked (arbitrary code execution risk).', isError: true }
      }
      // V9: Resolve symlinks and check against PROTECTED_PATHS (imported, not inline)
      let resolved = target
      try { resolved = realpathSync(target) } catch { /* file doesn't exist yet, use original */ }
      for (const p of PROTECTED_PATHS) {
        if (resolved === p || resolved.startsWith(p + '/')) {
          return { text: `Error: open_path refused — resolved path "${resolved}" is under a protected directory.`, isError: true }
        }
      }
      try {
        const child = spawn('xdg-open', [target], { detached: true, stdio: 'ignore' })
        child.unref()
        return { text: `Opened ${target}.` }
      } catch (e) {
        return { text: `open_path failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const openUrl: ToolDefinition = {
    name: 'open_url',
    description: 'Open a URL in the default web browser. URL must start with http:// or https://.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL to open (must start with http:// or https://)' } },
      required: ['url']
    },
    timeoutMs: 5_000,
    async execute(input) {
      const url = String(input.url ?? '').trim()
      if (!url) return { text: 'Error: url is required', isError: true }
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        return { text: 'Error: url must start with http:// or https://', isError: true }
      }
      const u = new URL(url)
      if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
        return { text: 'Error: localhost blocked', isError: true }
      }
      // V9: Block IPv6 loopback, link-local, and IPv4-mapped IPv6 addresses
      const host = u.hostname.toLowerCase()
      if (
        host === '::1' ||
        host === '[::1]' ||
        host.startsWith('fe80') ||
        host.startsWith('[fe80') ||
        host === '[::ffff:127.0.0.1]' ||
        host === '::ffff:127.0.0.1' ||
        host === '[::ffff:7f00:1]' ||
        host === '::ffff:7f00:1'
      ) {
        return { text: 'Error: IPv6 loopback/link-local/IPv4-mapped addresses blocked', isError: true }
      }
      if (u.username || u.password) {
        return { text: 'Error: credentials in URL blocked', isError: true }
      }
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
      child.unref()
      return { text: `Opened ${url} in browser.` }
    }
  }

  const systemInfo: ToolDefinition = {
    name: 'system_info',
    description: 'Get basic system information: OS, CPU, memory, disk usage.',
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      const [osInfo, mem, disk] = await Promise.all([
        run('uname', ['-a']),
        run('free', ['-h']),
        run('df', ['-h', '--total', '-l'])
      ])
      return {
        text: [
          '=== OS ===', osInfo.stdout,
          '=== Memory ===', mem.stdout,
          '=== Disk ===', disk.stdout
        ].join('\n')
      }
    }
  }

  const notify: ToolDefinition = {
    name: 'notify',
    description: 'Send a desktop notification. title: short heading. body: longer detail text. urgency: low|normal|critical.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Notification title' },
        body:  { type: 'string', description: 'Notification body text' },
        urgency: { type: 'string', enum: ['low', 'normal', 'critical'], description: 'Urgency level (default: normal)' }
      },
      required: ['title']
    },
    async execute(input) {
      const title   = String(input.title ?? '').trim()
      const body    = String(input.body ?? '').trim()
      const urgency = ['low', 'normal', 'critical'].includes(String(input.urgency)) ? String(input.urgency) : 'normal'
      const args    = ['-u', urgency, title]
      if (body) args.push(body)
      const r = await run('notify-send', args)
      if (!r.ok) return { text: `notify-send failed: ${r.stderr}`, isError: true }
      return { text: `Notification sent: "${title}"` }
    }
  }

  const setVolume: ToolDefinition = {
    name: 'set_volume',
    description: 'Set or adjust system audio volume. level: 0-100 (percentage). action: set|up|down|mute|unmute.',
    inputSchema: {
      type: 'object',
      properties: {
        level:  { type: 'number', description: 'Volume level 0-100 (required for "set" action)' },
        action: { type: 'string', enum: ['set', 'up', 'down', 'mute', 'unmute'], description: 'Action to perform (default: set)' }
      }
    },
    async execute(input) {
      const action = String(input.action ?? 'set')
      const level  = Number(input.level ?? 50)

      // Try wpctl (PipeWire) first, fallback to pactl
      if (await hasBin('wpctl')) {
        let args: string[]
        switch (action) {
          case 'set':    args = ['set-volume', '@DEFAULT_AUDIO_SINK@', `${Math.max(0, Math.min(100, level))}%`]; break
          case 'up':     args = ['set-volume', '@DEFAULT_AUDIO_SINK@', '5%+']; break
          case 'down':   args = ['set-volume', '@DEFAULT_AUDIO_SINK@', '5%-']; break
          case 'mute':   args = ['set-mute', '@DEFAULT_AUDIO_SINK@', '1']; break
          case 'unmute': args = ['set-mute', '@DEFAULT_AUDIO_SINK@', '0']; break
          default:       args = ['set-volume', '@DEFAULT_AUDIO_SINK@', `${level}%`]
        }
        const r = await run('wpctl', args)
        if (!r.ok) return { text: `wpctl failed: ${r.stderr}`, isError: true }
        return { text: `Volume ${action} applied (via PipeWire).` }
      }

      if (await hasBin('pactl')) {
        let args: string[]
        switch (action) {
          case 'set':    args = ['set-sink-volume', '@DEFAULT_SINK@', `${Math.max(0, Math.min(100, level))}%`]; break
          case 'up':     args = ['set-sink-volume', '@DEFAULT_SINK@', '+5%']; break
          case 'down':   args = ['set-sink-volume', '@DEFAULT_SINK@', '-5%']; break
          case 'mute':   args = ['set-sink-mute', '@DEFAULT_SINK@', 'toggle']; break
          case 'unmute': args = ['set-sink-mute', '@DEFAULT_SINK@', '0']; break
          default:       args = ['set-sink-volume', '@DEFAULT_SINK@', `${level}%`]
        }
        const r = await run('pactl', args)
        if (!r.ok) return { text: `pactl failed: ${r.stderr}`, isError: true }
        return { text: `Volume ${action} applied (via PulseAudio).` }
      }

      return { text: 'Neither wpctl (PipeWire) nor pactl (PulseAudio) is available.', isError: true }
    }
  }

  const clipboardRead: ToolDefinition = {
    name: 'clipboard_read',
    description: 'Read the current system clipboard text content.',
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      // Try wl-paste (Wayland), then xclip/xsel (X11)
      if (process.env.WAYLAND_DISPLAY && await hasBin('wl-paste')) {
        const r = await run('wl-paste', ['--no-newline'])
        if (r.ok) return { text: `⚠️ Clipboard data may contain sensitive information (passwords, API keys). This data will be visible to the LLM provider.\n\n${r.stdout || '(empty clipboard)'}` }
      }
      if (await hasBin('xclip')) {
        const r = await run('xclip', ['-selection', 'clipboard', '-o'])
        if (r.ok) return { text: `⚠️ Clipboard data may contain sensitive information (passwords, API keys). This data will be visible to the LLM provider.\n\n${r.stdout || '(empty clipboard)'}` }
      }
      if (await hasBin('xsel')) {
        const r = await run('xsel', ['--clipboard', '--output'])
        if (r.ok) return { text: `⚠️ Clipboard data may contain sensitive information (passwords, API keys). This data will be visible to the LLM provider.\n\n${r.stdout || '(empty clipboard)'}` }
      }
      return { text: 'No clipboard tool found (install xclip, xsel, or wl-clipboard).', isError: true }
    }
  }

  const clipboardWrite: ToolDefinition = {
    name: 'clipboard_write',
    description: 'Write text to the system clipboard.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to copy to clipboard' } },
      required: ['text']
    },
    async execute(input) {
      const text = String(input.text ?? '')
      if (process.env.WAYLAND_DISPLAY && await hasBin('wl-copy')) {
        return new Promise((resolve) => {
          const child = spawn('wl-copy', [], { stdio: ['pipe', 'ignore', 'ignore'] })
          child.stdin?.end(text)
          child.on('close', (code) => resolve(code === 0
            ? { text: 'Copied to clipboard.' }
            : { text: 'wl-copy failed.', isError: true }
          ))
        })
      }
      if (await hasBin('xclip')) {
        return new Promise((resolve) => {
          const child = spawn('xclip', ['-selection', 'clipboard'], { stdio: ['pipe', 'ignore', 'ignore'] })
          child.stdin?.end(text)
          child.on('close', (code) => resolve(code === 0
            ? { text: 'Copied to clipboard.' }
            : { text: 'xclip failed.', isError: true }
          ))
        })
      }
      return { text: 'No clipboard write tool found (install xclip or wl-clipboard).', isError: true }
    }
  }

  const windowList: ToolDefinition = {
    name: 'window_list',
    description: 'List all open windows with their IDs and titles.',
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      if (await hasBin('wmctrl')) {
        const r = await run('wmctrl', ['-l'])
        if (r.ok) return { text: r.stdout || '(no windows)' }
      }
      if (await hasBin('xdotool')) {
        const r = await run('xdotool', ['search', '--name', ''])
        if (r.ok) return { text: r.stdout || '(no windows)' }
      }
      return { text: 'wmctrl or xdotool not found. Install wmctrl for window management.', isError: true }
    }
  }

  const windowFocus: ToolDefinition = {
    name: 'window_focus',
    description: 'Bring a window to the foreground by title substring or window ID.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Partial window title to match' },
        id:    { type: 'string', description: 'Exact window ID (hex, e.g. 0x03e00001)' }
      }
    },
    async execute(input) {
      const title = String(input.title ?? '').trim()
      const id    = String(input.id ?? '').trim()
      if (!title && !id) return { text: 'Error: provide title or id', isError: true }

      if (await hasBin('wmctrl')) {
        const args = id ? ['-ia', id] : ['-a', title]
        const r = await run('wmctrl', args)
        if (r.ok) return { text: `Focused window: ${title || id}` }
        return { text: `wmctrl failed: ${r.stderr}`, isError: true }
      }
      if (await hasBin('xdotool')) {
        const args = id ? ['windowfocus', id] : ['search', '--name', title, 'windowfocus', '%1']
        const r = await run('xdotool', args)
        if (r.ok) return { text: `Focused window: ${title || id}` }
        return { text: `xdotool failed: ${r.stderr}`, isError: true }
      }
      return { text: 'wmctrl or xdotool not found.', isError: true }
    }
  }

  return [listApps, launchApp, openPath, openUrl, systemInfo, notify, setVolume, clipboardRead, clipboardWrite, windowList, windowFocus]
}
