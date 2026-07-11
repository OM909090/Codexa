import type { CodexaApi } from '@shared/ipc'

/**
 * The single entry point to the backend. The renderer talks to main ONLY
 * through this typed bridge (installed by preload as `window.codexa`).
 * Never call IPC directly or invent methods — use exactly what CodexaApi exposes.
 */
export const codexa: CodexaApi = window.codexa

/** True when the preload bridge is present (false in a bare browser tab). */
export const hasBridge = typeof window !== 'undefined' && Boolean(window.codexa)
