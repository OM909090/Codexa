/**
 * Workspace brand icons — real image assets for the sidebar.
 *
 * WhatsApp + Telegram are the genuine downloaded brand marks (official
 * gradient artwork, 128px PNGs with transparency), so the channel tabs read
 * instantly as the real apps instead of generic Lucide strokes.
 * Codexa / Assistant / Code are matching photographic-style tiles generated
 * in the same gradient + white-glyph language (violet spark, sky presence
 * orb, amber chevrons).
 *
 * All components accept lucide-style `size` (+ optional className) so they
 * drop into the existing `WsTab.icon` slots without touching call sites.
 * The <img> fills its badge tile edge-to-edge; the tile border + glow behind
 * it still carry the workspace accent.
 */

import telegramPng from '../assets/brand/telegram.png'
import whatsappPng from '../assets/brand/whatsapp.png'
import codexaPng from '../assets/brand/codexa.png'
import assistantPng from '../assets/brand/assistant.png'
import codePng from '../assets/brand/code.png'

interface BrandIconProps {
  size?: number
  className?: string
  /** Decorative by default because every tab/titlebar renders visible text next to the icon. */
  decorative?: boolean
}

/** Shared image shell: fills the badge tile, crisp on retina. */
function Img({
  src,
  size = 14,
  className,
  label,
  decorative = true,
}: BrandIconProps & { src: string; label: string }) {
  return (
    <img
      src={src}
      width={size}
      height={size}
      className={className}
      alt={decorative ? '' : label}
      aria-hidden={decorative ? true : undefined}
      draggable={false}
      style={{ display: 'block', objectFit: 'cover', borderRadius: 'inherit' }}
    />
  )
}

/**
 * WhatsApp — genuine brand mark (green speech bubble + handset).
 * Source: official Wikimedia-hosted brand artwork, 128px PNG w/ alpha.
 */
export function WhatsAppIcon({ size, className, decorative }: BrandIconProps) {
  return <Img src={whatsappPng} size={size} className={className} decorative={decorative} label="WhatsApp" />
}

/**
 * Telegram — genuine brand mark (blue circle + paper plane).
 * Source: official Wikimedia-hosted brand artwork, 128px PNG w/ alpha.
 */
export function TelegramIcon({ size, className, decorative }: BrandIconProps) {
  return <Img src={telegramPng} size={size} className={className} decorative={decorative} label="Telegram" />
}

/**
 * Codexa mark — violet gradient tile + white compass spark.
 * Original Codexa artwork in the same photographic tile language.
 */
export function CodexaMark({ size, className, decorative }: BrandIconProps) {
  return <Img src={codexaPng} size={size} className={className} decorative={decorative} label="Codexa" />
}

/**
 * Assistant — sky-blue gradient tile + white presence orb.
 * Original Codexa artwork in the same photographic tile language.
 */
export function AssistantIcon({ size, className, decorative }: BrandIconProps) {
  return <Img src={assistantPng} size={size} className={className} decorative={decorative} label="Assistant" />
}

/**
 * Code — amber gradient tile + bold white chevrons.
 * Original Codexa artwork in the same photographic tile language.
 */
export function CodeIcon({ size, className, decorative }: BrandIconProps) {
  return <Img src={codePng} size={size} className={className} decorative={decorative} label="Code" />
}
