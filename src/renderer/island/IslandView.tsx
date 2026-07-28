import { useCallback, useEffect, useRef, useState } from 'react'
import { swallow } from '@shared/swallow'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { Mic, MicOff, AlertTriangle, Maximize2, Square } from 'lucide-react'
import type { IslandState, IslandStatus, VoiceState, VoiceStatus } from '@shared/types'
import { codexa, hasBridge } from '../main/lib/api'
import { useVoicePlayback } from '../main/hooks/useVoicePlayback'
import { useContinuousListen } from '../main/hooks/useContinuousListen'
import { createPushToTalkCapture, type PushToTalkCapture } from '../main/audio/pushToTalk'
import { logClientError } from '../clientLog'
import { playEarcon } from './earcons'
import './island.css'

const STATE_COLOR: Record<IslandStatus, string> = {
  idle: '#64748b',
  listening: '#22d3ee',
  thinking: '#a78bfa',
  speaking: '#34d399',
  acting: '#f59e0b'
}

const STATE_LABEL: Record<IslandStatus, string> = {
  idle: 'Ready',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
  acting: 'Working'
}

/** Voice state-machine status mapped onto the island visual vocabulary. */
const VOICE_TO_ISLAND: Record<VoiceStatus, IslandStatus> = {
  idle: 'idle',
  listening: 'listening',
  processing: 'thinking',
  speaking: 'speaking'
}

const VOICE_LABEL: Record<VoiceStatus, string> = {
  idle: 'Ready',
  listening: 'Listening',
  processing: 'Processing',
  speaking: 'Speaking'
}

const DEFAULT_STATE: IslandState = { status: 'idle', mode: 'compact', accent: '#ededf0' }

/** A tiny hint of a tool's key argument for the island activity line. */
function toolHint(input: Record<string, unknown>): string {
  const k = ['url', 'name', 'query', 'text', 'key', 'ref'].find((key) => input[key] != null)
  if (!k) return ''
  return ` ${shorten(String(input[k]), 36)}`
}

/** Keep only the readable tail of a streaming text snippet. */
function tailText(s: string): string {
  const clean = s.replace(/\s+/g, ' ').trimStart()
  return clean.length > 90 ? `…${clean.slice(clean.length - 90)}` : clean
}

function shorten(s: string, max = 60): string {
  const clean = (s ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

export function IslandView() {
  const [state, setState] = useState<IslandState>(DEFAULT_STATE)
  const [voice, setVoice] = useState<VoiceState>({ status: 'idle' })
  const [agent, setAgent] = useState<{ active: boolean; prompt: string }>({ active: false, prompt: '' })
  // Rolling, single-line feed of the agent's latest action during desktop
  // control, so the minimized island shows live work (then it's replaced by the
  // next action — keeping the footprint tiny).
  const [activity, setActivity] = useState('')
  const agentTaskRef = useRef<string | null>(null)
  const [active, setActive] = useState(false)
  const [micError, setMicError] = useState<string | null>(null)
  const [earconsEnabled, setEarconsEnabled] = useState(true)
  const [bargeInEnabled, setBargeInEnabled] = useState(true)
  // Seeded to the SETTINGS default, not a 2500 ms placeholder. `getSettings()`
  // resolves asynchronously, so the old value applied to the first utterance of
  // every session — and permanently if that call ever failed.
  const [endpointMs, setEndpointMs] = useState(350)
  const [maxSegmentMs, setMaxSegmentMs] = useState(15000)
  const transcriptRef = useRef<HTMLDivElement>(null)
  const reduceMotion = useReducedMotion()
  // Previous voice status, to fire earcons only on the meaningful transitions.
  const prevVoiceStatus = useRef<VoiceStatus>('idle')
  // Previous "turn accepted, still silent" flag — the thinking cue is edge-triggered.
  const prevThinking = useRef(false)

  // Mic capture lives in a ref — it must survive renders and be torn down
  // imperatively on unmount without re-triggering effects. Shared with the
  // composer's mic button, and captures the 16 kHz mono PCM that STT wants
  // directly (no WebM encode + ffmpeg decode round-trip).
  const captureRef = useRef<PushToTalkCapture | null>(null)

  // Play synthesized KittenTTS audio here — but ONLY when this window is
  // actually visible (`mode==='persistent'` keeps it on-screen, and
  // `agent.active` shows it during desktop control). Otherwise the always-
  // visible main window handles playback (App.tsx mounts the same hook).
  // A never-shown BrowserWindow flakes on <audio>.play() on Linux Electron,
  // which is exactly why silent replies were happening.
  useVoicePlayback(
    state.mode === 'persistent' || agent.active || voice.island === true || voice.continuous === true
  )

  const capture = useCallback((): PushToTalkCapture => {
    if (!captureRef.current) captureRef.current = createPushToTalkCapture()
    return captureRef.current
  }, [])

  const stopRecording = useCallback(() => {
    const cap = captureRef.current
    if (!cap) return
    cap
      .stop()
      .then((base64) => (base64 && hasBridge ? codexa.sendVoiceAudio(base64) : undefined))
      .catch((err) => logClientError('voice.capture', 'could not deliver the island clip', err))
  }, [])

  const startRecording = useCallback(async () => {
    setMicError(null)
    const result = await capture().start()
    if (result !== 'ok') {
      setMicError(result === 'denied' ? 'Microphone access denied' : 'Microphone unavailable')
    }
  }, [capture])

  // ── Bridge subscriptions ──────────────────────────────────────────────────
  useEffect(() => {
    if (!hasBridge) return
    const subs: Array<() => void> = [
      codexa.onIslandState(setState),
      codexa.onVoiceState((v) => setVoice(v)),
      codexa.onVoiceTranscript((t) => setVoice((prev) => ({ ...prev, transcript: t }))),
      codexa.onAgentControl((c) => {
        if (c.surface !== 'desktop') return
        // The island is the FOREGROUND takeover surface (main window hides to
        // this pill). BACKGROUND (cua) control is co-work — it's shown by the
        // main window's live-tracks panel, NOT here — so the island must not
        // treat it as "controlling": no forced-show, no "Agent controlling
        // desktop" label, no island playback. Gate on the effective mode.
        const foreground = c.mode !== 'background'
        setAgent({ active: c.active && foreground, prompt: c.prompt ?? '' })
        if (c.active) {
          agentTaskRef.current = c.taskId
          setActivity('')
        } else if (agentTaskRef.current === c.taskId) {
          agentTaskRef.current = null
          setActivity('')
        }
      }),
      // Voice-pipeline errors (STT/TTS/turn failures). The main window toasts
      // these, but it is usually hidden during island mode — so surface hard
      // errors on the pill itself, where the user can actually see them.
      codexa.onVoiceNotice((n) => {
        if (n.level === 'error') setMicError(n.message)
      }),
      // Live work feed: surface the agent's latest action for the desktop task.
      codexa.onAgentEvent((e) => {
        if (!('taskId' in e) || e.taskId !== agentTaskRef.current) return
        if (e.type === 'tool_call') {
          setActivity(`↗ ${e.name}${toolHint(e.input)}`)
        } else if (e.type === 'text_delta') {
          setActivity((prev) => tailText(prev.startsWith('↗') ? e.text : prev + e.text))
        } else if (e.type === 'tool_result') {
          setActivity((prev) => (e.isError ? `⚠ ${shorten(e.result)}` : prev))
        } else if (e.type === 'done') {
          setActivity('✓ Done')
        }
      })
    ]
    return () => {
      for (const unsub of subs) unsub()
    }
  }, [])

  // ── Drive mic capture off the backend voice state machine ──────────────────
  // Capture when THIS island owns the turn (its own mic toggle is on) OR when
  // the engine asks for hands-free follow-up (`autoCapture`). The global
  // 'listening' state is broadcast to every window, so keying purely off it
  // made the island double-record the composer's push-to-talk; and we must
  // never open a hot mic while the agent controls the desktop.
  // Single-shot capture (manual mic toggle + hands-free follow-up). Explicitly
  // NOT used in continuous wake-word mode — that path is owned by the VAD
  // segmenter below, so the two never fight over the mic.
  const followUpCapture =
    voice.status === 'listening' && Boolean(voice.autoCapture) && !agent.active && !voice.continuous
  useEffect(() => {
    if (!hasBridge) return
    if ((active || followUpCapture) && voice.status === 'listening' && !voice.continuous) {
      startRecording().catch((err) => logClientError('voice.capture', 'island push-to-talk start failed', err))
    } else {
      // Not our turn (or left `listening`, or continuous mode owns it) → stop.
      stopRecording()
    }
  }, [active, followUpCapture, voice.status, voice.continuous, startRecording, stopRecording])

  // Continuous wake-word capture (island mode). Keyed off the whole-session
  // `voice.island` flag (present on listening AND speaking states) rather than
  // `voice.continuous` (listening-only) so the mic stream is STABLE across the
  // listen↔speak loop instead of being torn down and rebuilt every turn. Kept
  // hot through `speaking` so the user can barge in — the hook itself applies a
  // raised threshold + sustained-speech gate during playback and only captures
  // when `bargeIn` is enabled, so with barge-in off nothing is recorded while
  // the assistant talks. Released on idle (keep-listen timeout) and never hot
  // during agent desktop control.
  const continuousActive =
    hasBridge &&
    Boolean(voice.island) &&
    (voice.status === 'listening' || voice.status === 'speaking') &&
    !agent.active
  const sendSegment = useCallback((base64: string) => {
    if (hasBridge) void codexa.sendVoiceAudio(base64)
  }, [])
  const sendInterim = useCallback((base64: string) => {
    if (hasBridge) void codexa.sendVoiceInterim(base64)
  }, [])
  // A genuine barge-in began mid-reply → tell the engine to cut the reply and
  // capture the user's incoming words as the next input.
  const onSpeechStart = useCallback(() => {
    if (hasBridge) void codexa.voiceControl('bargein')
  }, [])
  // Continuous capture failing used to be invisible: the engine had already been
  // put into continuous listening, so the pill said "Listening…" while no
  // microphone was attached and no state could ever advance. Surfacing it here
  // makes the pill show the fault (and its error tone) instead.
  const onCaptureError = useCallback((message: string | null) => setMicError(message), [])
  useContinuousListen({
    enabled: continuousActive,
    speaking: voice.status === 'speaking',
    bargeIn: bargeInEnabled,
    endpointMs,
    maxSegmentMs,
    onSegment: sendSegment,
    onInterim: sendInterim,
    onSpeechStart,
    onError: onCaptureError
  })

  // Reset the mic toggle once the loop fully returns to idle.
  useEffect(() => {
    if (voice.status === 'idle') setActive(false)
  }, [voice.status])

  // ── Load the earcons toggle + keep it in sync ──────────────────────────────
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const apply = (s: { voice: { earcons: boolean; bargeIn: boolean; endpointMs: number; maxSegmentMs: number } }): void => {
      setEarconsEnabled(s.voice.earcons)
      setBargeInEnabled(s.voice.bargeIn)
      setEndpointMs(s.voice.endpointMs)
      setMaxSegmentMs(s.voice.maxSegmentMs)
    }
    // Without settings the island runs on defaults, so a failure here silently
    // ignores the user's voice configuration (engine, endpointing, barge-in).
    void codexa
      .getSettings()
      .then((s) => {
        if (alive) apply(s)
      })
      .catch((err) => swallow(err, 'ui.island_settings_load_failed', {}, 'warn'))
    const unsub = codexa.onSettingsChanged(apply)
    return () => { alive = false; unsub() }
  }, [])

  // ── Earcons: chime on meaningful voice-state transitions ───────────────────
  // listen → entering `listening`; done → back to `idle` after `speaking`.
  useEffect(() => {
    const prev = prevVoiceStatus.current
    if (voice.status === prev) return
    if (voice.status === 'listening') {
      playEarcon('listen', earconsEnabled)
    } else if (voice.status === 'idle' && prev === 'speaking') {
      playEarcon('done', earconsEnabled)
    }
    prevVoiceStatus.current = voice.status
  }, [voice.status, earconsEnabled])

  // Thinking cue. Fired off `voice.thinking` rather than a status change because
  // in island mode the status stays `listening` while the agent works (the mic is
  // held open for barge-in) — so there is no status transition to hang this on.
  // This is the acknowledgement that used to be missing entirely: the seconds
  // between the user's last word and the first synthesized one were silent and
  // unlabelled, which reads as "it never heard me".
  useEffect(() => {
    const thinking = voice.thinking === true
    if (thinking && !prevThinking.current) playEarcon('think', earconsEnabled)
    prevThinking.current = thinking
  }, [voice.thinking, earconsEnabled])

  // Error tone on mic error / STT-unavailable.
  useEffect(() => {
    if (micError) playEarcon('error', earconsEnabled)
  }, [micError, earconsEnabled])

  // ── Full teardown on unmount ───────────────────────────────────────────────
  useEffect(() => {
    return () => {
      // Abort, not stop: an unmount should release the mic, not deliver a clip
      // to an engine whose window is going away.
      captureRef.current?.abort()
      captureRef.current = null
      if (typeof window !== 'undefined' && window.speechSynthesis) {
        window.speechSynthesis.cancel()
      }
    }
  }, [])

  // Auto-scroll the caption to the latest text.
  useEffect(() => {
    const body = transcriptRef.current
    if (!body) return
    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40
    if (nearBottom) body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' })
  }, [voice.transcript, activity])

  // Never render a blank island: when the pill is "hidden" but the agent is
  // controlling the desktop or voice is active, still show it (with the restore
  // control) so the app can't get stuck invisible/unrecoverable.
  if (state.mode === 'hidden' && !agent.active && !active && voice.status === 'idle') return null

  const voiceEngaged = active || voice.status !== 'idle'
  const isError = Boolean(micError)
  // A turn that is running but hasn't spoken yet reads as `thinking`, even though
  // the underlying status is still `listening` (the mic stays open for barge-in).
  const isThinking = voice.thinking === true
  const status: IslandStatus = isError
    ? 'idle'
    : voiceEngaged
      ? isThinking
        ? 'thinking'
        : VOICE_TO_ISLAND[voice.status]
      : state.status
  // Stop is offered from the moment a turn is accepted, not only once it starts
  // speaking: the several seconds an agent spends thinking or running tools used
  // to be uninterruptible from the island, with no visible way to abandon a
  // request the user had already changed their mind about.
  const showStop = !isError && !agent.active && voiceEngaged && (voice.status === 'speaking' || isThinking)
  // Hands-free follow-up window → hint the user they can just keep talking.
  const inFollowUp = voice.status === 'listening' && Boolean(voice.followUp)
  // Continuous wake-word listening → show it's queueing, with the pending count.
  const continuousListening = voice.status === 'listening' && Boolean(voice.continuous)
  const queued = voice.queued ?? 0
  const color = agent.active ? '#ededf0' : STATE_COLOR[status]
  const label = isError
    ? micError ?? 'Microphone error'
    : agent.active
      ? 'Agent controlling desktop'
      : voiceEngaged
        ? isThinking
          ? 'Thinking…'
          : continuousListening
            ? queued > 0
              ? `Listening · ${queued} queued`
              : 'Listening…'
            : inFollowUp
              ? 'Listening for follow-up…'
              : VOICE_LABEL[voice.status]
        : state.label || STATE_LABEL[state.status]
  const caption = agent.active ? activity || agent.prompt : voice.transcript
  const showTranscript =
    (agent.active && Boolean(activity || agent.prompt)) ||
    (voiceEngaged && voice.status !== 'idle' && Boolean(caption))

  const toggleMic = () => {
    if (!hasBridge) return
    setMicError(null)
    const capturing = active || followUpCapture || continuousActive
    if (capturing) {
      setActive(false)
      void codexa.voiceControl('stop')
      // Don't wait on the round-trip — flush capture immediately too.
      stopRecording()
    } else {
      setActive(true)
      void codexa.voiceControl('start')
    }
  }

  // Barge-in: interrupt the current spoken reply. The engine flushes the TTS
  // pipeline (renderer audio stops via `voice:flush`) and returns to idle.
  const bargeIn = () => {
    if (!hasBridge) return
    setActive(false)
    void codexa.voiceControl('bargein')
    stopRecording()
  }

  return (
    <div className="island-stage">
      <motion.div
        className={`island-pill island--${status} ${agent.active ? 'island--agent' : ''} ${showTranscript ? 'expanded' : ''}`}
        style={{ ['--state-color' as string]: color, ['--state-soft' as string]: `${color}40` }}
        layout
        transition={reduceMotion ? { duration: 0 } : { type: 'spring', stiffness: 320, damping: 30 }}
      >
        <div className="island-row">
          {isError ? (
            <span className="island-icon" aria-hidden>
              <AlertTriangle size={15} />
            </span>
          ) : (
            <span className={`island-dot island-dot--${status}`} aria-hidden />
          )}

          <div className="island-wave" aria-hidden>
            {Array.from({ length: 5 }).map((_, i) => (
              <span key={i} className="island-bar" style={{ animationDelay: `${i * 0.12}s` }} />
            ))}
          </div>

          <span className={`island-label ${inFollowUp ? 'island-label--followup' : ''}`} role="status" aria-live="polite">
            {label}
          </span>

          {showStop && (
            <button
              type="button"
              className="island-mic island-stop"
              onClick={bargeIn}
              aria-label="Stop speaking"
              title="Stop"
            >
              <Square size={13} />
            </button>
          )}

          <button
            type="button"
            className={`island-mic ${active || followUpCapture || continuousActive ? 'active' : ''}`}
            onClick={toggleMic}
            aria-label={active ? 'Stop listening' : 'Start listening'}
            aria-pressed={active || followUpCapture || continuousActive}
          >
            {active || followUpCapture || continuousActive ? <Mic size={15} /> : <MicOff size={15} />}
          </button>

          <button
            type="button"
            className="island-mic island-restore"
            onClick={() => { if (hasBridge) void codexa.windowControl('restore') }}
            aria-label="Open Codexa window"
            title="Open Codexa window"
          >
            <Maximize2 size={14} />
          </button>
        </div>

        <AnimatePresence>
          {showTranscript && (
            <motion.div
              className="island-panel"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={reduceMotion ? { duration: 0 } : { duration: 0.25, ease: [0.34, 1.56, 0.64, 1] }}
            >
              <div className="island-panel-body" ref={transcriptRef} aria-live="polite">
                {caption}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </div>
  )
}
