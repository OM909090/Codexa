import { useCallback, useEffect, useRef, useState } from 'react'
import { swallow } from '@shared/swallow'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Mic, MicOff, AlertTriangle, Maximize2, Square, Settings2, Volume2, VolumeX,
  Copy, Trash2, RotateCcw, Check, MessageSquare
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
import { safeGetItem, safeGetNumber, safeSetItem } from '../main/lib/safeStorage'
import { playEarcon } from './earcons'
import './island.css'

const WAVE_BAR_IDS = ['bar-0', 'bar-1', 'bar-2', 'bar-3'] as const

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

function readIslandStorage(key: string): string | null {
  return safeGetItem(key)
}

function writeIslandStorage(key: string, value: string): void {
  safeSetItem(key, value)
}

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
  const [earconsEnabled, setEarconsEnabled] = useState(() => {
    const saved = readIslandStorage('cdx.island.earcons')
    return saved === null ? true : saved === '1'
  })
  const [bargeInEnabled, setBargeInEnabled] = useState(() => {
    const saved = readIslandStorage('cdx.island.bargeIn')
    return saved === null ? true : saved === '1'
  })
  // Seeded to the SETTINGS default, not a 2500 ms placeholder. `getSettings()`
  // resolves asynchronously, so the old value applied to the first utterance of
  // every session — and permanently if that call ever failed.
  const [endpointMs, setEndpointMs] = useState(350)
  const [maxSegmentMs, setMaxSegmentMs] = useState(15000)
  /** VAD sensitivity multiplier (settings `voice.micSensitivity`, default 1). */
  const [micSensitivity, setMicSensitivity] = useState(() => {
    const raw = safeGetNumber('cdx.island.micSensitivity', 1)
    return raw >= 0.5 && raw <= 2 ? raw : 1
  })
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
    const raw = safeGetNumber('cdx.island.volume', 1)
    return Math.min(1, Math.max(0, raw))
  })
  const [muted, setMuted] = useState(() => safeGetItem('cdx.island.muted') === '1')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [transcriptOpen, setTranscriptOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const turnIdRef = useRef(0)
  /** Labelled transcript turns. The engine only ever broadcasts the OWNER's
   *  words as `voice.transcript` — the assistant's reply text is never sent
   *  to the island — so Codexa turns record the spoken reply as an event
   *  ("Speaking…" while live, "(reply spoken)" after), never invented text. */
  const [turns, setTurns] = useState<Array<{ id: number; speaker: 'You' | 'Codexa'; text: string; live?: boolean }>>([])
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
    safeSetItem('cdx.island.volume', String(volume))
    safeSetItem('cdx.island.muted', muted ? '1' : '0')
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
          ? [...prev.slice(0, -1), { id: last.id, speaker: 'You' as const, text, live: true }]
          : [...prev, { id: ++turnIdRef.current, speaker: 'You' as const, text, live: true }]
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
        const next = [...closed, { id: ++turnIdRef.current, speaker: 'Codexa' as const, text: 'Speaking…', live: true }]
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

  // Persist island-local voice toggles (`earcons`, `bargeIn`, `micSensitivity`)
  // in localStorage rather than invoking `settings:save` — the island window is
  // deliberately barred from mutating global settings by `IpcWindowPolicy`.
  const saveVoiceSetting = useCallback(
    (patch: { earcons?: boolean; bargeIn?: boolean; micSensitivity?: number }) => {
      if (patch.earcons !== undefined) {
        setEarconsEnabled(patch.earcons)
        writeIslandStorage('cdx.island.earcons', patch.earcons ? '1' : '0')
      }
      if (patch.bargeIn !== undefined) {
        setBargeInEnabled(patch.bargeIn)
        writeIslandStorage('cdx.island.bargeIn', patch.bargeIn ? '1' : '0')
      }
      if (patch.micSensitivity !== undefined) {
        setMicSensitivity(patch.micSensitivity)
        writeIslandStorage('cdx.island.micSensitivity', String(patch.micSensitivity))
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
  }, [recordTranscript])

  // ── Drive mic capture off the backend voice state machine ──────────────────
  // Capture when THIS island owns the turn (its own mic toggle is on) OR when
  // the engine asks for hands-free follow-up (`autoCapture`). The global
  // 'listening' state is broadcast to every window, so keying purely off it
  // made the island double-record the composer's push-to-talk.
  // Single-shot capture (manual mic toggle + hands-free follow-up). Explicitly
  // NOT used in continuous wake-word mode — that path is owned by the VAD
  // segmenter below, so the two never fight over the mic.
  const followUpCapture =
    voice.status === 'listening' && Boolean(voice.autoCapture) && !voice.continuous && !voice.island
  useEffect(() => {
    if (!hasBridge) return
    if ((active || followUpCapture) && voice.status === 'listening' && !voice.continuous && !voice.island) {
      startRecording().catch((err) => logClientError('voice.capture', 'island push-to-talk start failed', err))
    } else {
      // Not our turn (or left `listening`, or continuous mode owns it) → stop.
      stopRecording()
    }
  }, [active, followUpCapture, voice.status, voice.continuous, voice.island, startRecording, stopRecording])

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
    if (hasBridge) {
      void codexa.sendVoiceAudio(base64).catch((err) => logClientError('voice.capture', 'sendVoiceAudio failed', err))
    }
  }, [])
  const sendInterim = useCallback((base64: string) => {
    if (hasBridge) {
      void codexa.sendVoiceInterim(base64).catch((err) => logClientError('voice.capture', 'sendVoiceInterim failed', err))
    }
  }, [])
  // The owner started / stopped talking. Sent before any transcription, so the
  // engine can hold a reply that is still being generated (never talking over
  // them) and stop its voice at once when they cut in during playback.
  const onSpeechStart = useCallback((duringPlayback: boolean) => {
    if (hasBridge) {
      void codexa
        .voiceActivity({ phase: 'start', duringPlayback })
        .catch((err) => logClientError('voice.capture', 'voiceActivity start failed', err))
    }
  }, [])
  const onSpeechEnd = useCallback((kept: boolean) => {
    if (hasBridge) {
      void codexa
        .voiceActivity({ phase: 'end', kept })
        .catch((err) => logClientError('voice.capture', 'voiceActivity end failed', err))
    }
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
    const apply = (s: Settings, respectLocalOverrides = false): void => {
      const hasLocalEarcons = respectLocalOverrides && readIslandStorage('cdx.island.earcons') !== null
      const hasLocalBargeIn = respectLocalOverrides && readIslandStorage('cdx.island.bargeIn') !== null
      const hasLocalSens = respectLocalOverrides && readIslandStorage('cdx.island.micSensitivity') !== null
      if (!hasLocalEarcons) setEarconsEnabled(s.voice.earcons)
      if (!hasLocalBargeIn) setBargeInEnabled(s.voice.bargeIn)
      setEndpointMs(s.voice.endpointMs)
      setMaxSegmentMs(s.voice.maxSegmentMs)
      if (!hasLocalSens) setMicSensitivity(s.voice.micSensitivity ?? 1)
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
        if (alive) apply(s, true)
      })
      .catch((err) => swallow(err, 'ui.island_settings_load_failed', {}, 'warn'))
    const unsub = codexa.onSettingsChanged((s) => apply(s, false))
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
    if (hasBridge) {
      void codexa.windowControl('restore').catch((err) => logClientError('island.window', 'restore window failed', err))
    }
  }, [])

  // Mic-error Retry: rebuild continuous capture (via restartKey) or restart
  // the push-to-talk capture, so recovery doesn't need a mic toggle dance.
  const retryMic = useCallback(() => {
    setMicError(null)
    if (continuousActive) {
      setMicRetryKey((k) => k + 1)
    } else {
      void startRecording().catch((err) => logClientError('voice.capture', 'retryMic startRecording failed', err))
    }
  }, [continuousActive, startRecording])

  // Playback-error Retry: the failed clip itself can't be replayed — its
  // bytes were undecodable, and there is no repeat/replay IPC — so retry
  // re-opens the mic for the user to repeat the request.
  const retryPlayback = useCallback(() => {
    setPlaybackError(null)
    if (hasBridge) {
      void codexa.voiceControl('start').catch((err) => logClientError('voice.capture', 'retryPlayback voiceControl failed', err))
    }
  }, [])

  const copyTranscript = useCallback(async () => {
    const text = turns
      .map((t) => `${t.speaker}: ${t.live && t.speaker === 'Codexa' ? '(speaking…)' : t.text}`)
      .join('\n')
    if (!text) return
    let ok = false
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text)
        ok = true
      } catch (err) {
        logClientError('island.clipboard', 'clipboard writeText failed', err)
      }
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        document.body.appendChild(ta)
        ta.select()
        ok = document.execCommand('copy')
        ta.remove()
      } catch (err) {
        logClientError('island.clipboard', 'fallback copy failed', err)
      }
    }
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    }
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
  const liveWhisper =
    !isError &&
    !transcriptOpen &&
    voiceEngaged &&
    voice.transcript &&
    voice.transcript !== 'Listening…' &&
    voice.status !== 'speaking'
      ? voice.transcript
      : null
  const label = isError
    ? micError ?? playbackError ?? 'Error'
    : liveWhisper
      ? liveWhisper
      : voiceEngaged
        ? isThinking
          ? 'Thinking…'
          : continuousListening
            ? tasks > 0
              ? `Listening · ${tasks}`
              : 'Listening'
            : VOICE_LABEL[voice.status]
        : state.label || STATE_LABEL[state.status]
  // Keep the island squished/minimized by default: transcript and settings
  // drawers only open when explicitly toggled (and never simultaneously).
  const showTranscript = transcriptOpen && turns.length > 0
  const isExpanded = showTranscript || settingsOpen
  const micHot = active || followUpCapture || continuousActive
  const micLevelPct = Math.round(micLevel * 100)

  const toggleMic = () => {
    if (!hasBridge) return
    setMicError(null)
    const capturing = active || followUpCapture || continuousActive || voice.status !== 'idle'
    if (capturing) {
      setActive(false)
      captureRef.current?.abort()
      void codexa.voiceControl('stop').catch((err) => logClientError('voice.capture', 'voiceControl stop failed', err))
    } else {
      // The island's `voiceControl('start')` enters hands-free continuous live
      // mode directly; avoid flipping push-to-talk `active` on first so the two
      // capture paths never race over the microphone.
      void codexa.voiceControl('start').catch((err) => logClientError('voice.capture', 'voiceControl start failed', err))
    }
  }

  // Stop: silence the reply (renderer audio stops via `voice:flush`) and drop the
  // turn. Background tasks keep running.
  const bargeIn = () => {
    if (!hasBridge) return
    setActive(false)
    captureRef.current?.abort()
    void codexa.voiceControl('bargein').catch((err) => logClientError('voice.capture', 'voiceControl bargein failed', err))
  }

  const toggleSettings = () => {
    setSettingsOpen((open) => {
      const next = !open
      if (next) setTranscriptOpen(false)
      return next
    })
  }

  const toggleTranscript = () => {
    setTranscriptOpen((open) => {
      const next = !open
      if (next) setSettingsOpen(false)
      return next
    })
  }

  return (
    <div className="island-stage">
      <motion.div
        className={`island-pill island--${status} ${isExpanded ? 'expanded' : ''}`}
        style={{ ['--state-color' as string]: color, ['--state-soft' as string]: `${color}40` }}
        layout
        transition={reduceMotion ? { duration: 0 } : { type: 'spring', stiffness: 360, damping: 32 }}
      >
        <div className="island-row">
          {isError ? (
            <span className="island-icon" aria-hidden>
              <AlertTriangle size={12} />
            </span>
          ) : (
            <span className={`island-dot island-dot--${status}`} aria-hidden />
          )}

          <div className="island-wave" aria-hidden>
            {WAVE_BAR_IDS.map((barId, i) => (
              <span key={barId} className="island-bar" style={{ animationDelay: `${i * 0.12}s` }} />
            ))}
          </div>

          <span className="island-label" role="status" aria-live="polite" title={label}>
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
              <RotateCcw size={10} />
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
              <Square size={10} />
            </button>
          )}

          <button
            type="button"
            className={`island-mic ${micHot ? 'active' : ''}`}
            onClick={toggleMic}
            aria-label={micHot ? 'Stop listening' : 'Start listening'}
            aria-pressed={micHot}
            title={micHot ? 'Stop voice' : 'Start live voice'}
          >
            {micHot ? <Mic size={12} /> : <MicOff size={12} />}
          </button>

          {turns.length > 0 && (
            <button
              type="button"
              className={`island-mic ${showTranscript ? 'active' : ''}`}
              onClick={toggleTranscript}
              aria-label={showTranscript ? 'Hide transcript' : 'Show transcript'}
              aria-expanded={showTranscript}
              title={showTranscript ? 'Hide transcript' : 'Transcript'}
            >
              <MessageSquare size={11} />
            </button>
          )}

          <button
            type="button"
            className={`island-mic ${settingsOpen ? 'active' : ''}`}
            onClick={toggleSettings}
            aria-label="Voice settings"
            aria-expanded={settingsOpen}
            title="Voice settings"
          >
            <Settings2 size={12} />
          </button>

          <button
            type="button"
            className="island-mic island-restore"
            onClick={restoreWindow}
            aria-label="Open Codexa window"
            title="Open Codexa window"
          >
            <Maximize2 size={11} />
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
                <button
                  type="button"
                  className="island-panel__btn"
                  onClick={() => void copyTranscript().catch((err) => logClientError('island.clipboard', 'copyTranscript failed', err))}
                >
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
                {turns.map((turn) => (
                  <div key={turn.id} className={`island-turn island-turn--${turn.speaker.toLowerCase()}`}>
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
