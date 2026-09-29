import type { FC } from 'react'
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from 'remotion'
import { DEFAULT_FONT } from './theme'

/** A single spoken word with its on-screen window, in SECONDS. */
export interface CaptionWord {
  text: string
  start: number
  end: number
}

const LINE_SIZE = 4

/** Word-by-word "kinetic" captions: the transcript is chunked into short lines,
 *  the line containing the currently-spoken word is shown, and the active word
 *  pops + highlights in the accent colour. Reads the GLOBAL frame, so it spans
 *  the whole reel. */
export const KineticCaptions: FC<{ words: CaptionWord[]; accent: string }> = ({ words, accent }) => {
  const frame = useCurrentFrame()
  const { fps, width, height } = useVideoConfig()
  const t = frame / fps

  const clean = words.filter((w) => w && typeof w.text === 'string' && w.text.trim().length > 0)
  if (clean.length === 0) return null

  // Active = the last word whose start has passed (held briefly after its end so
  // the highlight doesn't flicker in the gaps between words).
  let active = -1
  for (let i = 0; i < clean.length; i++) {
    if (t >= clean[i].start) active = i
    else break
  }
  if (active < 0) return null
  const activeWord = clean[active]
  if (t > activeWord.end + 0.6 && active === clean.length - 1) return null

  const lineStart = Math.floor(active / LINE_SIZE) * LINE_SIZE
  const line = clean.slice(lineStart, lineStart + LINE_SIZE)

  // Pop the active word as it begins.
  const pop = interpolate(t - activeWord.start, [0, 0.12, 0.24], [0.86, 1.12, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp'
  })

  const fontSize = Math.round(width * 0.066)
  const bottom = Math.round(height * 0.16)

  return (
    <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', pointerEvents: 'none' }}>
      <div
        style={{
          maxWidth: '86%',
          marginBottom: bottom,
          display: 'flex',
          flexWrap: 'wrap',
          gap: `${Math.round(width * 0.018)}px`,
          justifyContent: 'center',
          fontFamily: DEFAULT_FONT,
          fontWeight: 800,
          fontSize,
          lineHeight: 1.1,
          textAlign: 'center'
        }}
      >
        {line.map((w, i) => {
          const isActive = lineStart + i === active
          return (
            <span
              key={`${lineStart + i}-${w.text}`}
              style={{
                display: 'inline-block',
                transform: isActive ? `scale(${pop})` : 'scale(1)',
                color: isActive ? '#0b0f17' : '#ffffff',
                background: isActive ? accent : 'transparent',
                padding: isActive ? '0.04em 0.22em' : '0.04em 0',
                borderRadius: 12,
                textShadow: isActive ? 'none' : '0 4px 18px rgba(0,0,0,0.7), 0 2px 4px rgba(0,0,0,0.9)'
              }}
            >
              {w.text}
            </span>
          )
        })}
      </div>
    </AbsoluteFill>
  )
}
