import { useEffect, useRef } from 'react'
import { cn } from '@/lib/utils'

interface AudioWaveformProps {
  /** 0..1 audio level used to scale the bars. */
  level: number
  isActive: boolean
  barCount?: number
  className?: string
  variant?: 'bars' | 'orbital' | 'ring'
}

/**
 * A GPU-friendly animated waveform. When `isActive` is true, the bars react
 * to `level` (0..1) with smooth easing. When inactive, the bars idle
 * gently so the UI doesn't look dead.
 */
export function AudioWaveform({
  level,
  isActive,
  barCount = 48,
  className,
  variant = 'bars',
}: AudioWaveformProps) {
  if (variant === 'orbital') return <OrbitalWaveform level={level} isActive={isActive} className={className} />
  if (variant === 'ring') return <RingWaveform level={level} isActive={isActive} className={className} />
  return <BarsWaveform level={level} isActive={isActive} barCount={barCount} className={className} />
}

function BarsWaveform({ level, isActive, barCount, className }: { level: number; isActive: boolean; barCount: number; className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const phaseRef = useRef(0)
  const smoothedRef = useRef(0)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let raf = 0
    const dpr = window.devicePixelRatio || 1

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      canvas.width = Math.max(1, Math.floor(rect.width * dpr))
      canvas.height = Math.max(1, Math.floor(rect.height * dpr))
    }
    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(canvas)

    const draw = () => {
      const W = canvas.width
      const H = canvas.height
      ctx.clearRect(0, 0, W, H)

      // ease the level for smoother motion
      const target = isActive ? Math.max(0.04, level) : 0.04
      smoothedRef.current += (target - smoothedRef.current) * 0.18
      const amp = smoothedRef.current

      const barWidth = (W / barCount) * 0.55
      const gap = (W / barCount) * 0.45
      const step = barWidth + gap
      const cy = H / 2
      const maxHalf = H * 0.42

      phaseRef.current += isActive ? 0.07 : 0.015

      const grad = ctx.createLinearGradient(0, 0, W, 0)
      grad.addColorStop(0, 'rgba(56, 189, 248, 0.15)')
      grad.addColorStop(0.5, 'rgba(129, 140, 248, 1)')
      grad.addColorStop(1, 'rgba(56, 189, 248, 0.15)')
      ctx.fillStyle = grad

      for (let i = 0; i < barCount; i++) {
        const t = i / barCount
        // bell curve: emphasize the middle
        const bell = Math.sin(t * Math.PI)
        // 3-phase layered motion for a lively, non-sinusoidal feel
        const w1 = Math.sin(phaseRef.current + i * 0.45)
        const w2 = Math.sin(phaseRef.current * 1.7 + i * 0.21)
        const w3 = Math.sin(phaseRef.current * 0.6 + i * 0.12)
        const mix = (w1 + w2 * 0.6 + w3 * 0.3) / 1.9
        const h = Math.max(2, Math.abs(mix) * amp * maxHalf * (0.4 + bell * 0.8))
        const x = i * step + gap / 2
        ctx.beginPath()
        const r = Math.min(barWidth / 2, h / 2)
        roundRect(ctx, x, cy - h / 2, barWidth, h, r)
        ctx.fill()
      }
      raf = requestAnimationFrame(draw)
    }
    draw()

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [barCount, isActive, level])

  return <canvas ref={canvasRef} className={cn('w-full h-full', className)} />
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.moveTo(x + rr, y)
  ctx.lineTo(x + w - rr, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr)
  ctx.lineTo(x + w, y + h - rr)
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h)
  ctx.lineTo(x + rr, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr)
  ctx.lineTo(x, y + rr)
  ctx.quadraticCurveTo(x, y, x + rr, y)
  ctx.closePath()
}

function OrbitalWaveform({ level, isActive, className }: { level: number; isActive: boolean; className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const phaseRef = useRef(0)
  const smoothedRef = useRef(0)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const dpr = window.devicePixelRatio || 1

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      canvas.width = Math.max(1, Math.floor(rect.width * dpr))
      canvas.height = Math.max(1, Math.floor(rect.height * dpr))
    }
    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(canvas)

    let raf = 0
    const draw = () => {
      const W = canvas.width
      const H = canvas.height
      const cx = W / 2
      const cy = H / 2
      const baseR = Math.min(W, H) * 0.18
      const maxR = Math.min(W, H) * 0.42

      ctx.clearRect(0, 0, W, H)

      const target = isActive ? Math.max(0.04, level) : 0.04
      smoothedRef.current += (target - smoothedRef.current) * 0.18
      const amp = smoothedRef.current

      phaseRef.current += isActive ? 0.05 : 0.01
      const points = 128

      const grad = ctx.createLinearGradient(0, 0, W, 0)
      grad.addColorStop(0, 'rgba(56, 189, 248, 0.4)')
      grad.addColorStop(0.5, 'rgba(129, 140, 248, 1)')
      grad.addColorStop(1, 'rgba(192, 132, 252, 0.4)')
      ctx.strokeStyle = grad
      ctx.lineWidth = 2 * dpr
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'

      // outer ring
      ctx.beginPath()
      for (let i = 0; i <= points; i++) {
        const t = i / points
        const angle = t * Math.PI * 2 + phaseRef.current
        const r = baseR + (maxR - baseR) * amp * (0.4 + Math.sin(angle * 3) * 0.4 + Math.sin(angle * 7 + phaseRef.current * 2) * 0.2)
        const x = cx + Math.cos(angle) * r
        const y = cy + Math.sin(angle) * r
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()

      // soft inner glow ring
      ctx.globalAlpha = 0.35
      ctx.lineWidth = 1 * dpr
      ctx.beginPath()
      ctx.arc(cx, cy, baseR * (0.6 + amp * 0.4), 0, Math.PI * 2)
      ctx.stroke()
      ctx.globalAlpha = 1

      raf = requestAnimationFrame(draw)
    }
    draw()

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [isActive, level])

  return <canvas ref={canvasRef} className={cn('w-full h-full', className)} />
}

function RingWaveform({ level, isActive, className }: { level: number; isActive: boolean; className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const phaseRef = useRef(0)
  const smoothedRef = useRef(0)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const dpr = window.devicePixelRatio || 1

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      canvas.width = Math.max(1, Math.floor(rect.width * dpr))
      canvas.height = Math.max(1, Math.floor(rect.height * dpr))
    }
    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(canvas)

    let raf = 0
    const draw = () => {
      const W = canvas.width
      const H = canvas.height
      const cx = W / 2
      const cy = H / 2
      ctx.clearRect(0, 0, W, H)

      const target = isActive ? Math.max(0.04, level) : 0.04
      smoothedRef.current += (target - smoothedRef.current) * 0.18
      const amp = smoothedRef.current

      phaseRef.current += isActive ? 0.08 : 0.02

      const baseR = Math.min(W, H) * 0.28
      const ringCount = 4

      for (let r = 0; r < ringCount; r++) {
        const ringR = baseR + r * 16 * dpr + amp * 22 * dpr
        ctx.beginPath()
        ctx.arc(cx, cy, ringR, 0, Math.PI * 2)
        ctx.lineWidth = (2 + amp * 4) * dpr
        const grad = ctx.createLinearGradient(0, 0, W, 0)
        grad.addColorStop(0, 'rgba(56, 189, 248, 0.0)')
        grad.addColorStop(0.5, `rgba(${r % 2 === 0 ? '129, 140, 248' : '56, 189, 248'}, ${0.6 - r * 0.12})`)
        grad.addColorStop(1, 'rgba(192, 132, 252, 0.0)')
        ctx.strokeStyle = grad
        ctx.stroke()
      }

      // dot in center that pulses
      ctx.beginPath()
      ctx.arc(cx, cy, 4 + amp * 6 * dpr, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)'
      ctx.shadowBlur = 20 * dpr
      ctx.shadowColor = 'rgba(129, 140, 248, 0.8)'
      ctx.fill()
      ctx.shadowBlur = 0

      raf = requestAnimationFrame(draw)
    }
    draw()

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [isActive, level])

  return <canvas ref={canvasRef} className={cn('w-full h-full', className)} />
}
