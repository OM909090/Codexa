import path from 'node:path'
import { homedir } from 'node:os'
import { workspacesRoot } from './tools/workspaceRoots'

/**
 * THE AGENT DATA AREA — where agents keep their own files.
 *
 * WHY THIS EXISTS
 * ───────────────
 * Agents produce a lot that is ABOUT the work rather than part of it: scratch
 * notes, extracted findings, plans, learning/summary files, renders, exports, and
 * artifacts handed between a master agent and its subagents. Those had no
 * designated home, so agents wrote them wherever they happened to be standing —
 * which in the `code` workspace means INSIDE THE USER'S REPOSITORY. Agent
 * bookkeeping then shows up as untracked junk in `git status`, risks being
 * committed, and pollutes the very codebase the agent was asked to reason about.
 *
 * Every workspace now gets its own data area under the SAME per-workspace root
 * the Files dock lists and the jailed file tools operate in
 * (`~/.codexa/workspaces/<workspace>` — see {@link workspacesRoot}), NEVER the
 * project root and NEVER the app data dir. Sharing that one base is what makes
 * the folders below visible in the dock and writable by the tools. It is laid
 * out so both a human and an agent can tell at a glance who wrote what, when,
 * and for which session:
 *
 *   ~/.codexa/workspaces/<workspace>/sessions/<sessionId>/
 *     agents/
 *       main/                  ← the workspace's master agent's own files
 *       <subAgentId>/          ← one private folder per subagent
 *     shared/                  ← artifacts deliberately shared between agents
 *       MANIFEST.jsonl         ← append-only provenance log for `shared/`
 *
 * DESIGN RULES
 * ────────────
 * 1. `code` is NOT special-cased. Every workspace uses the same layout, so there
 *    is one convention to teach an agent instead of five.
 * 2. A subagent's private folder is ITS OWN. A subagent must not read or write a
 *    sibling's private folder — anything meant to cross an agent boundary goes
 *    through `shared/` and is recorded in the manifest, so a handoff is always
 *    attributable.
 * 3. Path segments are SANITIZED. Session ids contain `:` (e.g.
 *    `ws:assistant-voice`) and agent ids come from model output, so raw
 *    interpolation would allow both invalid Windows paths and `../` escapes.
 * 4. This module is PURE (path math only — no I/O), so the layout and the
 *    containment guarantee are exhaustively unit-testable.
 */

/** Agent id used for a workspace's own master agent (vs. a spawned subagent). */
export const MAIN_AGENT_ID = 'main'

/** Filename of the append-only provenance log inside `shared/`. */
export const SHARED_MANIFEST_FILE = 'MANIFEST.jsonl'

/**
 * Reduce an arbitrary id to ONE safe path segment.
 *
 * Anything that is not a conservative filename character becomes `-`, so a
 * session id like `ws:assistant-voice` is usable on every platform and a
 * model-supplied agent id can never traverse (`..`, `/`, `\`) out of its folder.
 * An empty/degenerate result falls back to `unknown` rather than producing an
 * empty segment (which would silently collapse a path level).
 */
export function safeSegment(raw: string): string {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    // Collapse any run of dots. Containment is already enforced by `isWithin`, but
    // a segment must not even LOOK like a traversal: `a/../../b` would otherwise
    // sanitise to `a-..-..-b`, which is confusing in a path and in a log line.
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+/, '') // never leading dot (hidden) or dash
    .replace(/[.-]+$/, '')
    .slice(0, 80)
  return cleaned.length > 0 ? cleaned : 'unknown'
}

/**
 * Root of the agent data area: `~/.codexa/workspaces`.
 *
 * The SAME base the Files dock lists and the file tools are jailed to (via
 * {@link workspacesRoot}), so an agent's session / shared / private folders show
 * up in the dock and are writable through the jailed tools. It must NOT be the
 * app data dir `~/.config/codexa`: the PathValidator blocks that as a credential
 * store, so writing there fails, and the dock never lists it.
 */
export function agentDataRoot(): string {
  return workspacesRoot(homedir())
}

/** One workspace's data area: `<dataDir>/workspaces/<workspace>`. */
export function workspaceDataDir(workspace: string): string {
  return path.join(agentDataRoot(), safeSegment(workspace))
}

/** One session's data area inside a workspace. */
export function sessionDataDir(workspace: string, sessionId: string): string {
  return path.join(workspaceDataDir(workspace), 'sessions', safeSegment(sessionId))
}

/**
 * An agent's PRIVATE folder for a session. `agentId` is {@link MAIN_AGENT_ID} for
 * the workspace's master agent, or the subagent's id.
 */
export function agentPrivateDir(workspace: string, sessionId: string, agentId: string = MAIN_AGENT_ID): string {
  return path.join(sessionDataDir(workspace, sessionId), 'agents', safeSegment(agentId))
}

/** The session's SHARED artifact folder (master ↔ subagent handoffs). */
export function sharedArtifactDir(workspace: string, sessionId: string): string {
  return path.join(sessionDataDir(workspace, sessionId), 'shared')
}

/** The append-only provenance log for the session's shared artifacts. */
export function sharedManifestPath(workspace: string, sessionId: string): string {
  return path.join(sharedArtifactDir(workspace, sessionId), SHARED_MANIFEST_FILE)
}

/**
 * True when `candidate` resolves INSIDE `root`.
 *
 * Uses `path.relative` rather than a string prefix test, so `/a/bc` is correctly
 * rejected for root `/a/b` (a prefix check would accept it) and `..` segments
 * cannot escape.
 */
export function isWithin(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** True when `p` lies anywhere inside the agent data area. */
export function isAgentDataPath(p: string): boolean {
  return isWithin(agentDataRoot(), p)
}

/**
 * Resolve `rel` inside an agent's private folder, rejecting escapes.
 *
 * Returns null when the result would land outside the agent's own folder, so a
 * traversal attempt fails closed instead of writing somewhere unexpected.
 */
export function resolveInAgentDir(
  workspace: string,
  sessionId: string,
  agentId: string,
  rel: string
): string | null {
  const root = agentPrivateDir(workspace, sessionId, agentId)
  const full = path.resolve(root, rel)
  return isWithin(root, full) ? full : null
}

/** Resolve `rel` inside the session's shared folder, rejecting escapes. */
export function resolveInSharedDir(workspace: string, sessionId: string, rel: string): string | null {
  const root = sharedArtifactDir(workspace, sessionId)
  const full = path.resolve(root, rel)
  return isWithin(root, full) ? full : null
}

/**
 * One line of the shared-artifact manifest.
 *
 * Deliberately self-describing: the point of the manifest is that an agent (or
 * the owner) can answer "what is this file, who produced it, for which task, and
 * is it still current?" WITHOUT opening the file or guessing from its name.
 */
export interface SharedArtifactRecord {
  /** Relative path inside the session's `shared/` folder. */
  file: string
  /** Agent that published it (`main` or a subagent id). */
  agentId: string
  /** Human-readable role/name of that agent, when known. */
  agentRole?: string
  /** Workspace the publishing agent ran in. */
  workspace: string
  /** Session the artifact belongs to. */
  sessionId: string
  /** Epoch ms. */
  at: number
  /** What it is, in the publisher's own words (required — an unlabeled artifact
   *  is not shareable knowledge). */
  note: string
  /** Coarse classification so a reader can filter without opening files. */
  kind: 'finding' | 'plan' | 'artifact' | 'document' | 'data' | 'report'
  /** Bytes, when known. */
  size?: number
}

/** Serialize one manifest record as a JSONL line (newline included). */
export function manifestLine(rec: SharedArtifactRecord): string {
  return `${JSON.stringify(rec)}\n`
}

/**
 * Parse a manifest body, skipping unparseable lines.
 *
 * Tolerant by design: the log is append-only from concurrent agents, so a torn
 * final write must not make the whole history unreadable.
 */
export function parseManifest(body: string): SharedArtifactRecord[] {
  const out: SharedArtifactRecord[] = []
  for (const line of (body ?? '').split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      const rec = JSON.parse(t) as SharedArtifactRecord
      if (rec && typeof rec.file === 'string' && typeof rec.agentId === 'string') out.push(rec)
    } catch {
      // Torn/partial line — skip it, keep the rest of the history.
    }
  }
  return out
}
