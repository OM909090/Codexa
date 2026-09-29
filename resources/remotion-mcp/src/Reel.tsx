import {
  AbsoluteFill,
  Audio,
  Img,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig
} from 'remotion'
import type { CalculateMetadataFunction } from 'remotion'
import type { FC } from 'react'
import { KineticCaptions, type CaptionWord } from './KineticCaptions'
import { aspectDims, resolveBackground, DEFAULT_ACCENT, DEFAULT_FONT, type AspectRatio } from './theme'

/** One beat of the reel — a full-frame background with an animated headline. */
export interface Scene {
  /** Headline burned large + animated (the teaching/hook line). */
  text?: string
  /** Secondary line under the headline. */
  subtitle?: string
  /** Palette name, a raw CSS colour, or a [from,to] gradient pair. */
  bg?: string | [string, string]
  /** OPTIONAL http(s) image URL composited behind the text (Ken Burns applied). */
  image?: string
  /** Seconds this scene holds (default 3). */
  durationInSeconds?: number
  /** Ken Burns target zoom for the image (e.g. 1.1 = push to 110%). */
  kenBurns?: number
  /** Entrance from the previous scene. */
  transition?: 'fade' | 'slide' | 'none'
}

export interface ReelProps {
  title?: string
  aspect: AspectRatio
  fps?: number
  accent?: string
  scenes: Scene[]
  /** Whole-reel word timings (seconds) for kinetic captions. */
  captions?: CaptionWord[]
  /** OPTIONAL http(s) audio URL (music bed / voiceover). */
  music?: string
}

export const DEFAULT_REEL: ReelProps = {
  title: 'Codexa · Remotion',
  aspect: '9:16',
  fps: 30,
  accent: DEFAULT_ACCENT,
  scenes: [
    { text: 'This is Remotion', subtitle: 'real motion, not slideshows', bg: 'violet', durationInSeconds: 3, transition: 'fade' },
    { text: 'Kinetic captions', subtitle: 'word-by-word, on beat', bg: 'ocean', durationInSeconds: 3, transition: 'slide' },
    { text: 'Rendered by an agent', subtitle: 'inside Codexa', bg: 'ember', durationInSeconds: 3, transition: 'fade' }
  ],
  captions: []
}

const sceneFrameLen = (s: Scene, fps: number): number => Math.max(1, Math.round((s.durationInSeconds ?? 3) * fps))

/** Duration + dimensions are DERIVED from the props so a reel is exactly as long
 *  as its scenes and sized for its aspect — no fixed composition length. */
export const calcReelMetadata: CalculateMetadataFunction<ReelProps> = ({ props }) => {
  const fps = props.fps && props.fps > 0 ? props.fps : 30
  const dims = aspectDims(props.aspect ?? '9:16')
  const scenes = Array.isArray(props.scenes) && props.scenes.length > 0 ? props.scenes : DEFAULT_REEL.scenes
  const totalFrames = scenes.reduce((acc, s) => acc + sceneFrameLen(s, fps), 0)
  return { durationInFrames: Math.max(1, totalFrames), fps, width: dims.width, height: dims.height }
}

/** A single scene: background (+ optional Ken Burns image) and a spring-animated
 *  headline/subtitle, with a fade (or slide) in and a fade out at the boundary so
 *  consecutive scenes dissolve into each other. `useCurrentFrame` is LOCAL to the
 *  Sequence, so all timing here is relative to the scene start. */
const SceneView: FC<{ scene: Scene; durationInFrames: number; accent: string }> = ({
  scene,
  durationInFrames,
  accent
}) => {
  const frame = useCurrentFrame()
  const { fps, width } = useVideoConfig()

  const enter = spring({ frame, fps, config: { damping: 200, mass: 0.6 }, durationInFrames: Math.min(24, durationInFrames) })
  const fadeIn = interpolate(frame, [0, 10], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })
  const fadeOut = interpolate(frame, [durationInFrames - 10, durationInFrames], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp'
  })
  const opacity = Math.min(fadeIn, fadeOut)

  const slide = scene.transition === 'slide' ? interpolate(enter, [0, 1], [width * 0.15, 0]) : 0
  const titleY = interpolate(enter, [0, 1], [40, 0])
  const subDelay = spring({ frame: frame - 8, fps, config: { damping: 200 }, durationInFrames: 20 })

  // Ken Burns: a slow zoom across the whole scene keeps the frame alive.
  const kb = scene.kenBurns && scene.kenBurns > 1 ? scene.kenBurns : 1.08
  const imgScale = interpolate(frame, [0, durationInFrames], [1, kb], { extrapolateRight: 'clamp' })

  const titlePx = Math.round(width * (scene.text && scene.text.length > 40 ? 0.058 : 0.082))
  const subPx = Math.round(width * 0.036)

  return (
    <AbsoluteFill style={{ opacity, background: resolveBackground(scene.bg) }}>
      {scene.image ? (
        <AbsoluteFill>
          <Img
            src={scene.image}
            style={{ width: '100%', height: '100%', objectFit: 'cover', transform: `scale(${imgScale})`, opacity: 0.65 }}
          />
          <AbsoluteFill style={{ background: 'linear-gradient(180deg, rgba(0,0,0,0.15), rgba(0,0,0,0.65))' }} />
        </AbsoluteFill>
      ) : null}

      <AbsoluteFill
        style={{
          justifyContent: 'center',
          alignItems: 'center',
          padding: '8%',
          transform: `translateX(${slide}px)`,
          textAlign: 'center'
        }}
      >
        <div style={{ transform: `translateY(${titleY}px)`, opacity: enter }}>
          <div
            style={{
              fontFamily: DEFAULT_FONT,
              fontWeight: 800,
              fontSize: titlePx,
              lineHeight: 1.08,
              color: '#ffffff',
              letterSpacing: '-0.02em',
              textShadow: '0 6px 30px rgba(0,0,0,0.45)'
            }}
          >
            {scene.text ?? ''}
          </div>
          {scene.subtitle ? (
            <div
              style={{
                marginTop: Math.round(width * 0.03),
                opacity: subDelay,
                fontFamily: DEFAULT_FONT,
                fontWeight: 600,
                fontSize: subPx,
                color: accent,
                textShadow: '0 3px 16px rgba(0,0,0,0.5)'
              }}
            >
              {scene.subtitle}
            </div>
          ) : null}
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  )
}

/** Slim top progress bar bound to the GLOBAL frame — a small polish cue. */
const ProgressBar: FC<{ accent: string }> = ({ accent }) => {
  const frame = useCurrentFrame()
  const { durationInFrames, width } = useVideoConfig()
  const pct = interpolate(frame, [0, Math.max(1, durationInFrames - 1)], [0, 1], { extrapolateRight: 'clamp' })
  return (
    <AbsoluteFill style={{ justifyContent: 'flex-start' }}>
      <div style={{ height: Math.max(4, Math.round(width * 0.006)), width: `${pct * 100}%`, background: accent, opacity: 0.9 }} />
    </AbsoluteFill>
  )
}

export const Reel: FC<ReelProps> = (props) => {
  const { fps } = useVideoConfig()
  const accent = props.accent || DEFAULT_ACCENT
  const scenes = Array.isArray(props.scenes) && props.scenes.length > 0 ? props.scenes : DEFAULT_REEL.scenes

  let cursor = 0
  const sequences = scenes.map((scene, i) => {
    const len = sceneFrameLen(scene, fps)
    const from = cursor
    cursor += len
    return (
      <Sequence key={i} from={from} durationInFrames={len}>
        <SceneView scene={scene} durationInFrames={len} accent={accent} />
      </Sequence>
    )
  })

  return (
    <AbsoluteFill style={{ backgroundColor: '#000000' }}>
      {sequences}
      {Array.isArray(props.captions) && props.captions.length > 0 ? (
        <KineticCaptions words={props.captions} accent={accent} />
      ) : null}
      <ProgressBar accent={accent} />
      {props.music ? <Audio src={props.music} /> : null}
    </AbsoluteFill>
  )
}
