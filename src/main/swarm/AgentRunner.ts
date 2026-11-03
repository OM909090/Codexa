import { randomUUID } from 'node:crypto'
import type { ChatMessage, ToolResultPayload } from '@shared/types'
import type { SwarmAgent, SwarmTraceEntry } from '@shared/swarm'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { redactSecretsInText } from '../security/EnvScrubber'
import type { IProviderService, IToolRegistry, ProviderCallOptions, ProviderUsage, ToolResult } from '../contracts'
import type { ToolDefinition } from '../agent/types'
import { ARTIFACT_TOOL, artifactStreamAdvance, newArtifactStreamState, type ArtifactStreamState } from '../agent/artifactStream'
import { inScope, normalizeScope } from './repoIndex'
import { isToolAllowed } from './toolPolicy'
import { agentSystemPrompt, agentTaskPrompt } from './prompts'

const log = createLogger('swarm:agent')

/** Retries for a transient tool failure before the error is handed to the model. */
const TOOL_RETRIES = 2
/** Cap on a tool result handed back to the model. */
const MAX_TOOL_RESULT_CHARS = 6_000
/** A tool+args repeated this many times consecutively trips the loop guard. */
const LOOP_STREAK = 3

/** What the runner reports back to the service. */
export interface AgentOutcome {
  status: 'done' | 'failed'
  summary: string
  error?: string
}

/** Everything the runner needs, injected so it stays testable in isolation. */
export interface AgentRunnerDeps {
  provider: IProviderService
  tools: IToolRegistry
  /** Absolute swarm root (the Code workspace's open project). */
  root: string
  goal: string
  /** Max loop steps before the agent is reported failed with partial work. */
  maxSteps: number
  /** Per-agent provider options (model tier / reasoning effort). */
  modelOptions?: (agent: SwarmAgent) => ProviderCallOptions | undefined
  /** The agent's scope file map + neighbour summary. */
  scopeBrief: string
  /** What upstream dependencies produced. */
  upstream: string
  /** A digest of the shared document at dispatch time (may be empty). */
  docDigest: string
  /**
   * Set when the owner RESUMED a settled agent: what it previously established
   * plus the new instruction. Injected as its own turn after the task prompt so
   * the agent continues rather than repeating itself.
   */
  resumeBrief?: string
  /** Pull unseen shared-document entries. Called at every step boundary. */
  awareness: (agentId: string, cursor: number) => { text: string; rev: number } | null
  /**
   * The conflict / edit-loop detector, shared with the orchestrator.
   *
   * When it BLOCKS a task, the agent is told to stop and report — the change
   * it was making cannot succeed, and retrying it burns the whole run.
   * Optional ⇒ the runner keeps its own inline streak guard.
   */
  loopDetector?: {
    record(attempt: {
      kind: 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer'
      target: string
      fingerprint: string
      taskId: string
      at: number
    }): { blocked: boolean; attempts: number; message?: string }
    recordSuccess(taskId: string, kind: 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer', target: string): void
    recordChange?(taskId: string, target: string, fingerprint: string): { blocked: boolean; attempts: number; message?: string }
  }
  /** Called when the loop detector blocks this agent, so the task's workspace
   *  can be marked blocked and the owner can see it. */
  onBlocked?: (agentId: string, reason: string) => void
  /** Drain queued human guidance for this agent. */
  guidance: (agentId: string) => string[]

  // ── observation sinks ───────────────────────────────────────────────────
  onTrace: (entry: SwarmTraceEntry) => void
  onActivity: (activity: string, currentTool?: string) => void
  onUsage: (usage: ProviderUsage) => void
  onStep: (steps: number) => void
  onFiles: (read: string[], written: string[]) => void
  onCursor: (rev: number) => void
  /** Live document stream into the agent's OWN render area. */
  onDocOpen: (docId: string, kind: string, title: string) => void
  onDocDelta: (docId: string, text: string) => void
  onDocClose: (docId: string) => void
}

interface PendingCall {
  id: string
  name: string
  inputJson: string
}

/**
 * Runs ONE swarm agent.
 *
 * The agent's context is built from scratch: its own system prompt, its scope's
 * file map, what its upstream dependencies produced, and the shared progress
 * document. It never sees the orchestrator's conversation, which is what keeps
 * the swarm usable on a codebase far larger than one context window.
 *
 * Three things are enforced here rather than requested in the prompt:
 *   • the TOOL ALLOWLIST — a call outside it is refused, not executed;
 *   • the WRITE SCOPE — a write outside the agent's subtree is refused;
 *   • the STEP CEILING — exhausting it reports `failed` with partial work, never
 *     a fabricated success.
 */
export class AgentRunner {
  private readonly filesRead = new Set<string>()
  private readonly filesWritten = new Set<string>()
  private lastFingerprint = ''
  private streak = 0
  private steps = 0

  constructor(
    private readonly agent: SwarmAgent,
    private readonly deps: AgentRunnerDeps
  ) {}

  async run(signal: AbortSignal): Promise<AgentOutcome> {
    const { deps, agent } = this
    const toolDefs = this.allowedToolDefs()
    if (toolDefs.length === 0) {
      return { status: 'failed', summary: '', error: 'no tools available for this agent (empty allowlist)' }
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: agentSystemPrompt(agent, deps.root, deps.goal) },
      {
        role: 'user',
        content: agentTaskPrompt({
          agent,
          scopeBrief: deps.scopeBrief,
          upstream: deps.upstream,
          docDigest: deps.docDigest
        })
      },
      // A resumed agent gets its continuation context as a SEPARATE turn, after
      // the original task. Folding it into the task prompt would make the new
      // instruction read as part of the original brief, which is exactly the
      // ambiguity that makes a resumed agent redo work it already finished.
      ...(deps.resumeBrief ? [{ role: 'user' as const, content: deps.resumeBrief }] : [])
    ]

    for (let step = 0; step < deps.maxSteps; step++) {
      if (signal.aborted) return { status: 'failed', summary: '', error: 'swarm cancelled' }

      this.injectGuidance(messages)
      this.injectAwareness(messages)

      let turn: { text: string; reasoning: string; calls: PendingCall[] }
      try {
        turn = await this.streamTurn(messages, toolDefs, signal)
      } catch (err) {
        const message = errorMessage(err)
        this.trace('notice', `turn failed: ${message}`)
        return { status: 'failed', summary: '', error: message }
      }

      this.steps++
      deps.onStep(this.steps)

      const calls = turn.calls.map((c) => ({ id: c.id, name: c.name, input: parseInput(c.inputJson) }))
      messages.push({
        role: 'assistant',
        content: turn.text,
        ...(calls.length > 0 ? { toolUses: calls } : {}),
        ...(turn.reasoning ? { reasoning: turn.reasoning } : {})
      })

      if (turn.text.trim()) this.trace('text', turn.text.trim())

      // No tool calls = the agent is reporting. That is the ONLY completion path.
      if (calls.length === 0) {
        const summary = turn.text.trim()
        if (!summary) {
          return { status: 'failed', summary: '', error: 'stopped without reporting anything' }
        }
        deps.onActivity('reported')
        return { status: 'done', summary }
      }

      const results: ToolResultPayload[] = []
      for (const call of calls) {
        if (signal.aborted) return { status: 'failed', summary: '', error: 'swarm cancelled' }
        const result = await this.dispatch(call, signal)
        results.push({
          toolUseId: call.id,
          content: compact(result.text),
          isError: result.isError,
          ...(result.images?.length ? { images: result.images } : {})
        })
      }
      messages.push({ role: 'user', content: '', toolResults: results })
      deps.onFiles([...this.filesRead], [...this.filesWritten])
    }

    return {
      status: 'failed',
      summary: '',
      error: `hit the ${deps.maxSteps}-step ceiling before finishing — partial work only`
    }
  }

  // ── provider turn ─────────────────────────────────────────────────────────
  private async streamTurn(
    messages: ChatMessage[],
    toolDefs: ToolDefinition[],
    signal: AbortSignal
  ): Promise<{ text: string; reasoning: string; calls: PendingCall[] }> {
    const pending: PendingCall[] = []
    const artifacts = new Map<string, { state: ArtifactStreamState; docId: string }>()
    let text = ''
    let reasoning = ''
    let thoughtBuf = ''
    const opts = this.deps.modelOptions?.(this.agent)

    // `finally` so an aborted or failed stream still SEALS the documents this
    // step opened. Without it a throw (provider `error` event, cancellation)
    // skipped the sweep below and the agent's render area kept a document stuck
    // at `done: false` — a spinner that never resolved.
    try {
      for await (const ev of this.deps.provider.stream(messages, toolDefs, signal, opts)) {
        if (signal.aborted) break
        if (ev.type === 'text' && ev.text) {
          text += ev.text
        } else if (ev.type === 'reasoning' && ev.text) {
          reasoning += ev.text
          thoughtBuf += ev.text
          // Flush in chunks so the UI shows thinking progressively, but do NOT
          // trim the chunk: the drill-in re-joins consecutive `thought` entries
          // back into one block, and trimming each 240-char slice would drop the
          // space at the split point and mash the two words together.
          if (thoughtBuf.length > 240) {
            this.trace('thought', thoughtBuf)
            thoughtBuf = ''
          }
        } else if (ev.type === 'tool_use') {
          pending.push({ id: ev.toolId ?? `t${pending.length}`, name: ev.toolName ?? '', inputJson: '' })
        } else if (ev.type === 'tool_input') {
          // Route by tool id: providers interleave parallel tool-call inputs, and
          // appending to "the last one" cross-contaminates their arguments.
          const cur = ev.toolId ? (pending.find((p) => p.id === ev.toolId) ?? pending.at(-1)) : pending.at(-1)
          if (cur && ev.inputJson) {
            cur.inputJson += ev.inputJson
            if (cur.name === ARTIFACT_TOOL) this.streamDocument(cur, artifacts)
          }
        } else if (ev.type === 'usage' && ev.usage) {
          this.deps.onUsage(ev.usage)
        } else if (ev.type === 'notice') {
          if (ev.message) this.trace('notice', ev.message)
        } else if (ev.type === 'error') {
          throw new Error(ev.message ?? 'provider stream error')
        }
      }
    } finally {
      // Final flush of the trailing reasoning. Untrimmed for the same reason as
      // the mid-stream flush — the fold trims the merged whole for display.
      if (thoughtBuf.trim()) this.trace('thought', thoughtBuf)
      for (const { docId } of artifacts.values()) this.deps.onDocClose(docId)
    }
    return { text, reasoning, calls: pending }
  }

  /** Stream a `render_document` call into this agent's own render area. */
  private streamDocument(call: PendingCall, artifacts: Map<string, { state: ArtifactStreamState; docId: string }>): void {
    let entry = artifacts.get(call.id)
    if (!entry) {
      entry = { state: newArtifactStreamState(), docId: `${this.agent.id}:${randomUUID().slice(0, 8)}` }
      artifacts.set(call.id, entry)
    }
    for (const step of artifactStreamAdvance(entry.state, call.inputJson)) {
      if (step.kind === 'open') this.deps.onDocOpen(entry.docId, step.artifactKind, step.title)
      else this.deps.onDocDelta(entry.docId, step.text)
    }
  }

  // ── tool dispatch ─────────────────────────────────────────────────────────
  /**
   * Execute one tool call under this agent's isolation rules. Every refusal is
   * returned to the model as a tool error (so it can adapt) rather than thrown.
   */
  private async dispatch(
    call: { id: string; name: string; input: Record<string, unknown> },
    signal: AbortSignal
  ): Promise<ToolResult> {
    const { agent, deps } = this

    // 1. Allowlist. The model is only shown its own tools, so reaching here means
    //    it invented or misremembered a name.
    if (!agent.tools.includes(call.name)) {
      return {
        text:
          `Refused: \`${call.name}\` is not one of your tools. You have: ${agent.tools.join(', ')}. ` +
          'If the task needs something else, record that with swarm_note and stop.',
        isError: true
      }
    }
    if (!deps.tools.has(call.name)) {
      return { text: `Refused: \`${call.name}\` is not registered in this build.`, isError: true }
    }
    if (call.input[PARSE_ERROR_KEY]) {
      return { text: `Tool ${call.name}: arguments were not valid JSON. Re-issue the call with a well-formed object.`, isError: true }
    }

    // 2. Loop guard: the same call repeated means the agent is stuck.
    //
    // The shared detector counts IDENTICAL attempts across the whole task,
    // so a loop that spans several steps (a stale write refused, then the
    // same write attempted again under a different tool) is caught too — not
    // just three consecutive identical calls.
    const fingerprint = `${call.name}:${JSON.stringify(call.input)}`
    if (fingerprint === this.lastFingerprint) this.streak++
    else {
      this.lastFingerprint = fingerprint
      this.streak = 1
    }
    if (this.streak >= LOOP_STREAK) {
      // The inline guard fires on the THIRD identical call, so the shared
      // detector only ever saw two attempts and never blocked. The workspace
      // was therefore never marked blocked, and the owner was never told —
      // the pipeline would happily review and promote a looping agent's work.
      const reason = `You called \`${call.name}\` with identical arguments ${LOOP_STREAK} times. Change approach or report what you have.`
      deps.onBlocked?.(
        agent.id,
        `Blocked: ${reason} The agent repeated one operation ${LOOP_STREAK} times without making progress.`
      )
      return {
        text: `Refused: ${reason}`,
        isError: true
      }
    }

    // 3. Write scope: a SOURCE write outside the agent's subtree is refused,
    //    because the agent that owns that subtree may be editing it right now.
    //    Document tools are exempt: they write into the workspace's own artifacts
    //    area rather than project source, so scoping them would make the `docs`
    //    capability unusable for any agent narrower than the whole project.
    const paths = extractPaths(call.input)
    if (isScopedWriteTool(call.name)) {
      const outside = paths.filter((p) => !inScope(p, agent.scope))
      if (outside.length > 0) {
        return {
          text:
            `Refused: \`${outside.join(', ')}\` is outside your scope \`${agent.scope}\`. ` +
            'Another agent owns it. Record what needs to change there with swarm_note instead.',
          isError: true
        }
      }
    }

    deps.onActivity(describeCall(call.name, call.input), call.name)
    this.trace('tool', describeCall(call.name, call.input), call.name)

    const input = {
      ...stripInternal(call.input),
      // Trusted, runtime-injected context. Stripping model-supplied `__` keys
      // first means a model cannot forge its own identity or widen its scope.
      __workspace: 'code',
      // The scope must be PER AGENT, not per run. Every agent in a run
      // shares the run id — but each agent now works in its OWN worktree, so
      // the same relative path is a DIFFERENT file for each of them. With a
      // shared scope, one agent's read overwrote another's recorded revision
      // for that path, and the second agent's write was refused as stale
      // even though its own file had never changed.
      __scope: `${this.agent.runId}:${this.agent.id}`,
      __subAgentId: this.agent.id,
      __taskId: this.agent.runId,
      __swarmAgentId: this.agent.id,
      __swarmRunId: this.agent.runId
    }

    let last: ToolResult = { text: `Tool ${call.name} did not run`, isError: true }
    for (let attempt = 0; attempt <= TOOL_RETRIES; attempt++) {
      if (signal.aborted) return { text: `Tool ${call.name} aborted`, isError: true }
      last = await deps.tools.execute(call.name, input, signal)
      if (!last.isError) break
      if (!isTransient(last.text)) break // a logical error goes to the model to adapt
      await delay(300 * (attempt + 1))
    }

    // 4. The shared loop detector.
    //
    // A STRUCTURED refusal (a stale write, a scope violation) repeated is a
    // loop the inline streak check cannot see, because the agent's arguments
    // change slightly each time it retries — so the "identical arguments"
    // streak never trips, while the agent burns the whole run on it.
    //
    // A generic failure ("the command exited 1") is NOT counted: the model may
    // legitimately retry a test that fails for a different reason each time.
    const detector = deps.loopDetector
    const kind = loopKindOf(last.code)
    if (detector) {
      const target = loopTargetOf(call.name, call.input)
      if (kind && target) {
        const verdict = detector.record({
          kind,
          target,
          fingerprint,
          taskId: agent.id,
          at: Date.now()
        })
        if (verdict.blocked) {
          const reason = verdict.message ?? 'This agent is repeating the same failing operation.'
          deps.onBlocked?.(agent.id, reason)
          return {
            text:
              `Refused: ${reason} Stop retrying this operation — record what you have with swarm_note ` +
              'and report, so the change can be reconciled by the integration owner.',
            isError: true
          }
        }
      } else if (!last.isError) {
        // A success clears the counter for the target. The kind is the one
        // that was actually recorded — the hardcoded 'patch_rejected' never
        // matched, so a task that failed twice, succeeded, then hit the same
        // failure once more was blocked even though it had made progress.
        detector.recordSuccess(agent.id, kind ?? 'patch_rejected', target ?? call.name)
      }
    }

    // 5. Record evidence from what ACTUALLY succeeded, never from the model's prose.
    if (!last.isError) {
      if (isWriteTool(call.name)) for (const p of paths) this.filesWritten.add(p)
      else if (isReadTool(call.name)) for (const p of paths) this.filesRead.add(p)
    }
    this.trace('result', compact(last.text).slice(0, 400), call.name, last.isError)
    deps.onActivity(last.isError ? `failed: ${call.name}` : `finished ${call.name}`)
    return last
  }

  // ── context injections ────────────────────────────────────────────────────
  private injectGuidance(messages: ChatMessage[]): void {
    const queued = this.deps.guidance(this.agent.id)
    if (queued.length === 0) return
    const text = queued.join('\n')
    this.trace('notice', `guidance: ${text}`)
    messages.push({ role: 'user', content: `[operator guidance — follow this now]\n${text}` })
  }

  private injectAwareness(messages: ChatMessage[]): void {
    const fresh = this.deps.awareness(this.agent.id, this.agent.docCursor)
    if (!fresh) return
    this.deps.onCursor(fresh.rev)
    if (!fresh.text) return
    this.trace('awareness', fresh.text)
    messages.push({ role: 'user', content: fresh.text })
  }

  /**
   * The tool schemas this agent may see — its allowlist, intersected with the
   * registry's `code`-workspace catalog.
   *
   * The filter is {@link isToolAllowed}, NOT a bare `includes`. BrowserOS's
   * driving tools are registered only AFTER `browser_engine_start` runs, so they
   * cannot be in the allowlist snapshot taken at dispatch; a strict name filter
   * therefore hid them from the model's schema entirely, and a browser-capable
   * agent was told the browser was up while seeing no way to drive it. The
   * predicate is the same one the executor enforces, so what is SHOWN and what
   * is ALLOWED stay in agreement by construction.
   */
  private allowedToolDefs(): ToolDefinition[] {
    const catalog = this.deps.tools.listFor('code') as ToolDefinition[]
    return catalog.filter((d) => isToolAllowed(d.function?.name ?? '', this.agent.tools))
  }

  private trace(kind: SwarmTraceEntry['kind'], text: string, tool?: string, isError?: boolean): void {
    this.deps.onTrace({
      id: randomUUID(),
      at: Date.now(),
      kind,
      text,
      ...(tool ? { tool } : {}),
      ...(isError !== undefined ? { isError } : {})
    })
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────
const PARSE_ERROR_KEY = '__parseError'

/**
 * The loop-detector kind for a structured tool failure code.
 *
 * Only the codes where repeating the SAME call cannot succeed are mapped.
 * Everything else is the model's to interpret.
 */
function loopKindOf(
  code: string | undefined
): 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer' | undefined {
  switch (code) {
    case 'STALE_REVISION':
      return 'stale_revision'
    case 'FILE_SCOPE_VIOLATION':
      return 'scope_violation'
    default:
      return undefined
  }
}

/**
 * The file a tool call targeted — the thing the loop detector counts per.
 */
function loopTargetOf(_toolName: string, input: Record<string, unknown>): string | undefined {
  if (typeof input.path === 'string' && input.path) return input.path
  if (Array.isArray(input.paths)) {
    const first = input.paths.find((p) => typeof p === 'string')
    if (typeof first === 'string' && first) return first
  }
  return undefined
}
/** Tools that mutate PROJECT SOURCE — confined to the agent's own subtree. */
const SCOPED_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'edit_many'])
/** Every tool whose success means a file exists because of this agent. */
const WRITE_TOOLS = new Set([...SCOPED_WRITE_TOOLS, 'create_pdf', 'create_docx'])
const READ_TOOLS = new Set(['read_file', 'read_document', 'list_dir', 'search_files'])
const PATH_KEYS = ['path', 'paths', 'file', 'files']

function isScopedWriteTool(name: string): boolean {
  return SCOPED_WRITE_TOOLS.has(name)
}

function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.has(name)
}

function isReadTool(name: string): boolean {
  return READ_TOOLS.has(name)
}

/** Every repo-relative path referenced by a tool input (single or batch). */
export function extractPaths(input: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const key of PATH_KEYS) {
    const v = input[key]
    if (typeof v === 'string' && v.trim()) out.push(normalizeScope(v.trim()))
    else if (Array.isArray(v)) for (const it of v) if (typeof it === 'string' && it.trim()) out.push(normalizeScope(it.trim()))
  }
  // `edit_many` carries its file set as `edits: [{path, …}]` — harvest each
  // entry's path so batched edits join the touched-file trail like single edits.
  const edits = input['edits']
  if (Array.isArray(edits)) {
    for (const e of edits) {
      const p = (e as Record<string, unknown> | null)?.['path']
      if (typeof p === 'string' && p.trim()) out.push(normalizeScope(p.trim()))
    }
  }
  return [...new Set(out)]
}

function stripInternal(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) if (!k.startsWith('__')) out[k] = v
  return out
}

function parseInput(json: string): Record<string, unknown> {
  if (!json.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(json)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch (err) {
    // Marked rather than discarded: `dispatch` turns the sentinel into a tool
    // error telling the model to re-issue well-formed arguments, and the parse
    // failure itself is still counted so a model that does this constantly is
    // visible instead of looking like a clean refusal loop.
    swallow(err, 'swarm.tool_args_unparseable')
    return { [PARSE_ERROR_KEY]: true }
  }
}

function describeCall(name: string, input: Record<string, unknown>): string {
  const target =
    typeof input.path === 'string'
      ? input.path
      : typeof input.query === 'string'
        ? input.query
        : typeof input.command === 'string'
          ? input.command
          : typeof input.url === 'string'
            ? input.url
            : typeof input.title === 'string'
              ? input.title
              : ''
  const label = name.replace(/_/g, ' ')
  return target ? `${label}: ${clip(String(target), 90)}` : label
}

/**
 * Redact secret-shaped substrings BEFORE truncating. A tool result can surface a
 * real credential out of a .env or an environment dump, and that text flows into
 * the summary the orchestrator reads — this is the last choke point.
 */
function compact(text: string): string {
  const safe = redactSecretsInText(text ?? '')
  return safe.length > MAX_TOOL_RESULT_CHARS ? `${safe.slice(0, MAX_TOOL_RESULT_CHARS)}\n… [truncated]` : safe
}

function isTransient(text: string): boolean {
  return /timed out|timeout|ECONN|ETIMEDOUT|network|socket hang up|429|rate.?limit|temporarily/i.test(text || '')
}

function clip(s: string, max: number): string {
  const one = (s || '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export { log as swarmAgentLog }
