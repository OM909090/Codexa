import './Spokes.css'

/**
 * A rolling "spokes" activity indicator — eight tapered rays that rotate.
 *
 * Used for transient, indeterminate work where a full progress ring would be
 * too heavy (the composer's dictation mic, small inline busy states). It draws
 * with `currentColor`, so it inherits the button's text colour and needs no
 * per-use theming, and it spins via the global `@keyframes cdx-spin` (theme.css)
 * rather than injecting its own keyframes on every mount.
 *
 * Motion is the whole signal, so `prefers-reduced-motion` stops the spin (see
 * Spokes.css); callers that use this as a state indicator must also convey that
 * state in text (the composer does, via the textarea placeholder).
 */
export function Spokes({
  size = 16,
  className,
  style,
  ...props
}: React.ComponentProps<'svg'> & { size?: number }): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className ? `cdx-spokes ${className}` : 'cdx-spokes'}
      style={style}
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      <path
        d="M12 2V6M16.2 7.8L19.1 4.9M18 12H22M16.2 16.2L19.1 19.1M12 18V22M4.9 19.1L7.8 16.2M2 12H6M4.9 4.9L7.8 7.8"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
