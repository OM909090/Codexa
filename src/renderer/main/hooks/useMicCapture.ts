import { useCallback, useEffect, useRef, useState } from 'react'
import { codexa, hasBridge } from '../lib/api'

/**
 * Reusable microphone capture for push-to-talk in the composer.
 *
 * Records mic audio via MediaRecorder, and on stop ships the clip (base64) to
 * the main process for STT → agent. Mirrors the island's capture but packaged
 * as a hook so any composer can drop in a mic button.
 */
export function useMicCapture() {
  const [recording, setRecording] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])

  const stop = useCallback(() => {
    const rec = recorderRef.current
    try {
      if (rec && rec.state !== 'inactive') rec.stop()
    } catch {
      /* ignore */
    }
    setRecording(false)
    if (hasBridge) void codexa.voiceControl('stop')
  }, [])

  const start = useCallback(async () => {
    setError(null)
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setError('Microphone unavailable')
      return
    }
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      setError('Microphone access denied')
      return
    }
    streamRef.current = stream
    const canWebm =
      typeof MediaRecorder !== 'undefined' &&
      typeof MediaRecorder.isTypeSupported === 'function' &&
      MediaRecorder.isTypeSupported('audio/webm')
    const recorder = canWebm ? new MediaRecorder(stream, { mimeType: 'audio/webm' }) : new MediaRecorder(stream)
    recorderRef.current = recorder
    chunksRef.current = []

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunksRef.current.push(e.data)
    }
    recorder.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
      const reader = new FileReader()
      reader.onloadend = () => {
        const result = typeof reader.result === 'string' ? reader.result : ''
        const base64 = result.includes(',') ? result.slice(result.indexOf(',') + 1) : ''
        if (base64 && hasBridge) void codexa.sendVoiceAudio(base64)
      }
      reader.readAsDataURL(blob)
    }

    if (hasBridge) void codexa.voiceControl('start')
    recorder.start()
    setRecording(true)
  }, [])

  const toggle = useCallback(() => {
    if (recording) stop()
    else void start()
  }, [recording, start, stop])

  // Tear down on unmount so the mic light never stays on.
  useEffect(() => {
    return () => {
      const wasRecording = recorderRef.current && recorderRef.current.state !== 'inactive'
      try {
        if (wasRecording) recorderRef.current?.stop()
      } catch {
        /* ignore */
      }
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
      // Unmounting mid-recording must also release the main-process capture
      // state, or it leaks (mic stays "listening" server-side) until restart.
      if (wasRecording && hasBridge) void codexa.voiceControl('stop')
    }
  }, [])

  return { recording, toggle, error }
}
