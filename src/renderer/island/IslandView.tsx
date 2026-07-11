import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { Mic, MicOff, AlertTriangle, Maximize2, Square } from 'lucide-react'
import type { IslandState, IslandStatus, VoiceState, VoiceStatus } from '@shared/types'
import { codexa, hasBridge } from '../main/lib/api'
import { useVoicePlayback } from '../main/hooks/useVoicePlayback'
import { useContinuousListen } from '../main/hooks/useContinuousListen'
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

/** Strip a `data:...;base64,` prefix from a FileReader data-URL, leaving the raw payload. */
function dataUrlToBase64(dataUrl: string): string {
  const comma = dataUrl.indexOf(',')
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
}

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
  const [endpointMs, setEndpointMs] = useState(2500)
  const [maxSegmentMs, setMaxSegmentMs] = useState(15000)
  const transcriptRef = useRef<HTMLDivElement>(null)
  const reduceMotion = useReducedMotion()
  // Previous voice status, to fire earcons only on the meaningful transitions.
  const prevVoiceStatus = useRef<VoiceStatus>('idle')

  // Mic capture state lives in refs — it must survive renders and be torn down
  // imperatively on unmount without re-triggering effects.
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])

  // Play synthesized KittenTTS audio here — but ONLY when this window is
  // actually visible (`mode==='persistent'` keeps it on-screen, and
  // `agent.active` shows it during desktop control). Otherwise the always-
  // visible main window handles playback (App.tsx mounts the same hook).
  // A never-shown BrowserWindow flakes on <audio>.play() on Linux Electron,
  // which is exactly why silent replies were happening.
  useVoicePlayback(
    state.mode === 'persistent' || agent.active || voice.island === true || voice.continuous === true
  )

  // True while we *want* to be recording — guards the async getUserMedia race
  // where the voice state may leave `listening` before the stream resolves.
  const recordingDesiredRef = useRef(false)

  const releaseStream = useCallback(() => {
    const stream = streamRef.current
    if (stream) {
      for (const track of stream.getTracks()) track.stop()
    }
    streamRef.current = null
  }, [])

  const stopRecording = useCallback(() => {
    recordingDesiredRef.current = false
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      // `onstop` assembles + sends the blob and releases the stream.
      recorder.stop()
    } else {
      releaseStream()
    }
  }, [releaseStream])

  const startRecording = useCallback(async () => {
    if (recorderRef.current) return // already capturing
    recordingDesiredRef.current = true
    setMicError(null)

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setMicError('Microphone unavailable')
      recordingDesiredRef.current = false
      return
    }

    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      setMicError('Microphone access denied')
      recordingDesiredRef.current = false
      return
    }

    // The voice state may have left `listening` while we awaited permission.
    if (!recordingDesiredRef.current) {
      for (const track of stream.getTracks()) track.stop()
      return
    }
    streamRef.current = stream

    const canWebm =
      typeof MediaRecorder !== 'undefined' &&
      typeof MediaRecorder.isTypeSupported === 'function' &&
      MediaRecorder.isTypeSupported('audio/webm')
    const recorder = canWebm
      ? new MediaRecorder(stream, { mimeType: 'audio/webm' })
      : new MediaRecorder(stream)
    chunksRef.current = []

    recorder.ondataavailable = (e: BlobEvent) => {
      if (e.data && e.data.size > 0) chunksRef.current.push(e.data)
    }
    recorder.onstop = () => {
      const type = recorder.mimeType || 'audio/webm'
      const blob = new Blob(chunksRef.current, { type })
      chunksRef.current = []
      recorderRef.current = null
      releaseStream()
      if (blob.size === 0) return
      const reader = new FileReader()
      reader.onloadend = () => {
        const result = typeof reader.result === 'string' ? reader.result : ''
        const base64 = dataUrlToBase64(result)
        if (base64 && hasBridge) void codexa.sendVoiceAudio(base64)
      }
      reader.readAsDataURL(blob)
    }

    recorderRef.current = recorder
    recorder.start()
  }, [releaseStream])

  // ── Bridge subscriptions ──────────────────────────────────────────────────
  useEffect(() => {
    if (!hasBridge) return
    const subs: Array<() => void> = [
      codexa.onIslandState(setState),
      codexa.onVoiceState((v) => setVoice(v)),
      codexa.onVoiceTranscript((t) => setVoice((prev) => ({ ...prev, transcript: t }))),
      codexa.onAgentControl((c) => {
        if (c.surface !== 'desktop') return
        setAgent({ active: c.active, prompt: c.prompt ?? '' })
        if (c.active) {
          agentTaskRef.current = c.taskId
          setActivity('')
        } else if (agentTaskRef.current === c.taskId) {
          agentTaskRef.current = null
          setActivity('')
        }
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
      void startRecording()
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
  useContinuousListen({
    enabled: continuousActive,
    speaking: voice.status === 'speaking',
    bargeIn: bargeInEnabled,
    endpointMs,
    maxSegmentMs,
    onSegment: sendSegment,
    onInterim: sendInterim,
    onSpeechStart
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
    void codexa.getSettings().then((s) => { if (alive) apply(s) }).catch(() => undefined)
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

  // Error tone on mic error / STT-unavailable.
  useEffect(() => {
    if (micError) playEarcon('error', earconsEnabled)
  }, [micError, earconsEnabled])

  // ── Full teardown on unmount ───────────────────────────────────────────────
  useEffect(() => {
    return () => {
      recordingDesiredRef.current = false
      const recorder = recorderRef.current
      if (recorder && recorder.state !== 'inactive') {
        recorder.onstop = null
        recorder.stop()
      }
      recorderRef.current = null
      const stream = streamRef.current
      if (stream) {
        for (const track of stream.getTracks()) track.stop()
      }
      streamRef.current = null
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
  const status: IslandStatus = isError
    ? 'idle'
    : voiceEngaged
      ? VOICE_TO_ISLAND[voice.status]
      : state.status
  // Stop (barge-in) is only meaningful while a reply is being spoken aloud.
  const showStop = !isError && !agent.active && voiceEngaged && voice.status === 'speaking'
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
        ? continuousListening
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
