import { useCallback, useEffect, useRef, useState } from 'react'
import { codexa, hasBridge } from '../lib/api'
import { createPushToTalkCapture, type PushToTalkCapture } from '../audio/pushToTalk'
import { logClientError } from '../../clientLog'

/**
 * Reusable microphone capture for push-to-talk in the composer.
 *
 * Captures raw 16 kHz mono PCM and, on stop, ships the clip (base64 WAV) to the
 * main process for STT → agent. The recorder lifecycle — permission races, buffer
 * assembly, encoding, mic release — lives in {@link createPushToTalkCapture},
 * shared with the island pill, instead of being duplicated here as a
 * `MediaRecorder` producing WebM that main then had to run through ffmpeg.
 */
export function useMicCapture() {
  const [recording, setRecording] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const captureRef = useRef<PushToTalkCapture | null>(null)

  const capture = (): PushToTalkCapture => {
    if (!captureRef.current) captureRef.current = createPushToTalkCapture()
    return captureRef.current
  }

  const stop = useCallback(() => {
    setRecording(false)
    const cap = captureRef.current
    if (hasBridge) {
      codexa.voiceControl('stop').catch((err) => logClientError('voice.capture', 'voiceControl(stop) failed', err))
    }
    if (!cap) return
    cap
      .stop()
      .then((base64) => (base64 && hasBridge ? codexa.sendVoiceAudio(base64) : undefined))
      .catch((err) => logClientError('voice.capture', 'could not deliver the recorded clip', err))
  }, [])

  const start = useCallback(async () => {
    setError(null)
    const result = await capture().start()
    if (result !== 'ok') {
      setError(result === 'denied' ? 'Microphone access denied' : 'Microphone unavailable')
      return
    }
    if (hasBridge) {
      codexa.voiceControl('start').catch((err) => logClientError('voice.capture', 'voiceControl(start) failed', err))
    }
    setRecording(true)
  }, [])

  const toggle = useCallback(() => {
    if (recording) stop()
    else {
      // `start` handles its own failures into `error`; this only catches a fault
      // in the hook itself, which would otherwise be an unhandled rejection.
      start().catch((err) => logClientError('voice.capture', 'push-to-talk start failed', err))
    }
  }, [recording, start, stop])

  // Tear down on unmount so the mic light never stays on.
  useEffect(() => {
    return () => {
      const cap = captureRef.current
      if (!cap) return
      const wasRecording = cap.active
      cap.abort()
      // Unmounting mid-recording must also release the main-process capture
      // state, or it leaks (mic stays "listening" server-side) until restart.
      if (wasRecording && hasBridge) {
        codexa
          .voiceControl('stop')
          .catch((err) => logClientError('voice.capture', 'voiceControl(stop) on unmount failed', err))
      }
    }
  }, [])

  return { recording, toggle, error }
}
