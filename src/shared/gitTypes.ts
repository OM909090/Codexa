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
/** One registered worktree of the repo (from `git worktree list --porcelain`). */
export interface GitWorktreeInfo {
  /** Absolute path of the worktree checkout. */
  path: string
  /** Resolved HEAD commit SHA. Empty string for a new/empty worktree. */
  head: string
  /** Checked-out branch name. Empty string when detached. */
  branch: string
  /** True when the path still exists on disk. */
  exists: boolean
  /** True when this worktree is the root the user currently has open. */
  current: boolean
}
/** Where a new worktree should be created from. */
export interface GitWorktreeCreateRequest {
  /** Branch name to create (must not already exist) — or to check out when `existingBranch` is set. */
  branch: string
  /** Base commit/ref for a NEW branch. Defaults to HEAD. Ignored for existing branches. */
  baseRef?: string
  /** Create the worktree for an existing local branch instead of a new one. */
  existingBranch?: boolean
}
/** Result of creating a worktree. */
export interface GitWorktreeCreateResult {
  ok: boolean
  message: string
  /** Absolute path of the new worktree (present when ok). */
  path?: string
  /** Branch that was checked out in the worktree (present when ok). */
  branch?: string
}

// ─────────────────────────────────────────────────────────────────────────────
// Git workspace (GitLens-style) — repository state, graph, working tree, diffs
// and the single mutating-operation contract. Everything below crosses the IPC
// bridge; the renderer never parses git output itself.
// ─────────────────────────────────────────────────────────────────────────────

/** A merge/rebase/cherry-pick/revert/bisect that is stopped mid-way. */
export type GitInProgressOperation = 'none' | 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect'

/** Everything the repository header needs, in one round-trip. */
export interface GitRepoState {
  isRepo: boolean
  /** Absolute top-level of the working tree (`git rev-parse --show-toplevel`). */
  root: string
  /** Absolute git dir of THIS worktree. */
  gitDir: string
  /** Absolute common git dir (shared by every linked worktree). */
  commonDir: string
  /** True when `root` is a linked worktree (not the main checkout). */
  isLinkedWorktree: boolean
  /** Checked-out branch, '' when detached or unborn-without-name. */
  branch: string
  detached: boolean
  /** The branch has no commits yet (fresh `git init`). */
  unborn: boolean
  headSha: string
  headSubject: string
  /** Upstream ref (e.g. `origin/main`), '' when none is configured. */
  upstream: string
  /** An upstream is configured but its remote branch no longer exists. */
  upstreamGone: boolean
  ahead: number
  behind: number
  remotes: string[]
  /** The remote a publish would target (origin, else the first remote). */
  defaultRemote: string
  operation: GitInProgressOperation
  changes: { staged: number; unstaged: number; untracked: number; conflicted: number }
  stashCount: number
  /** Epoch ms of the last fetch (FETCH_HEAD mtime), when known. */
  lastFetchAt?: number
}

/** Which refs the graph walks. */
export type GitGraphScope = 'all' | 'current' | 'local' | 'remote' | 'current-upstream' | 'tags'

/** A history query. Every field is optional; unset = no filter. */
export interface GitGraphQuery {
  scope?: GitGraphScope
  limit?: number
  skip?: number
  /** Commit-message terms, ALL of which must match (case-insensitive). */
  messageTerms?: string[]
  /** An extended regex the message must match (case-insensitive), e.g. `fix|bug`. */
  messageRegex?: string
  author?: string
  /** A path or pathspec (`:(glob)**\/auth*`) the commit must touch. */
  path?: string
  /** ISO date (or git date expression) lower bound on the commit date. */
  since?: string
  until?: string
  /** Start the walk at this ref/sha instead of the scope's refs. */
  ref?: string
}

export type GitRefKind = 'head' | 'local' | 'remote' | 'tag'
export interface GitRef {
  /** Short display name (`main`, `origin/main`, `v1.2`). */
  name: string
  kind: GitRefKind
  /** For `local`: the branch HEAD points at. */
  current?: boolean
}

export interface GitGraphCommit {
  sha: string
  shortSha: string
  parents: string[]
  author: string
  email: string
  /** Author date, epoch ms. */
  authorDate: number
  /** Committer date, epoch ms. */
  commitDate: number
  subject: string
  refs: GitRef[]
}

export interface GitGraphPage {
  commits: GitGraphCommit[]
  /** More commits exist past this page. */
  hasMore: boolean
  /** HEAD sha at the time of the read ('' when unborn). */
  headSha: string
  /** The exact git arguments the query became — shown to the user, never hidden. */
  argsPreview: string
}

export type GitChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'typechange' | 'unmerged'

/** One file in a commit / comparison. */
export interface GitChangedFile {
  path: string
  /** Previous path for renames/copies. */
  oldPath?: string
  change: GitChangeKind
  added: number
  removed: number
  binary: boolean
}

export interface GitCommitDetails {
  sha: string
  shortSha: string
  parents: string[]
  author: string
  email: string
  authorDate: number
  committer: string
  committerEmail: string
  commitDate: number
  subject: string
  body: string
  files: GitChangedFile[]
  added: number
  removed: number
  /** Branches containing the commit (capped). */
  branches: string[]
  /** Tags pointing exactly at the commit. */
  tags: string[]
}

/** One path in the working tree, with both of its sides. */
export interface GitWorkingFile {
  path: string
  oldPath?: string
  /** Staged (index vs HEAD) change, or null when nothing is staged. */
  index: GitChangeKind | null
  /** Unstaged (worktree vs index) change, or null when the worktree matches the index. */
  worktree: GitChangeKind | null
  untracked: boolean
  /** Two-letter unmerged code (`UU`, `AA`, `DU`…) when the path is conflicted. */
  conflict?: string
  stagedAdded: number
  stagedRemoved: number
  unstagedAdded: number
  unstagedRemoved: number
  binary: boolean
}

export interface GitWorkingTree {
  isRepo: boolean
  files: GitWorkingFile[]
}

/** Which two sides a diff compares. */
export type GitDiffTarget =
  /** Unstaged: index → working tree. */
  | { kind: 'unstaged'; path: string }
  /** Staged: HEAD → index. */
  | { kind: 'staged'; path: string }
  /** Working tree vs HEAD (staged + unstaged together). */
  | { kind: 'head'; path: string }
  /** A commit vs its first parent. */
  | { kind: 'commit'; sha: string; path: string; oldPath?: string }
  /** Any two refs. `to: 'WORKTREE'` compares against the working tree. */
  | { kind: 'refs'; from: string; to: string; path: string; oldPath?: string }

export interface GitDiffSides {
  path: string
  before: string
  after: string
  beforeLabel: string
  afterLabel: string
  binary: boolean
  /** Either side exceeded the inline limit — the content was not sent. */
  tooLarge: boolean
}

/** The unified patch of one working-tree path (the hunk-staging source). */
export interface GitFilePatch {
  path: string
  /** `staged` = HEAD→index, otherwise index→worktree. */
  staged: boolean
  patch: string
  binary: boolean
  tooLarge: boolean
}

/** Two refs compared (branch vs branch, commit vs commit, ref vs working tree). */
export interface GitComparison {
  from: string
  to: string
  mergeBase: string
  /** Commits reachable from `to` but not `from` (newest first, capped). */
  ahead: GitGraphCommit[]
  /** Commits reachable from `from` but not `to` (newest first, capped). */
  behind: GitGraphCommit[]
  files: GitChangedFile[]
  added: number
  removed: number
}

export interface GitStashDetails {
  index: number
  message: string
  timestamp: number
  files: GitChangedFile[]
  /** Untracked files the stash carries (its third parent). */
  untracked: string[]
}

/** Who wrote a working-tree change, when it is KNOWN (never guessed from timing). */
export interface GitAttribution {
  path: string
  /** `agent` = an agent file tool; `user` = the editor's own save. */
  source: 'agent' | 'user'
  /** Display label, e.g. "Code agent" or "api-builder (subagent)". */
  label: string
  sessionId?: string
  at: number
}

/** Structured failure classes, so the UI can offer the right recovery. */
export type GitErrorCode =
  | 'not_repo'
  | 'auth'
  | 'network'
  | 'rejected'
  | 'conflict'
  | 'dirty'
  | 'lock'
  | 'no_upstream'
  | 'nothing'
  | 'invalid'
  | 'needs_confirmation'
  | 'timeout'
  | 'unknown'

export interface GitOpResult {
  ok: boolean
  message: string
  code?: GitErrorCode
  /** Raw git stderr tail (for the details disclosure). */
  detail?: string
  /** New HEAD (commit/amend/cherry-pick/revert). */
  commit?: string
  /** Path of a created worktree. */
  path?: string
}

/**
 * Every mutating operation the Git workspace can run — ONE typed channel.
 *
 * Destructive operations require `confirmed: true`; the main process refuses
 * them without it (`needs_confirmation`), so a UI bug can never skip the
 * explanation the owner is owed.
 */
export type GitOperation =
  | { op: 'stage'; paths: string[] }
  | { op: 'unstage'; paths: string[] }
  | { op: 'stage-all' }
  | { op: 'unstage-all' }
  | { op: 'discard'; paths: string[]; confirmed?: boolean }
  | { op: 'apply-patch'; patch: string; cached: boolean; reverse: boolean; confirmed?: boolean }
  | {
      op: 'commit'
      message: string
      amend?: boolean
      all?: boolean
      signoff?: boolean
      sign?: boolean
      allowEmpty?: boolean
      /** Required when amending a commit that is already pushed. */
      confirmed?: boolean
    }
  | { op: 'checkout'; ref: string; detach?: boolean; stashFirst?: boolean }
  | { op: 'branch-create'; name: string; base?: string; checkout?: boolean }
  | { op: 'branch-rename'; from: string; to: string }
  | { op: 'branch-delete'; name: string; force?: boolean; confirmed?: boolean }
  | { op: 'remote-branch-delete'; remote: string; branch: string; confirmed?: boolean }
  | { op: 'branch-track'; remoteBranch: string; localName?: string }
  | { op: 'set-upstream'; branch: string; upstream: string }
  | { op: 'unset-upstream'; branch: string }
  | { op: 'merge'; ref: string; mode?: 'default' | 'no-ff' | 'ff-only' | 'squash' }
  | { op: 'rebase'; onto: string; confirmed?: boolean }
  | { op: 'cherry-pick'; sha: string }
  | { op: 'revert'; sha: string }
  | { op: 'reset'; sha: string; mode: 'soft' | 'mixed' | 'hard'; confirmed?: boolean }
  | { op: 'abort'; what: 'merge' | 'rebase' | 'cherry-pick' | 'revert' }
  | { op: 'continue'; what: 'merge' | 'rebase' | 'cherry-pick' | 'revert' }
  | { op: 'fetch'; remote?: string; prune?: boolean }
  | { op: 'pull'; rebase?: boolean }
  | { op: 'push'; remote?: string; forceWithLease?: boolean; confirmed?: boolean }
  | { op: 'publish'; remote?: string }
  | { op: 'sync' }
  | { op: 'stash-push'; message?: string; includeUntracked?: boolean; keepIndex?: boolean; stagedOnly?: boolean; paths?: string[] }
  | { op: 'stash-apply'; index: number; pop?: boolean }
  | { op: 'stash-drop'; index: number; confirmed?: boolean }
  | { op: 'stash-branch'; index: number; branch: string }
  | { op: 'remote-add'; name: string; url: string }
  | { op: 'remote-remove'; name: string; confirmed?: boolean }
  | { op: 'remote-rename'; from: string; to: string }
  | { op: 'remote-set-url'; name: string; url: string }
  | { op: 'worktree-add'; branch: string; base?: string; existing?: boolean }
  | { op: 'worktree-remove'; path: string; force?: boolean; confirmed?: boolean }
  | { op: 'worktree-prune' }
  | { op: 'tag-create'; name: string; sha: string; message?: string }
  | { op: 'tag-delete'; name: string; confirmed?: boolean }

export type GitOperationName = GitOperation['op']

/** Pushed when the repository changed on disk (index, HEAD, refs or files). */
export interface GitChangedEvent {
  root: string
  /** What moved: `index`, `head`, `refs`, `worktree`, `fetch`, `operation`. */
  reasons: string[]
}
