import type { FC } from 'react'
import { Composition } from 'remotion'
import { Reel, DEFAULT_REEL, calcReelMetadata } from './Reel'
import { aspectDims } from './theme'

/** The composition catalog. The `Reel` composition is fully data-driven: its
 *  duration and dimensions come from `calculateMetadata`, so the render size and
 *  length follow the inputProps the MCP server passes at render time. The static
 *  defaults below are only placeholders for the Studio preview. */
export const RemotionRoot: FC = () => {
  const d = aspectDims(DEFAULT_REEL.aspect)
  return (
    <Composition
      id="Reel"
      component={Reel}
      durationInFrames={270}
      fps={DEFAULT_REEL.fps ?? 30}
      width={d.width}
      height={d.height}
      defaultProps={DEFAULT_REEL}
      calculateMetadata={calcReelMetadata}
    />
  )
}
