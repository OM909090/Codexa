import { useState, useRef, useCallback, useEffect } from 'react'

interface VoiceInputState {
  isListening: boolean
  transcript: string
  interimTranscript: string
  error: string | null
  isSupported: boolean
  permissionDenied: boolean
  audioLevel: number
  duration: number
}

interface UseVoiceInputOptions {
  onSend: (text: string) => void
  onInterim?: (text: string) => void
  onFinal?: (text: string) => void
  onError?: (err: string) => void
  lang?: string
  /** Words that trigger sending. Defaults to ["send"]. Case-insensitive. */
  sendKeywords?: string[]
}

interface UseVoiceInputReturn extends VoiceInputState {
  startListening: () => void
  stopListening: () => void
  resetTranscript: () => void
  toggleListening: () => void
  /** Manually trigger a send (e.g. when the user clicks the send button in the overlay). */
  sendNow: () => void
}

function checkSpeechSupport(): boolean {
  try {
    if (typeof window === 'undefined') return false
    const SpeechRecognitionAPI = window.SpeechRecognition || window.webkitSpeechRecognition
    return typeof SpeechRecognitionAPI === 'function'
  } catch {
    return false
  }
}

const DEFAULT_KEYWORDS = ['send']

/**
 * Escape a word for use inside a RegExp.
 */
function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Build a regex that matches any of the keywords as a whole word,
 * optionally followed by a trailing politeness word ("now", "it", "please").
 */
function buildSendRegex(keywords: string[]): RegExp {
  const kws = keywords.map(escapeRegex).join('|')
  return new RegExp(`\\b(?:${kws})(?:\\s+(?:now|it|please|this|that))?\\b`, 'i')
}

export function useVoiceInput(options: UseVoiceInputOptions): UseVoiceInputReturn {
  const { onSend, onInterim, onFinal, onError, lang = 'en-US', sendKeywords = DEFAULT_KEYWORDS } = options
  const sendRegexRef = useRef<RegExp>(buildSendRegex(sendKeywords))

  useEffect(() => {
    sendRegexRef.current = buildSendRegex(sendKeywords)
  }, [sendKeywords])

  const [state, setState] = useState<VoiceInputState>(() => ({
    isListening: false,
    transcript: '',
    interimTranscript: '',
    error: null,
    isSupported: checkSpeechSupport(),
    permissionDenied: false,
    audioLevel: 0,
    duration: 0,
  }))

  const recognitionRef = useRef<SpeechRecognition | null>(null)
  const isListeningRef = useRef(false)
  const transcriptRef = useRef('')
  const audioContextRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const audioLoopRef = useRef<number | null>(null)
  const startTimeRef = useRef<number>(0)
  const durationTimerRef = useRef<number | null>(null)

  const cleanupAudio = useCallback(() => {
    if (audioLoopRef.current !== null) {
      cancelAnimationFrame(audioLoopRef.current)
      audioLoopRef.current = null
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop())
      streamRef.current = null
    }
    if (audioContextRef.current) {
      try { audioContextRef.current.close() } catch { /* noop */ }
      audioContextRef.current = null
    }
    analyserRef.current = null
    setState(prev => ({ ...prev, audioLevel: 0 }))
  }, [])

  const stopListening = useCallback(() => {
    isListeningRef.current = false
    if (recognitionRef.current) {
      try { recognitionRef.current.stop() } catch { /* noop */ }
      recognitionRef.current = null
    }
    if (durationTimerRef.current !== null) {
      window.clearInterval(durationTimerRef.current)
      durationTimerRef.current = null
    }
    cleanupAudio()
    setState(prev => ({ ...prev, isListening: false, interimTranscript: '', audioLevel: 0 }))
  }, [cleanupAudio])

  const startAudioMonitoring = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      const AudioContextCtor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      const ctx = new AudioContextCtor()
      audioContextRef.current = ctx
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.6
      source.connect(analyser)
      analyserRef.current = analyser
      const data = new Uint8Array(analyser.frequencyBinCount)
      const tick = () => {
        if (!analyserRef.current) return
        analyserRef.current.getByteFrequencyData(data)
        let sum = 0
        for (let i = 0; i < data.length; i++) sum += data[i]
        const avg = sum / data.length / 255
        setState(prev => ({ ...prev, audioLevel: avg }))
        audioLoopRef.current = requestAnimationFrame(tick)
      }
      tick()
    } catch (err) {
      // FIX: voice-audio-cleanup-on-fail: if getUserMedia throws AFTER
      // partial setup, ensure we tear down the AudioContext and stream we
      // may have created. The previous code could leak an AudioContext on
      // a permissions-denied error, which keeps the mic indicator lit
      // even after the user dismisses the prompt.
      // Audio monitoring is best-effort. The voice hook still works without it.
      console.warn('[useVoiceInput] audio monitoring unavailable:', err)
      try {
        if (streamRef.current) {
          streamRef.current.getTracks().forEach(t => t.stop())
          streamRef.current = null
        }
        if (audioContextRef.current) {
          try { await audioContextRef.current.close() } catch { /* noop */ }
          audioContextRef.current = null
        }
        analyserRef.current = null
        setState(prev => ({ ...prev, audioLevel: 0 }))
      } catch { /* best-effort */ }
    }
  }, [])

  const startListening = useCallback(() => {
    if (isListeningRef.current) return

    const SpeechRecognitionAPI = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!SpeechRecognitionAPI) {
      const msg = 'Voice input not supported in this environment. Try Chrome or Edge.'
      setState(prev => ({ ...prev, error: msg }))
      onError?.(msg)
      return
    }

    try {
      const recognition = new SpeechRecognitionAPI()
      recognition.continuous = true
      recognition.interimResults = true
      recognition.lang = lang
      recognition.maxAlternatives = 1

      recognition.onstart = () => {
        isListeningRef.current = true
        startTimeRef.current = Date.now()
        setState(prev => ({ ...prev, isListening: true, error: null, permissionDenied: false, duration: 0 }))
        durationTimerRef.current = window.setInterval(() => {
          setState(prev => ({ ...prev, duration: Math.floor((Date.now() - startTimeRef.current) / 1000) }))
        }, 250)
        // Fire-and-forget — don't block listening on getUserMedia
        startAudioMonitoring()
      }

      recognition.onresult = (event: SpeechRecognitionEvent) => {
        let interim = ''
        let final = transcriptRef.current

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i]
          const text = result[0].transcript

          if (result.isFinal) {
            final += text + ' '
          } else {
            interim += text
          }
        }

        transcriptRef.current = final
        setState(prev => ({
          ...prev,
          transcript: final.trim(),
          interimTranscript: interim,
        }))

        onInterim?.(interim)
        onFinal?.(final)

        // Only act on the FINAL transcript — interim can contain "send" mid-sentence.
        if (final && sendRegexRef.current.test(final)) {
          const cleaned = final.replace(sendRegexRef.current, '').replace(/\s+/g, ' ').trim()
          if (cleaned) {
            stopListening()
            onSend(cleaned)
            transcriptRef.current = ''
            setState(prev => ({ ...prev, transcript: '', interimTranscript: '', duration: 0 }))
          } else {
            // Keyword was at the very start with nothing before it; just stop.
            stopListening()
            transcriptRef.current = ''
            setState(prev => ({ ...prev, transcript: '', interimTranscript: '', duration: 0 }))
          }
        }
      }

      recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
        if (event.error === 'no-speech' || event.error === 'aborted') return
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          const msg = 'Microphone permission denied. Allow mic access in your browser settings.'
          setState(prev => ({ ...prev, permissionDenied: true, error: msg, isListening: false }))
          isListeningRef.current = false
          cleanupAudio()
          onError?.(msg)
          return
        }
        setState(prev => ({ ...prev, error: event.error, isListening: false }))
        isListeningRef.current = false
        cleanupAudio()
        onError?.(event.error)
      }

      recognition.onend = () => {
        if (isListeningRef.current) {
          // Auto-restart while the user hasn't explicitly stopped
          try { recognition.start() } catch {
            isListeningRef.current = false
            cleanupAudio()
            setState(prev => ({ ...prev, isListening: false, audioLevel: 0 }))
          }
        } else {
          cleanupAudio()
          setState(prev => ({ ...prev, isListening: false, audioLevel: 0 }))
        }
      }

      recognitionRef.current = recognition
      recognition.start()
    } catch (err) {
      const msg = 'Failed to start speech recognition: ' + (err instanceof Error ? err.message : String(err))
      setState(prev => ({ ...prev, error: msg }))
      onError?.(msg)
    }
  }, [lang, onSend, onInterim, onFinal, onError, stopListening, startAudioMonitoring, cleanupAudio])

  const resetTranscript = useCallback(() => {
    transcriptRef.current = ''
    setState(prev => ({ ...prev, transcript: '', interimTranscript: '', duration: 0 }))
  }, [])

  const sendNow = useCallback(() => {
    const combined = (transcriptRef.current + ' ' + state.interimTranscript).trim()
    const cleaned = combined.replace(sendRegexRef.current, '').replace(/\s+/g, ' ').trim()
    const text = cleaned || combined
    if (!text) return
    stopListening()
    onSend(text)
    transcriptRef.current = ''
    setState(prev => ({ ...prev, transcript: '', interimTranscript: '', duration: 0 }))
  }, [state.interimTranscript, onSend, stopListening])

  const toggleListening = useCallback(() => {
    if (isListeningRef.current) {
      stopListening()
    } else {
      startListening()
    }
  }, [startListening, stopListening])

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try { recognitionRef.current.stop() } catch { /* noop */ }
      }
      if (durationTimerRef.current !== null) window.clearInterval(durationTimerRef.current)
      cleanupAudio()
    }
  }, [cleanupAudio])

  return {
    ...state,
    startListening,
    stopListening,
    resetTranscript,
    toggleListening,
    sendNow,
  }
}
