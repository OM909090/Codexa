/**
 * Shared Git types — one definition for the IPC contract and the renderer.
 */
export type GitFileStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed' | 'copied' | 'typechange'
export interface GitStatusEntry {
  path: string
  status: GitFileStatus
  /** True when the change is in the index (staged), false when not (worktree). */
  staged: boolean
}
export interface GitLocalBranch {
  name: string
  current: boolean
  ahead: number
  behind: number
  /** Upstream ref, e.g. 'origin/main', or ''. */
  upstream: string
  lastCommit?: string
}
export interface GitRemoteBranch {
  name: string
  current: boolean
}
export interface GitBranches {
  local: GitLocalBranch[]
  remote: GitRemoteBranch[]
}
export interface GitLogEntry {
  sha: string
  shortSha: string
  parents: string[]
  author: string
  email: string
  timestamp: number
  subject: string
  /** True when this commit is reachable from HEAD (first-parent walk). */
  reachableFromHead: boolean
  /** Ref decorations parsed from `%D`, e.g. ['HEAD -> main', 'v1.0', 'tag: v1.3']. */
  refs: string[]
  /** Per-commit diff stats (insertions/deletions); absent on merge commits. */
  added: number
  removed: number
  filesChanged: number
}
/** Per-commit file stats (numstat) for the drill-down view. */
export interface GitCommitStat {
  sha: string
  shortSha: string
  /** Total added/removed across the commit. */
  added: number
  removed: number
  files: Array<{ path: string; added: number; removed: number }>
}
export interface GitRemoteInfo {
  name: string
  url: string
  /** Fetch URL (may differ from url for push URLs). */
  fetchUrl?: string
  pushUrl?: string
}
export interface GitStashEntry {
  index: number
  message: string
  branch: string
  timestamp: number
}
export interface GitTag {
  name: string
  message?: string
  sha: string
}
export interface GitAheadBehind {
  branch: string
  upstream: string
  ahead: number
  behind: number
  isRepo: boolean
}
export interface GitCommitResult {
  ok: boolean
  commit?: string
  message: string
}
export interface GitBlameLine {
  line: number
  sha: string
  shortSha: string
  author: string
  timestamp: number
  content: string
}
/** Result of a hunk-stage operation. */
export interface GitApplyPatchResult {
  ok: boolean
  message: string
  /** Files that were patched. */
  files: string[]
}
/** Ahead/behind + branch divergence against the merge-base with main. */
export interface GitBranchCompare {
  ahead: number
  behind: number
  aheadSha: string
  behindSha: string
}
