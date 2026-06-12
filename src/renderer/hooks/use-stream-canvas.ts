// src/renderer/hooks/use-stream-canvas.ts
// Generic stream-to-canvas hook used by both browser and desktop panels.
// Renders any 'frame' or 'screenshot' stream payload (matching the given
// mode) onto the provided canvas. Properly manages the IPC listener
// lifecycle to avoid leaks across re-renders and HMR.

import { useEffect, useRef, RefObject } from 'react'

type StreamMode = 'browser' | 'desktop'

export function useStreamCanvas(
  canvasRef: RefObject<HTMLCanvasElement>,
  isActive: boolean,
  mode: StreamMode,
) {
  const cleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    cleanupRef.current?.()
    cleanupRef.current = null

    if (!isActive) return

    const handler = (data: any) => {
      if (!data || data.mode !== mode) return
      const canvas = canvasRef.current
      if (!canvas) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      if (data.type === 'frame' || data.type === 'screenshot') {
        const img = new Image()
        img.onload = () => {
          if (canvas.width !== img.width || canvas.height !== img.height) {
            canvas.width = img.width
            canvas.height = img.height
          }
          ctx.drawImage(img, 0, 0)
        }
        img.src = data.data.startsWith('data:')
          ? data.data
          : `data:image/png;base64,${data.data}`
      }
    }

    const unsub = window.agentAPI.onStreamFrame?.(handler)
    cleanupRef.current = typeof unsub === 'function' ? unsub : null

    return () => {
      cleanupRef.current?.()
      cleanupRef.current = null
    }
  }, [isActive, canvasRef, mode])
}
