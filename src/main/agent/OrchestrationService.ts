import { execFile } from 'node:child_process'
import { report } from '../core/ErrorReporter'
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
import {
  scanProject,
  loadTsconfigAliases,
  sliceKey,
  sliceName,
  slugify,
  normalizeRel,
  resolveImport,
  matchSlice,
  goalTerms,
  trimLine,
  MAX_FINDINGS,
  type ScanFile,
  type FindingSeed
} from './orchestration/scan'
import { getFingerprint, isGitWorkTree, gitChangedFiles } from './orchestration/git'
import { detectProjectCommands, describeCommands, type ProjectCommands } from './orchestration/projectCommands'
import { mapperSpecs, analyzerSpecs, fixerSpec, reviewerSpec, contractName } from './orchestration/swarmSpecs'

const log = createLogger('orchestration')
const execFileAsync = promisify(execFile)

/** How many slices the LLM waves fan out over (largest by fan-in / LOC). */
const DEEP_SLICE_CAP = 8
/** Max findings the fix wave will attempt (highest-severity first). */
const FIX_FINDING_CAP = 16
/** Max fix→verify iterations before freezing a chain and escalating. */
const MAX_VERIFY_ROUNDS = 2

/** One decision in the durable, append-only run thread (harness-engineering).
 *  Records what the swarm TRIED, KEPT, or REJECTED so the run is auditable and
 *  resumable, not chat-only state. Persisted to the artifact store at run end. */
interface ThreadEntry {
  at: number
  kind: 'tried' | 'kept' | 'rejected' | 'note'
  text: string
}

/** In-memory cache of one deterministic scan, reused for an unchanged repo. */
interface ScanCache {
  key: string
  files: ScanFile[]
  seeds: FindingSeed[]
}

/**
 * Runs the multi-agent wave pipeline over a project without ever holding the
 * whole tree in one context. Phase 0 is a deterministic filesystem scan
 * (files → slices → dependency edges → heuristic findings); the optional deep
 * waves delegate mapping/analysis/fixing to isolated subagents.
 *
 * Harness surfaces (harness-engineering):
 *   • LOCKED — the project's own verification commands ({@link ProjectCommands})
 *     and the finding scoring; a fixer runs them but cannot weaken them.
 *   • EDITABLE — the source files a fixer is scoped to under a file lock.
 *   • APPEND-ONLY — the run log + the durable decision {@link ThreadEntry} thread.
 *   • HUMAN-CONTROLLED — commits are opt-in (`commit` flag); nothing is pushed
 *     or merged. Each fix is an atomic, revertable commit stamped with its id.
 *
 * All progress streams as `orchestration:event`; the durable KB lives in SQL so
 * `state()` survives a restart.
 */
export class OrchestrationService implements IOrchestrationService {
  private run: OrchRun | null = null
  private slices: OrchSlice[] = []
  private edges: OrchEdge[] = []
  private findings: OrchFinding[] = []
  private locks: OrchLock[] = []
  private logLines: OrchLogEntry[] = []
  private thread: ThreadEntry[] = []
  private controller: AbortController | null = null
  private hydrated = false
  private commands: ProjectCommands = {}
  private isGitRepo = false
  /** Short repo fingerprint for THIS run — namespaces contract artifacts. */
  private runFingerprint = 'nofp'
  private scanCache: ScanCache | null = null
  private phaseStartedAt = 0
  /** Parent ReAct task that launched this run (subagent waves budget against it). */
  private swarmParentTaskId: string | null = null

  constructor(
    private readonly bus: IEventBus,
    private readonly getCwd: () => string,
    private readonly subagents: ISubAgentService,
    private readonly store?: OrchestrationPersistence | null,
    /** Shared artifact store — mappers publish `contract:*`; fixers read the
     *  upstream contract; the run thread is persisted here. Optional (no db). */
    private readonly artifacts?: ArtifactPersistence | null
  ) {}

  // ── public API ──────────────────────────────────────────────────────────
  /** UI entry point: kick the pipeline off the caller's stack and return the
   *  run header immediately so the Swarm view can stream into it. */
  async start(goal: string, opts?: OrchStartOptions): Promise<OrchRun> {
    const { run, flags, signal } = this.begin(goal, opts)
    // A UI-initiated run attributes subagent events to a BINDABLE chat task id
    // (a UUID, the same space ChatService mints) — not the throwaway run id,
    // which no chat task corresponds to. Set after begin() reset it to null.
    this.swarmParentTaskId = randomUUID()
    void this.runGuarded(run, flags, signal)
    return run
  }

  /** Agent entry point: run the whole pipeline to completion under the parent
   *  agent's abort signal and return the compiled report for its tool_result. */
  async orchestrate(goal: string, opts: OrchStartOptions | undefined, parentSignal: AbortSignal, parentTaskId?: string): Promise<string> {
    if (parentSignal.aborted) return 'Swarm not started — task was cancelled.'
    const { run, flags } = this.begin(goal, opts)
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
    this.thread = []
    this.scanCache = null
    this.store?.clearAll()
  }

  /** Shared setup: supersede any in-flight run, reset state, mint the run. */
  private begin(
    goal: string,
    opts?: OrchStartOptions
  ): { run: OrchRun; flags: { deep: boolean; fix: boolean; commit: boolean }; signal: AbortSignal } {
    this.cancel() // supersede any in-flight run
    const now = Date.now()
    const run: OrchRun = {
      id: `orch_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      workspace: 'code',
      root: this.getCwd(),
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
    this.thread = []
    this.commands = {}
    this.isGitRepo = false
    this.swarmParentTaskId = null
    this.phaseStartedAt = 0
    this.hydrated = true
    this.controller = new AbortController()

    this.emit({ type: 'run', run })
    this.store?.saveRun(run)

    // `commit` implies `fix` implies `deep`.
    const commit = Boolean(opts?.commit)
    const fix = commit || Boolean(opts?.fix)
    const deep = fix || Boolean(opts?.deep)
    return { run, flags: { deep, fix, commit }, signal: this.controller.signal }
  }

  /** Run the pipeline with uniform error handling (never rejects). */
  private async runGuarded(run: OrchRun, flags: { deep: boolean; fix: boolean; commit: boolean }, signal: AbortSignal): Promise<void> {
    try {
      await this.pipeline(run, flags, signal)
    } catch (err) {
      if (this.run?.id !== run.id) return // superseded — don't clobber the new run
      log.error('pipeline failed', err)
      this.note('note', `Run errored: ${errorMessage(err)}`, 'error')
      this.setPhase('error', errorMessage(err), 'error')
      this.persistThread(run)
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

  // ── pipeline ──────────────────────────────────────────────────────────────
  private async pipeline(run: OrchRun, opts: { deep: boolean; fix: boolean; commit: boolean }, signal: AbortSignal): Promise<void> {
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
    if (cacheKey && this.scanCache?.key === cacheKey) {
      this.log('info', 'Repo unchanged since last scan — reusing cached file map + findings.')
      ;({ files, seeds } = this.scanCache)
    } else {
      this.log('info', `Scanning ${run.root} …`)
      const scanned = await scanProject(run.root, terms, signal)
      if (signal.aborted) return
      files = scanned.files
      seeds = scanned.seeds
      if (cacheKey) this.scanCache = { key: cacheKey, files, seeds }
    }
    this.buildSlices(files)
    this.buildEdges(files, aliases)
    if (signal.aborted) return
    this.log('success', `Mapped ${run.totalFiles} files → ${this.slices.length} slices, ${this.edges.length} dependency edges.`)

    // Detect the project's own commands so the fix/verify waves run the RIGHT
    // thing. These are the LOCKED evaluator surface.
    this.commands = await detectProjectCommands(run.root)
    const cmdSummary = describeCommands(this.commands)
    if (cmdSummary) this.log('info', `Detected project commands — ${cmdSummary}.`)

    if (commit) {
      this.isGitRepo = await isGitWorkTree(run.root)
      if (!this.isGitRepo) this.log('warn', 'Commit requested but the project root is not a git work tree — skipping commits.')
    }

    // Phase 2 (deterministic) — heuristic findings from the scan seeds.
    this.setPhase('analysis', 'Deriving heuristic findings…')
    this.deriveFindings(run, seeds)
    if (signal.aborted) return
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
    const mapAgg = await this.safeBatch(run, mapperSpecs(run, targets, this.runFingerprint), signal)
    if (signal.aborted) return
    for (const s of targets) this.setSliceStatus(s.id, 'done', 'Mapped by subagent wave.')
    if (mapAgg) this.log('success', `Mapping wave complete (${targets.length} slices).`)

    // Phase 2 — analysis wave (find issues against the goal).
    this.setPhase('analysis', 'Delegating analysis to subagents…')
    const report = await this.safeBatch(run, analyzerSpecs(run, targets), signal)
    if (signal.aborted) return

    let fixNarrative = ''
    if (fix) {
      // Phase 3 + 4 — fix/verify loop (bounded, file-locked, contract-first).
      fixNarrative = await this.fixVerifyLoop(run, commit, signal)
      if (signal.aborted) return
      // Phase 4.5 — read-only reviewer second opinion over the diff.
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
   * same file, delegating each finding to an isolated fixer subagent. Returns
   * the count fixed.
   */
  private async fixWave(run: OrchRun, findings: OrchFinding[], commit: boolean, signal: AbortSignal): Promise<number> {
    const waves = this.scheduleFixWaves(findings)
    let fixed = 0
    for (const wave of waves) {
      if (signal.aborted) break
      // Acquire a write-lock on every file this wave will touch.
      for (const f of wave) {
        this.note('tried', `Fixing: ${trimLine(f.title)}${f.file ? ` (${f.file})` : ''}`)
        this.setFindingStatus(f.id, 'fixing')
        this.setSliceStatus(f.sliceId, 'fixing')
        if (f.file) this.acquireLock(f.file, f.id, f.sliceId)
      }
      const specs = wave.map((f) => fixerSpec(run, f, this.verifyCommand(), this.upstreamContracts(run, f.sliceId)))
      const { results } = await this.safeBatchDetailed(run, specs, signal)
      const byId = new Map(results.map((r) => [r.id, r]))
      // Snapshot changed files ONCE before per-finding commits alter git state.
      const changed = this.isGitRepo ? await gitChangedFiles(run.root, signal) : null
      for (const f of wave) {
        if (f.file) this.releaseLock(f.file)
        if (signal.aborted) { this.setFindingStatus(f.id, 'blocked'); continue }
        // Mark `fixed` only with EVIDENCE of an edit (subagent write or git diff).
        // A fixer that returned without editing is NOT a fix → blocked.
        if (this.fixerMadeChange(f, byId.get(f.id), changed)) {
          this.setFindingStatus(f.id, 'fixed')
          fixed++
          this.note('kept', `Fixed: ${trimLine(f.title)}${f.file ? ` (${f.file})` : ''}`, 'success')
          if (commit && this.isGitRepo) await this.commitFinding(run, f, signal) // atomic, revertable
        } else {
          this.setFindingStatus(f.id, 'blocked')
          this.note('rejected', `No change made for: ${trimLine(f.title)} — left unresolved (fixer made no edit).`, 'warn')
        }
      }
      for (const s of new Set(wave.map((f) => f.sliceId))) this.settleSlice(s)
    }
    this.persistAll()
    return fixed
  }

  /** The locked verification command (typecheck → test → build, first available). */
  private verifyCommand(): string | undefined {
    return this.commands.typecheck || this.commands.test || this.commands.build
  }

  /** Whether a fixer actually edited code for this finding. Prefers the git
   *  working-tree diff (authoritative); falls back to the subagent's writes. */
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

  /**
   * Stage the finding's file and commit it with the finding id in the message,
   * so any single fix can be bisected/reverted. NEVER `git add -A` (that would
   * sweep other fixers' edits into one commit). `--no-verify` is not used, so
   * repo hooks run. Best-effort — a failure is logged, never fatal.
   */
  private async commitFinding(run: OrchRun, f: OrchFinding, signal: AbortSignal): Promise<void> {
    if (!f.file) {
      this.log('info', `Commit skipped for "${trimLine(f.title)}" — no specific file to stage.`)
      return
    }
    const opts = { cwd: run.root, timeout: 15_000, signal }
    try {
      await execFileAsync('git', ['add', '--', f.file], opts)
      const { stdout: staged } = await execFileAsync('git', ['diff', '--cached', '--name-only', '--', f.file], opts)
      if (!staged.trim()) return // fixer made no on-disk change
      const msg = `fix(swarm): ${trimLine(f.title)} [${f.id}]`
      await execFileAsync('git', ['commit', '-m', msg, '--', f.file], { ...opts, timeout: 20_000 })
      const { stdout: sha } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { ...opts, timeout: 10_000 })
      this.log('success', `Committed ${sha.trim()} — ${trimLine(f.title)}`)
    } catch (err) {
      this.log('warn', `Commit skipped for "${trimLine(f.title)}": ${errorMessage(err)}`)
    }
  }

  /**
   * Verify the chains just changed by running the LOCKED project command ONCE at
   * the root and reading its exit code. A failure is attributed to the whole
   * changed set (a global command can't isolate which fix regressed): reopen the
   * fixed findings and file one regression carrying the failing output. On
   * success, promote every fixed finding to verified. Returns regressions filed.
   */
  private async verifyWave(run: OrchRun, signal: AbortSignal): Promise<number> {
    const changed = this.slices.filter((s) => this.findings.some((f) => f.sliceId === s.id && f.status === 'fixed'))
    if (changed.length === 0) return 0
    for (const s of changed) this.setSliceStatus(s.id, 'verifying')

    const cmd = this.verifyCommand()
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
      this.note('rejected', `Verification failed (\`${cmd}\`) — filed a regression.`, 'warn')
    } else {
      this.note('note', cmd ? 'Verification green.' : 'No command to verify; treating fixes as applied.', 'success')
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
      await execFileAsync(bin, parts.slice(1), { cwd: root, timeout: 600_000, signal, maxBuffer: 8 * 1024 * 1024 })
      return { ok: true, output: '' }
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string }
      const out = `${e.stderr ?? ''}\n${e.stdout ?? ''}`.trim() || e.message || 'command failed'
      return { ok: false, output: out.slice(-800) }
    }
  }

  /**
   * Read-only reviewer pass: one subagent inspects the uncommitted diff and
   * flags contract breaks / scope creep / regressions tests miss. Advisory — its
   * report is folded into the run report rather than auto-filing findings.
   */
  private async reviewWave(run: OrchRun, signal: AbortSignal): Promise<string> {
    const changed = this.slices.filter((s) => this.findings.some((f) => f.sliceId === s.id && (f.status === 'fixed' || f.status === 'verified')))
    if (changed.length === 0) return ''
    this.log('info', 'Reviewing the changes (second-opinion pass)…')
    const report = await this.safeBatch(run, [reviewerSpec(run, changed)], signal)
    if (signal.aborted) return ''
    this.log(report ? 'success' : 'info', report ? 'Review complete.' : 'Review produced no notes.')
    return report ? `\n## Review (second opinion)\n${report}` : ''
  }

  // ── fix scheduling ──────────────────────────────────────────────────────────
  /** Highest-severity, still-open findings the fix wave will attempt. */
  private actionableFindings(): OrchFinding[] {
    const rank: Record<FindingSeverity, number> = { regression: 0, high: 1, medium: 2, low: 3, info: 4 }
    const fanInOf = (id: string): number => this.slices.find((s) => s.id === id)?.fanIn ?? 0
    return this.findings
      .filter((f) => f.status === 'open' && (f.severity === 'regression' || f.severity === 'high' || f.severity === 'medium'))
      .sort((a, b) => rank[a.severity] - rank[b.severity] || fanInOf(b.sliceId) - fanInOf(a.sliceId))
      .slice(0, FIX_FINDING_CAP)
  }

  /**
   * Partition findings into ordered waves. Contract-first: higher-fan-in slices
   * lead (their fix republishes the surface consumers import). Within a wave, no
   * two findings share a file (the lock invariant).
   */
  private scheduleFixWaves(findings: OrchFinding[]): OrchFinding[][] {
    const fanInOf = (id: string): number => this.slices.find((s) => s.id === id)?.fanIn ?? 0
    const ordered = [...findings].sort((a, b) => fanInOf(b.sliceId) - fanInOf(a.sliceId))
    const waves: OrchFinding[][] = []
    for (const f of ordered) {
      const key = f.file ?? f.id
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

  /**
   * Contracts of the slices this one DEPENDS ON, read from the mapping-wave
   * artifacts — a few hundred tokens of guarantees instead of the files a fixer
   * can't touch.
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

  // ── lock table (editable-surface arbitration) ───────────────────────────────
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
    for (const f of this.findings) if (f.status === 'open' || f.status === 'fixing') this.setFindingStatus(f.id, 'blocked')
  }

  private addRegression(run: OrchRun, s: OrchSlice, reason?: string): void {
    const finding: OrchFinding = {
      id: `reg_${randomUUID()}`,
      sliceId: s.id,
      severity: 'regression',
      category: 'regression',
      title: reason ? `Regression: ${trimLine(reason)}` : `Regression after fix in ${s.name} — re-fix required`,
      status: 'open'
    }
    this.findings.push(finding)
    this.emit({ type: 'finding', finding, runId: run.id })
  }

  // ── slices / edges / findings (deterministic Phase 0) ───────────────────────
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
    this.slices = [...byKey.entries()]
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
    if (this.run) {
      this.run.totalFiles = files.length
      this.run.totalLoc = totalLoc
      this.run.sliceCount = this.slices.length
      this.run.updatedAt = Date.now()
    }
    for (const s of this.slices) this.emit({ type: 'slice', slice: s, runId: this.run!.id })
    if (this.run) this.emit({ type: 'run', run: this.run })
  }

  private buildEdges(files: ScanFile[], aliases: Record<string, string>): void {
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

  private deriveFindings(run: OrchRun, seeds: FindingSeed[]): void {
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

  // ── report + slice selection ────────────────────────────────────────────────
  private compileReport(run: OrchRun): string {
    const bySeverity = new Map<FindingSeverity, number>()
    const byStatus = new Map<FindingStatus, number>()
    for (const f of this.findings) {
      bySeverity.set(f.severity, (bySeverity.get(f.severity) ?? 0) + 1)
      byStatus.set(f.status, (byStatus.get(f.status) ?? 0) + 1)
    }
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
      ...this.topSlices(6).map((s) => `- \`${s.path}\` — fan-in ${s.fanIn}, ${s.fileCount} files, ${s.loc} LOC`),
      ...(describeCommands(this.commands) ? [``, `## Project commands`, describeCommands(this.commands)] : [])
    ].join('\n')
  }

  private topSlices(n: number): OrchSlice[] {
    return [...this.slices].sort((a, b) => b.fanIn - a.fanIn || b.loc - a.loc).slice(0, n)
  }

  /**
   * Choose which slices the deep waves focus on by GOAL RELEVANCE, not just
   * size: blends deterministic-finding density (esp. goal-term matches),
   * recently-changed files (git working tree), and fan-in. Falls back to
   * fan-in/LOC when nothing is relevant (e.g. a generic health audit).
   */
  private async selectDeepSlices(root: string, n: number, signal: AbortSignal): Promise<OrchSlice[]> {
    const changedSlices = new Set<string>()
    for (const rel of await gitChangedFiles(root, signal)) changedSlices.add(slugify(sliceKey(rel)))

    const sevWeight: Record<FindingSeverity, number> = { regression: 3, high: 3, medium: 2, low: 1, info: 0.5 }
    const findingScore = new Map<string, number>()
    for (const f of this.findings) {
      const w = sevWeight[f.severity] ?? 1
      const bonus = f.category === 'goal-match' ? 1.5 : 1
      findingScore.set(f.sliceId, (findingScore.get(f.sliceId) ?? 0) + w * bonus)
    }

    let anyRelevance = false
    const scored = this.slices.map((s) => {
      const fs = findingScore.get(s.id) ?? 0
      const changed = changedSlices.has(s.id) ? 5 : 0
      const score = fs * 2 + changed + Math.log1p(s.fanIn) + s.loc * 0.0001
      if (fs > 0 || changed > 0) anyRelevance = true
      return { s, score }
    })
    if (!anyRelevance) return this.topSlices(n)
    return scored.sort((a, b) => b.score - a.score).slice(0, n).map((x) => x.s)
  }

  // ── subagent waves ──────────────────────────────────────────────────────────
  /** Run a subagent wave, swallowing errors into the log (never throws). */
  private async safeBatch(run: OrchRun, specs: SubAgentSpec[], signal: AbortSignal): Promise<string> {
    if (specs.length === 0) return ''
    try {
      return await this.subagents.spawnBatch(this.budgetKey(run), run.workspace as WorkspaceId, specs, signal)
    } catch (err) {
      this.log('error', `Subagent wave failed: ${errorMessage(err)}`)
      return ''
    }
  }

  /** Like {@link safeBatch} but also returns structured per-subagent results. */
  private async safeBatchDetailed(run: OrchRun, specs: SubAgentSpec[], signal: AbortSignal): Promise<{ text: string; results: SubAgentRunResult[] }> {
    if (specs.length === 0) return { text: '', results: [] }
    try {
      return await this.subagents.spawnBatchDetailed(this.budgetKey(run), run.workspace as WorkspaceId, specs, signal)
    } catch (err) {
      this.log('error', `Subagent wave failed: ${errorMessage(err)}`)
      return { text: '', results: [] }
    }
  }

  /** Budget subagent waves against the parent ReAct task (run_swarm) so repeated
   *  calls share one per-task budget; else against the run id. */
  private budgetKey(run: OrchRun): string {
    return this.swarmParentTaskId ?? run.id
  }

  // ── state / persistence ─────────────────────────────────────────────────────
  private setSliceStatus(id: string, status: SliceStatus, summary?: string): void {
    const s = this.slices.find((x) => x.id === id)
    if (!s) return
    s.status = status
    if (summary !== undefined) s.summary = summary
    this.emit({ type: 'slice', slice: s, runId: this.run!.id })
  }

  private setPhase(phase: OrchPhase, message?: string, level: OrchLogLevel = 'info'): void {
    if (!this.run) return
    const now = Date.now()
    if (this.phaseStartedAt > 0 && this.run.phase !== phase) {
      this.log('info', `⏱ ${this.run.phase} phase took ${((now - this.phaseStartedAt) / 1000).toFixed(1)}s`)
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
    this.persistThread(run)
    this.log('success', 'Run complete.')
    this.emit({ type: 'run', run })
    this.emit({ type: 'done', runId: run.id, phase, report: run.report })
  }

  /** Append to the durable run thread AND the streamed log (one call, no dup). */
  private note(kind: ThreadEntry['kind'], text: string, level: OrchLogLevel = 'info'): void {
    this.thread.push({ at: Date.now(), kind, text })
    this.log(level, text)
  }

  private log(level: OrchLogLevel, message: string): void {
    if (!this.run) return
    const entry: OrchLogEntry = { at: Date.now(), phase: this.run.phase, level, message }
    this.logLines.push(entry)
    // Amortized ring buffer: bulk-trim only after a slack overshoot.
    if (this.logLines.length > 600) this.logLines.splice(0, this.logLines.length - 500)
    this.emit({ type: 'log', runId: this.run.id, entry })
  }

  /**
   * Persist the append-only decision thread to the shared artifact store as a
   * durable, auditable record of what the run tried/kept/rejected — so the run
   * outlives the trimmed in-memory log and chat state. Best-effort; no-op
   * without an artifact store; never throws.
   */
  private persistThread(run: OrchRun): void {
    if (!this.artifacts || this.thread.length === 0) return
    const section = (kind: ThreadEntry['kind'], heading: string): string[] => {
      const rows = this.thread.filter((t) => t.kind === kind)
      return rows.length ? [`## ${heading}`, ...rows.map((t) => `- ${t.text}`), ''] : []
    }
    const body = [
      `# Swarm thread — ${run.goal}`,
      `Run ${run.id} · phase ${run.phase} · ${new Date(run.updatedAt).toISOString()}`,
      '',
      ...section('tried', 'Tried'),
      ...section('kept', 'Kept'),
      ...section('rejected', 'Rejected'),
      ...section('note', 'Notes')
    ].join('\n')
    try {
      this.artifacts.put({ scope: run.workspace, workspace: run.workspace, name: `swarm-thread:${run.id}`, kind: 'thread', content: body, producer: 'swarm' })
    } catch (err) {
      // The swarm's tried/kept/rejected thread is the run's audit trail; losing
      // it leaves the Swarm view showing an outcome with no reasoning behind it.
      report({
        code: 'swarm.thread_persist_failed',
        source: 'agent',
        severity: 'warning',
        userMessage: 'The swarm reasoning thread could not be saved.',
        error: err,
        recoverable: true,
        notify: false
      })
    }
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
function isTerminal(phase: OrchPhase): boolean {
  return phase === 'done' || phase === 'error' || phase === 'cancelled'
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
