import { promises as fs } from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { WorkspaceId } from '@shared/types'
import type {
  OrchRun,
  OrchSlice,
  OrchEdge,
  OrchFinding,
  OrchState,
  OrchPhase,
  OrchEvent,
  OrchLogEntry,
  OrchLogLevel,
  OrchStartOptions,
  OrchLock,
  FindingSeverity,
  FindingStatus,
  SliceStatus
} from '@shared/orchestration'
import { createLogger } from '@shared/logger'
import type {
  IEventBus,
  IOrchestrationService,
  ISubAgentService,
  SubAgentSpec,
  SubAgentRunResult,
  ArtifactPersistence
} from '../contracts'
import type { OrchestrationPersistence } from '../db/repositories/OrchestrationRepository'

const log = createLogger('orchestration')
const execFileAsync = promisify(execFile)

/** Directories never worth scanning (build output, deps, vcs, caches). */
const IGNORE_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'out', 'build', 'coverage',
  '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', '.turbo',
  '.gradle', 'target', 'vendor', '.idea', '.vscode', 'bin', 'obj'
])

/** Source extensions we count + scan. Everything else contributes to file
 *  counts only when it's a small text file, never to the LOC / grep passes. */
const SOURCE_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java',
  '.kt', '.rb', '.php', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.swift',
  '.vue', '.svelte', '.scala', '.sql', '.sh', '.css', '.scss', '.json', '.md'
])

/** How many leading path segments define a slice (module boundary). */
const SLICE_DEPTH = 3
/** Guardrails so a giant tree can't hang the scan. */
const MAX_FILES = 20_000
const MAX_READ_BYTES = 512 * 1024
const LARGE_FILE_LOC = 800
const MAX_FINDINGS = 400
/** How many slices the LLM waves fan out over (largest by fan-in / LOC). */
const DEEP_SLICE_CAP = 8
/** Max findings the fix wave will attempt (highest-severity first). */
const FIX_FINDING_CAP = 16
/** Max fix→verify iterations before freezing a chain and escalating. */
const MAX_VERIFY_ROUNDS = 2

interface ScanFile {
  rel: string
  slice: string
  loc: number
  size: number
  /** Import specifiers found in this file (folded into the single read pass so
   *  buildEdges never re-reads the file). Empty for non-importable extensions. */
  imports: string[]
}

/** A deterministic finding discovered during the single scan pass (so
 *  deriveFindings never re-reads files). */
interface FindingSeed {
  sliceId: string
  severity: FindingSeverity
  category: string
  title: string
  file: string
  line?: number
}

/** Cached deterministic scan for one (repo-fingerprint + goal-terms) key, so a
 *  re-run over an unchanged repo with the same goal skips the whole file read
 *  pass. In-memory (per session); cheap slice/edge rebuild still runs. */
interface ScanCache {
  key: string
  files: ScanFile[]
  seeds: FindingSeed[]
}

/**
 * Runs the multi-agent wave pipeline over a project without ever holding the
 * whole tree in one context. Phase 0 is a deterministic filesystem scan
 * (files → slices → dependency edges → heuristic findings); the optional deep
 * waves delegate mapping/analysis to isolated subagents via SubAgentService.
 * All progress streams as `orchestration:event`; the durable knowledge base
 * lives in SQL so `state()` survives a restart.
 */
export class OrchestrationService implements IOrchestrationService {
  private run: OrchRun | null = null
  private slices: OrchSlice[] = []
  private edges: OrchEdge[] = []
  private findings: OrchFinding[] = []
  private locks: OrchLock[] = []
  private logLines: OrchLogEntry[] = []
  private controller: AbortController | null = null
  private hydrated = false
  /** Detected project commands used verbatim by fixer/verifier subagents. */
  private commands: ProjectCommands = {}

  /** Whether the current run's root is a git work tree (probed at start). */
  private isGitRepo = false

  /** Short repo fingerprint for THIS run — namespaces contract artifacts so a
   *  fixer never reads a stale contract written for a different repo state. */
  private runFingerprint = 'nofp'

  /** In-memory deterministic-scan cache (skip re-reading an unchanged repo). */
  private scanCache: ScanCache | null = null

  /** Wall-clock when the current phase began (for phase-duration observability). */
  private phaseStartedAt = 0

  /** Parent ReAct task that launched this run via `run_swarm` (if any). Subagent
   *  waves are budgeted against THIS id so repeated run_swarm calls from one
   *  parent share a single per-task spawn budget instead of each getting a fresh
   *  one keyed by the throwaway run id. */
  private swarmParentTaskId: string | null = null

  constructor(
    private readonly bus: IEventBus,
    private readonly getCwd: () => string,
    private readonly subagents: ISubAgentService,
    private readonly store?: OrchestrationPersistence | null,
    /** Shared artifact store — mappers write `contract:<slice>` here and
     *  dependent fixers read the upstream contract. Optional (no db → no-op). */
    private readonly artifacts?: ArtifactPersistence | null
  ) {}

  // ── public API ──────────────────────────────────────────────────────────
  /** UI entry point: kicks the pipeline off the caller's stack and returns the
   *  run header immediately so the Swarm view can stream into it. */
  async start(goal: string, opts?: OrchStartOptions): Promise<OrchRun> {
    const { run, flags, signal } = this.begin(goal, opts)
    // §2.19: a UI-initiated swarm run must attribute its subagent `agent:event`s
    // to a BINDABLE chat task id, not the throwaway run id. Mint one here — the
    // same id space `ChatService` mints (randomUUID) — and thread it as the
    // subagent `parentTaskId` (via `swarmParentTaskId`, consumed by `safeBatch`),
    // so every subagent event this run emits keys to a task the UI can bind to
    // instead of `run.id`, which no chat task corresponds to. `begin()` reset it
    // to null, so set it AFTER begin — mirroring how `orchestrate()` supplies
    // its real parentTaskId. Also unifies the subagent budget under this key.
    this.swarmParentTaskId = randomUUID()
    void this.runGuarded(run, flags, signal)
    return run
  }

  /** Agent entry point: run the whole pipeline to completion under the parent
   *  agent's abort signal and return the compiled report for its tool_result.
   *  The Code workspace agent is the orchestrator; the swarm is its tool. */
  async orchestrate(goal: string, opts: OrchStartOptions | undefined, parentSignal: AbortSignal, parentTaskId?: string): Promise<string> {
    if (parentSignal.aborted) return 'Swarm not started — task was cancelled.'
    const { run, flags } = this.begin(goal, opts)
    // Budget this run's subagent waves against the parent ReAct task (set after
    // begin(), which reset it to null).
    this.swarmParentTaskId = parentTaskId && parentTaskId.trim() ? parentTaskId : null
    const ctl = this.controller!
    const onAbort = (): void => ctl.abort()
    parentSignal.addEventListener('abort', onAbort, { once: true })
    try {
      await this.runGuarded(run, flags, ctl.signal)
    } finally {
      parentSignal.removeEventListener('abort', onAbort)
    }
    return this.renderAgentSummary(run)
  }

  /** Shared setup: supersede any in-flight run, reset state, mint the run. */
  private begin(
    goal: string,
    opts?: OrchStartOptions
  ): { run: OrchRun; flags: { deep: boolean; fix: boolean; commit: boolean }; signal: AbortSignal } {
    this.cancel() // supersede any in-flight run
    const root = this.getCwd()
    const now = Date.now()
    const run: OrchRun = {
      id: `orch_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      workspace: 'code',
      root,
      goal: (goal || '').trim() || 'General health audit',
      phase: 'bootstrap',
      totalFiles: 0,
      totalLoc: 0,
      sliceCount: 0,
      findingCount: 0,
      createdAt: now,
      updatedAt: now
    }
    this.run = run
    this.slices = []
    this.edges = []
    this.findings = []
    this.locks = []
    this.logLines = []
    this.commands = {}
    this.isGitRepo = false
    // Default: UI-initiated runs have no parent task, so waves budget against
    // the run id. The agent path (orchestrate) overrides this right after.
    this.swarmParentTaskId = null
    this.phaseStartedAt = 0
    this.hydrated = true
    this.controller = new AbortController()

    this.emit({ type: 'run', run })
    this.store?.saveRun(run)

    // `commit` implies `fix` implies `deep`: mapping/analysis prime the
    // subagents' context before they edit, and commits stamp each fix.
    const commit = Boolean(opts?.commit)
    const fix = commit || Boolean(opts?.fix)
    const deep = fix || Boolean(opts?.deep)
    return { run, flags: { deep, fix, commit }, signal: this.controller.signal }
  }

  /** Run the pipeline with uniform error handling (never rejects). */
  private async runGuarded(
    run: OrchRun,
    flags: { deep: boolean; fix: boolean; commit: boolean },
    signal: AbortSignal
  ): Promise<void> {
    try {
      await this.pipeline(run, flags, signal)
    } catch (err) {
      // If this run was superseded (cancel() + begin() created a new run),
      // don't mutate the new run's state with this old run's error.
      if (this.run?.id !== run.id) return
      log.error('pipeline failed', err)
      this.setPhase('error', errorMessage(err), 'error')
      this.emit({ type: 'done', runId: run.id, phase: 'error' })
    }
  }

  /** Compact, agent-facing summary of a finished run for the tool_result. */
  private renderAgentSummary(run: OrchRun): string {
    if (run.phase === 'cancelled') return 'Swarm run was cancelled.'
    const fixed = this.findings.filter((f) => f.status === 'fixed' || f.status === 'verified').length
    const open = this.findings.filter((f) => f.status === 'open' || f.status === 'blocked').length
    const head =
      `Swarm ${run.phase === 'error' ? 'errored' : 'complete'} — scanned ${run.totalFiles} files ` +
      `across ${run.sliceCount} slices (${this.edges.length} edges); ` +
      `${this.findings.length} findings (${fixed} fixed/verified, ${open} open).`
    return `${head}\n\n${run.report ?? ''}`.trim()
  }

  cancel(): void {
    if (this.controller && !this.controller.signal.aborted) {
      this.controller.abort()
      if (this.run && !isTerminal(this.run.phase)) {
        this.log('warn', 'Run cancelled by user.')
        this.setPhase('cancelled')
        this.emit({ type: 'done', runId: this.run.id, phase: 'cancelled' })
      }
    }
    this.controller = null
  }

  state(): OrchState {
    this.hydrate()
    return {
      run: this.run,
      slices: this.slices,
      findings: this.findings,
      edges: this.edges,
      locks: this.locks,
      log: this.logLines.slice(-200)
    }
  }

  clear(): void {
    this.cancel()
    this.run = null
    this.slices = []
    this.edges = []
    this.findings = []
    this.locks = []
    this.logLines = []
    this.scanCache = null
    this.store?.clearAll()
  }

  // ── pipeline ──────────────────────────────────────────────────────────────
  private async pipeline(
    run: OrchRun,
    opts: { deep: boolean; fix: boolean; commit: boolean },
    signal: AbortSignal
  ): Promise<void> {
    const { deep, fix, commit } = opts
    // Phase 0 — deterministic bootstrap. Fingerprint the repo so contracts are
    // namespaced to this state and an unchanged re-run can reuse the scan.
    const fp = await getFingerprint(run.root, signal)
    this.runFingerprint = fp ?? 'nofp'
    const terms = goalTerms(run.goal)
    const aliases = await loadTsconfigAliases(run.root)
    const cacheKey = fp ? `${fp}::${terms.join(',')}` : ''

    let files: ScanFile[]
    let seeds: FindingSeed[]
    if (cacheKey && this.scanCache && this.scanCache.key === cacheKey) {
      this.log('info', 'Repo unchanged since last scan — reusing cached file map + findings.')
      files = this.scanCache.files
      seeds = this.scanCache.seeds
    } else {
      this.log('info', `Scanning ${run.root} …`)
      const scanned = await this.scan(run.root, terms, signal)
      if (signal.aborted) return
      files = scanned.files
      seeds = scanned.seeds
      if (cacheKey) this.scanCache = { key: cacheKey, files, seeds }
    }
    this.buildSlices(files)
    this.buildEdges(files, aliases)
    if (signal.aborted) return
    this.log('success', `Mapped ${run.totalFiles} files → ${this.slices.length} slices, ${this.edges.length} dependency edges.`)

    // Detect the project's own test/build/lint commands so the fix/verify waves
    // run the RIGHT thing instead of guessing (design doc: fixers run the
    // slice's tests; verifiers gate on the real suite).
    this.commands = await detectProjectCommands(run.root)
    const cmdSummary = describeCommands(this.commands)
    if (cmdSummary) this.log('info', `Detected project commands — ${cmdSummary}.`)

    // Probe once whether commits are even possible for this root.
    if (commit) {
      this.isGitRepo = await isGitWorkTree(run.root)
      if (!this.isGitRepo) this.log('warn', 'Commit requested but the project root is not a git work tree — skipping commits.')
    }

    // Phase 2 (deterministic) — heuristic findings from the scan seeds.
    this.setPhase('analysis', 'Deriving heuristic findings…')
    this.deriveFindings(run, seeds)
    if (signal.aborted) return
    // Deterministic analysis is complete for every slice — reflect that in the
    // UI so shallow runs don't leave slices stuck on "pending".
    for (const s of this.slices) if (s.status === 'pending') this.setSliceStatus(s.id, 'done')
    this.persistAll()

    if (!deep) {
      this.setPhase('report')
      run.report = this.compileReport(run)
      this.finishRun(run, 'done')
      return
    }

    // Phase 1 — mapping wave (isolated subagents summarise their slice).
    this.setPhase('mapping', 'Delegating slice mapping to subagents…')
    const targets = await this.selectDeepSlices(run.root, DEEP_SLICE_CAP, signal)
    for (const s of targets) this.setSliceStatus(s.id, 'mapping')
    const mapAgg = await this.safeBatch(run, this.mapperSpecs(run, targets), signal)
    if (signal.aborted) return
    for (const s of targets) this.setSliceStatus(s.id, 'done', 'Mapped by subagent wave.')
    if (mapAgg) this.log('success', `Mapping wave complete (${targets.length} slices).`)

    // Phase 2 — analysis wave (find issues against the goal).
    this.setPhase('analysis', 'Delegating analysis to subagents…')
    const report = await this.safeBatch(run, this.analyzerSpecs(run, targets), signal)
    if (signal.aborted) return

    let fixNarrative = ''
    if (fix) {
      // Phase 3 + 4 — fix/verify loop (bounded). Fixers edit code under file
      // locks scheduled contract-first; verification runs the real suite once.
      fixNarrative = await this.fixVerifyLoop(run, commit, signal)
      if (signal.aborted) return
      // Phase 4.5 — Reviewer: a read-only second-opinion pass over the diff that
      // catches contract breaks / scope creep / logic regressions tests miss.
      fixNarrative += await this.reviewWave(run, signal)
      if (signal.aborted) return
    }

    // Phase 5 — report.
    this.setPhase('report')
    run.report = [
      this.compileReport(run),
      report ? `\n## Subagent analysis\n${report}` : '',
      fixNarrative ? `\n## Fix / verify\n${fixNarrative}` : ''
    ].join('')
    this.finishRun(run, 'done')
  }

  // ── Phase 3 + 4: fix → verify loop ──────────────────────────────────────────
  private async fixVerifyLoop(run: OrchRun, commit: boolean, signal: AbortSignal): Promise<string> {
    const notes: string[] = []
    for (let round = 0; round < MAX_VERIFY_ROUNDS && !signal.aborted; round++) {
      const pending = this.actionableFindings()
      if (pending.length === 0) {
        if (round === 0) this.log('info', 'No actionable findings to fix.')
        break
      }
      this.setPhase('fixing', `Fix round ${round + 1}: ${pending.length} findings scheduled…`)
      const fixed = await this.fixWave(run, pending, commit, signal)
      notes.push(`Round ${round + 1}: attempted ${pending.length}, fixed ${fixed}.`)
      if (signal.aborted) break

      // Phase 4 — verify the chains we just touched.
      this.setPhase('verifying', 'Verifying changed dependency chains…')
      const regressions = await this.verifyWave(run, signal)
      if (regressions === 0) {
        notes.push(`Round ${round + 1}: verification green.`)
        break
      }
      notes.push(`Round ${round + 1}: ${regressions} regression(s) filed — looping.`)
      if (round === MAX_VERIFY_ROUNDS - 1) {
        this.log('warn', `Verification did not converge in ${MAX_VERIFY_ROUNDS} rounds — freezing remaining findings.`)
        this.freezeBlocked()
      }
    }
    return notes.join('\n')
  }

  /**
   * Run the fixing wave: schedule findings contract-first (highest fan-in
   * slices lead), in file-lock-disjoint batches so no two live fixers touch the
   * same file, delegating each finding to an isolated fixer subagent that
   * actually edits code and runs the slice's tests. Returns the count fixed.
   */
  private async fixWave(run: OrchRun, findings: OrchFinding[], commit: boolean, signal: AbortSignal): Promise<number> {
    const waves = this.scheduleFixWaves(findings)
    let fixed = 0
    for (const wave of waves) {
      if (signal.aborted) break
      // Acquire a write-lock on every file this wave will touch (rule 4).
      for (const f of wave) {
        this.setFindingStatus(f.id, 'fixing')
        this.setSliceStatus(f.sliceId, 'fixing')
        if (f.file) this.acquireLock(f.file, f.id, f.sliceId)
      }
      const { text: agg, results } = await this.safeBatchDetailed(run, wave.map((f) => this.fixerSpec(run, f)), signal)
      const byId = new Map(results.map((r) => [r.id, r]))
      // Compute the set of files actually changed on disk ONCE (before the
      // per-finding commits below alter git state), so we can tell a real fix
      // from a fixer that completed without editing anything.
      const changed = this.isGitRepo ? await this.gitChangedFiles(run.root, signal) : null
      for (const f of wave) {
        if (f.file) this.releaseLock(f.file)
        if (signal.aborted) { this.setFindingStatus(f.id, 'blocked'); continue }
        // Only mark `fixed` when there is EVIDENCE of an edit — either the
        // subagent recorded a write, or git shows the finding's file changed.
        // A fixer that returned without touching code is NOT a fix; mark it
        // blocked so it isn't re-attempted forever and isn't falsely closed.
        const didChange = this.fixerMadeChange(f, byId.get(f.id), changed)
        if (didChange) {
          this.setFindingStatus(f.id, 'fixed')
          fixed++
          this.log('success', `Fixed: ${trimLine(f.title)}${f.file ? ` (${f.file})` : ''}`)
          // Atomic per-finding commit so any single fix is revertable.
          if (commit && this.isGitRepo) await this.commitFinding(run, f, signal)
        } else {
          this.setFindingStatus(f.id, 'blocked')
          this.log('warn', `No change made for: ${trimLine(f.title)} — left unresolved (fixer made no edit).`)
        }
      }
      // Mark slices whose findings are all resolved as done.
      for (const s of new Set(wave.map((f) => f.sliceId))) this.settleSlice(s)
      if (agg) this.log('info', `Fixer wave (${wave.length}) reported back.`)
    }
    this.persistAll()
    return fixed
  }

  /** Whether a fixer subagent actually edited code for this finding. Prefers
   *  the git working-tree diff (authoritative); falls back to the subagent's
   *  own recorded writes when the root isn't a git repo. */
  private fixerMadeChange(
    f: OrchFinding,
    result: { status: 'completed' | 'failed'; filesTouched: string[] } | undefined,
    changed: Set<string> | null
  ): boolean {
    if (!result || result.status !== 'completed') return false
    if (changed) {
      if (!f.file) return changed.size > 0
      const target = normalizeRel(f.file)
      return changed.has(target) || [...changed].some((c) => c === target || c.endsWith(`/${target}`) || target.endsWith(`/${c}`))
    }
    return result.filesTouched.length > 0
  }

  /** Repo-relative paths with uncommitted changes (added/modified/untracked). */
  private async gitChangedFiles(root: string, signal: AbortSignal): Promise<Set<string>> {
    const set = new Set<string>()
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: root, timeout: 15_000, signal })
      for (const line of stdout.split('\n')) {
        // Porcelain lines are "XY <path>" (rename shows "old -> new").
        const raw = line.slice(3).trim()
        if (!raw) continue
        const p = raw.includes(' -> ') ? raw.split(' -> ').pop()!.trim() : raw
        set.add(normalizeRel(p.replace(/^"|"$/g, '')))
      }
    } catch { /* not a repo / git error — treat as no info */ }
    return set
  }

  /**
   * Stage the finding's file (or all changes when unknown) and commit it with
   * the finding id in the message, so the fix can be bisected/reverted in
   * isolation. Best-effort — a failure (nothing staged, hooks, etc.) is logged,
   * never fatal. `--no-verify` is deliberately NOT used, so repo hooks run.
   */
  private async commitFinding(run: OrchRun, f: OrchFinding, signal: AbortSignal): Promise<void> {
    const root = run.root
    // NEVER `git add -A`: staging the whole working tree would sweep other
    // fixers' edits (and the user's uncommitted work) into one finding's
    // supposedly-atomic commit, destroying per-fix isolation. If we don't know
    // the file, skip the commit rather than staging everything.
    if (!f.file) {
      this.log('info', `Commit skipped for "${trimLine(f.title)}" — no specific file to stage.`)
      return
    }
    // Pass the abort signal so a cancel kills in-flight git instead of running
    // the full add→diff→commit→rev-parse chain to completion.
    const opts = { cwd: root, timeout: 15_000, signal }
    try {
      await execFileAsync('git', ['add', '--', f.file], opts)
      // Nothing staged → the fixer made no on-disk change; skip cleanly.
      const { stdout: staged } = await execFileAsync('git', ['diff', '--cached', '--name-only', '--', f.file], opts)
      if (!staged.trim()) return
      const msg = `fix(swarm): ${trimLine(f.title)} [${f.id}]`
      await execFileAsync('git', ['commit', '-m', msg, '--', f.file], { ...opts, timeout: 20_000 })
      const { stdout: sha } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { ...opts, timeout: 10_000 })
      this.log('success', `Committed ${sha.trim()} — ${trimLine(f.title)}`)
    } catch (err) {
      this.log('warn', `Commit skipped for "${trimLine(f.title)}": ${errorMessage(err)}`)
    }
  }

  /**
   * Verify the dependency chains we just changed: one verifier per changed
   * slice runs the project's tests/build for its area and reports PASS/FAIL.
   * Reported failures become `regression` findings that feed the next fix
   * round. Returns the number of regressions filed.
   */
  private async verifyWave(run: OrchRun, signal: AbortSignal): Promise<number> {
    const changed = this.slices.filter((s) => this.findings.some((f) => f.sliceId === s.id && f.status === 'fixed'))
    if (changed.length === 0) return 0
    for (const s of changed) this.setSliceStatus(s.id, 'verifying')

    // Verify ONCE, deterministically: run the detected project command at the
    // repo root and read its exit code — instead of spawning N verifier
    // subagents that each re-run the whole suite and whose PASS/FAIL had to be
    // scraped out of free text. Collapses N full-suite runs → 1 and removes the
    // heuristic text parsing entirely.
    const cmd = this.commands.typecheck || this.commands.test || this.commands.build
    let ok = true
    let failOutput = ''
    if (cmd) {
      this.log('info', `Verifying with \`${cmd}\`…`)
      const check = await this.runCheck(run.root, cmd, signal)
      ok = check.ok
      failOutput = check.output
    } else {
      this.log('info', 'No project test/build/typecheck command detected — skipping deterministic verification.')
    }
    if (signal.aborted) return 0

    // A single global command can't isolate WHICH fix regressed, so a failure
    // is attributed to the whole changed set: reopen their fixed findings and
    // file ONE regression carrying the failing command output for the next
    // round's fixer. On success, promote every fixed finding to verified.
    for (const s of changed) {
      this.setSliceStatus(s.id, 'done')
      for (const f of this.findings.filter((x) => x.sliceId === s.id && x.status === 'fixed')) {
        this.setFindingStatus(f.id, ok ? 'verified' : 'open')
      }
    }
    let regressions = 0
    if (!ok) {
      regressions = 1
      this.addRegression(run, changed[0]!, `\`${cmd}\` failed after the fixes.\n${trimLine(failOutput)}`)
      this.log('warn', `Verification failed (\`${cmd}\`) — filed a regression.`)
    } else {
      this.log('success', cmd ? 'Verification green.' : 'No command to verify; treating fixes as applied.')
    }
    this.persistAll()
    return regressions
  }

  /** Run a project command once at the repo root; PASS = exit 0. Returns the
   *  captured output tail on failure so the regression finding is actionable. */
  private async runCheck(root: string, cmd: string, signal: AbortSignal): Promise<{ ok: boolean; output: string }> {
    const parts = cmd.split(/\s+/).filter(Boolean)
    const bin = parts[0]
    if (!bin) return { ok: true, output: '' }
    try {
      await execFileAsync(bin, parts.slice(1), {
        cwd: root,
        timeout: 600_000,
        signal,
        maxBuffer: 8 * 1024 * 1024
      })
      return { ok: true, output: '' }
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string }
      const out = `${e.stderr ?? ''}\n${e.stdout ?? ''}`.trim() || e.message || 'command failed'
      return { ok: false, output: out.slice(-800) }
    }
  }

  /**
   * Read-only Reviewer pass: one subagent inspects the uncommitted diff of the
   * fixed slices and flags contract breaks, scope creep, or logic/security
   * regressions the test suite wouldn't catch. Advisory — its report is folded
   * into the run report for the user rather than auto-filing findings (avoids
   * fragile text parsing). Returns a markdown section (or '').
   */
  private async reviewWave(run: OrchRun, signal: AbortSignal): Promise<string> {
    const changed = this.slices.filter((s) => this.findings.some((f) => f.sliceId === s.id && (f.status === 'fixed' || f.status === 'verified')))
    if (changed.length === 0) return ''
    this.log('info', 'Reviewing the changes (second-opinion pass)…')
    const report = await this.safeBatch(run, [this.reviewerSpec(run, changed)], signal)
    if (signal.aborted) return ''
    this.log(report ? 'success' : 'info', report ? 'Review complete.' : 'Review produced no notes.')
    return report ? `\n## Review (second opinion)\n${report}` : ''
  }

  private reviewerSpec(run: OrchRun, changed: OrchSlice[]): SubAgentSpec {
    const paths = changed.map((s) => s.path).slice(0, 12).join(', ')
    return {
      role: 'Change Reviewer',
      task:
        `Review the UNCOMMITTED code changes just made for the goal "${run.goal}". Run \`git diff\` (or read the ` +
        `changed files under: ${paths}) and check ONLY for: (1) a broken PUBLIC signature other modules import, ` +
        `(2) scope creep beyond the intended fixes, (3) an obvious logic or security regression a test suite might ` +
        `miss. Report a short bullet list of concrete concerns as \`- file:line — concern\`, or exactly ` +
        `"No concerns." when the diff looks safe. Do NOT modify any files.`,
      goal: run.goal,
      constraints: ['Read-only — no edits', 'Prefer `git diff` to see exactly what changed', 'Be concrete: file:line']
    }
  }

  // ── fix scheduling ──────────────────────────────────────────────────────────
  /** Highest-severity, still-open findings the fix wave will attempt. */
  private actionableFindings(): OrchFinding[] {
    const rank: Record<FindingSeverity, number> = { regression: 0, high: 1, medium: 2, low: 3, info: 4 }
    const fanInOf = (id: string): number => this.slices.find((s) => s.id === id)?.fanIn ?? 0
    return this.findings
      .filter((f) => (f.status === 'open') && (f.severity === 'regression' || f.severity === 'high' || f.severity === 'medium'))
      .sort((a, b) => rank[a.severity] - rank[b.severity] || fanInOf(b.sliceId) - fanInOf(a.sliceId))
      .slice(0, FIX_FINDING_CAP)
  }

  /**
   * Partition findings into ordered waves. Contract-first: findings in
   * higher-fan-in slices lead (their fix republishes the surface consumers
   * import). Within a wave, no two findings share a file (the lock invariant).
   */
  private scheduleFixWaves(findings: OrchFinding[]): OrchFinding[][] {
    const fanInOf = (id: string): number => this.slices.find((s) => s.id === id)?.fanIn ?? 0
    const ordered = [...findings].sort((a, b) => fanInOf(b.sliceId) - fanInOf(a.sliceId))
    const waves: OrchFinding[][] = []
    for (const f of ordered) {
      const key = f.file ?? f.id
      // Place into the first wave that doesn't already touch this file AND
      // doesn't span a lower fan-in tier before a higher one is settled.
      let placed = false
      for (const wave of waves) {
        if (wave.some((x) => (x.file ?? x.id) === key)) continue
        wave.push(f)
        placed = true
        break
      }
      if (!placed) waves.push([f])
    }
    return waves
  }

  private fixerSpec(run: OrchRun, f: OrchFinding): SubAgentSpec {
    const check = this.commands.typecheck || this.commands.test || this.commands.build
    const contracts = this.upstreamContracts(run, f.sliceId)
    return {
      id: f.id, // correlate the structured result back to this finding
      role: 'Code Fixer',
      task:
        `Fix this finding for the goal "${run.goal}": [${f.severity}] ${f.title}` +
        (f.file ? ` (in \`${f.file}\`${f.line ? `:${f.line}` : ''})` : '') +
        `. Make the minimal correct edit` +
        (check ? `, then run \`${check}\` to confirm nothing broke` : ', then confirm nothing obvious broke') +
        `. Do NOT change a public signature other slices import unless strictly necessary — if you must, note it explicitly.`,
      goal: run.goal,
      context: contracts || undefined,
      constraints: [
        f.file ? `You may only edit \`${f.file}\` and its direct tests.` : 'Keep the edit tightly scoped.',
        check ? `Verify with: ${check}` : 'Verify the change compiles/runs',
        contracts ? 'Honor the upstream contracts above — do not break what callers rely on.' : 'Keep public behavior stable.',
        'Report file:line of every change'
      ]
    }
  }

  /**
   * Assemble the contracts of the slices this one DEPENDS ON (edges src=slice),
   * read from the artifacts the mapping wave wrote. This is the "contract
   * compresses blast radius" idea (design doc §3.2): a fixer sees a few hundred
   * tokens of guarantees instead of the files it can't touch.
   */
  private upstreamContracts(run: OrchRun, sliceId: string): string {
    if (!this.artifacts) return ''
    const deps = this.edges.filter((e) => e.src === sliceId).map((e) => e.dst)
    const seen = new Set<string>()
    const parts: string[] = []
    for (const dst of deps) {
      if (seen.has(dst) || parts.length >= 5) continue
      seen.add(dst)
      const art = this.artifacts.get(run.workspace, contractName(this.runFingerprint, dst))
      if (art?.content?.trim()) {
        const name = this.slices.find((s) => s.id === dst)?.path ?? dst
        parts.push(`### Contract — ${name}\n${art.content.trim()}`)
      }
    }
    return parts.length ? `UPSTREAM CONTRACTS (modules you depend on — do not break these):\n\n${parts.join('\n\n')}` : ''
  }

  // ── lock table ────────────────────────────────────────────────────────────
  private acquireLock(file: string, holder: string, sliceId: string): void {
    if (this.locks.some((l) => l.file === file)) return
    const lock: OrchLock = { file, holder, sliceId, at: Date.now() }
    this.locks.push(lock)
    this.emit({ type: 'lock', runId: this.run!.id, lock })
  }

  private releaseLock(file: string): void {
    const before = this.locks.length
    this.locks = this.locks.filter((l) => l.file !== file)
    if (this.locks.length !== before) this.emit({ type: 'unlock', runId: this.run!.id, file })
  }

  private setFindingStatus(id: string, status: FindingStatus): void {
    const f = this.findings.find((x) => x.id === id)
    if (!f || f.status === status) return
    f.status = status
    this.emit({ type: 'finding', finding: f, runId: this.run!.id })
  }

  /** Mark a slice done once none of its findings are still being worked. */
  private settleSlice(sliceId: string): void {
    const busy = this.findings.some((f) => f.sliceId === sliceId && (f.status === 'fixing' || f.status === 'open'))
    if (!busy) this.setSliceStatus(sliceId, 'done')
  }

  private freezeBlocked(): void {
    for (const f of this.findings) {
      if (f.status === 'open' || f.status === 'fixing') this.setFindingStatus(f.id, 'blocked')
    }
  }

  private addRegression(run: OrchRun, s: OrchSlice, reason?: string): void {
    const finding: OrchFinding = {
      id: `reg_${randomUUID()}`,
      sliceId: s.id,
      severity: 'regression',
      category: 'regression',
      title: reason
        ? `Regression: ${trimLine(reason)}`
        : `Regression after fix in ${s.name} — re-fix required`,
      status: 'open'
    }
    this.findings.push(finding)
    this.emit({ type: 'finding', finding, runId: run.id })
  }

  // ── Phase 0: filesystem scan ───────────────────────────────────────────────
  private async scan(root: string, terms: string[], signal: AbortSignal): Promise<{ files: ScanFile[]; seeds: FindingSeed[] }> {
    // Phase 1: cheap directory walk collecting candidate file paths (no reads).
    const rels: string[] = []
    const walk = async (dir: string): Promise<void> => {
      if (signal.aborted || rels.length >= MAX_FILES) return
      let entries: import('node:fs').Dirent[]
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (signal.aborted || rels.length >= MAX_FILES) return
        if (e.name.startsWith('.') && e.name !== '.' && e.isDirectory()) continue
        const abs = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (IGNORE_DIRS.has(e.name)) continue
          await walk(abs)
        } else if (e.isFile()) {
          if (SOURCE_EXT.has(path.extname(e.name).toLowerCase())) rels.push(path.relative(root, abs))
        }
      }
    }
    await walk(root)

    // Phase 2: read each file ONCE with bounded concurrency, computing LOC,
    // imports, and finding seeds together — instead of the old three separate
    // full-tree read passes (scan→LOC, buildEdges→imports, deriveFindings→grep).
    const files: ScanFile[] = []
    const seeds: FindingSeed[] = []
    const CONCURRENCY = 12
    const SEED_CAP = MAX_FINDINGS * 3
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < rels.length && !signal.aborted) {
        const rel = rels[cursor++]!
        const abs = path.join(root, rel)
        const ext = path.extname(rel).toLowerCase()
        const slice = sliceKey(rel)
        const sliceId = slugify(slice)
        let size = 0
        let loc = 0
        let imports: string[] = []
        try {
          const stat = await fs.stat(abs)
          size = stat.size
          if (size <= MAX_READ_BYTES) {
            const content = await fs.readFile(abs, 'utf8')
            loc = countLines(content)
            if (IMPORTABLE.has(ext)) {
              imports = extractImports(content)
              if (seeds.length < SEED_CAP) collectSeeds(rel, sliceId, content, terms, seeds, SEED_CAP)
            }
          } else {
            loc = Math.round(size / 40) // estimate for very large files
          }
        } catch {
          continue
        }
        files.push({ rel, slice, loc, size, imports })
        if (loc > LARGE_FILE_LOC && seeds.length < SEED_CAP) {
          seeds.push({
            sliceId,
            severity: loc > 2000 ? 'high' : 'medium',
            category: 'complexity',
            title: `Large file — ${loc} LOC (consider splitting)`,
            file: rel
          })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rels.length) }, worker))
    return { files, seeds }
  }

  private buildSlices(files: ScanFile[]): void {
    const byKey = new Map<string, { fileCount: number; loc: number }>()
    let totalLoc = 0
    for (const f of files) {
      const agg = byKey.get(f.slice) ?? { fileCount: 0, loc: 0 }
      agg.fileCount++
      agg.loc += f.loc
      byKey.set(f.slice, agg)
      totalLoc += f.loc
    }
    const slices: OrchSlice[] = [...byKey.entries()]
      .map(([key, agg]) => ({
        id: slugify(key),
        name: sliceName(key),
        path: key,
        fileCount: agg.fileCount,
        loc: agg.loc,
        fanIn: 0,
        status: 'pending' as SliceStatus
      }))
      .sort((a, b) => b.loc - a.loc)
    this.slices = slices
    if (this.run) {
      this.run.totalFiles = files.length
      this.run.totalLoc = totalLoc
      this.run.sliceCount = slices.length
      this.run.updatedAt = Date.now()
    }
    for (const s of slices) this.emit({ type: 'slice', slice: s, runId: this.run!.id })
    if (this.run) this.emit({ type: 'run', run: this.run })
  }

  private buildEdges(files: ScanFile[], aliases: Record<string, string>): void {
    // Map every resolvable file path → its slice id, so an import edge between
    // files becomes a slice-level dependency edge (the scheduling DAG). Uses the
    // imports already captured in the single scan pass (no re-read).
    const fileToSlice = new Map<string, string>()
    for (const f of files) fileToSlice.set(normalizeRel(f.rel), slugify(f.slice))

    const weights = new Map<string, number>() // "src\u0000dst" → weight
    for (const f of files) {
      if (f.imports.length === 0) continue
      const srcSlice = slugify(f.slice)
      for (const spec of f.imports) {
        const targetRel = resolveImport(f.rel, spec, aliases)
        if (!targetRel) continue
        const dstSlice = matchSlice(targetRel, fileToSlice)
        if (!dstSlice || dstSlice === srcSlice) continue
        const key = `${srcSlice}\u0000${dstSlice}`
        weights.set(key, (weights.get(key) ?? 0) + 1)
      }
    }

    const edges: OrchEdge[] = [...weights.entries()].map(([k, weight]) => {
      const [src, dst] = k.split('\u0000')
      return { src: src!, dst: dst!, weight }
    })
    // Fan-in per slice = number of distinct dependents.
    const fanIn = new Map<string, number>()
    for (const e of edges) fanIn.set(e.dst, (fanIn.get(e.dst) ?? 0) + 1)
    for (const s of this.slices) {
      const fi = fanIn.get(s.id) ?? 0
      if (fi !== s.fanIn) {
        s.fanIn = fi
        this.emit({ type: 'slice', slice: s, runId: this.run!.id })
      }
    }
    this.slices.sort((a, b) => b.fanIn - a.fanIn || b.loc - a.loc)
    this.edges = edges
    for (const e of edges) this.emit({ type: 'edge', edge: e, runId: this.run!.id })
  }

  // ── Phase 2 (deterministic): heuristic findings ────────────────────────────
  private deriveFindings(run: OrchRun, seeds: FindingSeed[]): void {
    // Seeds were collected during the single scan pass (no re-read). Emit them
    // highest-severity first up to the cap so the most useful land within budget.
    const rank: Record<FindingSeverity, number> = { regression: 0, high: 1, medium: 2, low: 3, info: 4 }
    const ordered = [...seeds].sort((a, b) => rank[a.severity] - rank[b.severity])
    let added = 0
    for (const s of ordered) {
      if (added >= MAX_FINDINGS) break
      const finding: OrchFinding = { id: `f_${randomUUID()}`, status: 'open', ...s }
      this.findings.push(finding)
      this.emit({ type: 'finding', finding, runId: run.id })
      added++
    }
    run.findingCount = this.findings.length
    run.updatedAt = Date.now()
    this.emit({ type: 'run', run })
    this.log(added ? 'success' : 'info', `${added} findings from the deterministic pass.`)
  }

  // ── deep waves (delegated to subagents) ─────────────────────────────────────
  private mapperSpecs(run: OrchRun, slices: OrchSlice[]): SubAgentSpec[] {
    return slices.map((s) => ({
      role: 'Code Mapper',
      task:
        `Read the source files under \`${s.path}\` in this project (${s.fileCount} files, ~${s.loc} LOC). ` +
        `Then call \`write_artifact\` with the EXACT name "${contractName(this.runFingerprint, s.id)}" and a body that states, in ≤120 words: ` +
        `(1) the module's purpose, (2) its key exports / public surface, and (3) the invariants callers rely on ` +
        `(e.g. "getUser() must remain synchronous"). This contract is what dependent modules will read instead of ` +
        `your files. Do NOT modify any source files.`,
      goal: `Map the codebase for: ${run.goal}`,
      constraints: [
        `Only read files under ${s.path}`,
        `Write exactly one artifact named "${contractName(this.runFingerprint, s.id)}"`,
        'Read-only — no source edits'
      ]
    }))
  }

  private analyzerSpecs(run: OrchRun, slices: OrchSlice[]): SubAgentSpec[] {
    return slices.map((s) => ({
      role: 'Code Analyzer',
      task:
        `Analyze the files under \`${s.path}\` for the goal: "${run.goal}". ` +
        `List up to 5 concrete findings as \`- [severity] file:line — issue\`. ` +
        `Flag anything whose fix would change a public signature other slices import. Do NOT modify files.`,
      goal: run.goal,
      constraints: [`Focus on ${s.path}`, 'Read-only — no edits', 'Be specific with file:line references']
    }))
  }

  /** Run a subagent wave, swallowing errors into the log (never throws). */
  private async safeBatch(run: OrchRun, specs: SubAgentSpec[], signal: AbortSignal): Promise<string> {
    if (specs.length === 0) return ''
    // Budget against the parent ReAct task when launched via run_swarm, so the
    // parent can't get unbounded fan-out by calling run_swarm repeatedly.
    const budgetKey = this.swarmParentTaskId ?? run.id
    try {
      return await this.subagents.spawnBatch(budgetKey, run.workspace as WorkspaceId, specs, signal)
    } catch (err) {
      this.log('error', `Subagent wave failed: ${errorMessage(err)}`)
      return ''
    }
  }

  /** Like {@link safeBatch} but returns the structured per-subagent results too
   *  (so the fix wave can verify a fixer actually edited code). Never throws. */
  private async safeBatchDetailed(
    run: OrchRun,
    specs: SubAgentSpec[],
    signal: AbortSignal
  ): Promise<{ text: string; results: SubAgentRunResult[] }> {
    if (specs.length === 0) return { text: '', results: [] }
    const budgetKey = this.swarmParentTaskId ?? run.id
    try {
      return await this.subagents.spawnBatchDetailed(budgetKey, run.workspace as WorkspaceId, specs, signal)
    } catch (err) {
      this.log('error', `Subagent wave failed: ${errorMessage(err)}`)
      return { text: '', results: [] }
    }
  }

  // ── report ──────────────────────────────────────────────────────────────
  private compileReport(run: OrchRun): string {
    const bySeverity = new Map<FindingSeverity, number>()
    const byStatus = new Map<FindingStatus, number>()
    for (const f of this.findings) {
      bySeverity.set(f.severity, (bySeverity.get(f.severity) ?? 0) + 1)
      byStatus.set(f.status, (byStatus.get(f.status) ?? 0) + 1)
    }
    const top = this.topSlices(6)
    const sevLine = (['regression', 'high', 'medium', 'low', 'info'] as FindingSeverity[])
      .filter((s) => bySeverity.get(s))
      .map((s) => `${bySeverity.get(s)} ${s}`)
      .join(', ')
    const statusLine = (['verified', 'fixed', 'open', 'blocked', 'wontfix'] as FindingStatus[])
      .filter((s) => byStatus.get(s))
      .map((s) => `${byStatus.get(s)} ${s}`)
      .join(', ')
    return [
      `# Swarm report — ${run.goal}`,
      ``,
      `Scanned **${run.totalFiles} files** (~${run.totalLoc.toLocaleString()} LOC) across **${run.sliceCount} slices** with **${this.edges.length} dependency edges**.`,
      ``,
      `## Findings (${this.findings.length})`,
      `By severity: ${sevLine || 'none'}`,
      `By status: ${statusLine || 'open'}`,
      ``,
      `## Highest-impact slices (by fan-in)`,
      ...top.map((s) => `- \`${s.path}\` — fan-in ${s.fanIn}, ${s.fileCount} files, ${s.loc} LOC`),
      ...(describeCommands(this.commands) ? [``, `## Project commands`, describeCommands(this.commands)] : [])
    ].join('\n')
  }

  // ── state helpers ──────────────────────────────────────────────────────────
  private topSlices(n: number): OrchSlice[] {
    return [...this.slices].sort((a, b) => b.fanIn - a.fanIn || b.loc - a.loc).slice(0, n)
  }

  /**
   * Choose which slices the deep (mapping/analysis) waves focus on by GOAL
   * RELEVANCE, not just size. Blends deterministic-finding density (esp.
   * goal-term matches), recently-changed files (git working tree), and fan-in
   * (structural importance). Falls back to fan-in/LOC when nothing is relevant
   * (e.g. a generic "health audit" with no goal terms), so behaviour degrades
   * to the old size-based selection instead of picking arbitrarily.
   */
  private async selectDeepSlices(root: string, n: number, signal: AbortSignal): Promise<OrchSlice[]> {
    const changedFiles = await this.gitChangedFiles(root, signal)
    const changedSlices = new Set<string>()
    for (const rel of changedFiles) changedSlices.add(slugify(sliceKey(rel)))

    const sevWeight: Record<FindingSeverity, number> = { regression: 3, high: 3, medium: 2, low: 1, info: 0.5 }
    const findingScore = new Map<string, number>()
    for (const f of this.findings) {
      const w = sevWeight[f.severity] ?? 1
      const bonus = f.category === 'goal-match' ? 1.5 : 1 // goal matches count extra
      findingScore.set(f.sliceId, (findingScore.get(f.sliceId) ?? 0) + w * bonus)
    }

    let anyRelevance = false
    const scored = this.slices.map((s) => {
      const fs = findingScore.get(s.id) ?? 0
      const changed = changedSlices.has(s.id) ? 5 : 0
      const fanIn = Math.log1p(s.fanIn)
      const score = fs * 2 + changed + fanIn + s.loc * 0.0001
      if (fs > 0 || changed > 0) anyRelevance = true
      return { s, score }
    })

    if (!anyRelevance) return this.topSlices(n) // nothing goal-relevant → size-based
    return scored.sort((a, b) => b.score - a.score).slice(0, n).map((x) => x.s)
  }

  private setSliceStatus(id: string, status: SliceStatus, summary?: string): void {
    const s = this.slices.find((x) => x.id === id)
    if (!s) return
    s.status = status
    if (summary !== undefined) s.summary = summary
    this.emit({ type: 'slice', slice: s, runId: this.run!.id })
  }

  private setPhase(phase: OrchPhase, message?: string, level: OrchLogLevel = 'info'): void {
    if (!this.run) return
    // Observability: log how long the phase we're leaving actually took, so a
    // slow run can be diagnosed (which phase dominated) from the log stream.
    const now = Date.now()
    if (this.phaseStartedAt > 0 && this.run.phase !== phase) {
      const secs = ((now - this.phaseStartedAt) / 1000).toFixed(1)
      this.log('info', `⏱ ${this.run.phase} phase took ${secs}s`)
    }
    this.phaseStartedAt = now
    this.run.phase = phase
    this.run.updatedAt = now
    this.emit({ type: 'phase', runId: this.run.id, phase, message })
    if (message) this.log(level, message)
    this.store?.saveRun(this.run)
  }

  private finishRun(run: OrchRun, phase: 'done' | 'error' | 'cancelled'): void {
    run.phase = phase
    run.updatedAt = Date.now()
    this.persistAll()
    this.log('success', 'Run complete.')
    this.emit({ type: 'run', run })
    this.emit({ type: 'done', runId: run.id, phase, report: run.report })
  }

  private log(level: OrchLogLevel, message: string): void {
    if (!this.run) return
    const entry: OrchLogEntry = { at: Date.now(), phase: this.run.phase, level, message }
    this.logLines.push(entry)
    // Bulk-trim to the last 500 only after a slack overshoot, so we don't pay an
    // O(n) `shift()` on every single log line (amortized ring-buffer behavior).
    if (this.logLines.length > 600) this.logLines.splice(0, this.logLines.length - 500)
    this.emit({ type: 'log', runId: this.run.id, entry })
  }

  private persistAll(): void {
    if (!this.run || !this.store) return
    this.run.findingCount = this.findings.length
    this.run.sliceCount = this.slices.length
    this.store.saveRun(this.run)
    this.store.saveSlices(this.run.id, this.slices)
    this.store.saveEdges(this.run.id, this.edges)
    this.store.saveFindings(this.run.id, this.findings)
  }

  private hydrate(): void {
    if (this.hydrated || !this.store) return
    this.hydrated = true
    const run = this.store.latestRun()
    if (!run) return
    this.run = run
    this.slices = this.store.slicesFor(run.id)
    this.edges = this.store.edgesFor(run.id)
    this.findings = this.store.findingsFor(run.id)
  }

  private emit(event: OrchEvent): void {
    this.bus.emit('orchestration:event', event)
  }
}

// ── pure helpers ────────────────────────────────────────────────────────────
const IMPORTABLE = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'code', 'codebase',
  'fix', 'fixing', 'upgrade', 'add', 'new', 'all', 'any', 'use', 'using', 'make'
])

function countLines(s: string): number {
  if (!s) return 0
  let n = 1
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++
  return n
}

/** The slice key for a file = its first SLICE_DEPTH directory segments. */
function sliceKey(rel: string): string {
  const dir = path.dirname(rel)
  if (dir === '.' || dir === '') return '(root)'
  const segs = dir.split(/[\\/]/).filter(Boolean)
  return segs.slice(0, SLICE_DEPTH).join('/')
}

function sliceName(key: string): string {
  if (key === '(root)') return '(root)'
  const segs = key.split('/')
  return segs[segs.length - 1] || key
}

function slugify(key: string): string {
  return key.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase() || 'root'
}

function normalizeRel(rel: string): string {
  return rel.replace(/\\/g, '/')
}

/** Extract module specifiers from `import`/`export from`/`require(...)`. */
function extractImports(content: string): string[] {
  const specs: string[] = []
  // Static `import … from`, side-effect `import '…'`, `export … from`,
  // CommonJS `require('…')`, AND dynamic `import('…')` (lazy chunks / code
  // splitting) — the last one was previously missed, so dependency edges from
  // lazily-imported modules were invisible to the scheduler.
  const re = /(?:import\s[^'"]*from\s*|import\s*|import\(\s*|export\s[^'"]*from\s*|require\(\s*)['"]([^'"]+)['"]/g
  let m: RegExpExecArray | null
  let guard = 0
  while ((m = re.exec(content)) && guard++ < 4000) {
    if (m[1]) specs.push(m[1])
  }
  return specs
}

/** Resolve an import specifier to a workspace-relative file path (best-effort).
 *  Handles relative paths and path ALIASES from tsconfig (`aliases` maps a
 *  prefix like `@shared/` → `src/shared/`); skips bare npm packages. */
function resolveImport(fromRel: string, spec: string, aliases: Record<string, string>): string | null {
  if (spec.startsWith('.')) {
    const dir = path.dirname(normalizeRel(fromRel))
    return normalizeRel(path.join(dir, spec))
  }
  for (const [prefix, repl] of Object.entries(aliases)) {
    if (spec.startsWith(prefix)) return normalizeRel(repl + spec.slice(prefix.length))
  }
  return null
}

/** Collect deterministic finding seeds from one file's content during the scan
 *  pass (TODO/FIXME debt + goal-term matches), bounded by `cap`. */
function collectSeeds(
  rel: string,
  sliceId: string,
  content: string,
  terms: string[],
  seeds: FindingSeed[],
  cap: number
): void {
  const lines = content.split('\n')
  for (let i = 0; i < lines.length && seeds.length < cap; i++) {
    const line = lines[i]!
    if (/\b(TODO|FIXME|HACK|XXX)\b/.test(line)) {
      seeds.push({ sliceId, severity: 'low', category: 'debt', title: trimLine(line), file: rel, line: i + 1 })
    } else {
      for (const t of terms) {
        if (line.toLowerCase().includes(t)) {
          seeds.push({ sliceId, severity: 'medium', category: 'goal-match', title: `Matches “${t}”: ${trimLine(line)}`, file: rel, line: i + 1 })
          break
        }
      }
    }
  }
}

/** Cheap non-crypto string hash (base36) for fingerprints. */
function shortHash(s: string): string {
  let h = 0
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

/** A fingerprint of the repo's current content (git HEAD + working-tree status),
 *  or null when not a git repo (→ scan caching + contract namespacing disabled). */
async function getFingerprint(root: string, signal: AbortSignal): Promise<string | null> {
  try {
    const { stdout: head } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: root, timeout: 10_000, signal })
    const { stdout: status } = await execFileAsync('git', ['status', '--porcelain'], { cwd: root, timeout: 15_000, signal })
    return shortHash(`${head.trim()}\n${status}`)
  } catch {
    return null
  }
}

/** Strip // and /* *\/ comments so a JSONC tsconfig parses. */
function stripJsonComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** Load path aliases from the project's tsconfig (baseUrl + compilerOptions.paths),
 *  merged over sensible defaults so a project without tsconfig still resolves the
 *  common `@shared`/`@renderer`/`@main` aliases. Prefix → repo-relative target. */
async function loadTsconfigAliases(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {
    '@shared/': 'src/shared/',
    '@renderer/': 'src/renderer/',
    '@main/': 'src/main/'
  }
  try {
    const raw = await fs.readFile(path.join(root, 'tsconfig.json'), 'utf8')
    const json = JSON.parse(stripJsonComments(raw)) as { compilerOptions?: { baseUrl?: string; paths?: Record<string, unknown> } }
    const co = json.compilerOptions ?? {}
    const baseUrl = typeof co.baseUrl === 'string' ? co.baseUrl : '.'
    const paths = co.paths && typeof co.paths === 'object' ? co.paths : {}
    for (const [k, v] of Object.entries(paths)) {
      if (!Array.isArray(v) || typeof v[0] !== 'string') continue
      if (!k.endsWith('/*') || !v[0].endsWith('/*')) continue
      const prefix = k.slice(0, -1) // '@x/*' → '@x/'
      const targetTail = (v[0] as string).slice(0, -1) // 'src/x/*' → 'src/x/'
      let repl = normalizeRel(path.join(baseUrl === '.' ? '' : baseUrl, targetTail))
      if (!repl.endsWith('/')) repl += '/'
      out[prefix] = repl
    }
  } catch {
    /* no tsconfig / parse error — keep defaults */
  }
  return out
}

/** Find the slice for a resolved import path, trying common extensions/index. */
function matchSlice(targetRel: string, fileToSlice: Map<string, string>): string | null {
  const candidates = [
    targetRel,
    `${targetRel}.ts`, `${targetRel}.tsx`, `${targetRel}.js`, `${targetRel}.jsx`,
    `${targetRel}/index.ts`, `${targetRel}/index.tsx`, `${targetRel}/index.js`
  ]
  for (const c of candidates) {
    const hit = fileToSlice.get(normalizeRel(c))
    if (hit) return hit
  }
  return null
}

function goalTerms(goal: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of (goal || '').toLowerCase().split(/[^a-z0-9]+/i)) {
    const t = raw.trim()
    if (t.length < 4 || STOPWORDS.has(t) || seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (out.length >= 5) break
  }
  return out
}

function trimLine(s: string): string {
  const t = s.trim().replace(/\s+/g, ' ')
  return t.length > 120 ? `${t.slice(0, 117)}…` : t
}

function isTerminal(phase: OrchPhase): boolean {
  return phase === 'done' || phase === 'error' || phase === 'cancelled'
}

interface ProjectCommands {
  test?: string
  build?: string
  lint?: string
  typecheck?: string
}

/**
 * Detect the project's own commands so the fix/verify waves run the real
 * suite instead of guessing. Reads package.json scripts first (npm ecosystem),
 * then falls back to language-manifest conventions (cargo/go/python).
 */
async function detectProjectCommands(root: string): Promise<ProjectCommands> {
  const cmds: ProjectCommands = {}
  // Node / npm scripts.
  try {
    const raw = await fs.readFile(path.join(root, 'package.json'), 'utf8')
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> }
    const scripts = pkg.scripts ?? {}
    const pm = 'npm run'
    if (scripts.test) cmds.test = `${pm} test`
    if (scripts.build) cmds.build = `${pm} build`
    if (scripts.lint) cmds.lint = `${pm} lint`
    if (scripts.typecheck) cmds.typecheck = `${pm} typecheck`
    else if (scripts['type-check']) cmds.typecheck = `${pm} type-check`
    if (cmds.test || cmds.build || cmds.typecheck) return cmds
  } catch {
    /* not a node project — fall through */
  }
  // Language manifests (first match wins).
  const has = async (rel: string): Promise<boolean> => {
    try {
      await fs.access(path.join(root, rel))
      return true
    } catch {
      return false
    }
  }
  if (await has('Cargo.toml')) return { test: 'cargo test', build: 'cargo build', lint: 'cargo clippy' }
  if (await has('go.mod')) return { test: 'go test ./...', build: 'go build ./...', lint: 'go vet ./...' }
  if ((await has('pyproject.toml')) || (await has('setup.py')) || (await has('requirements.txt'))) {
    return { test: 'pytest', typecheck: 'mypy .' }
  }
  if (await has('pom.xml')) return { test: 'mvn test', build: 'mvn -q compile' }
  if ((await has('build.gradle')) || (await has('build.gradle.kts'))) return { test: './gradlew test', build: './gradlew build' }
  return cmds
}

/** Stable artifact name for a slice's published contract, NAMESPACED by the
 *  run's repo fingerprint so a fixer only ever reads a contract written for the
 *  current repo state — a stale contract from an older run has a different
 *  fingerprint and is simply never matched. */
function contractName(fingerprint: string, sliceId: string): string {
  return `contract:${fingerprint}:${sliceId}`
}

/** True when `root` is inside a git work tree (so commits are possible). */
async function isGitWorkTree(root: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, timeout: 10_000 })
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

function describeCommands(c: ProjectCommands): string {
  const parts: string[] = []
  if (c.test) parts.push(`test: \`${c.test}\``)
  if (c.typecheck) parts.push(`typecheck: \`${c.typecheck}\``)
  if (c.build) parts.push(`build: \`${c.build}\``)
  if (c.lint) parts.push(`lint: \`${c.lint}\``)
  return parts.join(', ')
}


function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
