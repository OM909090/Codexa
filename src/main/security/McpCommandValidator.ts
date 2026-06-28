import { containsShellMetachar, MCP_ARG_META } from './InputSanitizer'
import { isAbsolute, resolve, basename } from 'node:path'

function isAllowedMcpCommand(command: string, allowedPrefixes: string[]): boolean {
  if (!command || MCP_ARG_META.test(command)) return false
  if (!command.includes('/') && !isAbsolute(command)) {
    return allowedPrefixes.some((p) => p === command || basename(p) === command)
  }
  const cmd = resolve(command)
  return allowedPrefixes.some((p) => {
    if (!p || MCP_ARG_META.test(p)) return false
    const prefix = isAbsolute(p) ? resolve(p) : p
    return isAbsolute(prefix)
      ? cmd === prefix || cmd.startsWith(prefix + '/')
      : basename(cmd) === prefix
  })
}

export function validateMcpArgs(args: string[] | undefined, label: string): void {
  if (!Array.isArray(args)) return
  for (const a of args) {
    if (typeof a === 'string' && containsShellMetachar(a)) {
      throw new TypeError(`${label} args contain shell metacharacters: ${a.slice(0, 60)}`)
    }
  }
}

export function validateMcpCommand(
  command: string | undefined,
  allowedPrefixes: string[],
  label: string
): void {
  if (!command) throw new TypeError(`${label} command is required`)
  if (!isAllowedMcpCommand(command, allowedPrefixes)) {
    throw new TypeError(
      `${label} command "${command}" is not in allowedCommandPrefixes. Add it via Settings -> MCP first.`
    )
  }
}

export function isAllowedCommand(command: string, allowedPrefixes: string[]): boolean {
  return isAllowedMcpCommand(command, allowedPrefixes)
}
