/**
 * The workspace → WhatsApp relay gateway.
 *
 * Every request another Codexa workspace makes toward WhatsApp enters through
 * {@link WhatsAppRelayGateway.submit}. The request is persisted first (its
 * idempotency key makes a retry return the existing relay instead of running
 * again), held for the owner when the approval policy says so, and then routed:
 *
 *   • to one chat's worker when the request names a chat (`recipientJid`);
 *   • to the master console otherwise, where the master resolves the chat or
 *     reports the candidates back instead of guessing.
 *
 * The relay row is updated at every step, so the Master panel shows the same
 * lifecycle the requesting workspace was told about.
 */
import type { WaRelay, WaRelayTaskType } from '@shared/waMaster'
import type { WhatsAppMasterService } from './WhatsAppMasterService'
import { buildRelayPrompt } from './masterPrompts'

export interface RelayRunResult {
  ok: boolean
  text: string
  error?: string
  /** Absolute file paths the run produced/fetched (handed back to the requester). */
  artifacts?: string[]
}

/** How the gateway starts work. {@link createWaRelayTransport} implements it over the
 *  WhatsApp bridge; tests supply a fake. `started` resolves with the agent task id. */
export interface WaRelayTransport {
  assignWorker(
    jid: string,
    instruction: string,
    opts: { relayId: string; origin: string }
  ): { started: Promise<string>; done: Promise<RelayRunResult> }
  runMaster(
    prompt: string,
    opts: {
      relayId: string
      displayText: string
      /** Addressed master session (`ws:whatsapp-<uuid>`); absent ⇒ stable per-origin relay session. */
      sessionId?: string
      fromWorkspace?: string
      fromSession?: string
    }
  ): { started: Promise<string>; done: Promise<RelayRunResult> }
}

export interface RelaySubmission {
  fromWorkspace: string
  fromSession?: string
  fromTaskId?: string
  requestedBy?: string
  intent: string
  files?: Array<{ name: string; path?: string }>
  /** The chat this request is for (explicit, or adopted by the hub). */
  recipientJid?: string
  recipientName?: string
  /** Explicit WhatsApp MASTER session id to run the relay in (whatsapp route only). */
  targetSessionId?: string
  taskType?: WaRelayTaskType
  commId?: string
  idempotencyKey?: string
  priority?: 'low' | 'normal' | 'high'
}

export type RelayAdmission =
  | { kind: 'running'; relay: WaRelay; finished: Promise<WaRelay> }
  | { kind: 'held'; relay: WaRelay; reason: string }
  | { kind: 'duplicate'; relay: WaRelay }
  | { kind: 'failed'; relay: WaRelay; error: string }

export interface WhatsAppRelayGatewayDeps {
  ownerName: () => string
  approvalPolicy?: () => 'sensitive' | 'always' | 'never'
}

export class WhatsAppRelayGateway {
  constructor(
    private readonly master: WhatsAppMasterService,
    private readonly transport: WaRelayTransport,
    private readonly deps: WhatsAppRelayGatewayDeps
  ) {}

  /** Admit one workspace request. Never runs a duplicate and never sends a held one. */
  async submit(req: RelaySubmission): Promise<RelayAdmission> {
    const { relay, duplicate } = this.master.admitRelay({
      fromWorkspace: req.fromWorkspace,
      ...(req.fromSession ? { fromSession: req.fromSession } : {}),
      ...(req.fromTaskId ? { fromTaskId: req.fromTaskId } : {}),
      requestedBy: req.requestedBy ?? 'owner',
      ...(req.recipientJid ? { recipientJid: req.recipientJid } : {}),
      ...(req.recipientName ? { recipientName: req.recipientName } : {}),
      ...(req.targetSessionId ? { targetSessionId: req.targetSessionId } : {}),
      taskType: req.taskType ?? 'message',
      instruction: req.intent,
      files: req.files ?? [],
      ...(req.priority ? { priority: req.priority } : {}),
      ...(req.commId ? { commId: req.commId } : {}),
      ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}),
      approvalPolicy: this.deps.approvalPolicy?.() ?? 'sensitive'
    })
    if (duplicate) return { kind: 'duplicate', relay }
    if (relay.requiresApproval) {
      const held = this.master.updateRelay(relay.id, 'awaiting_approval') ?? relay
      return { kind: 'held', relay: held, reason: relay.approvalReason ?? 'owner approval required' }
    }
    return this.start(relay)
  }

  /** The owner's decision on a held relay. Null when it is not awaiting approval. */
  async decide(relayId: string, approve: boolean): Promise<RelayAdmission | null> {
    const relay = this.master.getRelay(relayId)
    if (!relay || relay.status !== 'awaiting_approval') return null
    if (!approve) {
      const cancelled = this.master.updateRelay(relayId, 'cancelled', { error: 'rejected by the owner' }) ?? relay
      return { kind: 'failed', relay: cancelled, error: 'rejected by the owner' }
    }
    const accepted = this.master.updateRelay(relayId, 'accepted') ?? relay
    return this.start(accepted)
  }

  private start(relay: WaRelay): RelayAdmission {
    const relayId = relay.id
    if (relay.recipientJid) {
      const jid = relay.recipientJid
      this.master.updateRelay(relayId, 'routed', {
        route: 'worker',
        recipientJid: jid,
        ...(relay.recipientName ? { recipientName: relay.recipientName } : {})
      })
      const run = this.transport.assignWorker(jid, workerInstruction(relay), {
        relayId,
        origin: `relay:${relay.fromWorkspace}`
      })
      this.master.updateRelay(relayId, 'assigned')
      return this.track(relay, run)
    }
    this.master.updateRelay(relayId, 'routed', { route: 'master' })
    const prompt = buildRelayPrompt({
      ownerName: this.deps.ownerName(),
      fromWorkspace: relay.fromWorkspace,
      relayId,
      instruction: relay.instruction,
      files: relay.files,
      route: 'master'
    })
    const run = this.transport.runMaster(prompt, {
      relayId,
      displayText: `[relay from ${relay.fromWorkspace}] ${relay.instruction.slice(0, 200)}`,
      ...(relay.targetSessionId ? { sessionId: relay.targetSessionId } : {}),
      fromWorkspace: relay.fromWorkspace,
      ...(relay.fromSession ? { fromSession: relay.fromSession } : {})
    })
    return this.track(relay, run)
  }

  private track(
    relay: WaRelay,
    run: { started: Promise<string>; done: Promise<RelayRunResult> }
  ): RelayAdmission {
    const relayId = relay.id
    run.started
      .then((agentTaskId) => this.master.updateRelay(relayId, 'processing', { agentTaskId }))
      .catch((err) => {
        void err
        return undefined
      })
    const finished = run.done.then((r) => {
      const settled = this.settle(relay, r)
      return r.artifacts && r.artifacts.length > 0 ? { ...settled, artifacts: [...r.artifacts] } : settled
    })
    return { kind: 'running', relay: this.master.getRelay(relayId) ?? relay, finished }
  }

  private settle(relay: WaRelay, r: RelayRunResult): WaRelay {
    const next = this.master.updateRelay(
      relay.id,
      r.ok ? 'completed' : 'failed',
      r.ok
        ? { result: r.text || '(the worker finished without a report)' }
        : { error: r.error ?? 'did not finish', ...(r.text ? { result: r.text } : {}) }
    )
    return next ?? relay
  }
}

/**
 * The instruction a worker receives: the request plus the exact file paths to send.
 *
 * CROSS-WORKSPACE FILE-SHARING RULE (Item 5c): a file may only move between
 * scopes as a SCOPED COPY into the destination chat's folder — never by
 * handing a raw path across scopes. These `relay.files[].path` values are the
 * SOURCE paths (owner workspace, transfers dir, …), NOT paths the worker may
 * send: the worker is jailed to its own chat folder and its send tools refuse
 * anything outside it, so a raw owner path here fails closed by design.
 *
 * The copy itself happens in the bridge: before the worker turn starts,
 * `assignWorkerTask` runs each file through `scopeFileForChat` (validate +
 * copy into the worker chat's folder) and rewrites the paths in this
 * instruction to the CHAT-LOCAL copies — only then can the worker read the
 * file (file tools / `whatsapp_send_media` by its chat-local path) and send
 * it. A file that fails validation fails the whole assignment instead, so a
 * master-assigned file is refused rather than sent from the wrong place, and
 * the worker must say so instead of sending a different file. This function
 * intentionally does NOT rewrite the paths itself: it is pure text, with no
 * filesystem or chat-dir access, and inventing a chat-local path here would
 * be a lie.
 */
export function workerInstruction(relay: WaRelay): string {
  if (relay.files.length === 0) return relay.instruction
  const files = relay.files.map((f) => `• ${f.name}${f.path ? ` — ${f.path}` : ''}`).join('\n')
  return `${relay.instruction}\nFiles to send (whatsapp_send_media, each once, to this chat):\n${files}`
}

/** Adapter from the WhatsApp bridge's task API to the gateway's transport. */
export function createWaRelayTransport(bridge: {
  assignWorkerTask(
    jid: string,
    instruction: string,
    opts: { origin?: string; relayId?: string }
  ): {
    started: Promise<string>
    done: Promise<{ status: string; result?: string; error?: string; artifacts?: string[] } | null>
  }
  runMasterTask(
    prompt: string,
    opts: { displayText: string; sessionId?: string; originKey?: string }
  ):
    | { started: Promise<string>; done: Promise<{ status: 'done' | 'error' | 'timeout'; text: string; error?: string; artifacts?: string[] }> }
    | Promise<{ started: Promise<string>; done: Promise<{ status: 'done' | 'error' | 'timeout'; text: string; error?: string; artifacts?: string[] }> }>
}): WaRelayTransport {
  return {
    assignWorker(jid, instruction, opts) {
      const r = bridge.assignWorkerTask(jid, instruction, { origin: opts.origin, relayId: opts.relayId })
      return {
        started: r.started,
        done: r.done.then((t) => {
          const ok = t?.status === 'completed'
          return {
            ok,
            text: t?.result ?? '',
            ...(ok ? {} : { error: t?.error ?? 'the worker did not complete the task' }),
            ...(t?.artifacts && t.artifacts.length > 0 ? { artifacts: [...t.artifacts] } : {})
          }
        })
      }
    },
    runMaster(prompt, opts) {
      const originKey = `${opts.fromWorkspace ?? 'workspace'}:${opts.fromSession ?? opts.relayId}`
      const runP = Promise.resolve()
        .then(() =>
          bridge.runMasterTask(prompt, {
            displayText: opts.displayText,
            ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
            originKey
          })
        )
        .catch((err) => ({
          started: Promise.reject(err instanceof Error ? err : new Error(String(err))),
          done: Promise.resolve({
            status: 'error' as const,
            text: '',
            error: err instanceof Error ? err.message : String(err)
          })
        }))
      return {
        started: runP.then((r) => r.started),
        done: runP.then((r) => r.done).then((o) => ({
          ok: o.status === 'done',
          text: o.text,
          ...(o.error ? { error: o.error } : {}),
          ...(o.artifacts && o.artifacts.length > 0 ? { artifacts: [...o.artifacts] } : {})
        }))
      }
    }
  }
}
