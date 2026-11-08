import {
  Search,
  AlertCircle,
  GitBranch,
  Smartphone,
  Puzzle,
  Bot,
  type LucideIcon
} from 'lucide-react'
import { Button } from '../../components/Button'
import { SourceControlPanel, type SourceControlPanelProps } from './SourceControlPanel'
import './SidePanels.css'

export interface SidePanelFrameProps {
  title: string
  icon: LucideIcon
  actions?: React.ReactNode
  children: React.ReactNode
}
/** The common frame every left-side view shares: header + body. */
export function SidePanelFrame({ title, icon: Icon, actions, children }: SidePanelFrameProps) {
  return (
    <section className="cdx-side" aria-label={title}>
      <header className="cdx-side__head">
        <Icon size={13} className="cdx-side__icon" />
        <span className="cdx-side__title">{title}</span>
        {actions && <div className="cdx-side__actions">{actions}</div>}
      </header>
      <div className="cdx-side__body">{children}</div>
    </section>
  )
}
export type GitSidePanelProps = SourceControlPanelProps
/** Source Control left-pane: Changes / Branches / History / Remotes sections. */
export function GitSidePanel(props: GitSidePanelProps) {
  return (
    <SidePanelFrame title="Source Control" icon={GitBranch}>
      <SourceControlPanel {...props} />
    </SidePanelFrame>
  )
}
export interface SearchSidePanelProps {
  query: string
  setQuery: (q: string) => void
  onSearch?: () => void
  results?: string[]
}
/** Phase 5 wires this to the incremental index; for now it is a real input. */
export function SearchSidePanel({ query, setQuery, onSearch, results }: SearchSidePanelProps) {
  return (
    <SidePanelFrame
      title="Search"
      icon={Search}
      actions={<Button size="xs" variant="outline" onClick={onSearch} disabled={!query.trim()}>Search</Button>}
    >
      <div className="cdx-search">
        <label className="cdx-search__box">
          <Search size={13} className="cdx-search__icon" />
          <input
            className="cdx-search__input"
            type="search"
            placeholder="Search in files…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onSearch?.()
            }}
            aria-label="Search in files"
            autoFocus
          />
        </label>
        <p className="cdx-search__hint">
          Workspace-wide search is delivered in the Search panel once the incremental index lands (Phase 5).
          The agent already uses <code>search_files</code> on this project.
        </p>
        {results && results.length > 0 && (
          <ul className="cdx-search__results">
            {results.map((r) => (
              <li key={r} className="cdx-search__result">{r}</li>
            ))}
          </ul>
        )}
      </div>
    </SidePanelFrame>
  )
}
export interface ProblemsSidePanelProps {
  /** Open a file at a line — passed into the panel's jump-to action. */
  onOpenAt?: (path: string, line: number) => void
  /** Called with the total problem count for the rail badge. */
  onCountChange?: (count: number) => void
}
/** Problems view — Monaco's language-service marker dump. Not yet wired into this build. */
export function ProblemsSidePanel({ onOpenAt, onCountChange }: ProblemsSidePanelProps) {
  void onOpenAt
  void onCountChange
  return (
    <SidePanelFrame title="Problems" icon={AlertCircle}>
      <div className="cdx-placeholder">
        <AlertCircle size={26} className="cdx-placeholder__icon" />
        <p>No problems reported</p>
        <span className="cdx-placeholder__hint">
          Problems are wired to Monaco's language workers in a future update. Today the agent
          runs `tsc` on demand for real type-check diagnostics.
        </span>
      </div>
    </SidePanelFrame>
  )
}
/** Devices view. Android/iOS integration surfaces here. */
export function DevicesSidePanel() {
  return (
    <SidePanelFrame title="Devices" icon={Smartphone}>
      <div className="cdx-placeholder">
        <Smartphone size={26} className="cdx-placeholder__icon" />
        <p>No device connected</p>
        <span className="cdx-placeholder__hint">
          The Android companion will list attached devices and emulators here, with Build / Install / Launch /
          Logs / Screenshot actions driven from the same workspace.
        </span>
      </div>
    </SidePanelFrame>
  )
}
/** Extensions view. */
export function ExtensionsSidePanel() {
  return (
    <SidePanelFrame title="Extensions" icon={Puzzle}>
      <div className="cdx-placeholder">
        <Puzzle size={26} className="cdx-placeholder__icon" />
        <p>No extensions</p>
        <span className="cdx-placeholder__hint">
          Language support, formatters and linters are managed from Settings. A full marketplace for
          workspace extensions is a later milestone.
        </span>
      </div>
    </SidePanelFrame>
  )
}
/** Agent view — the agent panel itself lives on the right; this is a placeholder for the rail entry. */
export function AgentSidePanel() {
  return (
    <SidePanelFrame title="Agent" icon={Bot}>
      <div className="cdx-placeholder">
        <Bot size={26} className="cdx-placeholder__icon" />
        <p>Agent panel is on the right</p>
        <span className="cdx-placeholder__hint">
          The agent chat, sessions and migration actions live in the right-hand column. Use the rail to switch
          the left pane between Explorer, Source Control, Search, Problems and Devices.
        </span>
      </div>
    </SidePanelFrame>
  )
}

/** Shown in the Git view when there is no repo / project open. */
export function GitNoRepoPanel({ root, onOpenRepo }: { root?: string | null; onOpenRepo: () => void }) {
  return (
    <SidePanelFrame title="Source Control" icon={GitBranch}>
      <GitNoRepoBody root={root} onOpenRepo={onOpenRepo} />
    </SidePanelFrame>
  )
}
function GitNoRepoBody({ root, onOpenRepo }: { root?: string | null; onOpenRepo: () => void }) {
  return (
    <div className="cdx-placeholder">
      <GitBranch size={26} className="cdx-placeholder__icon" />
      <p>{root ? 'Not a git repository' : 'No project open'}</p>
      <span className="cdx-placeholder__hint">
        {root
          ? 'This folder is not a Git repository. Initialise one (git init) and the Source Control view will list your changes, branches and history.'
          : 'Open a folder to see its Git status here — changes, branches and history.'}
      </span>
      <Button size="xs" variant="outline" onClick={onOpenRepo}>
        {root ? 'Re-check repository' : 'Open folder'}
      </Button>
    </div>
  )
}
