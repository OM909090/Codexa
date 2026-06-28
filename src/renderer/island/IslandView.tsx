import { useEffect, useState, useRef, useCallback, type CSSProperties } from 'react'
import type { IslandState, IslandStatus } from '@shared/types'
import {
  TTS_WS_URL,
  STT_WS_URL,
  TTS_DEFAULT_VOICE,
  TTS_DEFAULT_SPEED,
  TTS_SAMPLE_RATE,
  STT_SAMPLE_RATE,
  TOKEN_FLUSH_PUNCTUATION,
  TOKEN_FLUSH_MAX_TOKENS,
} from '@shared/voice'

// ── State color map ────────────────────────────────────────────────────────
const STATE_COLORS: Record<IslandStatus, { color: string; soft: string; text: string }> = {
  idle:      { color: '#64748b', soft: 'rgba(100,116,139,0.25)', text: '#94a3b8' },
  listening: { color: '#22d3ee', soft: 'rgba(34,211,238,0.30)',  text: '#67e8f9' },
  thinking:  { color: '#a78bfa', soft: 'rgba(167,139,250,0.30)', text: '#c4b5fd' },
  speaking:  { color: '#34d399', soft: 'rgba(52,211,153,0.30)',  text: '#6ee7b7' },
  acting:    { color: '#f59e0b', soft: 'rgba(245,158,11,0.30)',  text: '#fcd34d' },
  error:     { color: '#f43f5e', soft: 'rgba(244,63,94,0.30)',   text: '#fda4af' },
}

const STATE_LABELS: Record<IslandStatus, string> = {
  idle: 'Ready',
  listening: 'Listening',
  thinking: 'Processing',
  speaking: 'Speaking',
  acting: 'Running tool',
  error: 'Error',
}

function hexToSoft(hex: string): string {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || '#3b82f6')
  if (!m) return 'rgba(59,130,246,0.45)'
  const r = parseInt(m[1] ?? '00', 16)
  const g = parseInt(m[2] ?? '00', 16)
  const b = parseInt(m[3] ?? '00', 16)
  return `rgba(${r},${g},${b},0.45)`
}

function ruleClean(text: string): string {
  let s = text.trim().replace(/\s+/g, ' ')
  s = s.replace(/\b(?:um|uh|er|ah|like|you know)\b,?/gi, '').trim()
  s = s.replace(/\s+([.,!?;:])/g, '$1')
  if (!s) return ''
  s = s.charAt(0).toUpperCase() + s.slice(1)
  if (!/[.!?]$/.test(s)) s += '.'
  return s
}

function findLastBoundary(text: string): number {
  return Math.max(
    text.lastIndexOf('. '),
    text.lastIndexOf('! '),
    text.lastIndexOf('? '),
    text.lastIndexOf(', '),
    text.lastIndexOf('; '),
    text.lastIndexOf('.\n'),
  )
}

// ── Waveform config ────────────────────────────────────────────────────────
interface WaveformConfig {
  barCount: number
  barWidth: number
  barGap: number
  minHeight: number
  maxHeight: number
  smoothing: number
}

const LISTENING_WAVE: WaveformConfig = {
  barCount: 12, barWidth: 3, barGap: 2,
  minHeight: 3, maxHeight: 18, smoothing: 0.7,
}

const SPEAKING_WAVE: WaveformConfig = {
  barCount: 16, barWidth: 2.5, barGap: 2,
  minHeight: 2, maxHeight: 16, smoothing: 0.6,
}

// ── SVG Icon Components ────────────────────────────────────────────────────

function MicIcon({ active }: { active: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
         className={active ? 'mic-icon-active' : ''} aria-hidden="true">
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  )
}

function MicListeningIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="5" fill="var(--state-color, #22d3ee)" opacity="0.9" />
      <circle className="mic-ring mic-ring-1" cx="12" cy="12" r="8"
              fill="none" stroke="var(--state-color, #22d3ee)" strokeWidth="1.5" opacity="0" />
      <circle className="mic-ring mic-ring-2" cx="12" cy="12" r="11"
              fill="none" stroke="var(--state-color, #22d3ee)" strokeWidth="1" opacity="0" />
      <circle className="mic-ring mic-ring-3" cx="12" cy="12" r="14"
              fill="none" stroke="var(--state-color, #22d3ee)" strokeWidth="0.5" opacity="0" />
    </svg>
  )
}

function OrbitalSpinner() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" className="orbital-spinner" aria-hidden="true">
      <g transform="translate(12,12)">
        <circle className="orbital-dot orbital-dot-1" cx="0" cy="-7" r="2.5"
                fill="var(--state-color, #a78bfa)" />
        <circle className="orbital-dot orbital-dot-2" cx="0" cy="-7" r="2"
                fill="var(--state-color, #a78bfa)" opacity="0.6" />
        <circle className="orbital-dot orbital-dot-3" cx="0" cy="-7" r="1.5"
                fill="var(--state-color, #a78bfa)" opacity="0.3" />
      </g>
    </svg>
  )
}

function ToolIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--state-color, #f59e0b)"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="tool-icon" aria-hidden="true">
      <path d="M12 2v4" /><path d="m4.93 4.93 2.83 2.83" />
      <path d="M2 12h4" /><path d="m4.93 19.07 2.83-2.83" />
      <path d="M12 18v4" /><path d="m19.07 19.07-2.83-2.83" />
      <path d="M18 12h4" /><path d="m19.07 4.93-2.83 2.83" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

function WarningIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--state-color, #f43f5e)"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="warning-icon" aria-hidden="true">
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <path d="M12 9v4" /><path d="M12 17h.01" />
    </svg>
  )
}

function PlayIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="var(--state-color, #34d399)"
         className="play-icon" aria-hidden="true">
      <polygon points="5 3 19 12 5 21 5 3" />
    </svg>
  )
}

function CopyIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  )
}

function ExternalIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 3h6v6" /><path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </svg>
  )
}

function XIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18" /><path d="m6 6 12 12" />
    </svg>
  )
}

// ── Canvas waveform hook ───────────────────────────────────────────────────

function useCanvasWaveform(
  analyserRef: React.RefObject<AnalyserNode | null>,
  active: boolean,
  config: WaveformConfig,
  color: string,
) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const smoothedBars = useRef<number[]>(new Array(config.barCount).fill(0))

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !active) return

    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = window.devicePixelRatio || 1
    const totalWidth = config.barCount * (config.barWidth + config.barGap) - config.barGap
    canvas.width = totalWidth * dpr
    canvas.height = config.maxHeight * dpr
    canvas.style.width = `${totalWidth}px`
    canvas.style.height = `${config.maxHeight}px`
    ctx.scale(dpr, dpr)

    let raf: number

    function draw() {
      const analyser = analyserRef.current
      if (!ctx || !analyser) { raf = requestAnimationFrame(draw); return }

      const bufferLength = analyser.frequencyBinCount
      const dataArray = new Uint8Array(bufferLength)
      analyser.getByteFrequencyData(dataArray)

      ctx.clearRect(0, 0, totalWidth, config.maxHeight)

      for (let i = 0; i < config.barCount; i++) {
        const freqIndex = Math.floor(Math.pow(i / config.barCount, 1.5) * bufferLength)
        const rawValue = (dataArray[freqIndex] ?? 0) / 255
        smoothedBars.current[i] =
          (smoothedBars.current[i] ?? 0) * config.smoothing + rawValue * (1 - config.smoothing)

        const barHeight =
          config.minHeight +
          (smoothedBars.current[i] ?? 0) * (config.maxHeight - config.minHeight)
        const x = i * (config.barWidth + config.barGap)
        const y = (config.maxHeight - barHeight) / 2

        ctx.beginPath()
        ctx.roundRect(x, y, config.barWidth, barHeight, config.barWidth / 2)
        ctx.fillStyle = color
        ctx.globalAlpha = 0.6 + (smoothedBars.current[i] ?? 0) * 0.4
        ctx.fill()
        ctx.globalAlpha = 1
      }

      raf = requestAnimationFrame(draw)
    }

    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [active, analyserRef, config, color])

  return canvasRef
}

// ═══════════════════════════════════════════════════════════════════════════
// Main Component
// ═══════════════════════════════════════════════════════════════════════════

export function Island() {
  const [state, setState] = useState<IslandState>({
    status: 'idle', mode: 'docked', caption: 'Ready', accent: '#3b82f6', workspace: 'assistant',
  })
  const [voiceActive, setVoiceActive] = useState(false)
  const [interimText, setInterimText] = useState('')
  const [responseText, setResponseText] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [textInput, setTextInput] = useState('')
  const [showTextInput, setShowTextInput] = useState(false)
  const [copied, setCopied] = useState(false)

  // ── Refs: state machine ──────────────────────────────────────────────────
  const responseBufferRef = useRef('')
  const isSpeakingRef = useRef(false)
  const shouldListenRef = useRef(false)

  // ── Refs: token buffer ───────────────────────────────────────────────────
  const tokenBufferRef = useRef('')
  const tokenCountRef = useRef(0)
  const ttsQueueRef = useRef<string[]>([])

  // ── Refs: STT (audio capture) ────────────────────────────────────────────
  const sttWsRef = useRef<WebSocket | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const processorRef = useRef<ScriptProcessorNode | null>(null)
  const sttAnalyserRef = useRef<AnalyserNode | null>(null)

  // ── Refs: TTS (audio playback) ───────────────────────────────────────────
  const ttsWsRef = useRef<WebSocket | null>(null)
  const ttsAudioContextRef = useRef<AudioContext | null>(null)
  const ttsAnalyserRef = useRef<AnalyserNode | null>(null)
  const nextPlayTimeRef = useRef(0)
  const playPCMRef = useRef<(buf: ArrayBuffer) => void>((_buf) => { void _buf })
  const activeSourceNodesRef = useRef<Set<AudioBufferSourceNode>>(new Set())
  const ttsGeneratingRef = useRef(false)

  const voiceRef = useRef<string>(TTS_DEFAULT_VOICE)
  const capturingRef = useRef(false)
  const authTokenRef = useRef<string | null>(null)

  const bodyRef = useRef<HTMLDivElement>(null)

  // ── Waveform canvases ────────────────────────────────────────────────────
  const listeningCanvas = useCanvasWaveform(
    sttAnalyserRef, state.status === 'listening' && voiceActive, LISTENING_WAVE,
    STATE_COLORS.listening.color,
  )
  const speakingCanvas = useCanvasWaveform(
    ttsAnalyserRef, state.status === 'speaking' && !!responseText, SPEAKING_WAVE,
    STATE_COLORS.speaking.color,
  )

  // ── Derived values ───────────────────────────────────────────────────────
  const sc = STATE_COLORS[state.status]
  const styleVars = {
    '--state-color': sc.color,
    '--state-soft': sc.soft,
    '--state-text': sc.text,
    '--ac': state.accent,
    '--acsoft': hexToSoft(state.accent),
  } as CSSProperties

  const showResponse = state.status === 'speaking' && responseText
  const showInterim = state.status === 'listening' && interimText
  const isProcessing = state.status === 'thinking' || state.status === 'acting'

  // ── Load voice profile + auth token ─────────────────────────────────────────
  useEffect(() => {
    void window.codexa.getSettings().then((s) => {
      if (s?.voice?.ttsVoice) voiceRef.current = s.voice.ttsVoice
    }).catch(() => { /* keep default */ })
    void window.codexa.getVoiceToken().then((t) => {
      authTokenRef.current = t
    }).catch(() => { /* no token */ })
    const off = window.codexa.onSettingsChanged((s) => {
      if (s?.voice?.ttsVoice) voiceRef.current = s.voice.ttsVoice
    })
    return off
  }, [])

  const unlockAudio = useCallback(() => {
    try {
      if (!ttsAudioContextRef.current) {
        ttsAudioContextRef.current = new AudioContext({ sampleRate: TTS_SAMPLE_RATE })
        nextPlayTimeRef.current = 0
      }
      if (ttsAudioContextRef.current.state === 'suspended') void ttsAudioContextRef.current.resume()
    } catch (err) {
      console.error('[island] audio unlock failed:', err)
    }
  }, [])

  // ══════════════════════════════════════════════════════════════════════════
  // Audio cancellation
  // ══════════════════════════════════════════════════════════════════════════

  const cancelTtsAudio = useCallback(() => {
    for (const node of activeSourceNodesRef.current) {
      try { node.stop() } catch { /* already stopped */ }
    }
    activeSourceNodesRef.current.clear()
    nextPlayTimeRef.current = 0
    isSpeakingRef.current = false
    tokenBufferRef.current = ''
    tokenCountRef.current = 0
    ttsQueueRef.current = []
  }, [])

  const cancelTtsGeneration = useCallback(() => {
    const ws = ttsWsRef.current
    if (ws && ws.readyState === WebSocket.OPEN && ttsGeneratingRef.current) {
      ws.send(JSON.stringify({ action: 'cancel' }))
      ttsGeneratingRef.current = false
    }
  }, [])

  const notifySttTtsState = useCallback((playing: boolean) => {
    const ws = sttWsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ action: playing ? 'tts_start' : 'tts_stop' }))
    }
  }, [])

  // ══════════════════════════════════════════════════════════════════════════
  // STT: Local Whisper via WebSocket
  // ══════════════════════════════════════════════════════════════════════════

  const startCapture = useCallback(async () => {
    if (capturingRef.current || (processorRef.current && audioContextRef.current)) return
    capturingRef.current = true

    try {
      if (!sttWsRef.current || sttWsRef.current.readyState !== WebSocket.OPEN) {
        const ws = new WebSocket(STT_WS_URL)
        sttWsRef.current = ws

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data)
            if (msg.type === 'partial' && msg.text) {
              setInterimText(msg.text)
            } else if (msg.type === 'final' && msg.text) {
              setInterimText('')
              const text = msg.text.trim()
              if (text && text.length >= 3) window.codexa.voiceControl('transcript', text)
            } else if (msg.type === 'barge_in') {
              console.log('[island] Barge-in detected by STT server')
              cancelTtsAudio()
              cancelTtsGeneration()
              notifySttTtsState(false)
              window.codexa.voiceControl('barge_in')
            } else if (msg.type === 'barge_in_final') {
              setInterimText('')
              const text = msg.text.trim()
              if (text && text.length >= 3) window.codexa.voiceControl('transcript', text)
            }
          } catch { /* ignore parse errors */ }
        }

        ws.onerror = () => console.error('[island] STT WebSocket error')

        await new Promise<void>((resolve, reject) => {
          if (ws.readyState === WebSocket.OPEN) {
            const token = authTokenRef.current
            if (token) ws.send(JSON.stringify({ token }))
            resolve()
          }
          else {
            ws.onopen = () => {
              const token = authTokenRef.current
              if (token) ws.send(JSON.stringify({ token }))
              resolve()
            }
            ws.onerror = () => reject(new Error('STT WS failed'))
            setTimeout(() => reject(new Error('STT WS timeout')), 10000)
          }
        })
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      })
      mediaStreamRef.current = stream

      const audioCtx = new AudioContext({ sampleRate: STT_SAMPLE_RATE })
      audioContextRef.current = audioCtx

      const source = audioCtx.createMediaStreamSource(stream)

      // Analyser for waveform
      const analyser = audioCtx.createAnalyser()
      analyser.fftSize = 128
      analyser.smoothingTimeConstant = 0.8
      sttAnalyserRef.current = analyser
      source.connect(analyser)

      const processor = audioCtx.createScriptProcessor(4096, 1, 1)
      processorRef.current = processor

      processor.onaudioprocess = (e: AudioProcessingEvent) => {
        if (!shouldListenRef.current) return
        const ws = sttWsRef.current
        if (!ws || ws.readyState !== WebSocket.OPEN) return

        const inputData = e.inputBuffer.getChannelData(0)
        const pcm16 = new Int16Array(inputData.length)
        for (let i = 0; i < inputData.length; i++) {
          const s = Math.max(-1, Math.min(1, inputData[i] ?? 0))
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff
        }
        ws.send(pcm16.buffer)
      }

      source.connect(processor)
      const silentGain = audioCtx.createGain()
      silentGain.gain.value = 0
      processor.connect(silentGain)
      silentGain.connect(audioCtx.destination)
    } catch (err) {
      const name = (err as { name?: string })?.name
      const msg = (err as { message?: string })?.message ?? ''
      const reason =
        name === 'NotAllowedError' ? 'Mic permission denied'
        : name === 'NotFoundError' ? 'No microphone found'
        : name === 'OverconstrainedError' ? 'Mic config unsupported'
        : msg.includes('STT WS') ? 'Speech server unreachable'
        : 'Mic capture failed'
      console.error(`[island] STT capture failed (${reason}):`, err)
      shouldListenRef.current = false
      setVoiceActive(false)
      setInterimText(reason)
      setShowTextInput(true)
    } finally {
      capturingRef.current = false
    }
  }, [cancelTtsAudio, cancelTtsGeneration, notifySttTtsState])

  const stopCapture = useCallback(() => {
    if (processorRef.current) {
      try { processorRef.current.disconnect() } catch { /* */ }
      processorRef.current = null
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach(t => t.stop())
      mediaStreamRef.current = null
    }
    if (audioContextRef.current) {
      try { audioContextRef.current.close() } catch { /* */ }
      audioContextRef.current = null
    }
    if (sttWsRef.current) {
      try { sttWsRef.current.close() } catch { /* */ }
      sttWsRef.current = null
    }
    sttAnalyserRef.current = null
  }, [])

  // ══════════════════════════════════════════════════════════════════════════
  // TTS: Kokoro via WebSocket + AudioContext playback
  // ══════════════════════════════════════════════════════════════════════════

  const ensureTtsWs = useCallback(() => {
    if (ttsWsRef.current && (ttsWsRef.current.readyState === WebSocket.OPEN ||
                             ttsWsRef.current.readyState === WebSocket.CONNECTING)) return

    const ws = new WebSocket(TTS_WS_URL)
    ws.binaryType = 'arraybuffer'
    ttsWsRef.current = ws

    ws.onopen = () => {
      const token = authTokenRef.current
      if (token) ws.send(JSON.stringify({ token }))
      while (ttsQueueRef.current.length > 0) {
        const text = ttsQueueRef.current.shift()
        if (text) ws.send(JSON.stringify({ text, voice: voiceRef.current, speed: TTS_DEFAULT_SPEED }))
      }
    }

    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        isSpeakingRef.current = true
        playPCMRef.current(event.data)
      } else {
        try {
          const msg = JSON.parse(event.data)
          if (msg.event === 'done') {
            ttsGeneratingRef.current = false
            const drainMs = Math.max(0, (nextPlayTimeRef.current - (ttsAudioContextRef.current?.currentTime ?? 0)) * 1000)
            setTimeout(() => {
              isSpeakingRef.current = false
              notifySttTtsState(false)
              window.codexa.voiceControl('tts-done')
            }, drainMs + 80)
          } else if (msg.event === 'cancelled') {
            ttsGeneratingRef.current = false
            isSpeakingRef.current = false
            notifySttTtsState(false)
            window.codexa.voiceControl('tts-done')
          } else if (msg.event === 'error') {
            console.error('[island] TTS error:', msg.message)
            ttsGeneratingRef.current = false
            isSpeakingRef.current = false
            notifySttTtsState(false)
            window.codexa.voiceControl('tts-done')
          }
        } catch { /* ignore */ }
      }
    }

    ws.onerror = () => {
      console.error('[island] TTS WebSocket error')
      ttsGeneratingRef.current = false
      isSpeakingRef.current = false
      if (ttsWsRef.current === ws) ttsWsRef.current = null
      window.codexa.voiceControl('tts-failed')
    }

    ws.onclose = () => {
      if (ttsWsRef.current === ws) ttsWsRef.current = null
      ttsGeneratingRef.current = false
    }
  }, [notifySttTtsState])

  const playPCM = useCallback((pcmBuffer: ArrayBuffer) => {
    try {
      if (!ttsAudioContextRef.current) {
        ttsAudioContextRef.current = new AudioContext({ sampleRate: TTS_SAMPLE_RATE })
        nextPlayTimeRef.current = 0
      }
      const ctx = ttsAudioContextRef.current
      if (!ctx) return

      if (ctx.state === 'suspended') void ctx.resume()

      // Create analyser if not yet created
      if (!ttsAnalyserRef.current) {
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 128
        analyser.smoothingTimeConstant = 0.8
        ttsAnalyserRef.current = analyser
      }

      const int16 = new Int16Array(pcmBuffer)
      const float32 = new Float32Array(int16.length)
      for (let i = 0; i < int16.length; i++) {
        float32[i] = (int16[i] ?? 0) / 32768
      }

      const audioBuffer = ctx.createBuffer(1, float32.length, TTS_SAMPLE_RATE)
      audioBuffer.copyToChannel(float32, 0)

      const sourceNode = ctx.createBufferSource()
      sourceNode.buffer = audioBuffer
      sourceNode.connect(ctx.destination)
      if (ttsAnalyserRef.current) sourceNode.connect(ttsAnalyserRef.current)

      activeSourceNodesRef.current.add(sourceNode)
      sourceNode.onended = () => activeSourceNodesRef.current.delete(sourceNode)

      const now = ctx.currentTime
      if (nextPlayTimeRef.current < now) nextPlayTimeRef.current = now
      sourceNode.start(nextPlayTimeRef.current)
      nextPlayTimeRef.current += audioBuffer.duration
    } catch (err) {
      console.error('[island] PCM playback failed:', err)
    }
  }, [])

  playPCMRef.current = playPCM

  // ══════════════════════════════════════════════════════════════════════════
  // Token buffer
  // ══════════════════════════════════════════════════════════════════════════

  const sendToTTS = useCallback((text: string) => {
    const cleaned = ruleClean(text)
    if (!cleaned) return
    ensureTtsWs()
    const ws = ttsWsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      ttsGeneratingRef.current = true
      ws.send(JSON.stringify({ text: cleaned, voice: voiceRef.current, speed: TTS_DEFAULT_SPEED }))
    } else {
      ttsQueueRef.current.push(cleaned)
    }
  }, [ensureTtsWs])

  const flushTokenBuffer = useCallback((force: boolean) => {
    if (!tokenBufferRef.current.trim()) return
    let chunk = tokenBufferRef.current
    if (!force) {
      const lastBoundary = findLastBoundary(chunk)
      if (lastBoundary > 0) {
        chunk = chunk.slice(0, lastBoundary + 1)
        tokenBufferRef.current = tokenBufferRef.current.slice(lastBoundary + 1).trimStart()
      } else {
        return
      }
    } else {
      tokenBufferRef.current = ''
    }
    tokenCountRef.current = tokenBufferRef.current
      ? tokenBufferRef.current.split(/\s+/).filter(Boolean).length
      : 0
    sendToTTS(chunk)
  }, [sendToTTS])

  const pushTokens = useCallback((delta: string) => {
    tokenBufferRef.current += delta
    tokenCountRef.current = tokenBufferRef.current.split(/\s+/).filter(Boolean).length
    if (
      TOKEN_FLUSH_PUNCTUATION.test(tokenBufferRef.current) ||
      tokenCountRef.current >= TOKEN_FLUSH_MAX_TOKENS
    ) {
      flushTokenBuffer(false)
    }
  }, [flushTokenBuffer])

  // ══════════════════════════════════════════════════════════════════════════
  // Listening controls
  // ══════════════════════════════════════════════════════════════════════════

  const startListening = useCallback(async () => {
    shouldListenRef.current = true
    setVoiceActive(true)
    setShowTextInput(false)
    setExpanded(false)
    unlockAudio()
    try {
      await window.codexa.voiceControl('start')
    } catch (err) {
      console.error('[island] voice start failed:', err)
    }
    if (!shouldListenRef.current) return
    void startCapture()
  }, [startCapture, unlockAudio])

  const stopListening = useCallback(() => {
    shouldListenRef.current = false
    setVoiceActive(false)
    setInterimText('')
    stopCapture()
    cancelTtsAudio()
    cancelTtsGeneration()
    notifySttTtsState(false)
    void window.codexa.voiceControl('stop')
  }, [stopCapture, cancelTtsAudio, cancelTtsGeneration, notifySttTtsState])

  // ══════════════════════════════════════════════════════════════════════════
  // Agent events
  // ══════════════════════════════════════════════════════════════════════════

  useEffect(() => {
    const off = window.codexa.onAgentEvent((event) => {
      if (event.type === 'started') {
        responseBufferRef.current = ''
        setResponseText('')
        tokenBufferRef.current = ''
        tokenCountRef.current = 0
        cancelTtsAudio()
      }
      if (event.type === 'thought' || event.type === 'text_delta') {
        const text = (event as { text: string }).text
        responseBufferRef.current += text
        setResponseText(responseBufferRef.current)
        pushTokens(text)
      }
      if (event.type === 'done') {
        flushTokenBuffer(true)
      }
      if (event.type === 'error') {
        console.error('[island] Agent error:', event.message)
        isSpeakingRef.current = false
      }
    })
    return off
  }, [pushTokens, flushTokenBuffer, cancelTtsAudio])

  // ══════════════════════════════════════════════════════════════════════════
  // Island state listener
  // ══════════════════════════════════════════════════════════════════════════

  useEffect(() => {
    const off = window.codexa.onIslandState((newState) => {
      setState(newState)

      if (newState.status === 'listening' && !isSpeakingRef.current) {
        if (!shouldListenRef.current) {
          shouldListenRef.current = true
          setVoiceActive(true)
        }
        const ws = sttWsRef.current
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ action: 'stop' }))
        }
        void startCapture()
      }

      if (newState.status === 'idle' && shouldListenRef.current) {
        stopListening()
      }
    })
    return off
  }, [startCapture, stopListening])

  // ══════════════════════════════════════════════════════════════════════════
  // Keyboard shortcuts
  // ══════════════════════════════════════════════════════════════════════════

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // Space = toggle voice (when not typing)
      if (e.code === 'Space' && document.activeElement?.tagName !== 'INPUT') {
        e.preventDefault()
        if (voiceActive) stopListening()
        else void startListening()
      }
      // Escape = close expanded panel
      if (e.key === 'Escape' && expanded) {
        e.preventDefault()
        setExpanded(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [voiceActive, expanded, startListening, stopListening])

  // ══════════════════════════════════════════════════════════════════════════
  // Cleanup on unmount
  // ══════════════════════════════════════════════════════════════════════════

  useEffect(() => {
    return () => {
      shouldListenRef.current = false
      stopCapture()
      cancelTtsAudio()
      if (ttsWsRef.current) {
        try { ttsWsRef.current.close() } catch { /* */ }
        ttsWsRef.current = null
      }
      if (ttsAudioContextRef.current) {
        try { ttsAudioContextRef.current.close() } catch { /* */ }
        ttsAudioContextRef.current = null
      }
    }
  }, [stopCapture, cancelTtsAudio])

  // ══════════════════════════════════════════════════════════════════════════
  // Text input fallback
  // ══════════════════════════════════════════════════════════════════════════

  function submitText() {
    const text = textInput.trim()
    if (!text) return
    setTextInput('')
    setShowTextInput(false)
    window.codexa.voiceControl('transcript', text)
  }

  function onTextKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitText() }
    if (e.key === 'Escape') { e.preventDefault(); setShowTextInput(false) }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Auto-scroll expanded panel
  // ══════════════════════════════════════════════════════════════════════════

  useEffect(() => {
    const body = bodyRef.current
    if (!body || !expanded) return
    const isNearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40
    if (isNearBottom) body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' })
  }, [responseText, expanded])

  // ══════════════════════════════════════════════════════════════════════════
  // Copy to clipboard
  // ══════════════════════════════════════════════════════════════════════════

  const copyResponse = useCallback(() => {
    if (!responseText) return
    navigator.clipboard.writeText(responseText).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }).catch(() => { /* clipboard unavailable */ })
  }, [responseText])

  // ══════════════════════════════════════════════════════════════════════════
  // Render helpers
  // ══════════════════════════════════════════════════════════════════════════

  function renderStateIcon() {
    switch (state.status) {
      case 'listening':
        return voiceActive ? <MicListeningIcon /> : <MicIcon active={false} />
      case 'thinking':
        return <OrbitalSpinner />
      case 'speaking':
        return <PlayIcon />
      case 'acting':
        return <ToolIcon />
      case 'error':
        return <WarningIcon />
      default:
        return null
    }
  }

  function renderCaption() {
    if (showTextInput) {
      return (
        <input
          className="island-text-input"
          placeholder="Type a command..."
          value={textInput}
          onChange={(e) => setTextInput(e.target.value)}
          onKeyDown={onTextKeyDown}
          onClick={(e) => e.stopPropagation()}
          autoFocus
          aria-label="Text input for voice command"
        />
      )
    }

    if (showResponse) {
      return <span className="pill-text pill-response">{responseText}</span>
    }

    if (showInterim) {
      return <span className="pill-text pill-interim">{interimText}</span>
    }

    if (isProcessing) {
      return (
        <>
          <span className="pill-text pill-caption">{state.caption}</span>
          <span className="pill-status">{STATE_LABELS[state.status]}</span>
        </>
      )
    }

    return (
      <>
        <span className="pill-text pill-caption">{state.caption}</span>
        <span className="pill-status">
          {state.status === 'idle' && voiceActive ? 'listening' : state.status}
        </span>
      </>
    )
  }

  function renderWaveform() {
    if (state.status === 'listening' && voiceActive) {
      return (
        <div className="waveform-container" aria-hidden="true">
          <canvas ref={listeningCanvas} className="waveform-canvas" />
        </div>
      )
    }
    if (state.status === 'speaking' && responseText) {
      return (
        <div className="waveform-container" aria-hidden="true">
          <canvas ref={speakingCanvas} className="waveform-canvas" />
        </div>
      )
    }
    // Ambient idle waveform
    return (
      <div className="waveform-container waveform-idle" aria-hidden="true">
        <svg width="40" height="18" viewBox="0 0 40 18" className="waveform-svg">
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <rect
              key={i}
              className="waveform-idle-bar"
              x={i * 5.5}
              y="8"
              width="3"
              height="2"
              rx="1.5"
              fill={sc.color}
              opacity="0.35"
              style={{ animationDelay: `${i * 0.3}s` }}
            />
          ))}
        </svg>
      </div>
    )
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Main render
  // ══════════════════════════════════════════════════════════════════════════

  const stateClass = `island-${state.status}`
  const pillClasses = [
    'pill', stateClass,
    voiceActive ? 'voice-on' : '',
    expanded ? 'expanded' : '',
  ].filter(Boolean).join(' ')

  const pillAriaLabel = `Codexa assistant: ${STATE_LABELS[state.status]}${
    responseText ? `. Response: ${responseText.slice(0, 80)}...` : ''
  }`

  return (
    <div className="island-stage">
      <div
        className={pillClasses}
        style={styleVars}
        role="status"
        aria-live="polite"
        aria-label={pillAriaLabel}
        onClick={() => {
          if (showResponse && !expanded) setExpanded(true)
          else if (expanded) setExpanded(false)
        }}
      >
        {/* Mic button */}
        <button
          className="mic-btn"
          onClick={(e) => {
            e.stopPropagation()
            if (voiceActive) stopListening()
            else void startListening()
          }}
          aria-label={voiceActive ? 'Stop listening' : 'Start voice input'}
          aria-pressed={voiceActive}
        >
          {voiceActive ? <MicListeningIcon /> : <MicIcon active={false} />}
        </button>

        {/* Status dot */}
        <span
          className={`state-dot ${state.status !== 'idle' ? 'active' : ''}`}
          aria-hidden="true"
        />

        {/* Content */}
        <div className="pill-content" onClick={(e) => e.stopPropagation()}>
          {renderStateIcon() && (
            <span className="state-icon-wrapper" aria-hidden="true">
              {renderStateIcon()}
            </span>
          )}
          <div className="pill-text-wrap">
            {renderCaption()}
          </div>
        </div>

        {/* Waveform */}
        {renderWaveform()}

        {/* Actions */}
        <div className="pill-actions" role="toolbar" aria-label="Island actions">
          <button
            className="pill-action-btn"
            onClick={(e) => {
              e.stopPropagation()
              void window.codexa.windowControl('restore')
            }}
            aria-label="Open main window"
          >
            <ExternalIcon />
          </button>
        </div>

        {/* Screen reader only: error announcement */}
        <div className="sr-only" role="alert" aria-live="assertive">
          {state.status === 'error' ? state.caption : ''}
        </div>
      </div>

      {/* Expanded panel */}
      {expanded && showResponse && (
        <div
          className="response-panel"
          style={styleVars}
          role="region"
          aria-label="Full response"
          aria-live="polite"
        >
          <div className="response-panel-header">
            <span className="response-panel-state-label" style={{ color: sc.color }}>
              {STATE_LABELS[state.status]}
            </span>
          </div>
          <div
            className="response-panel-body"
            ref={bodyRef}
            tabIndex={0}
            role="document"
          >
            {responseText}
          </div>
          <div className="response-panel-actions" role="toolbar" aria-label="Response actions">
            <button
              className="response-action-btn"
              onClick={(e) => { e.stopPropagation(); copyResponse() }}
              aria-label={copied ? 'Copied!' : 'Copy response to clipboard'}
            >
              <CopyIcon /> {copied ? 'Copied!' : 'Copy'}
            </button>
            <button
              className="response-action-btn"
              onClick={(e) => {
                e.stopPropagation()
                void window.codexa.windowControl('restore')
              }}
              aria-label="Open in main chat window"
            >
              <ExternalIcon /> Open
            </button>
            <button
              className="response-action-btn response-action-close"
              onClick={(e) => { e.stopPropagation(); setExpanded(false) }}
              aria-label="Close expanded panel"
            >
              <XIcon />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
