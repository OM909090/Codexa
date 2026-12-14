import { spawn, type SpawnOptions } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { swallow } from '@shared/swallow'
import os from 'node:os'
import path from 'node:path'
import type { OperationalLimits } from '@shared/settings'
import { isHardIsolatedWorkspace, type WorkspaceId } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import { scrubSecretEnv } from '../../../security/EnvScrubber'
import { buildSandboxedCommand, sandboxAvailable } from '../../../security/commandSandbox'
import type { SandboxPolicy } from '../../../core/correlation'
import type { BackgroundCommand, BackgroundCommands } from '../../../services/BackgroundCommands'
import { perUserSubdir } from '../workspaceRoots'

/** Grace period between SIGTERM and SIGKILL when tearing down a command tree. */
const KILL_GRACE_MS = 2_000

/** Resolve the platform shell and UTF-8-safe invocation arguments.
 *  On Windows, honors `ComSpec`/`COMSPEC` (falling back to `cmd.exe`) and
 *  enables UTF-8 console output (`chcp 65001` for cmd, UTF8Encoding for PowerShell)
 *  so non-ASCII stdout/stderr is not mangled as CP437/CP1252. */
export function resolveShellInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): { shell: string; args: string[] } {
  if (platform !== 'win32') {
    return { shell: '/bin/sh', args: ['-c', command] }
  }
  const comSpec = (env.ComSpec ?? env.COMSPEC ?? '').trim()
  const shell = comSpec || 'cmd.exe'
  const base = path.win32.basename(shell).toLowerCase()
  if (base === 'powershell.exe' || base === 'pwsh.exe' || base === 'powershell' || base === 'pwsh') {
    return {
      shell,
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); ${command}`
      ]
    }
  }
  return {
    shell,
    args: ['/d', '/s', '/c', `chcp 65001 >nul & ${command}`]
  }
}

/**
 * After the shell PROCESS itself exits, how long to wait for its stdout/stderr
 * pipes to reach EOF before settling with the output captured so far and
 * reaping the process group.
 *
 * WHY THIS EXISTS: a command that backgrounds a long-lived child
 * (`npx vite … & sleep 2 && curl …`) leaves that child holding the inherited
 * stdout pipe open, so the pipe never reaches EOF even though the FOREGROUND
 * work is done and a normal terminal has already returned to its prompt.
 * Waiting on pipe EOF (as the old `execFile` runner did) hangs forever. Once
 * the shell is gone we instead reap the orphan and return. A normal command's
 * pipes reach EOF within this window (via the `close` event) and this timer is
 * cleared before it fires, so there is no added latency for ordinary commands.
 */
const EXIT_REAP_GRACE_MS = 250

/**
 * Defense-in-depth deny-scan: `run_command` runs an arbitrary model-chosen
 * shell string, which bypasses the PathValidator firewall that the file tools
 * enforce. Env secrets are already scrubbed, but the FILESYSTEM isn't — so a
 * prompt-injected model could `cat ~/.ssh/id_rsa` or read the app's own
 * credential stores. Block command strings that reference those protected
 * paths. Narrow by design (real credential stores only) so normal
 * builds/installs/tests are unaffected; bypassable in theory, but it raises the
 * bar and matches the file tools' protected-path posture.
 */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\.ssh\b/i,
  /\bid_(?:rsa|ed25519|ecdsa|dsa)\b/i,
  /\.aws\/(?:credentials|config)\b/i,
  /\.gnupg\b/i,
  /\.config\/codexa\b/i,
  /whatsapp-auth\b/i,
  // Additional well-known credential stores / secret files. Kept narrow to
  // items rarely named literally by legit builds/installs/tests, so normal
  // work is unaffected while the obvious exfil targets are blocked.
  /\/etc\/shadow\b/i,
  /\.git-credentials\b/i,
  /\.pgpass\b/i,
  /\.kube\/config\b/i,
  /\bkubeconfig\b/i,
  /\.docker\/config\.json\b/i,
  // The app's own settings/database/config stores, named directly rather than via directory.
  /\bsettings\.json\b/i,
  /\bcodexa\.db(?:-(?:wal|shm|journal))?\b/i,
  /\bmcp-servers\.json\b/i,
  /\bcall-devices\.json\b/i,
  /\/proc\/(?:self|\d+)\/environ\b/i,
  /\.env(?:\.[A-Za-z0-9_.-]+)?\b/i,
  /\.(?:pem|p12|pfx|jks|keystore)\b/i,
  /\bnetrc\b/i,
  /\.npmrc\b/i
]

/**
 * Glob/wildcard obfuscations targeting protected credential paths (e.g.
 * `cat ~/.ss?/id_rsa`, `cat ~/.ssh/id_rs*`, `cat ~/.aw?/credentials`) that
 * avoid spelling the literal filename after normalization.
 */
const CREDENTIAL_GLOB_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s/])\.s(?:[s?*]|\[\S+?\])h(?:\/|$|\s)/i,
  /(?:^|[\s/])\.ss[?*](?:\/|$|\s)/i,
  /(?:^|[\s/])\.aw[?*](?:\/|$|\s)/i,
  /(?:^|[\s/])\.gnup[?*](?:\/|$|\s)/i,
  /(?:^|[\s/])\.npmr[?*](?:\/|$|\s)/i,
  /(?:^|[\s/])\.kub[?*](?:\/|$|\s)/i,
  /(?:^|[\s/])\.en[?*](?:\/|$|\s)/i,
  /(?:^|[\s/])id_(?:rs[?*]|ed2551[?*]|ecds[?*]|ds[?*]|\*)/i
]

/**
 * Interpreters that take a program on the command line, turning a single shell
 * token into arbitrary code the deny-scan cannot see.
 *
 * `python -c "open(os.environ['HOME']+'/.ssh/id_rsa').read()"` contains none of
 * the patterns above in a form a regex will catch reliably, and
 * `base64 -d <<< …` hides the string entirely. Rather than pretend to parse
 * embedded programs, the inline-program FORM is refused in jailed mode — the
 * same command written as a script file goes through the file tools, which have a
 * real path jail.
 *
 * Matches bare, glued (`python3 -c"..."`, `node -e"..."`), and clustered
 * (`python3 -uc "..."`, `python3 -BSc "..."`) flags, plus Node preload/run
 * flags (`--require`, `--import`, `--loader`, `--print`, `--run`, `--eval`) and
 * Python stdlib code-exec modules (`python3 -m timeit`, `python3 -m pdb`, etc.).
 */
const INLINE_PROGRAM_RE =
  /\b(?:python[0-9.]*|perl|ruby|node|deno|bun|php|lua|Rscript|osascript|pwsh|powershell)\b[^|;&\n]*\s(?:-[cerEp](?![a-z]*version\b)|-[bBdEhiIOPqsSuvVxR]+c|--(?:eval|command|print|require|import|loader|experimental-loader|run|input-type)(?:=|\s|$))/i

/**
 * Python `-m <stdlib-exec-module>` invocations (bare, glued `-mtimeit`, or
 * clustered `-umtimeit`) that evaluate arbitrary inline code in jailed mode.
 */
const PYTHON_INLINE_MODULE_RE =
  /\bpython[0-9.]*\b[^|;&\n]*\s-[bBdEhiIOPqsSuvVxR]*m\s*(?:timeit|pdb|bdb|code|codeop|idlelib|pydoc|webbrowser|http\.server|smtpd|ftplib|telnetlib|subprocess|os|shutil|runpy|cprofile|profile|trace|ctypes|pickle|base64|uu)\b/i

/**
 * The SAME "code we can't scan" form, delivered through a HEREDOC or stdin
 * instead of a `-c`/`-e` flag: `python3 - <<'PY' … PY`, `ruby <<END`, `node <<EOF`.
 * `INLINE_PROGRAM_RE` requires a flag, so a heredoc-fed interpreter slipped past
 * it — and once the GUI scan stopped reading heredoc bodies (see
 * {@link stripHeredocBodies}) nothing else refused it. This closes that door in
 * jailed mode: an interpreter immediately followed (before any shell separator)
 * by a `<<` heredoc opener. Shell interpreters are intentionally excluded — a
 * `bash <<EOF` heredoc is refused elsewhere only when its content trips a scan,
 * and the policy target here is non-shell interpreters whose body bypasses the
 * protected-path patterns entirely.
 */
const HEREDOC_PROGRAM_RE =
  /\b(?:python[0-9.]*|perl|ruby|node|deno|bun|php|lua|Rscript|osascript|pwsh|powershell)\b[^|;&\n]*<<-?\s*\\?['"]?[A-Za-z_]/i

/**
 * Here-string (`<<<`) feeding inline code directly to an interpreter or shell
 * (e.g. `python3 <<< 'import os; ...'`, `node <<< '...'`, `bash <<< '...'`).
 */
const HERESTRING_PROGRAM_RE =
  /\b(?:python[0-9.]*|perl|ruby|node|deno|bun|php|lua|Rscript|osascript|pwsh|powershell|sh|bash|zsh|dash)\b[^|;&\n]*<<</i

/**
 * Process substitution (`<(...)`) supplying a synthetic script stream to an
 * interpreter or shell (e.g. `python3 <(echo "...")`, `bash <(printf ...)`).
 */
const PROCESS_SUB_PROGRAM_RE =
  /\b(?:python[0-9.]*|perl|ruby|node|deno|bun|php|lua|Rscript|osascript|pwsh|powershell|sh|bash|zsh|dash|source)\b[^|;&\n]*<\(/i

/** `base64`/`xxd`/`uudecode` piped into a shell — an opaque payload. */
const OPAQUE_DECODE_RE = /\b(?:base64|base32|xxd|uudecode|openssl\s+enc|tr|rev|od|awk|sed)\b[^|;&\n]*\|[^|;&\n]*\b(?:sh|bash|zsh|dash|ksh|python[0-9.]*|node|deno|bun|perl|ruby|php)\b/i

/** `curl`/`wget` piped straight into an interpreter — remote code execution. */
const PIPE_TO_SHELL_RE = /\b(?:curl|wget|fetch)\b[^|;&\n]*\|[^|;&\n]*\b(?:sh|bash|zsh|dash|ksh|python[0-9.]*|node|deno|bun|perl|ruby|php)\b/i

/**
 * Any command piping stdin directly into a non-shell scripting interpreter
 * (`echo ... | python3`, `printf ... | node`, `cat ... | perl`), or emitting
 * opaque strings into a shell (`echo ... | sh`, `printf ... | bash`).
 */
const PIPE_TO_INTERPRETER_RE =
  /(?:\|[^|;&\n]*\b(?:python[0-9.]*|perl|ruby|node|deno|bun|php|lua|Rscript|osascript|pwsh|powershell)\b|\b(?:echo|printf|cat)\b[^|;&\n]*\|[^|;&\n]*\b(?:sh|bash|zsh|dash|ksh)\b)/i

/**
 * Decode bash/zsh ANSI-C `$'...'` escape sequences (`\x2e`, `\056`, `\u002e`,
 * etc.) so obfuscated paths like `$'\x2essh'/id_rsa` are scanned as `.ssh/id_rsa`.
 */
function decodeAnsiCQuotes(command: string): string {
  return command.replace(/\$'((?:\\.|[^'\\])*)'/g, (_match, body: string) =>
    body.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([0-7]{1,3})|([abefnrtv\\'"?]))/g, (
      _esc,
      hex: string | undefined,
      u4: string | undefined,
      u8: string | undefined,
      oct: string | undefined,
      simple: string | undefined
    ) => {
      if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16))
      if (u4 !== undefined) return String.fromCharCode(parseInt(u4, 16))
      if (u8 !== undefined) {
        const cp = parseInt(u8, 16)
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      }
      if (oct !== undefined) return String.fromCharCode(parseInt(oct, 8) & 0xff)
      switch (simple) {
        case 'n': return '\n'
        case 'r': return '\r'
        case 't': return '\t'
        case '\\': return '\\'
        case "'": return "'"
        case '"': return '"'
        default: return simple ?? ''
      }
    })
  )
}

/**
 * Expand simple brace-list obfuscations like `/.{ssh,aws}/id_rsa` and
 * single-character bracket globs like `/.ss[h]/id_rsa` so the underlying
 * credential path names become visible to the scanner.
 */
function expandSimpleGlobsAndBraces(input: string): string {
  let s = input
  // Single-character bracket classes: `[h]` -> `h`, `[.]` -> `.`
  s = s.replace(/\[([^\s\]^!-])\]/g, '$1')
  // Brace expansion: `prefix{a,b}suffix` -> `prefixasuffix prefixbsuffix`
  // Run up to 3 passes to unwind shallow nested/adjacent braces safely.
  for (let pass = 0; pass < 3; pass++) {
    const next = s.replace(/([^\s/;,|&]*)\{([^{}\s]+)\}([^\s;,|&]*)/g, (_full, pre: string, inner: string, post: string) => {
      if (!inner.includes(',')) return `${pre}${inner}${post}`
      const parts = inner.split(',').slice(0, 16)
      return parts.map((p) => `${pre}${p}${post}`).join(' ')
    })
    if (next === s) break
    s = next
  }
  return s
}

/**
 * Normalize a command string BEFORE deny-scanning it, so the scan matches what
 * the shell will actually resolve rather than the literal characters the model
 * happened to type.
 *
 * Every one of these was a working bypass of the raw-string scan:
 *   • `$HOME/.ssh/id_rsa`, `${HOME}/…`, `~/…`   → the pattern needs a literal path
 *   • `cat ~/.ss''h/id_rsa`, `"i"d_rsa`         → quote splitting breaks `\b.ssh\b`
 *   • `cat ~/$'\x2essh'/id_rsa`                 → ANSI-C hex/octal escapes
 *   • `cat ~/.ss[h]/id_rsa`, `/.{ssh,aws}/…`    → bracket/brace obfuscation
 *   • `cat  ~/.ssh//id_rsa`, `~/./.ssh/`        → separator noise
 *   • `${IFS}` in place of a space
 *   • backslash line-continuations mid-token
 *
 * Expanding `$HOME`/`~` to the real home directory also makes the ABSOLUTE form
 * of every pattern match, which is what closes `cat /home/user/.ssh/id_rsa`.
 */
function normalizeForScan(command: string, home: string): string {
  let s = command
  // Decode ANSI-C `$'...'` escapes BEFORE stripping quotes/backslashes.
  s = decodeAnsiCQuotes(s)
  // Join backslash-newline continuations, then collapse `${IFS}` and friends.
  s = s.replace(/\\\r?\n/g, '')
  s = s.replace(/\$\{IFS\}|\$IFS/g, ' ')
  // Home expansion in all three spellings.
  s = s.replace(/\$\{HOME\}|\$HOME\b/g, home)
  s = s.replace(/(^|[\s=:"'(])~(?=\/|$|[\s"'):])/g, `$1${home}`)
  // Drop quote characters and escaping backslashes so split-token evasion
  // (`.ss''h`, `"i"d_rsa`, `id\_rsa`) collapses back to the plain name.
  s = s.replace(/['"`]/g, '')
  s = s.replace(/\\(.)/g, '$1')
  // Unwrap single-char bracket globs and brace expansions.
  s = expandSimpleGlobsAndBraces(s)
  // Collapse duplicate and same-directory separators.
  s = s.replace(/\/{2,}/g, '/')
  s = s.replace(/\/\.\//g, '/')
  return s
}

/**
 * GUI-automation / screen-capture binaries the agent must NOT drive the desktop
 * with from the shell. Native desktop control is the Cua Driver MCP
 * server (mcp__cua-driver__*) — it is more precise and is the path that
 * actually works on this host. Shelling out to these to click, type, move a
 * window, or grab the screen was exactly the "uses commands instead of the
 * computer tools" failure the owner reported. The list is kept to tools whose
 * only real purpose here is synthesizing input, controlling windows, or
 * capturing the screen, so ordinary builds / installs / tests are unaffected.
 */
const GUI_CONTROL_BINARIES: ReadonlySet<string> = new Set([
  // synthetic input + window control (no legitimate non-GUI use from the agent)
  'xdotool', 'ydotool', 'wmctrl', 'xte', 'wtype', 'dotool', 'wlrctl', 'xnee', 'cnee',
  // screen capture (the agent must screenshot via computer-use, not the shell)
  'scrot', 'maim', 'grim', 'spectacle', 'gnome-screenshot', 'xfce4-screenshooter', 'flameshot', 'import', 'xwd'
])

/** Command wrappers that precede the real program (skipped when locating the bin). */
const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  'sudo', 'doas', 'env', 'nohup', 'nice', 'setsid', 'stdbuf', 'time', 'exec', 'command', 'busybox'
])

/**
 * The assistant-like OWNER surfaces that actually HAVE computer-use tools —
 * COMPUTER_USE_MCP_WORKSPACES ('assistant','code','telegram') MINUS
 * 'code'. Only these get the GUI-shell → computer-use redirect: `code` is
 * excluded because a coding session may legitimately invoke a screenshot /
 * automation CLI while building or testing software, and `whatsapp` is excluded
 * because it has no computer-use tools to redirect toward.
 */
const DESKTOP_CONTROL_WORKSPACES: ReadonlySet<string> = new Set(['assistant', 'telegram'])

/**
 * Remove HEREDOC BODIES from a command before command-segment scanning.
 *
 * WHY: the segment scan below splits on `\n`, so the body of a heredoc
 * (`python3 - <<'PY' … PY`) became a set of phantom "segments". A Python line
 * like `import os, subprocess` then read as an invocation of ImageMagick's
 * `import` screen-capture binary, and a legitimate Python heredoc was refused
 * with a "you're driving the GUI from the shell" message. A heredoc body is
 * DATA / another language's source, never a shell command, so it must not be
 * scanned as one. The launching line (which holds the real command) is kept; the
 * body up to its terminator is dropped, as is the bare terminator (heredoc
 * syntax, not a command). An unterminated heredoc drops to end-of-string — the
 * shell would reject it anyway, so nothing real is hidden past it.
 */
function stripHeredocBodies(command: string): string {
  if (!command.includes('<<')) return command
  const lines = command.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined) break
    out.push(line)
    // Every heredoc opened on this line, in order: `<<TAG`, `<< TAG`, `<<-TAG`,
    // `<<'TAG'`, `<<"TAG"`, `<<\TAG`. Multiple openers on one line stack.
    const openers = [...line.matchAll(/<<-?\s*\\?(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g)]
    if (openers.length === 0) continue
    for (const op of openers) {
      const dash = /^<<-/.test(op[0])
      const tag = op[2]
      while (i + 1 < lines.length) {
        i++
        const body = lines[i] ?? ''
        // `<<-` lets the terminator be indented with TABS.
        const term = dash ? body.replace(/^\t+/, '') : body
        if (term === tag) break // terminator consumed, not emitted
        // body line dropped
      }
    }
  }
  return out.join('\n')
}

/**
 * Extract shell command segments with quote/escape awareness and recursively
 * inspect `$(...)` and backtick command substitutions (outside single quotes).
 *
 * Avoids false positives on `;` / `|` inside quoted string arguments (e.g.
 * `echo "a; import b"`) while catching obfuscated subshell invocations such as
 * `echo $(xdotool getactivewindow)` or ``x=`scrot /tmp/s.png` ``.
 */
function extractShellCommandSegments(input: string, depth = 0): string[][] {
  if (depth > 8) return []
  const segments: string[][] = []
  let currentSegment: string[] = []
  let currentToken = ''
  let inSingle = false
  let inDouble = false

  const flushToken = (): void => {
    if (currentToken.length > 0) {
      currentSegment.push(currentToken)
      currentToken = ''
    }
  }
  const flushSegment = (): void => {
    flushToken()
    if (currentSegment.length > 0) {
      segments.push(currentSegment)
      currentSegment = []
    }
  }

  for (let i = 0; i < input.length; i++) {
    const ch = input.charAt(i)
    if (inSingle) {
      if (ch === "'") inSingle = false
      else currentToken += ch
      continue
    }
    if (ch === '\\' && i + 1 < input.length) {
      currentToken += input.charAt(i + 1)
      i++
      continue
    }
    // Command substitution `$(...)` is active both unquoted and inside double quotes.
    if (ch === '$' && input[i + 1] === '(') {
      let nest = 1
      let j = i + 2
      let subSingle = false
      let subDouble = false
      while (j < input.length && nest > 0) {
        const c = input.charAt(j)
        if (subSingle) {
          if (c === "'") subSingle = false
        } else if (c === '\\') {
          j++
        } else if (subDouble) {
          if (c === '"') subDouble = false
        } else if (c === "'") {
          subSingle = true
        } else if (c === '"') {
          subDouble = true
        } else if (c === '(') {
          nest++
        } else if (c === ')') {
          nest--
          if (nest === 0) break
        }
        j++
      }
      const inner = input.slice(i + 2, j)
      segments.push(...extractShellCommandSegments(inner, depth + 1))
      i = j
      continue
    }
    // Legacy backtick substitution `` `...` `` is active both unquoted and inside double quotes.
    if (ch === '`') {
      let j = i + 1
      let inner = ''
      while (j < input.length) {
        const c = input.charAt(j)
        if (c === '\\' && j + 1 < input.length) {
          inner += input.charAt(j + 1)
          j += 2
          continue
        }
        if (c === '`') break
        inner += c
        j++
      }
      segments.push(...extractShellCommandSegments(inner, depth + 1))
      i = j
      continue
    }
    if (inDouble) {
      if (ch === '"') inDouble = false
      else currentToken += ch
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      flushSegment()
      if ((ch === '|' || ch === '&') && input[i + 1] === ch) i++
      continue
    }
    if (ch === '(' || ch === ')') {
      flushSegment()
      continue
    }
    if (/\s/.test(ch)) {
      flushToken()
      continue
    }
    currentToken += ch
  }
  flushSegment()
  return segments
}

/**
 * The GUI-control binary a command would actually run, or null. Splits the
 * command with shell-quote awareness and inspects `$(...)` / backtick
 * command substitutions, skipping leading `VAR=val` assignments and known
 * wrappers (sudo/env/…) before matching the BASENAME of the first real token.
 *
 * Heredoc bodies are stripped FIRST (see {@link stripHeredocBodies}) so a
 * language keyword inside an embedded script — most notably a Python `import` —
 * is never mistaken for the ImageMagick `import` binary.
 */
export function guiControlBinary(command: string): string | null {
  const segments = extractShellCommandSegments(stripHeredocBodies(command))
  for (const tokens of segments) {
    let i = 0
    for (; i < tokens.length; i++) {
      const t = tokens[i]
      if (t === undefined) break
      // Skip leading `VAR=val` env-assignments and known command wrappers.
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) && !COMMAND_WRAPPERS.has(t)) break
    }
    const tok = tokens[i]
    if (!tok) continue
    const base = (tok.split('/').pop() ?? tok).toLowerCase()
    if (GUI_CONTROL_BINARIES.has(base)) return base
  }
  return null
}

/**
 * Shell execution tool jailed to `root` as its working directory. Uses
 * `execFile` with a shell so common command strings work. Runtime and captured
 * output are bounded by CONFIGURABLE limits (bugfix.md §2.3/§2.4): the timeout
 * defaults to a generous 10 minutes so routine builds/installs/tests finish,
 * and output over the cap is returned TRUNCATED (not discarded) rather than
 * failing an otherwise-successful command. Destructive by nature.
 *
 * `run_command` is marked `longRunning` so `ToolRegistry` does not also wrap it
 * in its short outer timeout — abort still propagates via the AbortSignal.
 */
export function createShellTools(
  getRoot: (ws?: WorkspaceId) => string,
  getLimits: () => OperationalLimits,
  isFullAccess?: (ws: WorkspaceId) => boolean,
  /** The calling run's sandbox (a live background task), if any. */
  getSandbox?: () => SandboxPolicy | undefined,
  /** Commands that outlived their timeout and are still running. */
  background?: BackgroundCommands
): Tool[] {
  const runCommand: Tool = {
    name: 'run_command',
    description:
      'Run a shell command in the workspace directory and capture its combined stdout/stderr. WHEN: building, ' +
      'installing dependencies, running tests/linters, git, or any CLI step — the main way to act on the ' +
      'project beyond file edits. Uses the system shell with a generous timeout for long builds; output over ' +
      'the size limit is TRUNCATED (not discarded), and a non-zero exit is reported with its code rather than ' +
      'throwing. RETURNS: the captured output, with a "[stderr]" section when there is any and an "[error] …" ' +
      'line describing a non-zero exit / timeout / abort. Runs relative to the workspace root.',
    // WHATSAPP REMOVED. A shell is a general-purpose execution primitive, and on
    // this surface its `command` string is authored by whatever a third-party
    // contact typed into a chat. Every mitigation stacked in front of it — the
    // credential deny-scan, the GUI-binary redirect, the workspace cwd — is
    // string matching against an attacker-chosen command line, and the audit
    // demonstrated bypasses for each (`$HOME`, `${HOME}`, quote splitting,
    // `python -c`, `base64 -d | sh`, `env`-indirection). There is no version of
    // "run arbitrary commands, but safely, on behalf of a stranger", so the tool
    // is not offered here at all.
    //
    // Defense in depth, not just this list: `ApprovalService` now DENIES any
    // destructive tool in a 'deny'-autonomy workspace, so a subagent or MCP path
    // that reintroduced the scope would still be refused at execution time.
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The full shell command line to execute, e.g. "npm test" or "git status".' }
      },
      required: ['command']
    },
    run(input, signal): Promise<ToolResult> {
      const command = typeof input.command === 'string' ? input.command.trim() : ''
      if (!command) {
        return Promise.resolve({ text: 'Provide `command` — a non-empty shell command line to run, e.g. "npm test".', isError: true })
      }
      // Credential deny-scan applies in the default (jailed) mode only; in
      // Full-Access mode the command runs unrestricted.
      //
      // Full Access is NOT only the composer toggle: `isFullAccess` in
      // createBackend also returns true unconditionally for `telegram` and
      // `whatsapp`. For telegram that is the documented intent — it is the
      // OWNER's own bridge, verified against a single chat id, and full system
      // reach is the point.
      //
      // WhatsApp is different: it is MULTI-USER, gated only by a contact
      // allowlist, so an allowlisted contact is not the owner. FileTools already
      // hard-isolates it for exactly this reason (`fullAccessFor` returns false
      // for `whatsapp` regardless of the flag); this mirrors that carve-out so
      // the deny-scan is not silently off on the one remote surface that other
      // people can reach. Without it, `cat ~/.config/codexa/settings.json` or
      // `cat ~/.ssh/id_rsa` from an allowlisted contact returned the owner's
      // provider keys.
      //
      // A shell can still name absolute paths, so this is a deny-scan, not a
      // jail — it stops the known credential targets, not every conceivable read.
      const ws = input.__workspace
      // Desktop control goes through the computer-use tools, NOT the shell. On
      // the assistant-like surfaces that hold those tools, refuse a command
      // whose job is to synthesize input, control windows, or grab the screen,
      // and point the model at mcp__cua-driver__* instead. This is the
      // enforcement behind the DEVICE_GUIDANCE prompt rule — a smaller model
      // that ignores the instruction still cannot drive the GUI via the shell.
      if (typeof ws === 'string' && DESKTOP_CONTROL_WORKSPACES.has(ws)) {
        const guiBin = guiControlBinary(command)
        if (guiBin) {
          return Promise.resolve({
            text:
              `Refused: "${guiBin}" drives the GUI from the shell, which is unreliable here and not how you ` +
              'control this machine. Use the computer-use tools instead — they are more precise and actually ' +
              'work: load them once with load_tools(groups:["computer"]), open with computer_use_start, then ' +
              'use mcp__cua-driver__* — get_window_state to read the screen via AT-SPI, press_key / type_text ' +
              'for the keyboard, get_desktop_state / zoom to capture, click by element_index to act. The shell is for the ' +
              'filesystem, builds, git and CLI, never for clicking, typing, window control, or screenshots.',
            isError: true
          })
        }
      }
      // A sandboxed run (a live background task) never has Full Access, and its
      // shell only runs inside the OS sandbox: with no working bubblewrap there is
      // no kernel-enforced boundary, and an autopilot task must not get an
      // unconfined shell in its place — so it FAILS CLOSED.
      const sandbox = getSandbox?.()
      if (sandbox && !sandboxAvailable()) {
        return Promise.resolve({
          text:
            'run_command is unavailable to background tasks on this machine: the OS sandbox (bubblewrap) is not working, ' +
            'and a task never gets an unconfined shell. Use the file tools, or say in your report that a shell was needed.',
          isError: true
        })
      }
      const convId = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
      const scopeKey = typeof input.__scope === 'string' ? input.__scope : ''
      const isWaMaster =
        ws === 'whatsapp' &&
        (isMasterConversation(convId) ||
          scopeKey === 'whatsapp#wa-master' ||
          scopeKey.endsWith('#wa-master') ||
          input.__ownerRelay === true)
      const full = sandbox || (isHardIsolatedWorkspace(ws) && !isWaMaster) ? false : isWaMaster ? true : typeof ws === 'string' && isFullAccess ? isFullAccess(ws as WorkspaceId) : false
      if (!full) {
        // Scan the NORMALIZED command, not the raw one. Matching the literal
        // string let `$HOME/.ssh/id_rsa`, `~/.ss''h/id_rsa` and
        // `cat /home/me/.ssh/id_rsa` all sail past patterns that only ever
        // matched the `~`-less, quote-free, relative spelling.
        const scanned = normalizeForScan(command, os.homedir())
        if (
          CREDENTIAL_PATTERNS.some((re) => re.test(scanned)) ||
          CREDENTIAL_GLOB_PATTERNS.some((re) => re.test(scanned))
        ) {
          return Promise.resolve({
            text: 'Refused: this command references a protected credential path (ssh keys, cloud credentials, .env/PEM files, or Codexa config/auth). Turn on "Full access" in the composer to allow it, or handle secrets directly.',
            isError: true
          })
        }
        // An inline program, here-string, process substitution, or heredoc-fed
        // interpreter defeats the scan above by construction, so the FORM is
        // refused rather than its contents guessed at. Writing the same logic to
        // a file goes through the file tools, which enforce a real path jail.
        if (
          INLINE_PROGRAM_RE.test(command) ||
          INLINE_PROGRAM_RE.test(scanned) ||
          PYTHON_INLINE_MODULE_RE.test(command) ||
          PYTHON_INLINE_MODULE_RE.test(scanned) ||
          HEREDOC_PROGRAM_RE.test(scanned) ||
          HERESTRING_PROGRAM_RE.test(command) ||
          HERESTRING_PROGRAM_RE.test(scanned) ||
          PROCESS_SUB_PROGRAM_RE.test(command) ||
          PROCESS_SUB_PROGRAM_RE.test(scanned)
        ) {
          return Promise.resolve({
            text:
              'Refused: inline interpreter programs (`python -c`, `node -e`, `perl -e`, here-strings `<<<`, process substitution `<(...)`, or a `python3 <<EOF` heredoc, …) ' +
              'are not allowed in jailed mode — the code they carry cannot be checked against the protected-path rules. ' +
              'Write the script with write_file and run that file instead, or turn on "Full access" in the composer.',
            isError: true
          })
        }
        if (
          OPAQUE_DECODE_RE.test(scanned) ||
          PIPE_TO_SHELL_RE.test(scanned) ||
          PIPE_TO_INTERPRETER_RE.test(scanned)
        ) {
          return Promise.resolve({
            text:
              'Refused: piping decoded, downloaded, or inline content straight into an interpreter or shell hides what will actually run. ' +
              'Fetch or decode to a file first, show it, then run it — or turn on "Full access" in the composer.',
            isError: true
          })
        }
      }

      const limits = getLimits()
      // Resolved fresh each call, scoped to the CALLING workspace's data root
      // (or the open project for code), so each workspace's commands run in its
      // own folder — not the process's original home and not another workspace's.
      const wsId = typeof ws === 'string' ? (ws as WorkspaceId) : undefined
      let cwd = path.resolve(sandbox ? sandbox.root : getRoot(wsId))
      if (!sandbox && wsId === 'whatsapp') {
        const sub = perUserSubdir(wsId, convId)
        if (sub) {
          cwd = path.join(cwd, sub)
          try {
            mkdirSync(cwd, { recursive: true })
          } catch {
            /* best-effort directory creation */
          }
        }
      }
      const { shell, args } = resolveShellInvocation(command, process.platform, process.env)

      return new Promise<ToolResult>((resolve) => {
        // Spawn the shell in its OWN process group (`detached`) so a
        // timeout/abort can tear down the ENTIRE tree — `sh -c` plus every
        // child it forks (a build's compilers, a backgrounded dev server, …).
        //
        // This uses `spawn`, NOT `execFile`, on purpose:
        //  • `execFile` did NOT actually honor `detached` here — the shell
        //    stayed in the PARENT's process group, so the old
        //    `process.kill(-pid, …)` hit ESRCH and Stop silently did nothing.
        //    With `spawn` the child is a real group leader (pgid === pid), so
        //    `kill(-pid)` reaches the whole group and Stop works.
        //  • `execFile`'s callback only fires once stdio reaches EOF, which a
        //    backgrounded child keeps open forever → permanent hang. Here we
        //    settle on the shell's own `close`/`exit` and reap any orphan,
        //    matching how a one-shot terminal command behaves.
        const detached = process.platform !== 'win32'
        const cap = Math.max(1, limits.commandOutputBytes)

        // OS-LEVEL SANDBOX (defense-in-depth over the string deny-scan above).
        // In jailed mode only, wrap the shell in a bubblewrap sandbox that hides
        // credential stores (and, in strict mode, confines writes to the
        // workspace) — a kernel-enforced backstop the regex bypasses can't defeat.
        // Returns null under Full Access, on non-Linux, when bubblewrap is
        // unavailable, or when disabled via CODEXA_DISABLE_SANDBOX — in every such
        // case the raw shell is spawned exactly as before (no regression).
        // A background task's shell always gets the STRICT profile: the filesystem is
        // read-only except its writable folders (and /tmp + build caches).
        const sandboxed = full
          ? null
          : buildSandboxedCommand({
              shell,
              args,
              cwd,
              ...(sandbox ? { strict: true, writable: sandbox.writeRoots } : {})
            })
        if (sandbox && !sandboxed) {
          resolve({ text: 'The required background command sandbox is unavailable. Nothing ran.', isError: true })
          return
        }
        const spawnCommand = sandboxed?.command ?? shell
        const spawnArgs = sandboxed?.args ?? args

        let settled = false
        let timedOut = false
        // Set when the command was handed over to the background instead of
        // being killed at its timeout.
        let backgrounded: BackgroundCommand | null = null
        let exitCode: number | null = null
        let exitOsSignal: NodeJS.Signals | null = null
        let killTimer: NodeJS.Timeout | null = null
        let reapTimer: NodeJS.Timeout | null = null

        const child = spawn(spawnCommand, spawnArgs, {
          cwd,
          windowsHide: true,
          detached,
          // stdin from /dev/null: a non-interactive runner must never block
          // waiting for input a command tries to read from the keyboard.
          stdio: ['ignore', 'pipe', 'pipe'],
          // Scrub secret-shaped vars (API keys, tokens, cloud creds) from the
          // child's environment. `run_command` runs arbitrary model-chosen
          // commands, so — like the MCP stdio, desktop, and voice children — it
          // must not inherit the parent's exported secrets, or a prompt-injected
          // model could exfiltrate them with a bare `env` / `printenv`.
          // Non-secret vars (PATH, HOME, locale, toolchain config) pass through
          // so builds/installs/tests keep working.
          env: scrubSecretEnv(process.env)
        } as SpawnOptions)

        // Bounded capture: keep at most `cap` bytes per stream (the configurable
        // output limit) and mark truncation instead of failing an otherwise
        // successful command or letting a runaway command exhaust memory.
        const makeSink = (): { push: (b: Buffer) => void; text: () => string; cut: () => boolean } => {
          const parts: string[] = []
          let len = 0
          let cut = false
          return {
            push(b) {
              if (cut) return
              const room = cap - len
              if (room <= 0) { cut = true; return }
              if (b.length > room) { parts.push(b.toString('utf8', 0, room)); len = cap; cut = true }
              else { parts.push(b.toString('utf8')); len += b.length }
            },
            text: () => parts.join(''),
            cut: () => cut
          }
        }
        const stdoutSink = makeSink()
        const stderrSink = makeSink()
        child.stdout?.on('data', (b: Buffer) => stdoutSink.push(b))
        child.stderr?.on('data', (b: Buffer) => stderrSink.push(b))

        const buildResult = (): ToolResult => {
          // A command that passed its timeout was HANDED OVER, not killed: it
          // keeps running, the agent gets its id, and both the agent and the
          // owner can watch it and stop it.
          if (backgrounded) {
            const out = backgrounded.output().trimEnd()
            return {
              text:
                `The command is still running in the BACKGROUND (id: ${backgrounded.id}) — it was NOT killed.\n` +
                `Check its progress with check_command(id: "${backgrounded.id}") and stop it with terminate_command(id: "${backgrounded.id}").\n\n` +
                `Output so far:\n${out || '(no output yet)'}`
            }
          }
          const out = stdoutSink.text()
          const errOut = stderrSink.text()
          const parts: string[] = []
          if (out) parts.push(out.trimEnd())
          if (errOut) parts.push(`[stderr]\n${errOut.trimEnd()}`)
          if (stdoutSink.cut() || stderrSink.cut()) parts.push('[output truncated]')

          // Order matters: a timeout/abort kills the child (code=null,
          // signal=SIGTERM), so those flags MUST be checked before the raw
          // exit signal, or a Stop would be mislabeled as a signal crash.
          if (timedOut) {
            const reason = `command timed out after ${limits.commandTimeoutMs}ms (process tree killed)`
            parts.push(`[error] ${reason}`)
            return { text: parts.join('\n\n') || `[error] ${reason}`, isError: true }
          }
          if (signal?.aborted) {
            const reason = 'command aborted (process tree killed)'
            parts.push(`[error] ${reason}`)
            return { text: parts.join('\n\n') || `[error] ${reason}`, isError: true }
          }
          if (typeof exitCode === 'number' && exitCode !== 0) {
            const reason = `command exited with code ${exitCode}`
            parts.push(`[error] ${reason}`)
            return { text: parts.join('\n\n') || `[error] ${reason}`, isError: true }
          }
          if (exitCode === null && exitOsSignal) {
            const reason = `command terminated by signal ${exitOsSignal}`
            parts.push(`[error] ${reason}`)
            return { text: parts.join('\n\n') || `[error] ${reason}`, isError: true }
          }
          return { text: parts.join('\n\n') || '(no output)' }
        }
        // Best-effort group kill (negative pid = whole process group); on
        // Windows fall back to the direct child. ESRCH ("already gone") is the
        // normal, expected case and is swallowed.
        const killGroup = (sig: NodeJS.Signals): void => {
          const pid = child.pid
          if (pid === undefined) return
          try {
            if (detached) process.kill(-pid, sig)
            else child.kill(sig)
          } catch (err) {
            swallow(err, 'shell.kill_failed', { signal: sig })
          }
        }

        // Hard teardown for timeout/abort (Stop): SIGTERM the group, then
        // escalate to SIGKILL after a grace window. `unref` so the escalation
        // timer can't by itself keep the event loop (or a test worker) alive.
        const terminate = (): void => {
          killGroup('SIGTERM')
          if (killTimer) return
          killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS)
          killTimer.unref?.()
        }

        const cleanup = (): void => {
          clearTimeout(timer)
          if (reapTimer) { clearTimeout(reapTimer); reapTimer = null }
          signal?.removeEventListener('abort', onAbort)
        }

        const settle = (): void => {
          if (settled) return
          settled = true
          cleanup()
          resolve(buildResult())
        }

        // Timeout and abort stay armed until the promise actually SETTLES — they
        // are NEVER disarmed on the shell's bare `exit`. (The previous runner
        // cleared them on `exit`, which is exactly why Stop became a no-op the
        // instant a short foreground finished while a backgrounded child kept
        // the tool pending.)
        const timer = setTimeout(() => {
          // The timeout is NOT a kill switch any more. Without a background
          // registry (tests, minimal setups) the old behaviour stands; with it,
          // the command is handed over and keeps running.
          if (!background) {
            timedOut = true
            terminate()
            return
          }
          backgrounded = background.start({
            command,
            cwd,
            workspace: typeof ws === 'string' ? (ws as WorkspaceId) : undefined,
            // The run that started it — the owner only sees the commands of the
            // session they are looking at.
            taskId: typeof input.__taskId === 'string' ? input.__taskId : undefined,
            pid: child.pid,
            child,
            detached,
            // Stopping it later (the agent, the owner, or the app's shutdown)
            // tears down the WHOLE process group, not just the shell.
            kill: () => terminate(),
            output: () => {
              const o = stdoutSink.text().trimEnd()
              const e = stderrSink.text().trimEnd()
              return [o, e ? `[stderr]\n${e}` : ''].filter(Boolean).join('\n')
            }
          })
          settle()
        }, limits.commandTimeoutMs)
        timer.unref?.()
        const onAbort = (): void => terminate()
        if (signal) {
          if (signal.aborted) terminate()
          else signal.addEventListener('abort', onAbort, { once: true })
        }

        // `close` = both stdio streams reached EOF → the captured output is
        // COMPLETE. This is the normal, fast path for ordinary commands.
        child.on('close', (code, osSignal) => {
          exitCode = code
          exitOsSignal = osSignal
          settle()
        })

        // `exit` = the shell process itself is gone, but a backgrounded child
        // may still hold the stdout pipe open so `close` won't fire. After a
        // short flush grace, reap the orphaned group and settle with the
        // captured foreground output rather than hanging on a pipe EOF that may
        // never come. Any command whose foreground work is done has already
        // written its output by this point.
        child.on('exit', (code, osSignal) => {
          exitCode = code
          exitOsSignal = osSignal
          if (settled || reapTimer) return
          reapTimer = setTimeout(() => { killGroup('SIGTERM'); settle() }, EXIT_REAP_GRACE_MS)
          reapTimer.unref?.()
        })

        child.on('error', (err) => {
          if (settled) return
          settled = true
          cleanup()
          // A spawn failure (e.g. ENOENT) fires here instead of `exit`.
          resolve({ text: `failed to spawn command: ${err.message}`, isError: true })
        })
      })
    },
    /**
     * Observe-before-assert for `run_command`. The system of record for a shell
     * command is its exit code, which `run` already observes before returning —
     * a non-error result means the shell exited 0 (or handed off to the
     * background). The registry only calls this on non-error results, so the
     * remaining failure mode worth catching is a success carrying no evidence
     * at all (an empty payload), which would let the loop advance on an
     * unverifiable effect. Anything else passes; we do not invent a check we
     * cannot perform on arbitrary commands.
     */
    async readBack(_input, result) {
      if (typeof result.text !== 'string' || result.text.trim().length === 0) {
        return { observed: false, detail: 'run_command reported success with an empty payload — nothing was observed' }
      }
      return { observed: true }
    }
  }

  /**
   * WATCH a command that outlived its timeout (it was handed over to the
   * background, NOT killed). Reports whether it is still running, how long it
   * has been running, and its output so far.
   */
  const checkCommand: Tool = {
    name: 'check_command',
    description:
      'Check a command that is still running in the BACKGROUND. A run_command that passed its timeout is not ' +
      'killed — it keeps running and is reported with an id (e.g. "cmd_1"). Use this to see whether it is still ' +
      'going and what it has printed so far. RETURNS: its state, runtime and output.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The background command id, e.g. "cmd_1".' } },
      required: ['id']
    },
    async run(input): Promise<ToolResult> {
      if (!background) return { text: 'No background commands are running.', isError: true }
      const id = typeof input.id === 'string' ? input.id.trim() : ''
      if (!id) return { text: 'Provide the command id (e.g. "cmd_1").', isError: true }
      const entry = background.get(id)
      if (!entry) return { text: `No background command with id "${id}".`, isError: true }
      const secs = Math.round((Date.now() - entry.startedAt) / 1000)
      const state = entry.running
        ? `still running (${secs}s so far)`
        : `finished (exit code ${entry.exitCode ?? 'unknown'}${entry.killed ? ', terminated' : ''})`
      const out = entry.output().trimEnd()
      return { text: `Command ${entry.id} — ${state}\n$ ${entry.command}\n\n${out || '(no output yet)'}` }
    }
  }

  /**
   * STOP a command that is still running in the background. Kills the whole
   * process group, so a build's children go with it.
   */
  const terminateCommand: Tool = {
    name: 'terminate_command',
    description:
      'STOP a command that is still running in the BACKGROUND (it was handed over when it passed its timeout). ' +
      'Kills the whole process tree. Use it when the command is no longer needed — e.g. a dev server that will ' +
      'never finish on its own.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The background command id, e.g. "cmd_1".' } },
      required: ['id']
    },
    async run(input): Promise<ToolResult> {
      if (!background) return { text: 'No background commands are running.', isError: true }
      const id = typeof input.id === 'string' ? input.id.trim() : ''
      if (!id) return { text: 'Provide the command id (e.g. "cmd_1").', isError: true }
      const stopped = background.terminate(id)
      if (!stopped) return { text: `No running background command with id "${id}".`, isError: true }
      return { text: `Stopped the background command ${id}.` }
    }
  }

  return [runCommand, checkCommand, terminateCommand]
}
