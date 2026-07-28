# Vox — Voice Agent Runtime

A redesign of the voice environment from **one object that does everything** into
**independent actors coordinated by a cooperative scheduler over an append-only
event log**.

Target subsystem: `src/main/voice/`. New code lives in `src/main/voice/vox/`.
Nothing outside the voice layer changes shape — the runtime is introduced behind
the existing `IVoiceEngine` contract (`src/main/contracts.ts:901`).

---

## 0. Why

`VoiceEngine.ts` is **1613 lines** holding, in one object, with ~30 mutable
fields guarding each other:

| Concern | Evidence in the current file |
|---|---|
| Capture + STT admission | `ingestAudio`, `finalSttTail`, `sttBusy`, `_sttRateWindow`, `MAX_FINAL_STT_QUEUE` |
| Live captions | `ingestInterim`, `interimBusy`, `pendingInterim` |
| Turn-taking / continuation | `startOrExtendTurn`, `restartable`, `aggregateBuf`, `turnGen` |
| Agent turn lifecycle | `startVoiceTurn`, `voiceTaskId`, `beginSpeaking`, `finishSpeaking` |
| Sentence segmentation for TTS | `flushSentences`, `spokenLen`, `firstPhraseBreak` |
| Speech emission | `enqueueSpeak`, `speakBackchannel`, `runtime.speak` |
| Playback drain / follow-up mic | `awaitingDrain`, `playbackIdle`, `drainSafetyTimer`, `armFollowUp` |
| Echo suppression | `recentSpoken`, `isSelfEcho`, `ECHO_WINDOW_MS` |
| Reflex commands | `handleReflex`, `REFLEX_STOP` |
| Island session mode | `islandMode`, `enterIslandMode`, `enterListening`, `wakeQueue` |
| Desktop-control narration | `onAgentControl`, `agentActive` |
| Sub-agent narration | `narrateSubAgent`, `narratedSub` |
| Thinking state + backchannel | `thinking`, `backchannelTimer`, `beginThinking` |
| Latency instrumentation | `latency`, `segmentTiming` |

Three structural consequences, all of which are the same bug in different clothes:

1. **Speech owns the conversation.** `finishSpeaking` decides whether the mic
   reopens, so the conversation cannot advance until audio has drained. A turn's
   progress is a function of the speaker.
2. **Exactly one thing can be happening.** `voiceTaskId` is a single slot.
   Starting anything cancels whatever was there. There is no way to answer a
   second question while the first answer is still being produced, and no way for
   long work to outlive the turn that asked for it.
3. **Every interaction is coupled through shared mutable flags.** `sttBusy`,
   `interimBusy`, `restartable`, `awaitingDrain`, `emittedForTurn`, `sayMode`,
   `thinking` — each pair of features that touches two of these has an implicit
   protocol between them, enforced nowhere.

The Wave 1 work made this pipeline *fast* (≈900 ms warm end-of-speech → first
audio, no ffmpeg, no duplicate Whisper pass). It did not make it *concurrent*.
Vox is the concurrency change.

---

## 1. Shape

```
                                 EventLog
                    (append-only, monotonic seq, bounded)
                                    │
        ┌──────────┬──────────┬─────┴─────┬──────────┬──────────┐
        ▼          ▼          ▼           ▼          ▼          ▼
    Listener   Dialogue    Planner     Task      Speech    Notifier
     Actor      Actor       Actor     Runtime   Scheduler   Actor
        │          │          │           │          │          │
        └──────────┴──────────┴───────────┴──────────┴──────────┘
                                    │
                              SafetyGate  (veto)
                                    │
                               WorldState
                       (read-only fold of the log)
                                    │
                                 Runtime
                     (cooperative scheduler, 20 ms tick)
```

Four ideas, in the order they constrain the design:

1. **Actor model.** Every subsystem is an actor with its own bounded mailbox. An
   actor's `receive` is synchronous and must return quickly; long work is
   *detached* and reports back as an event. No actor holds a reference to another
   actor. Nobody blocks anybody.
2. **Event sourcing.** Every meaningful state change is an immutable event
   appended to a single log with a monotonic sequence number. The log is the
   record of what happened; actors are just functions over it.
3. **Hierarchical state machines.** Each *conversation thread* and each *task*
   owns its own lifecycle. There is no global `status` that everything shares.
4. **Cooperative scheduling.** A runtime decides, every tick, who runs and what
   gets spoken — by priority, not by whoever happened to call first.

### What this buys, concretely

| Before | After |
|---|---|
| `voiceTaskId` — one turn, cancel-to-replace | N threads, each with its own lifecycle |
| Tool call blocks the turn that made it | `TaskSubmitted` → runs detached → reports by event |
| Silence during long work | `TaskProgress` → `SpeechRequested(normal)` → narrated |
| A notification either interrupts or is lost | 3 priority queues + interrupt/queue/defer/drop policy |
| Cancel = kill the turn | `TaskCancelled` → task cleans up; conversation is untouched |
| `sttBusy`/`interimBusy`/`restartable` cross-guards | mailbox ordering + per-thread state machines |

---

## 2. Event catalogue

`src/main/voice/vox/events.ts`. All events are immutable, serialisable, and past
tense — they record what *happened*, never what should happen. Commands enter the
system as events too (`ListenRequested`, not `startListening()`), so the log is a
complete causal history.

```
Envelope: { seq: number; at: number; event: VoxEvent }
```

**Input / listening**
| Event | Meaning |
|---|---|
| `ListenRequested` | Someone asked for the mic (`mode: push \| continuous`) |
| `ListenStopped` | Mic released (`reason`) |
| `UtteranceCaptured` | A final clip arrived (`clipId`, `bytes`, `capturedAt`) |
| `TranscriptPartial` | Best-effort caption text for a clip |
| `TranscriptFinal` | Authoritative text (`clipId`, `text`, `sttMs`) |
| `TranscriptRejected` | Dropped, with cause: `empty \| noise \| echo \| rate \| busy` |
| `UserSpeaking` | VAD says the user has the floor (`active: boolean`) |

**Dialogue**
| Event | Meaning |
|---|---|
| `ThreadOpened` | New conversation thread (`threadId`, `kind: foreground \| background`) |
| `TurnRequested` | Text should become a turn (`turnId`, `supersedes?`) |
| `TurnStarted` | The agent accepted it (`agentTaskId`) |
| `TurnText` | Streamed reply delta |
| `TurnFinished` | `reason: done \| error \| cancelled \| superseded` |
| `ThreadClosed` | Thread retired |

**Tasks (detached execution)**
| Event | Meaning |
|---|---|
| `TaskSubmitted` | `taskId`, `label`, `priority`, `deps[]`, `timeoutMs`, `maxAttempts`, `threadId?` |
| `TaskStarted` | Admitted by the scheduler and running (`attempt`) |
| `TaskProgress` | `pct` 0–100 and/or a `note` |
| `TaskFinished` | `summary` |
| `TaskFailed` | `error`, `attempt`, `willRetry` |
| `TaskCancelled` | `reason` |
| `TaskBlocked` | Waiting on `on: taskId[]` |

**Speech**
| Event | Meaning |
|---|---|
| `SpeechRequested` | `itemId`, `text`, `priority`, `policy`, `coalesceKey?`, `threadId?` |
| `SpeechStarted` | Handed to TTS |
| `SpeechFinished` | `reason: played \| interrupted \| dropped \| superseded \| failed` |
| `SpeechDrained` | Nothing queued and nothing audible |
| `SpeechFlushed` | Everything cleared (barge-in) |

**System**
| Event | Meaning |
|---|---|
| `UserInterrupted` | `source: voice \| ui \| reflex` |
| `AgentControlChanged` | The agent seized/released the desktop |
| `SafetyVeto` | A request was refused, with `subject` and `reason` |
| `RuntimeFault` | An actor threw; recorded rather than swallowed |

### Why past tense matters here

`UserInterrupted` is the whole barge-in protocol. Today interruption is four
separate code paths (`bargeIn()`, `handleReflex()`, `stop()`, and the renderer's
`onSpeechStart`) that each poke a different combination of `runtime.interrupt()`,
`chat.cancel()`, `cancelAggregate()`, `flushSpeech()` and `enterListening()`. As
one event, every actor decides for itself what interruption means to it:

- SpeechScheduler flushes its queues.
- DialogueManager marks the speaking thread `interrupted`.
- **TaskRuntime does nothing** — background work is deliberately unaffected.

That last line is the behaviour the current design cannot express.

---

## 3. Actors

Each actor declares an `interests` set; the runtime routes only those event types
into its mailbox. Ordering within a mailbox is FIFO by `seq`.

| Actor | Interests | Owns | Emits |
|---|---|---|---|
| **ListenerActor** | `ListenRequested`, `UtteranceCaptured`, `UserInterrupted`, `AgentControlChanged` | STT admission: rate limit, serialisation, noise/echo rejection | `TranscriptFinal/Partial/Rejected`, `ListenStopped` |
| **PlannerActor** | `TranscriptFinal` | Classification: reflex stop, explicit cancel, or route to a thread | `UserInterrupted`, `TaskCancelled`, `TurnRequested` |
| **DialogueActor** | `TurnRequested`, `TurnText`, `TurnFinished`, `UserInterrupted`, `TaskFinished` | Thread lifecycles; supersede-vs-barge-in; sentence segmentation for speech | `ThreadOpened/Closed`, `SpeechRequested`, `TurnStarted` |
| **TaskRuntimeActor** | `TaskSubmitted`, `TaskCancelled`, plus its own completions | Admission by dependency + concurrency, timeouts, retry/backoff, abort | `TaskStarted/Progress/Finished/Failed/Blocked` |
| **SpeechSchedulerActor** | `SpeechRequested`, `UserInterrupted`, `UserSpeaking`, `SpeechFinished` | The 3 priority queues and the interrupt decision | `SpeechStarted/Finished/Drained/Flushed` |
| **NotifierActor** | `TaskStarted/Progress/Finished/Failed/Cancelled` | Turning task lifecycle into *language*, debounced | `SpeechRequested` |
| **SafetyGate** | *(not an actor — a synchronous filter on `submit`)* | Vetoes | `SafetyVeto` |

**MemoryActor** is deliberately absent. Memory in this codebase is already a bus
subscriber off the critical path (`KnowledgeService.onAgentEvent`,
`LongTermProfileService.onAgentEvent`); re-homing it here would be churn without
a behavioural win. Vox emits `agent:event` on the existing bus, so those keep
working untouched.

### Actor contract

```ts
interface VoxActor {
  readonly id: string
  readonly interests: readonly VoxEventType[]
  receive(env: VoxEnvelope, ctx: ActorContext): void   // must be fast + sync
  tick?(now: number, ctx: ActorContext): void          // periodic work
  dispose?(): void
}

interface ActorContext {
  emit(event: VoxEvent): void
  world(): WorldSnapshot
  now(): number
  detach(label: string, work: (signal: AbortSignal) => Promise<void>): void
}
```

`detach` is the only way to do async work. It runs outside the tick, is tracked
so shutdown can await/abort it, and its outcome must re-enter as an event. An
actor that awaits inline is a bug — that is the property the current engine
violates in `processAudio` (which awaits Whisper while holding `sttBusy`).

---

## 4. Runtime (cooperative scheduler)

`vox/Runtime.ts`.

```
submit(event)                     → SafetyGate → EventLog.append → route to mailboxes
tick()  every TICK_MS = 20 ms     → multi-pass drain
```

**Multi-pass drain.** A naive scheduler delivers events emitted during tick *N*
in tick *N+1*, so a 5-hop causal chain (transcript → plan → turn → speech
request → speech start) costs 100 ms of pure scheduling latency. Instead, one
tick repeats passes until every mailbox is empty:

```
for pass in 0..MAX_PASSES:            # MAX_PASSES = 8
    delivered = 0
    for actor in actors:              # fixed priority order
        delivered += actor.drain(BUDGET_PER_PASS)   # BUDGET = 32
    if delivered == 0: break
else:
    emit RuntimeFault('drain budget exhausted')     # a cycle, not a stall
```

Same-tick propagation for realistic chains, with a hard bound so an event cycle
degrades to a logged fault instead of a hung main thread.

**Actor order** is fixed and meaningful — it is the priority inversion fix:

```
SpeechScheduler → Dialogue → Listener → Planner → TaskRuntime → Notifier
```

Speech runs first because it is the only actor with a real-time deadline; the
task runtime runs late because nothing is waiting on it within the tick.

**Fairness.** Per-actor per-pass budget (32 messages) means one flooded mailbox
cannot starve the others. Mailboxes are bounded (default 256) with an explicit
overflow policy per actor:

- `drop-oldest` for progress-like streams (a stale `TaskProgress` is worthless).
- `drop-newest` + `RuntimeFault` for command-like streams, where losing the
  *newest* is visible and losing an *older* one silently corrupts ordering.

**Coalescing.** A mailbox entry may carry a `coalesceKey`; a new entry with the
same key replaces the pending one in place, preserving position. This is how 200
`TaskProgress` events for task 51 become one pending item, without the producer
knowing anything about the consumer's speed.

---

## 5. WorldState

`vox/WorldState.ts` — a **pure fold**: `(state, event) => state`. No actor writes
to it; the runtime folds each appended event and hands actors a frozen snapshot.

```ts
interface WorldSnapshot {
  seq: number
  listening: { active: boolean; mode: ListenMode | null; userSpeaking: boolean }
  speech:    { speaking: boolean; itemId: string | null; queued: number; lastText: string }
  threads:   readonly ThreadView[]     // id, kind, state, turnId, silent, lastText
  tasks:     readonly TaskView[]       // id, label, status, pct, priority, deps, attempt
  agentControl: boolean
  faults: number
}
```

Two properties this gives that the current design lacks:

- **Every decision is auditable.** "Why did it interrupt?" is answered by the
  snapshot at that `seq` plus the event that caused it, not by reconstructing
  which of 30 booleans were set.
- **The renderer's `VoiceState` becomes a projection.** `VoxVoiceEngine` derives
  the existing `VoiceState` (status/transcript/queued/thinking/island) from the
  snapshot, so no renderer code changes and the two can never disagree.

---

## 6. Speech scheduler

The hardest component, and the one the current design conflates with the
conversation.

```
                      ┌── critical ──┐
SpeechRequested ──────┼── high ──────┼──► admit? ──► SpeechSink (TTS) ──► SpeechFinished
                      └── normal ────┘
```

**Priorities**
- `critical` — authentication prompt, payment confirmation, safety alert.
- `high` — a task finished, a task failed, a direct answer to the user.
- `normal` — progress narration, backchannel, ambient acknowledgement.

**Policies** (per item, orthogonal to priority)
| Policy | Behaviour |
|---|---|
| `interrupt` | Flush what's speaking and speak now |
| `queue` | Wait your turn, in priority order |
| `defer` | Wait until nothing is speaking **and** the user is not speaking |
| `drop-if-busy` | Skip entirely if anything is already speaking |

**Decision table** (`admit()` — a pure function, therefore testable):

| Requested | Nothing speaking | Something speaking | User speaking |
|---|---|---|---|
| critical | speak | **interrupt** | speak |
| high | speak | queue (front) | defer |
| normal | speak | queue (back) | defer |

Only `critical` may talk over the user. That single rule is what makes the mic
usable while the assistant narrates background work.

**Coalescing** answers "should it merge?": items carry a `coalesceKey`
(e.g. `task:51:progress`). A new item replaces a queued one with the same key,
so the user hears *the current* state of a task, never a backlog of stale
percentages. Merging is a queue operation, not a text operation — trying to splice
sentences mid-utterance is where this normally goes wrong.

---

## 7. Task runtime

`vox/TaskRuntime.ts`. Every task carries exactly what the current tool path
lacks (the audit's finding: *no wall-clock deadline anywhere*, tool timeouts that
*don't cancel*):

```ts
interface TaskSpec {
  id: string
  label: string                  // spoken, so it must be human ("Cloning the repository")
  priority: TaskPriority         // foreground | background | idle
  deps: readonly string[]        // dependency DAG, fail-closed on unknown/cycle
  timeoutMs: number              // real wall clock, enforced by abort
  maxAttempts: number            // retry with exponential backoff
  threadId?: string              // where the result is reported back
  payload: unknown
}
```

**Lifecycle**

```
queued ──deps met + slot free──► running ──► finished
   │                               │  │
   │                               │  └──timeout / error──► retrying ──► running
   │                               │                            └──attempts spent──► failed
   └──cancel──► cancelled          └──cancel──► cancelling ──cleanup──► cancelled
   │
   └──dep failed──► failed (cascade)
```

Rules:
- **Cancellation is cooperative and complete**: abort the signal, then wait for
  the executor to report, then emit `TaskCancelled`. A cancelled task never
  leaves a `running` row behind — the audit's complaint about
  `ToolRegistry.ts:161` resolving a timeout race and letting the late write land.
- **A cancelled task does not cancel its conversation**, and an interrupted
  conversation does not cancel its tasks. This is the decoupling.
- **Unknown or cyclic dependencies fail closed** rather than deadlocking.
- Concurrency cap per priority class, so background work cannot starve a
  foreground answer.

**Where tasks come from.** The planner does not need an extra LLM pass to guess
what is slow. The agent already marks its long-running tools (`longRunning: true`
on `spawn_subagents`, `run_swarm`, web search, …). The agent adapter maps a
`tool_call` for a long-running tool into `TaskSubmitted` and its result into
`TaskFinished`, so detachment and narration become real for the work that is
actually slow, using information the system already has.

---

## 8. Dialogue: threads, supersede, barge-in

Each thread is a state machine, and there can be several:

```
idle ──TurnRequested──► thinking ──TurnText──► responding ──drained──► idle
         ▲                  │                      │
         │                  └──UserInterrupted──► interrupted ──► idle
         └──────────── supersede (while silent) ───┘
```

The two interruption cases are now *different states* rather than the same
mutable flag:

- **Silent thread + new utterance → supersede.** The turn is replaced with the
  combined text. Invisible to the user, because nothing has been said yet. (This
  is Wave 1's continuation logic, promoted from a boolean to a state.)
- **Speaking thread + new utterance → barge-in.** `UserInterrupted`; speech
  flushes, the thread goes `interrupted`, and — critically — its background tasks
  keep running.

**Concurrent threads.** The example from the brief works directly: the repository
job runs on a background thread while "what's the weather tomorrow?" opens a
foreground thread. Both progress. When the repository task finishes, the notifier
requests `high`-priority speech tagged with the background thread, and the speech
scheduler decides when it fits.

---

## 9. Ports (the impure edge)

Everything platform-specific is a port, injected. The core has no Electron, no
`child_process`, no audio, no clock of its own — which is what makes it testable.

```ts
interface SttPort    { transcribe(clip: AudioClip, signal: AbortSignal): Promise<string> }
interface SpeechSink { speak(text, opts, signal): Promise<SpeechOutcome>; flush(): void; warm(): Promise<void> }
interface AgentPort  { start(text, opts): Promise<{ taskId }>; cancel(taskId): void; onEvent(cb): Unsub }
interface ClockPort  { now(): number; setTimer(ms, fn): Cancel }
interface TaskExecutorPort { run(spec, ctl): Promise<string> }
```

Adapters wrap what already exists and is good — they are thin on purpose:

| Port | Adapter over |
|---|---|
| `SttPort` | `voice/stt/SpeechToText.ts` (persistent whisper worker, content-hash coalescing) |
| `SpeechSink` | `voice/runtime/VoiceRuntime.ts` (sentence split, prosody, clip cache, `voice:audio`) |
| `AgentPort` | `chat/ChatService.ts` + `agent:event` bus translation |
| `ClockPort` | `Date.now` + `setTimeout`, faked wholesale in tests |

---

## 10. Integration and rollback

`vox/VoxVoiceEngine.ts` implements `IVoiceEngine` exactly as it stands today, so
`backend/ipc.ts`, the preload, and every renderer hook are untouched:

| `IVoiceEngine` method | Becomes |
|---|---|
| `start()` | `submit(ListenRequested{ push })` |
| `stop()` | `submit(ListenStopped)` + `submit(UserInterrupted{ ui })` |
| `ingestAudio(b64)` | `submit(UtteranceCaptured)` |
| `ingestInterim(b64)` | `submit(UtteranceCaptured{ partial })` |
| `bargeIn()` | `submit(UserInterrupted{ ui })` |
| `enterIslandMode()` | `submit(ListenRequested{ continuous })` |
| `onPlaybackIdle()` | `submit(SpeechFinished/SpeechDrained)` |
| `state()` | `project(world())` → `VoiceState` |
| `listVoices/catalog/preview` | delegated straight to `PluginRegistry`/`VoiceRuntime` |

**Rollback is a setting.** `voice.runtime: 'vox' | 'legacy'` selects the
implementation in `createBackend`. `VoiceEngine.ts` stays on disk and keeps
working. A change this size without an escape hatch would be irresponsible: the
audio path cannot be fully verified without a live microphone, so the person
running it needs a one-line way back.

---

## 11. What is verified, and what is not

The core is pure and deterministic with a fake clock, so these are asserted in
tests rather than asserted in prose:

- Scheduler: same-tick causal propagation; per-actor budget prevents starvation;
  a cycle produces `RuntimeFault` instead of hanging; a throwing actor is
  isolated.
- Task runtime: dependency ordering, cascade-fail, unknown/cyclic deps fail
  closed, timeout aborts, retry with backoff, cancel mid-flight, concurrency cap.
- Speech scheduler: the full decision table, coalescing, and that `normal` never
  talks over the user while `critical` always may.
- Dialogue: supersede while silent vs barge-in while speaking; **a barge-in does
  not cancel a background task**; concurrent threads both progress.
- WorldState: fold correctness and that snapshots are frozen.

**Not verified by tests, by nature:** microphone capture, actual audio
scheduling, Whisper accuracy, and TTS engine behaviour. Those are exercised by
the adapters over code that Wave 1 already hardened, and they need a live mic.

---

## 12. Build order

Each step is independently typecheckable and leaves the app working.

| # | Step | Risk |
|---|---|---|
| 1 | `events.ts`, `EventLog.ts`, `Mailbox.ts`, `Runtime.ts` | low — new, pure, unreachable |
| 2 | `WorldState.ts` | low |
| 3 | `TaskRuntime.ts` | low |
| 4 | `SpeechScheduler.ts` | low |
| 5 | `DialogueManager.ts`, `Planner.ts`, `NotifierActor.ts`, `SafetyGate.ts` | low |
| 6 | `ports.ts` + adapters | med — first contact with real services |
| 7 | `VoxVoiceEngine.ts` + `voice.runtime` setting | med — swaps the live engine |
| 8 | Tests for 1–5 | — |
| 9 | typecheck / lint / vitest / build | — |
