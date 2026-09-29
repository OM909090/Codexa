import { describe, it, expect } from 'vitest'
import path from 'node:path'
import { homedir } from 'node:os'
import { WORKSPACE_IDS } from '@shared/types'
import { workspaceRootDirs } from '../main/agent/tools/workspaceRoots'
import { dataDir } from '../main/core/paths'
import {
  MAIN_AGENT_ID,
  SHARED_MANIFEST_FILE,
  agentDataRoot,
  agentPrivateDir,
  isAgentDataPath,
  isWithin,
  manifestLine,
  parseManifest,
  resolveInAgentDir,
  resolveInSharedDir,
  safeSegment,
  sessionDataDir,
  sharedArtifactDir,
  sharedManifestPath,
  workspaceDataDir,
  type SharedArtifactRecord
} from '../main/agent/agentWorkspace'
import { launchGuidanceFor, agentDataGuidance, composeSystemPrompt } from '../main/agent/context/systemPrompt'

/**
 * AGENT DATA AREA + WORKSPACE CAPABILITY GUIDANCE
 * ───────────────────────────────────────────────
 * Two related problems this covers:
 *
 * 1. Agents had nowhere designated for their OWN files (notes, findings, plans,
 *    learning summaries, handoff artifacts), so they wrote them wherever they
 *    stood — which in the `code` workspace is INSIDE the owner's repository, where
 *    agent bookkeeping becomes untracked junk that can be committed by accident.
 *    Every workspace now gets the same layout under Codexa's data dir, with a
 *    private folder per agent and a shared folder whose MANIFEST.jsonl records who
 *    produced what, when, and why.
 *
 * 2. The shared prompt advertised the `swarm` lazy group to EVERY workspace even
 *    though swarm tools are `workspaces: ['code']`. Asked to "launch a subagent",
 *    a non-code agent would try an empty group or relay a message asking the code
 *    workspace to run a swarm for it — neither of which is what the owner meant.
 *
 * The path math is pure, so containment (the security-relevant part) is tested
 * directly rather than inferred.
 */

describe('safeSegment — ids must never escape or break a path', () => {
  it('passes through a clean id', () => {
    expect(safeSegment('assistant')).toBe('assistant')
    expect(safeSegment('sa_1234-abcd')).toBe('sa_1234-abcd')
  })

  it('sanitises the `:` in real session ids (invalid on Windows)', () => {
    expect(safeSegment('ws:assistant-voice')).toBe('ws-assistant-voice')
  })

  it('neutralises traversal and separators', () => {
    for (const evil of ['../../etc', '..', '/', '\\', 'a/../../b', './x']) {
      const seg = safeSegment(evil)
      expect(seg, evil).not.toContain('..')
      expect(seg, evil).not.toContain('/')
      expect(seg, evil).not.toContain('\\')
    }
  })

  it('never yields an empty or hidden segment', () => {
    expect(safeSegment('')).toBe('unknown')
    expect(safeSegment('   ')).toBe('unknown')
    expect(safeSegment('...')).toBe('unknown')
    expect(safeSegment('.hidden').startsWith('.')).toBe(false)
  })

  it('bounds the length', () => {
    expect(safeSegment('x'.repeat(500)).length).toBeLessThanOrEqual(80)
  })
})

describe('directory layout — workspace / session / agent', () => {
  const WS = 'code'
  const SESSION = 'code#relay'

  it('nests as workspace → sessions → agents → <agentId>', () => {
    const dir = agentPrivateDir(WS, SESSION, 'sa_1')
    expect(dir.startsWith(sessionDataDir(WS, SESSION))).toBe(true)
    expect(dir).toContain(`${path.sep}agents${path.sep}`)
    expect(path.basename(dir)).toBe('sa_1')
    expect(sessionDataDir(WS, SESSION).startsWith(workspaceDataDir(WS))).toBe(true)
  })

  it('defaults to the master agent folder', () => {
    expect(path.basename(agentPrivateDir(WS, SESSION))).toBe(MAIN_AGENT_ID)
  })

  it('gives each workspace its own area (no cross-workspace mixing)', () => {
    const dirs = ['assistant', 'code', 'telegram', 'whatsapp'].map((w) => workspaceDataDir(w))
    expect(new Set(dirs).size).toBe(dirs.length)
    for (const d of dirs) expect(isWithin(agentDataRoot(), d)).toBe(true)
  })

  it('separates two subagents of the same session', () => {
    const a = agentPrivateDir(WS, SESSION, 'sa_a')
    const b = agentPrivateDir(WS, SESSION, 'sa_b')
    expect(a).not.toBe(b)
    expect(isWithin(a, b)).toBe(false)
  })

  it('puts the shared folder beside agents/, with the manifest inside it', () => {
    const shared = sharedArtifactDir(WS, SESSION)
    expect(shared.startsWith(sessionDataDir(WS, SESSION))).toBe(true)
    expect(sharedManifestPath(WS, SESSION)).toBe(path.join(shared, SHARED_MANIFEST_FILE))
    // Shared is NOT inside any agent's private folder.
    expect(isWithin(agentPrivateDir(WS, SESSION, MAIN_AGENT_ID), shared)).toBe(false)
  })

  it('keeps the whole area OUT of any project directory', () => {
    // The decisive property: nothing resolves into a repo the agent has open.
    const repo = '/home/om/Desktop/antigravity'
    expect(isWithin(repo, agentDataRoot())).toBe(false)
    expect(isWithin(repo, agentPrivateDir(WS, SESSION))).toBe(false)
    expect(isWithin(repo, sharedArtifactDir(WS, SESSION))).toBe(false)
    expect(isAgentDataPath(path.join(repo, 'notes.md'))).toBe(false)
  })
})

describe('isWithin — containment, not string prefixes', () => {
  it('accepts a real descendant and the root itself', () => {
    expect(isWithin('/a/b', '/a/b/c/d')).toBe(true)
    expect(isWithin('/a/b', '/a/b')).toBe(true)
  })

  it('rejects a sibling that merely shares a prefix', () => {
    // A naive startsWith check accepts this — which is the classic escape.
    expect(isWithin('/a/b', '/a/bc')).toBe(false)
  })

  it('rejects traversal out of the root', () => {
    expect(isWithin('/a/b', '/a/b/../../etc/passwd')).toBe(false)
  })
})

describe('resolve helpers fail closed on escape', () => {
  const WS = 'assistant'
  const S = 'assistant'

  it('resolves a normal relative path inside the agent folder', () => {
    const p = resolveInAgentDir(WS, S, 'sa_1', 'notes/finding.md')
    expect(p).not.toBeNull()
    expect(isWithin(agentPrivateDir(WS, S, 'sa_1'), p as string)).toBe(true)
  })

  it('returns null rather than escaping the agent folder', () => {
    for (const evil of ['../sa_2/steal.md', '../../../../etc/passwd', '/etc/passwd']) {
      expect(resolveInAgentDir(WS, S, 'sa_1', evil), evil).toBeNull()
    }
  })

  it('returns null rather than escaping the shared folder', () => {
    expect(resolveInSharedDir(WS, S, '../agents/main/private.md')).toBeNull()
    expect(resolveInSharedDir(WS, S, 'report.md')).not.toBeNull()
  })
})

describe('shared manifest — provenance is round-trippable', () => {
  const rec: SharedArtifactRecord = {
    file: 'findings/auth-audit.md',
    agentId: 'sa_reviewer',
    agentRole: 'Reviewer',
    workspace: 'code',
    sessionId: 'code',
    at: 1_700_000_000_000,
    note: 'Auth middleware skips CSRF on PUT — see line refs inside.',
    kind: 'finding',
    size: 2048
  }

  it('serialises one JSONL line and parses back identically', () => {
    const line = manifestLine(rec)
    expect(line.endsWith('\n')).toBe(true)
    expect(parseManifest(line)).toEqual([rec])
  })

  it('accumulates multiple appends in order', () => {
    const body = manifestLine(rec) + manifestLine({ ...rec, file: 'b.md', agentId: 'main' })
    const parsed = parseManifest(body)
    expect(parsed.map((r) => r.agentId)).toEqual(['sa_reviewer', 'main'])
  })

  it('survives a torn final write (append-only from concurrent agents)', () => {
    const body = `${manifestLine(rec)}{"file":"partial","agen`
    expect(parseManifest(body)).toHaveLength(1)
  })

  it('skips junk lines and tolerates an empty log', () => {
    expect(parseManifest('')).toEqual([])
    expect(parseManifest('\n\n')).toEqual([])
    expect(parseManifest('not json\n')).toEqual([])
  })
})

describe('launchGuidanceFor — SUBAGENTS and the SWARM are distinct capabilities', () => {
  it('teaches the code workspace BOTH, as separate things', () => {
    const g = launchGuidanceFor('code')
    expect(g).toMatch(/SUBAGENTS/)
    expect(g).toMatch(/SWARM WORKING STYLE/i)
    expect(g).toMatch(/DO NOT CONFLATE/i)
  })

  it('frames subagents as CONTEXT PROTECTION, launchable in any number', () => {
    const g = launchGuidanceFor('code')
    expect(g).toMatch(/PROTECT\s+YOUR\s+CONTEXT/i)
    expect(g).toMatch(/OWN context/i)
    // The owner's point: as many as the work needs, not a fixed few.
    expect(g).toMatch(/1, 2, 10, 20/)
  })

  it('gives a SIZE-based rule for choosing subagents vs the swarm', () => {
    const g = launchGuidanceFor('code')
    expect(g).toMatch(/CHOOSE BY SIZE/i)
    // Smallest case is "no agents at all"; largest is map-then-scope.
    expect(g).toMatch(/single file/i)
    expect(g).toMatch(/swarm_map` FIRST/i)
  })

  it('stops the reported misfire in every non-code workspace', () => {
    for (const ws of ['assistant', 'telegram', 'whatsapp']) {
      // The guarantee shared by EVERY non-code branch: never get another
      // workspace to spawn agents for you (the reported misfire was relaying to
      // code asking it to start a swarm). Ask for the OUTCOME instead.
      expect(launchGuidanceFor(ws), ws).toMatch(/Never instruct another workspace to spawn agents/i)
    }
    // The non-code OWNER surfaces additionally name the swarm explicitly, since they
    // DO have dispatch and could otherwise conflate the two capabilities.
    for (const ws of ['assistant', 'telegram']) {
      expect(launchGuidanceFor(ws), ws).toMatch(/NOT message it asking for a swarm/i)
    }
  })

  it('tells every OWNER workspace it CAN launch subagents (context protection)', () => {
    for (const ws of ['assistant', 'telegram']) {
      const g = launchGuidanceFor(ws)
      expect(g, ws).toMatch(/CAN launch SUBAGENTS/i)
      expect(g, ws).toMatch(/swarm_dispatch/)
      // Any number, and their reading stays out of the master's context.
      expect(g, ws).toMatch(/1, 2, 10, 20/)
      expect(g, ws).toMatch(/never enters yours/i)
      // No code project ⇒ no scope; they run in this workspace's own data area.
      expect(g, ws).toMatch(/Omit `scope`/i)
    }
  })

  it('gives the EXTERNAL contact surface (whatsapp) no dispatch at all', () => {
    // That agent acts for a third party; a contact must not trigger agent fan-out.
    const g = launchGuidanceFor('whatsapp')
    expect(g).toMatch(/nothing parallel/i)
    expect(g).not.toMatch(/swarm_dispatch/)
    expect(g).toMatch(/Never tell the person you have spawned agents/i)
  })

  it('always points at the legitimate cross-workspace path (the relay)', () => {
    for (const ws of ['assistant', 'code', 'telegram']) {
      // The relay is the real tool `message_agent` (there is no `ln` tool — that
      // was a stale name in both the prompt and this test).
      expect(launchGuidanceFor(ws), ws).toMatch(/`message_agent`/)
    }
  })
})

describe('vision wording — never an absolute claim about the model', () => {
  const base = { workspace: 'code' as const, voice: false, island: false }

  it('does NOT tell the model it has no vision / cannot see', () => {
    // The flag comes from provider metadata that is often absent, stale, or
    // inferred from the model NAME, and the selected model changes over time.
    // An identity claim ("you have NO vision") gets repeated to the owner and
    // used to refuse image work the model may actually be capable of.
    const { volatile } = composeSystemPrompt({ ...base, vision: 'no' })
    expect(volatile).not.toMatch(/has NO vision/i)
    expect(volatile).not.toMatch(/cannot see images/i)
    expect(volatile).not.toMatch(/you are blind/i)
  })

  it('expresses it as a routing preference that evidence can overturn', () => {
    const { volatile } = composeSystemPrompt({ ...base, vision: 'no' })
    expect(volatile).toMatch(/metadata/i)
    expect(volatile).toMatch(/PREFER the text-first path/i)
    // Explicitly falsifiable.
    expect(volatile).toMatch(/if you do receive an image and can read it, use it/i)
  })

  it('still prioritises vision when the model advertises it', () => {
    const { volatile } = composeSystemPrompt({ ...base, vision: 'yes' })
    expect(volatile).toMatch(/PRIORITIZE VISION/i)
  })

  it('stays non-committal when support is unknown', () => {
    const { volatile } = composeSystemPrompt({ ...base, vision: 'unknown' })
    expect(volatile).toMatch(/not advertised either way/i)
    expect(volatile).toMatch(/Never assert you\s+are unable to see/i)
  })
})

describe('agentDataGuidance — teaches the protocol concretely', () => {
  const priv = '/data/workspaces/code/sessions/code/agents/main'
  const shared = '/data/workspaces/code/sessions/code/shared'

  it('states both real paths so the agent never has to guess', () => {
    const g = agentDataGuidance(priv, shared, true)
    expect(g).toContain(priv)
    expect(g).toContain(shared)
  })

  it('explicitly protects the repository in the CODE workspace', () => {
    const g = agentDataGuidance(priv, shared, true)
    expect(g).toMatch(/OWNER'S CODEBASE/i)
    expect(g).toMatch(/git status/)
  })

  it('does not lecture non-code workspaces about the repo', () => {
    const g = agentDataGuidance(priv, shared, false)
    expect(g).not.toMatch(/git status/)
  })

  it('teaches read-before-rederive and the manifest fields', () => {
    const g = agentDataGuidance(priv, shared, true)
    expect(g).toContain('MANIFEST.jsonl')
    for (const field of ['agentId', 'workspace', 'sessionId', 'note', 'kind']) {
      expect(g, field).toContain(field)
    }
    expect(g).toMatch(/READ `MANIFEST.jsonl`.*first/i)
  })

  it('states the private/shared boundary between agents', () => {
    const g = agentDataGuidance(priv, shared, true)
    expect(g).toMatch(/another agent's private folder is theirs/i)
  })
})

describe('composed system prompt ??? the guidance actually reaches the model', () => {
  it('code workspace includes launch + data guidance with real paths', () => {
    const { stable } = composeSystemPrompt({
      workspace: 'code',
      voice: false,
      island: false,
      vision: 'unknown',
      cwd: '/home/om/Desktop/antigravity',
      agentPrivateDir: '/home/om/.codexa/workspaces/code/sessions/code/agents/main',
      agentSharedDir: '/home/om/.codexa/workspaces/code/sessions/code/shared'
    })
    expect(stable).toContain('WHAT YOU CAN LAUNCH')
    expect(stable).toContain('swarm_dispatch')
    expect(stable).toContain('YOUR OWN FILE AREA')
    expect(stable).toContain('/agents/main')
    expect(stable).toContain('MANIFEST.jsonl')
    expect(stable).toContain("OWNER'S CODEBASE")
  })

  it('assistant workspace gets the no-swarm guidance and its own dirs', () => {
    const { stable } = composeSystemPrompt({
      workspace: 'assistant',
      voice: false,
      island: false,
      vision: 'unknown',
      agentPrivateDir: '/home/om/.codexa/workspaces/assistant/sessions/assistant/agents/main',
      agentSharedDir: '/home/om/.codexa/workspaces/assistant/sessions/assistant/shared'
    })
    // assistant NOW has subagents (context protection) but not the codebase swarm.
    expect(stable).toMatch(/CAN launch SUBAGENTS/i)
    expect(stable).toContain('swarm_dispatch')
    expect(stable).not.toContain('swarm_map` FIRST')
    expect(stable).toMatch(/NOT message it asking for a swarm/i)
    expect(stable).toContain('/workspaces/assistant/')
  })
})

describe('agent-data base == the Files-dock root (regression: shared docs were invisible)', () => {
  const home = homedir()

  it('every workspace data dir is byte-identical to its Files-dock root', () => {
    // The dock lists workspaceRootDirs(home)[ws]; the agent writes its
    // session/shared/private files under workspaceDataDir(ws). If these ever
    // diverge again, the agent's shared project record + MANIFEST.jsonl stop
    // appearing in the dock and (under the old app-data base) fail to write at
    // all — the exact bug this pins shut.
    const dock = workspaceRootDirs(home)
    for (const ws of WORKSPACE_IDS) {
      expect(workspaceDataDir(ws), ws).toBe(dock[ws])
    }
  })

  it('a session shared folder + manifest resolve INSIDE the dock root', () => {
    const dock = workspaceRootDirs(home)
    expect(isWithin(dock.assistant, sharedArtifactDir('assistant', 'assistant'))).toBe(true)
    expect(isWithin(dock.assistant, sharedManifestPath('assistant', 'assistant'))).toBe(true)
  })

  it('is NOT under the app data dir the PathValidator blocks', () => {
    // ~/.config/codexa is a credential store the file jail refuses to write to;
    // rooting the agent area there is what made every shared write fail silently.
    expect(isWithin(dataDir(), agentDataRoot())).toBe(false)
  })
})
