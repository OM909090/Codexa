import * as RTooltip from '@radix-ui/react-tooltip'
import type { ReactNode } from 'react'
import './Tooltip.css'

interface TooltipProps {
  label: ReactNode
  children: ReactNode
  side?: 'top' | 'right' | 'bottom' | 'left'
  shortcut?: string
}

export function Tooltip({ label, children, side = 'top', shortcut }: TooltipProps) {
  return (
    <RTooltip.Root delayDuration={350}>
      <RTooltip.Trigger asChild>{children}</RTooltip.Trigger>
      <RTooltip.Portal>
        <RTooltip.Content className="cdx-tooltip" side={side} sideOffset={6}>
          <span>{label}</span>
          {shortcut && <kbd className="cdx-tooltip__kbd">{shortcut}</kbd>}
          <RTooltip.Arrow className="cdx-tooltip__arrow" />
        </RTooltip.Content>
      </RTooltip.Portal>
    </RTooltip.Root>
  )
}

/** Wrap the app once so tooltips share a single provider. */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return <RTooltip.Provider delayDuration={350}>{children}</RTooltip.Provider>
}
