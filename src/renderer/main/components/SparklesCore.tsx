import React, { useId, useEffect, useState } from 'react'
import Particles, { initParticlesEngine } from '@tsparticles/react'
import type { Container, ISourceOptions } from '@tsparticles/engine'
import { loadSlim } from '@tsparticles/slim'
import { motion, useAnimation } from 'framer-motion'

/** Tiny classname joiner (the app doesn't use Tailwind/clsx). */
function cn(...classes: Array<string | false | undefined | null>): string {
  return classes.filter(Boolean).join(' ')
}

interface SparklesProps {
  id?: string
  className?: string
  /** Canvas background — defaults to transparent so it overlays the app theme. */
  background?: string
  minSize?: number
  maxSize?: number
  speed?: number
  particleColor?: string
  particleDensity?: number
}

/**
 * Animated particle ("sparkles") field, powered by tsparticles. Fills its
 * parent (position it with a wrapper). Fades in once the engine loads.
 * Adapted from the Aceternity SparklesCore for this Electron/Vite renderer:
 * no Tailwind, no `@/lib/utils` — sizing is inline and classNames are joined
 * locally.
 */
export const SparklesCore = (props: SparklesProps): React.JSX.Element => {
  const { id, className, background, minSize, maxSize, speed, particleColor, particleDensity } = props
  const [init, setInit] = useState(false)
  const controls = useAnimation()
  const generatedId = useId()

  useEffect(() => {
    let cancelled = false
    void initParticlesEngine(async (engine) => {
      await loadSlim(engine)
    }).then(() => {
      if (!cancelled) setInit(true)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const particlesLoaded = async (container?: Container): Promise<void> => {
    if (container) {
      await controls.start({ opacity: 1, transition: { duration: 1 } })
    }
  }

  const options: ISourceOptions = {
    background: { color: { value: background || 'transparent' } },
    fullScreen: { enable: false, zIndex: 0 },
    fpsLimit: 120,
    interactivity: {
      events: { onHover: { enable: false, mode: 'repulse' }, resize: { enable: true } },
      modes: { repulse: { distance: 200, duration: 0.4 } }
    },
    particles: {
      color: { value: particleColor || '#ffffff' },
      move: {
        enable: true,
        direction: 'none',
        speed: { min: 0.1, max: 1 },
        straight: false,
        outModes: { default: 'out' }
      },
      number: {
        density: { enable: true, width: 400, height: 400 },
        value: particleDensity || 120
      },
      opacity: {
        value: { min: 0.1, max: 1 },
        animation: { enable: true, speed: speed || 4, sync: false, startValue: 'random' }
      },
      shape: { type: 'circle' },
      size: { value: { min: minSize || 1, max: maxSize || 3 } }
    },
    detectRetina: true
  }

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={controls}
      className={cn(className)}
      style={{ width: '100%', height: '100%' }}
    >
      {init && (
        <Particles
          id={id || generatedId}
          className="cdx-sparkles__canvas"
          particlesLoaded={particlesLoaded}
          options={options}
        />
      )}
    </motion.div>
  )
}
