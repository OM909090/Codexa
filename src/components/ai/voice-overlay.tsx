import { useEffect, useRef, useState, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Mic, MicOff, Send, X, Sparkles, Volume2, AlertCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useVoiceInput } from '@/hooks/use-voice-input'
import { AudioWaveform } from '@/components/ui/audio-waveform'

interface VoiceOverlayProps {
  open: boolean
  onClose: () => void
  onSend: (text: string) => void
  /** Disables sending while the agent is busy. */
  disabled?: boolean
}

function formatDuration(s: number): string {
  const m = Math.floor(s / 60)
  const sec = s % 60
  return `${m}:${sec.toString().padStart(2, '0')}`
}

export function VoiceOverlay({ open, onClose, onSend, disabled }: VoiceOverlayProps) {
  const handleSend = useCallback(
    (text: string) => {
      if (disabled) return
      onSend(text)
      onClose()
    },
    [onSend, onClose, disabled]
  )

  const voice = useVoiceInput({
    onSend: handleSend,
    onError: (msg) => {
      // Errors are surfaced inline in the overlay
      console.warn('[VoiceOverlay]', msg)
    },
  })

  const scrollRef = useRef<HTMLDivElement>(null)
  const [supported] = useState(() => {
    if (typeof window === 'undefined') return true
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition
    return typeof SR === 'function'
  })

  // Auto-start when overlay opens
  useEffect(() => {
    if (!open) return
    if (!supported) return
    if (disabled) return
    // Slight delay so the open animation doesn't fight the recognition start
    const t = setTimeout(() => voice.startListening(), 280)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, supported, disabled])

  // Stop on close
  useEffect(() => {
    if (open) return
    voice.stopListening()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // ESC to close
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // Lock body scroll while open
  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [open])

  // Auto-scroll the transcript to the bottom
  useEffect(() => {
    if (!scrollRef.current) return
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [voice.transcript, voice.interimTranscript])

  const liveText = (voice.transcript + (voice.interimTranscript ? ' ' + voice.interimTranscript : '')).trim()
  const hasContent = liveText.length > 0
  const sendDisabled = disabled || !hasContent

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="voice-overlay"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className="fixed inset-0 z-[300] flex items-center justify-center"
        >
          {/* Backdrop with gradient + blur */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 bg-[#05060a]/85 backdrop-blur-2xl"
            onClick={onClose}
          />

          {/* Radial glow */}
          <div
            aria-hidden
            className="absolute inset-0 pointer-events-none"
            style={{
              background:
                'radial-gradient(ellipse at center, rgba(56,189,248,0.10) 0%, rgba(129,140,248,0.06) 30%, transparent 70%)',
            }}
          />

          {/* Top bar */}
          <div className="absolute top-0 inset-x-0 h-12 flex items-center justify-between px-5 z-10">
            <div className="flex items-center gap-2 text-slate-300">
              <div className="size-6 rounded-md bg-gradient-to-br from-[#38bdf8] to-[#818cf8] flex items-center justify-center shadow-lg shadow-[#38bdf8]/20">
                <Sparkles className="size-3.5 text-white" />
              </div>
              <span className="text-[12px] font-semibold tracking-wide uppercase">Voice Mode</span>
            </div>
            <button
              onClick={onClose}
              className="size-8 rounded-md flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/5 transition-colors"
              aria-label="Close voice mode"
              title="Close (Esc)"
            >
              <X className="size-4" />
            </button>
          </div>

          {/* Main content */}
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 4 }}
            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
            className="relative w-[min(680px,92vw)] flex flex-col items-center"
          >
            {/* Top waveform (bars) */}
            <div className="w-full h-20 -mb-2">
              <AudioWaveform level={voice.audioLevel} isActive={voice.isListening} variant="bars" barCount={56} />
            </div>

            {/* Big mic button with orbital ring */}
            <div className="relative my-6">
              {/* Pulse rings */}
              {voice.isListening && (
                <>
                  <span
                    className="absolute inset-0 rounded-full border border-[#38bdf8]/40 animate-[ping_2.4s_ease-out_infinite]"
                    style={{ animationDelay: '0s' }}
                  />
                  <span
                    className="absolute inset-0 rounded-full border border-[#818cf8]/30 animate-[ping_2.4s_ease-out_infinite]"
                    style={{ animationDelay: '0.8s' }}
                  />
                  <span
                    className="absolute inset-0 rounded-full border border-[#c084fc]/20 animate-[ping_2.4s_ease-out_infinite]"
                    style={{ animationDelay: '1.6s' }}
                  />
                </>
              )}

              {/* Orbital waveform around the mic */}
              <div className="absolute -inset-12 pointer-events-none">
                <AudioWaveform level={voice.audioLevel} isActive={voice.isListening} variant="ring" />
              </div>

              <button
                type="button"
                onClick={() => {
                  if (disabled) return
                  voice.toggleListening()
                }}
                disabled={disabled}
                className={cn(
                  'relative size-24 rounded-full flex items-center justify-center transition-all duration-300',
                  'bg-gradient-to-br shadow-2xl',
                  voice.isListening
                    ? 'from-[#38bdf8] via-[#818cf8] to-[#c084fc] shadow-[#818cf8]/40'
                    : 'from-slate-700 to-slate-800 shadow-black/40 hover:from-slate-600 hover:to-slate-700',
                  disabled && 'opacity-50 cursor-not-allowed'
                )}
                aria-label={voice.isListening ? 'Stop listening' : 'Start listening'}
              >
                <div className="absolute inset-0 rounded-full bg-white/10" />
                {voice.isListening ? (
                  <Mic className="size-9 text-white relative z-10" />
                ) : (
                  <MicOff className="size-9 text-slate-300 relative z-10" />
                )}
              </button>
            </div>

            {/* Status line */}
            <div className="flex items-center gap-2 text-[11px] font-medium tracking-wide uppercase">
              <span
                className={cn(
                  'size-1.5 rounded-full',
                  voice.isListening
                    ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]'
                    : voice.permissionDenied
                      ? 'bg-red-400'
                      : 'bg-slate-500'
                )}
              />
              <span
                className={cn(
                  voice.isListening ? 'text-emerald-300' : voice.permissionDenied ? 'text-red-300' : 'text-slate-400'
                )}
              >
                {!supported
                  ? 'Voice not supported in this browser'
                  : disabled
                    ? 'Agent is busy'
                    : voice.isListening
                      ? `Listening · ${formatDuration(voice.duration)}`
                      : voice.permissionDenied
                        ? 'Microphone blocked'
                        : 'Tap the mic to start'}
              </span>
            </div>

            {/* Hint chip */}
            {voice.isListening && !disabled && (
              <motion.div
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                className="mt-3 inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium bg-[#818cf8]/10 border border-[#818cf8]/25 text-[#c7d2fe]"
              >
                <Volume2 className="size-3" />
                <span>
                  Say{' '}
                  <kbd className="px-1.5 py-0.5 rounded bg-white/10 border border-white/10 text-[10px] font-mono">
                    send
                  </kbd>{' '}
                  to dispatch
                </span>
              </motion.div>
            )}

            {/* Transcript display */}
            <div
              ref={scrollRef}
              className={cn(
                'mt-5 w-full min-h-[120px] max-h-[180px] overflow-y-auto rounded-2xl',
                'border border-white/5 bg-white/[0.02] backdrop-blur-sm',
                'px-5 py-4 text-[15px] leading-relaxed text-center',
                'scrollbar-thin'
              )}
            >
              {!hasContent && !voice.error && !voice.permissionDenied ? (
                <span className="text-slate-500 italic text-[13px]">
                  Your words will appear here as you speak…
                </span>
              ) : voice.permissionDenied ? (
                <div className="flex items-center justify-center gap-2 text-red-300 text-[13px]">
                  <AlertCircle className="size-4" />
                  {voice.error || 'Microphone permission denied'}
                </div>
              ) : voice.error ? (
                <div className="flex items-center justify-center gap-2 text-red-300 text-[13px]">
                  <AlertCircle className="size-4" />
                  {voice.error}
                </div>
              ) : (
                <span className="text-slate-100">
                  {voice.transcript}
                  {voice.interimTranscript && (
                    <span className="text-slate-400 italic">{voice.interimTranscript}</span>
                  )}
                  <span className="inline-block w-[1.5px] h-[1em] bg-[#818cf8] ml-0.5 align-middle animate-pulse" />
                </span>
              )}
            </div>

            {/* Action row */}
            <div className="mt-5 flex items-center gap-2 w-full">
              <button
                type="button"
                onClick={() => {
                  voice.resetTranscript()
                }}
                disabled={!hasContent}
                className={cn(
                  'h-10 px-4 rounded-xl text-[12px] font-medium transition-all',
                  'border border-white/5 bg-white/[0.02] text-slate-300',
                  'hover:bg-white/[0.05] hover:text-white',
                  'disabled:opacity-40 disabled:cursor-not-allowed'
                )}
                title="Clear transcript"
              >
                Clear
              </button>

              <div className="flex-1" />

              <button
                type="button"
                onClick={() => {
                  voice.sendNow()
                  onClose()
                }}
                disabled={sendDisabled}
                className={cn(
                  'h-10 px-5 rounded-xl text-[12px] font-semibold flex items-center gap-2 transition-all',
                  'bg-gradient-to-r from-[#38bdf8] via-[#818cf8] to-[#c084fc] text-white',
                  'shadow-lg shadow-[#818cf8]/30 hover:shadow-[#818cf8]/50 hover:scale-[1.02]',
                  'disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:scale-100'
                )}
                title="Send to agent"
              >
                <Send className="size-3.5" />
                Send
              </button>
            </div>

            <p className="mt-4 text-[10px] text-slate-500 tracking-wider uppercase">
              Press <kbd className="px-1 py-0.5 rounded bg-white/5 border border-white/10 font-mono">Esc</kbd> to close
            </p>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
