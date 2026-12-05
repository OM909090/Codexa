import { useCallback, useEffect, useRef, useState } from 'react'
import { swallow } from '@shared/swallow'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Mic, MicOff, AlertTriangle, Maximize2, Square, Settings2, Volume2, VolumeX,
  Copy, Trash2, RotateCcw, Check
} from 'lucide-react'
import type { IslandState, IslandStatus, VoiceState, VoiceStatus } from '@shared/types'
import type { Settings } from '@shared/settings'
import { codexa, hasBridge } from '../main/lib/api'
import { applyThemePreference, type ThemePreference } from '../main/lib/theme'
import { useVoicePlayback } from '../main/hooks/useVoicePlayback'
import { useContinuousListen } from '../main/hooks/useContinuousListen'
import { createPushToTalkCapture, type PushToTalkCapture } from '../main/audio/pushToTalk'
import { captureFailureMessage } from '../main/audio/captureError'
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

export function IslandView() {
  const [state, setState] = useState<IslandState>(DEFAULT_STATE)
  const [voice, setVoice] = useState<VoiceState>({ status: 'idle' })
  // The agent pill was vestigial: its state was a constant {active:false} and
  // desktop control now runs via the external Cua Driver MCP server with no
  // window takeover, so no agent surface ever minimises to the island. The
  // dead state/branches were removed outright (batch 8) rather than left as a
  // control that can never activate.
  const [active, setActive] = useState(false)
  const [micError, setMicError] = useState<string | null>(null)
  const [playbackError, setPlaybackError] = useState<string | null>(null)
  const [earconsEnabled, setEarconsEnabled] = useState(true)
  const [bargeInEnabled, setBargeInEnabled] = useState(true)
  // Seeded to the SETTINGS default, not a 2500 ms placeholder. `getSettings()`
  // resolves asynchronously, so the old value applied to the first utterance of
  // every session — and permanently if that call ever failed.
  const [endpointMs, setEndpointMs] = useState(350)
  const [maxSegmentMs, setMaxSegmentMs] = useState(15000)
  /** VAD sensitivity multiplier (settings `voice.micSensitivity`, default 1). */
  const [micSensitivity, setMicSensitivity] = useState(1)
  /** Live mic level (RMS normalised 0–1) for the meter; 0 when the mic is cold. */
  const [micLevel, setMicLevel] = useState(0)
  /** Bump to rebuild continuous capture (mic-error Retry). */
  const [micRetryKey, setMicRetryKey] = useState(0)
  /** Engine/voice readout for the settings popover (from settings, not a guess). */
  const [voiceInfo, setVoiceInfo] = useState<{
    engine: string
    voice: string
    sttModel: string
    sttSource: string
  } | null>(null)
  /** Reply volume/mute — island-local (localStorage), not a settings field:
   *  there is no volume in VoiceSettings, and the gain lives in this window's
   *  AudioContext, so it only ever affects replies played on the island. */
  const [volume, setVolume] = useState(() => {
    try {
      const raw = Number(localStorage.getItem('cdx.island.volume'))
      return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 1
    } catch {
      return 1
    }
  })
  const [muted, setMuted] = useState(() => {
    try {
      return localStorage.getItem('cdx.island.muted') === '1'
    } catch {
      return false
    }
  })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  /** Labelled transcript turns. The engine only ever broadcasts the OWNER's
   *  words as `voice.transcript` — the assistant's reply text is never sent
   *  to the island — so Codexa turns record the spoken reply as an event
   *  ("Speaking…" while live, "(reply spoken)" after), never invented text. */
  const [turns, setTurns] = useState<Array<{ speaker: 'You' | 'Codexa'; text: string; live?: boolean }>>([])
  /** Theme preference, for the island window (it stayed dark after the theme
   *  batch because nothing applied `dataset.theme` here). */
  const [themePref, setThemePref] = useState<ThemePreference>('dark')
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

  // Play synthesized TTS audio here — but ONLY when this window is
  // actually visible (`mode==='persistent'` keeps it on-screen). Otherwise
  // the always-visible main window handles playback (App.tsx mounts the
  // same hook). A never-shown BrowserWindow flakes on <audio>.play() on
  // Linux Electron, which is exactly why silent replies were happening.
  // Volume/mute are island-local (see state above); a failed decode surfaces
  // as a playback error instead of "Speaking" with no sound.
  const onPlaybackError = useCallback((message: string) => setPlaybackError(message), [])
  useVoicePlayback(
    state.mode === 'persistent' || voice.island === true || voice.continuous === true,
    { volume, muted, onPlaybackError }
  )

  // Persist island-local volume/mute.
  useEffect(() => {
    try {
      localStorage.setItem('cdx.island.volume', String(volume))
      localStorage.setItem('cdx.island.muted', muted ? '1' : '0')
    } catch {
      // Storage unavailable: volume still applies this session.
    }
  }, [volume, muted])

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
      // Was a two-way guess: 'denied' → "access denied", everything else →
      // "unavailable". So a missing capture device (NotFoundError) reported as a
      // permission problem. `start()` now returns the browser's actual reason.
      setMicError(result === 'unavailable' ? 'Microphone unavailable' : captureFailureMessage(result))
    }
  }, [capture])

  // ── Labelled transcript turns ──────────────────────────────────────────────
  // `voice.transcript` is a single live string (the owner's latest words, or
  // 'Listening…'). Record it as turns: interim captions update the open "You"
  // turn; it finalises when the assistant starts speaking (see the status
  // effect below). Capped at 50 turns so a long session can't grow the list
  // without bound.
  const recordTranscript = useCallback((text: string) => {
    if (!text || text === 'Listening…') return
    setTurns((prev) => {
      const last = prev[prev.length - 1]
      const next =
        last && last.speaker === 'You' && last.live
          ? [...prev.slice(0, -1), { speaker: 'You' as const, text, live: true }]
          : [...prev, { speaker: 'You' as const, text, live: true }]
      return next.length > 50 ? next.slice(-50) : next
    })
  }, [])

  // Status transitions finalise turns: speaking starts → close the open "You"
  // turn and open a live "Codexa" turn (its text is never broadcast, so it
  // reads "Speaking…" while live and "(reply spoken)" once it ends); leaving
  // speaking finalises it. A new turn also clears a stale playback error.
  // (Separate ref from the earcons' prevVoiceStatus — that effect reads the
  // previous status too, and this one must not consume it first.)
  const prevStatusForTurns = useRef<VoiceStatus>('idle')
  useEffect(() => {
    const prev = prevStatusForTurns.current
    if (voice.status === prev) return
    prevStatusForTurns.current = voice.status
    if (voice.status === 'listening') setPlaybackError(null)
    if (voice.status === 'speaking' && prev !== 'speaking') {
      setTurns((prevTurns) => {
        const closed = prevTurns.map((t) => (t.live ? { ...t, live: false } : t))
        const last = closed[closed.length - 1]
        if (last && last.speaker === 'Codexa' && last.live) return closed
        const next = [...closed, { speaker: 'Codexa' as const, text: 'Speaking…', live: true }]
        return next.length > 50 ? next.slice(-50) : next
      })
    } else if (prev === 'speaking' && voice.status !== 'speaking') {
      setTurns((prevTurns) =>
        prevTurns.map((t) =>
          t.speaker === 'Codexa' && t.live ? { ...t, text: '(reply spoken)', live: false } : t
        )
      )
    }
  }, [voice.status])

  // 'System' theme follows the OS while selected.
  useEffect(() => {
    if (themePref !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const onChange = (): void => {
      applyThemePreference('system')
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [themePref])

  // Save a voice toggle/sensitivity from the island popover back to settings.
  // The settings-change broadcast applies it everywhere (including this
  // island, via the loader above), so the local set is just for immediacy.
  const saveVoiceSetting = useCallback(
    (patch: { earcons?: boolean; bargeIn?: boolean; micSensitivity?: number }) => {
      if (patch.earcons !== undefined) setEarconsEnabled(patch.earcons)
      if (patch.bargeIn !== undefined) setBargeInEnabled(patch.bargeIn)
      if (patch.micSensitivity !== undefined) setMicSensitivity(patch.micSensitivity)
      if (hasBridge) {
        void codexa.saveSettings({ voice: patch }).catch((err) => {
          logClientError('voice.settings', 'could not save island voice setting', err)
        })
      }
    },
    []
  )

  // ── Bridge subscriptions ──────────────────────────────────────────────────
  useEffect(() => {
    if (!hasBridge) return
    const subs: Array<() => void> = [
      codexa.onIslandState(setState),
      codexa.onVoiceState((v) => setVoice(v)),
      codexa.onVoiceTranscript((t) => {
        setVoice((prev) => ({ ...prev, transcript: t }))
        recordTranscript(t)
      }),
      // Voice-pipeline errors (STT/TTS/turn failures). The main window toasts
      // these, but it is usually hidden during island mode — so surface hard
      // errors on the pill itself, where the user can actually see them.
      codexa.onVoiceNotice((n) => {
        if (n.level === 'error') setMicError(n.message)
      }),
    ]
    return () => {
      for (const unsub of subs) unsub()
    }
  }, [])

  // ── Drive mic capture off the backend voice state machine ──────────────────
  // Capture when THIS island owns the turn (its own mic toggle is on) OR when
  // the engine asks for hands-free follow-up (`autoCapture`). The global
  // 'listening' state is broadcast to every window, so keying purely off it
  // made the island double-record the composer's push-to-talk.
  // Single-shot capture (manual mic toggle + hands-free follow-up). Explicitly
  // NOT used in continuous wake-word mode — that path is owned by the VAD
  // segmenter below, so the two never fight over the mic.
  const followUpCapture =
    voice.status === 'listening' && Boolean(voice.autoCapture) && !voice.continuous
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
  // the assistant talks. Released on idle (keep-listen timeout).
  const continuousActive =
    hasBridge &&
    Boolean(voice.island) &&
    (voice.status === 'listening' || voice.status === 'speaking')
  const sendSegment = useCallback((base64: string) => {
    if (hasBridge) void codexa.sendVoiceAudio(base64)
  }, [])
  const sendInterim = useCallback((base64: string) => {
    if (hasBridge) void codexa.sendVoiceInterim(base64)
  }, [])
  // The owner started / stopped talking. Sent before any transcription, so the
  // engine can hold a reply that is still being generated (never talking over
  // them) and stop its voice at once when they cut in during playback.
  const onSpeechStart = useCallback((duringPlayback: boolean) => {
    if (hasBridge) void codexa.voiceActivity({ phase: 'start', duringPlayback })
  }, [])
  const onSpeechEnd = useCallback((kept: boolean) => {
    if (hasBridge) void codexa.voiceActivity({ phase: 'end', kept })
  }, [])
  // Continuous capture failing used to be invisible: the engine had already been
  // put into continuous listening, so the pill said "Listening…" while no
  // microphone was attached and no state could ever advance. Surfacing it here
  // makes the pill show the fault (and its error tone) instead.
  const onCaptureError = useCallback((message: string | null) => setMicError(message), [])
  /** Live mic level for the meter (RMS 0–~0.3 → 0–1; onset is ~0.02). */
  const onMicLevel = useCallback((rms: number) => setMicLevel(Math.min(1, Math.max(0, rms / 0.1))), [])
  useContinuousListen({
    enabled: continuousActive,
    speaking: voice.status === 'speaking',
    bargeIn: bargeInEnabled,
    endpointMs,
    maxSegmentMs,
    sensitivity: micSensitivity,
    restartKey: micRetryKey,
    onSegment: sendSegment,
    onInterim: sendInterim,
    onSpeechStart,
    onSpeechEnd,
    onError: onCaptureError,
    onLevel: onMicLevel
  })

  // Reset the mic toggle once the loop fully returns to idle.
  useEffect(() => {
    if (voice.status === 'idle') setActive(false)
  }, [voice.status])

  // ── Load voice settings + theme, and keep them in sync ────────────────────
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const apply = (s: Settings): void => {
      setEarconsEnabled(s.voice.earcons)
      setBargeInEnabled(s.voice.bargeIn)
      setEndpointMs(s.voice.endpointMs)
      setMaxSegmentMs(s.voice.maxSegmentMs)
      setMicSensitivity(s.voice.micSensitivity ?? 1)
      setVoiceInfo({
        engine: s.voice.engine,
        voice: s.voice.voices[s.voice.engine] ?? '',
        sttModel: s.voice.sttModel,
        sttSource: s.voice.sttSource
      })
      const theme = s.appearance.theme ?? 'dark'
      setThemePref(theme)
      applyThemePreference(theme)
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

  // Error tone on mic error / playback error / STT-unavailable.
  useEffect(() => {
    if (micError || playbackError) playEarcon('error', earconsEnabled)
  }, [micError, playbackError, earconsEnabled])

  // ── Full teardown on unmount ───────────────────────────────────────────────
  useEffect(() => {
    return () => {
      // Abort, not stop: an unmount should release the mic, not deliver a clip
      // to an engine whose window is going away.
      captureRef.current?.abort()
      captureRef.current = null
    }
  }, [])

  // Auto-scroll the transcript to the latest turn.
  useEffect(() => {
    const body = transcriptRef.current
    if (!body) return
    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40
    if (nearBottom) body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' })
  }, [turns])

  const restoreWindow = useCallback(() => {
    if (hasBridge) void codexa.windowControl('restore')
  }, [])

  // Mic-error Retry: rebuild continuous capture (via restartKey) or restart
  // the push-to-talk capture, so recovery doesn't need a mic toggle dance.
  const retryMic = useCallback(() => {
    setMicError(null)
    if (continuousActive) {
      setMicRetryKey((k) => k + 1)
    } else {
      void startRecording()
    }
  }, [continuousActive, startRecording])

  // Playback-error Retry: the failed clip itself can't be replayed — its
  // bytes were undecodable, and there is no repeat/replay IPC — so retry
  // re-opens the mic for the user to repeat the request.
  const retryPlayback = useCallback(() => {
    setPlaybackError(null)
    if (hasBridge) void codexa.voiceControl('start')
  }, [])

  const copyTranscript = useCallback(async () => {
    const text = turns
      .map((t) => `${t.speaker}: ${t.live && t.speaker === 'Codexa' ? '(speaking…)' : t.text}`)
      .join('\n')
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      // Clipboard API unavailable (permissions): fall back to a textarea.
      const ta = document.createElement('textarea')
      ta.value = text
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
    }
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }, [turns])

  // Hidden mode used to render nothing while idle, so the island window was
  // invisible and recovery depended entirely on the main window (there is no
  // tray). Keep a minimal restore pill instead — one click brings Codexa back.
  if (state.mode === 'hidden' && !active && voice.status === 'idle') {
    return (
      <div className="island-stage island-stage--hidden">
        <button type="button" className="island-mini" onClick={restoreWindow} aria-label="Show Codexa window">
          <Maximize2 size={14} />
          <span>Codexa</span>
        </button>
      </div>
    )
  }

  const voiceEngaged = active || voice.status !== 'idle'
  const isError = Boolean(micError) || Boolean(playbackError)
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
  const showStop = !isError && voiceEngaged && (voice.status === 'speaking' || isThinking)
  // Hands-free listening; background tasks still working are counted on the pill.
  const continuousListening = voice.status === 'listening' && Boolean(voice.continuous)
  const tasks = voice.tasks ?? 0
  const color = STATE_COLOR[status]
  const label = isError
    ? micError ?? playbackError ?? 'Error'
    : voiceEngaged
      ? isThinking
        ? 'Thinking…'
        : continuousListening
          ? tasks > 0
            ? `Listening · ${tasks} task${tasks === 1 ? '' : 's'} working`
            : 'Listening…'
          : VOICE_LABEL[voice.status]
      : state.label || STATE_LABEL[state.status]
  // The transcript log persists after a turn ends (it is the conversation
  // record); the live caption is the open turn, already inside `turns`.
  const showTranscript = turns.length > 0
  const micHot = active || followUpCapture || continuousActive
  const micLevelPct = Math.round(micLevel * 100)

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

  // Stop: silence the reply (renderer audio stops via `voice:flush`) and drop the
  // turn. Background tasks keep running.
  const bargeIn = () => {
    if (!hasBridge) return
    setActive(false)
    void codexa.voiceControl('bargein')
    stopRecording()
  }

  return (
    <div className="island-stage">
      <motion.div
        className={`island-pill island--${status} ${showTranscript ? 'expanded' : ''}`}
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

          <span className="island-label" role="status" aria-live="polite">
            {label}
          </span>

          {isError && (
            <button
              type="button"
              className="island-retry"
              onClick={playbackError && !micError ? retryPlayback : retryMic}
              title={
                playbackError && !micError
                  ? 'The failed reply cannot be replayed — retry re-opens the mic so you can ask again'
                  : 'Try the microphone again'
              }
            >
              <RotateCcw size={12} />
              Retry
            </button>
          )}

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
            className="island-mic"
            onClick={() => setSettingsOpen((o) => !o)}
            aria-label="Voice settings"
            aria-expanded={settingsOpen}
            title="Voice settings"
          >
            <Settings2 size={15} />
          </button>

          <button
            type="button"
            className="island-mic island-restore"
            onClick={restoreWindow}
            aria-label="Open Codexa window"
            title="Open Codexa window"
          >
            <Maximize2 size={14} />
          </button>
        </div>

        {micHot && (
          <div
            className="island-meter"
            role="meter"
            aria-label="Microphone level"
            aria-valuenow={micLevelPct}
            aria-valuemin={0}
            aria-valuemax={100}
            title={`Microphone level ${micLevelPct}%`}
          >
            <div className="island-meter__fill" style={{ width: `${micLevelPct}%` }} />
          </div>
        )}

        <AnimatePresence>
          {settingsOpen && (
            <motion.div
              className="island-popover"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={reduceMotion ? { duration: 0 } : { duration: 0.2 }}
            >
              <div className="island-popover__row">
                <button
                  type="button"
                  className="island-mic"
                  onClick={() => setMuted((m) => !m)}
                  aria-label={muted ? 'Unmute replies' : 'Mute replies'}
                  aria-pressed={muted}
                  title={muted ? 'Unmute replies' : 'Mute replies'}
                >
                  {muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
                </button>
                <label className="island-popover__label" htmlFor="island-volume">
                  Reply volume
                </label>
                <input
                  id="island-volume"
                  className="island-popover__slider"
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(volume * 100)}
                  disabled={muted}
                  onChange={(e) => setVolume(Number(e.target.value) / 100)}
                  aria-label="Reply volume"
                />
                <span className="island-popover__value" aria-hidden>
                  {muted ? 'Muted' : `${Math.round(volume * 100)}%`}
                </span>
              </div>
              <p className="island-popover__hint">Volume applies to replies played on the island.</p>

              <div className="island-popover__row island-popover__readout">
                <span>
                  TTS: <strong>{voiceInfo ? `${voiceInfo.engine}${voiceInfo.voice ? ` · ${voiceInfo.voice}` : ''}` : '…'}</strong>
                </span>
                <span>
                  STT: <strong>{voiceInfo ? `${voiceInfo.sttSource} · ${voiceInfo.sttModel}` : '…'}</strong>
                </span>
              </div>

              <label className="island-popover__toggle">
                <input
                  type="checkbox"
                  checked={bargeInEnabled}
                  onChange={(e) => saveVoiceSetting({ bargeIn: e.target.checked })}
                />
                Barge-in — talk over a reply to interrupt it
              </label>
              <label className="island-popover__toggle">
                <input
                  type="checkbox"
                  checked={earconsEnabled}
                  onChange={(e) => saveVoiceSetting({ earcons: e.target.checked })}
                />
                Earcons — listen / done / error chimes
              </label>

              <div className="island-popover__row">
                <label className="island-popover__label" htmlFor="island-sensitivity">
                  Mic sensitivity
                </label>
                <input
                  id="island-sensitivity"
                  className="island-popover__slider"
                  type="range"
                  min={0.5}
                  max={2}
                  step={0.1}
                  value={micSensitivity}
                  onChange={(e) => saveVoiceSetting({ micSensitivity: Number(e.target.value) })}
                  aria-label="Microphone sensitivity"
                />
                <span className="island-popover__value" aria-hidden>
                  {micSensitivity.toFixed(1)}×
                </span>
              </div>
              <p className="island-popover__hint">
                Higher sensitivity hears quieter speech. Change engine or voice in Settings › Voice.
              </p>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {showTranscript && (
            <motion.div
              className="island-panel"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={reduceMotion ? { duration: 0 } : { duration: 0.25, ease: [0.34, 1.56, 0.64, 1] }}
            >
              <div className="island-panel__actions">
                <button type="button" className="island-panel__btn" onClick={() => void copyTranscript()}>
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                  {copied ? 'Copied' : 'Copy transcript'}
                </button>
                <button
                  type="button"
                  className="island-panel__btn"
                  onClick={() => setTurns([])}
                  disabled={turns.length === 0}
                >
                  <Trash2 size={12} />
                  Clear
                </button>
              </div>
              <div className="island-panel-body" ref={transcriptRef} aria-live="polite">
                {turns.map((turn, i) => (
                  <div key={i} className={`island-turn island-turn--${turn.speaker.toLowerCase()}`}>
                    <span className="island-turn__who">{turn.speaker}</span>
                    <span className={turn.live ? 'island-turn__live' : undefined}>{turn.text}</span>
                  </div>
                ))}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </div>
  )
}
