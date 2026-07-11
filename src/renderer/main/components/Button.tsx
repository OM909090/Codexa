import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import './Button.css'

type Variant = 'ghost' | 'outline' | 'solid' | 'danger'
type Size = 'xs' | 'sm' | 'md' | 'lg' | 'xl'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  size?: Size
  iconOnly?: boolean
  leading?: ReactNode
  trailing?: ReactNode
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'ghost', size = 'md', iconOnly = false, leading, trailing, className = '', children, ...rest },
  ref
) {
  const cls = [
    'cdx-btn',
    `cdx-btn--${variant}`,
    `cdx-btn--${size}`,
    iconOnly ? 'cdx-btn--icon' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <button ref={ref} className={cls} {...rest}>
      {leading && <span className="cdx-btn__icon">{leading}</span>}
      {children && <span className="cdx-btn__label">{children}</span>}
      {trailing && <span className="cdx-btn__icon">{trailing}</span>}
    </button>
  )
})
