/**
 * CODEXa workspace — versioned persisted state.
 *
 * Separate from `CodeWorkspaceSettings` (macro prefs: recents, last project).
 * This is the per-project, high-churn UI state the owner expects to find exactly
 * as they left it on restart — open tabs, cursor/scroll, panel arrangement,
 * selection. PURE (no I/O): parse/serialize/migrate are unit-testable.
 *
 * Versioning: `version` is the schema version. Migrations walk v0 → v1 → … at
 * parse time, so a v1-capable build reads v0 documents instead of discarding
 * every open tab on upgrade (the failure mode settings.ts guards against).
 */
export const WORKSPACE_STATE_VERSION = 1
export type WorkspaceLayoutPreset = 'default' | 'developer' | 'agent'
/** Which primary areas are pinned open in the layout. */
export interface WorkspacePanels {
  /** Left rail visible. */
  rail: boolean
  /** Expanded explorer/git/search/etc. pane on the left side. */
  sidebar: boolean
  /** Right agent column. */
  agent: boolean
  /** Bottom terminal. */
  terminal: boolean
  /** Right-hand file tree width of the sidebar pane. */
  sidebarView: SidebarView
}
export type SidebarView =
  | 'agent'
  | 'explorer'
  | 'git'
  | 'search'
  | 'problems'
  | 'devices'
  | 'extensions'
/** Which center-area tab kind was active — the dynamic ones carry their data. */
export type WorkspaceTab =
  | { kind: 'file'; path: string }
  | { kind: 'diff'; path: string }
  | { kind: 'browser' }
  | { kind: 'whiteboard' }
  | { kind: 'git' }
  | { kind: 'files' }
export interface WorkspaceEditorState {
  /** Path of the file on screen (null ⇒ empty state). */
  activePath: string | null
  /** Open file paths in tab order. */
  openFiles: string[]
  /** Tab kind that was selected; `diff` is restored only when a diff exists. */
  activeTab: WorkspaceTab['kind']
  /** Cursor per file (restored even across restarts). */
  cursors: Record<string, { line: number; column: number }>
  /** Scroll per file (reveal range top). */
  scrolls: Record<string, number>
}
export interface WorkspaceLayout {
  /** Sidebar (explorer/git/...) width, px. */
  sidebarWidth: number
  /** Agent column width, px. */
  agentWidth: number
  /** Terminal height, px. */
  terminalHeight: number
  /** Layout preset to restore if panels were never customised. */
  preset: WorkspaceLayoutPreset
  panels: WorkspacePanels
}
export interface WorkspaceStateV1 {
  version: typeof WORKSPACE_STATE_VERSION
  /** The project this state belongs to (realpath-resolved). */
  projectRoot: string
  editor: WorkspaceEditorState
  layout: WorkspaceLayout
  /** Explorer expansion, bounded — mirrors the session's own key. */
  expandedFolders: string[]
  /** Selected git branch (informational — actual HEAD is on disk). */
  gitBranch: string
  /** Active agent session id for this workspace. */
  activeSessionId?: string
  /** Per-workspace timestamp for staleness checks. */
  updatedAt: number
}
export type WorkspaceState = WorkspaceStateV1
export const DEFAULT_PANELS: WorkspacePanels = {
  rail: true,
  sidebar: true,
  agent: true,
  terminal: true,
  sidebarView: 'explorer'
}
export const DEFAULT_LAYOUT: WorkspaceLayout = {
  sidebarWidth: 220,
  agentWidth: 340,
  terminalHeight: 220,
  preset: 'default',
  panels: { ...DEFAULT_PANELS }
}
export const WORKSPACE_STATE_MAX_OPEN_FILES = 60
export const WORKSPACE_STATE_MAX_CURSORS = 200
export const WORKSPACE_STATE_MAX_EXPANDED = 400
const EMPTY_EDITOR: WorkspaceEditorState = {
  activePath: null,
  openFiles: [],
  activeTab: 'file',
  cursors: {},
  scrolls: {}
}
export function emptyWorkspaceState(projectRoot: string): WorkspaceStateV1 {
  return {
    version: WORKSPACE_STATE_VERSION,
    projectRoot: projectRoot.trim(),
    editor: { ...EMPTY_EDITOR, cursors: {}, scrolls: {} },
    layout: structuredClone(DEFAULT_LAYOUT),
    expandedFolders: [],
    gitBranch: '',
    updatedAt: Date.now()
  }
}
// ── parse/migrate ──────────────────────────────────────────────────────────
function clampNumber(n: unknown, min: number, max: number, fallback: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : Number(n)
  if (!Number.isFinite(v)) return fallback
  return Math.min(max, Math.max(min, v))
}
function stringArray(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const item of v) {
    if (typeof item !== 'string') continue
    const s = item.trim()
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= max) break
  }
  return out
}
function stringRecord<T>(v: unknown, make: (x: unknown) => T | undefined): Record<string, T> {
  if (!v || typeof v !== 'object') return {}
  const out: Record<string, T> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (typeof k !== 'string') continue
    const parsed = make(x)
    if (parsed !== undefined) out[k] = parsed
  }
  return out
}
function parseCursor(v: unknown): { line: number; column: number } | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  const line = clampNumber(o.line, 1, 1_000_000, 0)
  const column = clampNumber(o.column, 1, 1_000_000, 0)
  if (line <= 0) return undefined
  return { line, column }
}
const TAB_KINDS = new Set<WorkspaceTab['kind']>(['file', 'diff', 'browser', 'whiteboard', 'git', 'files'])
function parseTab(v: unknown): WorkspaceTab['kind'] {
  return typeof v === 'string' && TAB_KINDS.has(v as WorkspaceTab['kind']) ? (v as WorkspaceTab['kind']) : 'file'
}
const SIDEBAR_VIEWS = new Set<SidebarView>(['agent', 'explorer', 'git', 'search', 'problems', 'devices', 'extensions'])
function parseSidebarView(v: unknown): SidebarView {
  return typeof v === 'string' && SIDEBAR_VIEWS.has(v as SidebarView) ? (v as SidebarView) : 'explorer'
}
/** Clamp a cursor/scroll record to the cap — the file most recently touched wins. */
function boundedRecord<T>(rec: Record<string, T>, max: number): Record<string, T> {
  const keys = Object.keys(rec)
  if (keys.length <= max) return rec
  const out: Record<string, T> = {}
  for (const k of keys.slice(keys.length - max)) {
    const v = rec[k]
    if (v !== undefined) out[k] = v
  }
  return out
}
const PRESETS = new Set<WorkspaceLayoutPreset>(['default', 'developer', 'agent'])
/**
 * Accept any supported version and return a v1 document. Never throws — an
 * unrecognised/corrupt document yields a clean slate with the same projectRoot,
 * matching how settings.ts treats corrupt JSON.
 */
export function parseWorkspaceState(raw: unknown, projectRoot = ''): WorkspaceStateV1 {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  // v0 (unversioned) → v1: only paths survive, everything else resets to defaults.
  const v0: Record<string, unknown> =
    obj.version === 1 || obj.version === 0 || obj.version === undefined ? obj : {}
  const root = typeof v0.projectRoot === 'string' && v0.projectRoot.trim() ? v0.projectRoot.trim() : projectRoot
  const editorIn = (v0.editor && typeof v0.editor === 'object' ? v0.editor : {}) as Record<string, unknown>
  let cursors = stringRecord(editorIn.cursors, parseCursor)
  let scrolls = stringRecord(editorIn.scrolls, (x) => clampNumber(x, 0, 10_000_000, NaN))
  scrolls = boundedRecord(scrolls, WORKSPACE_STATE_MAX_CURSORS)
  cursors = boundedRecord(cursors, WORKSPACE_STATE_MAX_CURSORS)
  const openFiles = stringArray(editorIn.openFiles, WORKSPACE_STATE_MAX_OPEN_FILES)
  const activePath =
    typeof editorIn.activePath === 'string' && editorIn.activePath.trim() ? editorIn.activePath.trim() : null
  const layoutIn = (v0.layout && typeof v0.layout === 'object' ? v0.layout : {}) as Record<string, unknown>
  const panelsIn = layoutIn.panels && typeof layoutIn.panels === 'object' ? (layoutIn.panels as Record<string, unknown>) : {}
  const preset = PRESETS.has(layoutIn.preset as WorkspaceLayoutPreset) ? (layoutIn.preset as WorkspaceLayoutPreset) : 'default'
  const state: WorkspaceStateV1 = {
    version: WORKSPACE_STATE_VERSION,
    projectRoot: root,
    editor: {
      activePath,
      openFiles,
      activeTab: parseTab(editorIn.activeTab),
      cursors,
      scrolls
    },
    layout: {
      sidebarWidth: clampNumber(layoutIn.sidebarWidth, 160, 520, DEFAULT_LAYOUT.sidebarWidth),
      agentWidth: clampNumber(layoutIn.agentWidth, 260, 620, DEFAULT_LAYOUT.agentWidth),
      terminalHeight: clampNumber(layoutIn.terminalHeight, 120, 720, DEFAULT_LAYOUT.terminalHeight),
      preset,
      panels: {
        rail: panelsIn.rail !== false,
        sidebar: panelsIn.sidebar !== false,
        agent: panelsIn.agent !== false,
        terminal: panelsIn.terminal !== false,
        sidebarView: parseSidebarView(panelsIn.sidebarView)
      }
    },
    expandedFolders: stringArray(v0.expandedFolders, WORKSPACE_STATE_MAX_EXPANDED),
    gitBranch: typeof v0.gitBranch === 'string' ? v0.gitBranch.trim().slice(0, 200) : '',
    updatedAt: typeof v0.updatedAt === 'number' && Number.isFinite(v0.updatedAt) ? v0.updatedAt : Date.now()
  }
  if (typeof v0.activeSessionId === 'string' && v0.activeSessionId.trim()) {
    state.activeSessionId = v0.activeSessionId.trim().slice(0, 200)
  }
  return state
}
/** Serialise a state document. Round-trips through {@link parseWorkspaceState}. */
export function stringifyWorkspaceState(state: WorkspaceStateV1): string {
  return JSON.stringify(state)
}
/** Bounded set of presets for one-click layout switching. */
export function layoutForPreset(preset: WorkspaceLayoutPreset): WorkspaceLayout {
  switch (preset) {
    case 'developer':
      return {
        ...DEFAULT_LAYOUT,
        preset: 'developer',
        panels: { rail: true, sidebar: true, agent: false, terminal: true, sidebarView: 'explorer' }
      }
    case 'agent':
      return {
        ...DEFAULT_LAYOUT,
        preset: 'agent',
        agentWidth: 460,
        panels: { rail: true, sidebar: false, agent: true, terminal: false, sidebarView: 'explorer' }
      }
    default:
      return structuredClone(DEFAULT_LAYOUT)
  }
}
