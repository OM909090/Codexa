import React from 'react'

interface IconProps {
  size?: number
  className?: string
  style?: React.CSSProperties
  strokeWidth?: number
}

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 16 16',
  fill: 'none',
  xmlns: 'http://www.w3.org/2000/svg',
})

export const AppIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="2" y="2" width="12" height="12" rx="1.5" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <path d="M5 5l6 3-6 3z" fill="currentColor" />
  </svg>
)

export const WorkspaceIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <path d="M2 4.5A1.5 1.5 0 013.5 3h2.379a1.5 1.5 0 011.06.44L8 4.5h4.5A1.5 1.5 0 0114 6v5.5A1.5 1.5 0 0112.5 13h-9A1.5 1.5 0 012 11.5v-7z" fill="currentColor" opacity="0.85" />
  </svg>
)

export const SettingsIcon: React.FC<IconProps> = ({ size = 14, className, style, strokeWidth = 1.2 }) => (
  <svg {...base(size)} className={className} style={style}>
    <circle cx="8" cy="8" r="2" stroke="currentColor" strokeWidth={strokeWidth} />
    <path d="M13.5 8a5.5 5.5 0 00-.1-1.1l1.2-1-1.5-2.6-1.5.5a5.5 5.5 0 00-1.9-1.1L9.5 1h-3l-.2 1.7a5.5 5.5 0 00-1.9 1.1l-1.5-.5L1.4 5.9l1.2 1A5.5 5.5 0 002.5 8c0 .4 0 .8.1 1.1l-1.2 1 1.5 2.6 1.5-.5a5.5 5.5 0 001.9 1.1l.2 1.7h3l.2-1.7a5.5 5.5 0 001.9-1.1l1.5.5 1.5-2.6-1.2-1c.1-.3.1-.7.1-1.1z" stroke="currentColor" strokeWidth={strokeWidth} />
  </svg>
)

export const Settings2Icon: React.FC<IconProps> = SettingsIcon

export const SwitcherIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="1.5" y="1.5" width="6" height="6" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <rect x="8.5" y="1.5" width="6" height="6" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <rect x="1.5" y="8.5" width="6" height="6" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <rect x="8.5" y="8.5" width="6" height="6" stroke="currentColor" strokeWidth="1.2" fill="none" />
  </svg>
)

export const ChromeIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <path d="M8 1.5v3.5M1.5 8h3.5M14.5 8h-3.5" stroke="currentColor" strokeWidth="1.2" />
  </svg>
)

export const TerminalIcon: React.FC<IconProps> = ({ size = 14, className, style, strokeWidth = 1.2 }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="1.5" y="2.5" width="13" height="11" stroke="currentColor" strokeWidth={strokeWidth} fill="none" />
    <path d="M4 6l2 2-2 2M7.5 10h4" stroke="currentColor" strokeWidth={strokeWidth} fill="none" />
  </svg>
)

export const FolderIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <path d="M2 4.5A1.5 1.5 0 013.5 3h2.379a1.5 1.5 0 011.06.44L8 4.5h4.5A1.5 1.5 0 0114 6v5.5A1.5 1.5 0 0112.5 13h-9A1.5 1.5 0 012 11.5v-7z" stroke="currentColor" strokeWidth="1.2" fill="none" />
  </svg>
)

export const ChevronRight: React.FC<IconProps> = ({ size = 12, className, style }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M4 2l4 4-4 4" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" />
  </svg>
)

export const ChevronDown: React.FC<IconProps> = ({ size = 12, className, style }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M2 4l4 4 4-4" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" />
  </svg>
)

export const PlusIcon: React.FC<IconProps> = ({ size = 12, className, style, strokeWidth = 1.4 }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M6 2v8M2 6h8" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" />
  </svg>
)

export const SearchIcon: React.FC<IconProps> = ({ size = 12, className, style, strokeWidth = 1.3 }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <circle cx="5" cy="5" r="3" stroke="currentColor" strokeWidth={strokeWidth} fill="none" />
    <path d="M7.5 7.5l2.5 2.5" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" />
  </svg>
)

export const FilterIcon: React.FC<IconProps> = ({ size = 12, className, style, strokeWidth = 1.2 }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M2 3h8M3.5 6h5M5 9h2" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" />
  </svg>
)

export const RefreshIcon: React.FC<IconProps> = ({ size = 12, className, style, strokeWidth = 1.3 }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M2 6a4 4 0 016.5-3.1L10 4M10 6a4 4 0 01-6.5 3.1L2 8M10 4V1M2 8v3" stroke="currentColor" strokeWidth={strokeWidth} fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

export const PencilIcon: React.FC<IconProps> = ({ size = 12, className, style, strokeWidth = 1.2 }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M2 10l1-3 6-6 2 2-6 6-3 1z" stroke="currentColor" strokeWidth={strokeWidth} fill="none" strokeLinejoin="round" />
  </svg>
)

export const SendIcon: React.FC<IconProps> = ({ size = 12, className, style }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M2 6l8-4-3 8-2-3-3-1z" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinejoin="round" />
  </svg>
)

export const ArrowUpIcon: React.FC<IconProps> = ({ size = 12, className, style, strokeWidth = 1.4 }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M6 9V3M3 6l3-3 3 3" stroke="currentColor" strokeWidth={strokeWidth} fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

export const SparkleIcon: React.FC<IconProps> = ({ size = 12, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <path d="M8 1l1 3 3 1-3 1-1 3-1-3-3-1 3-1 1-3z" fill="currentColor" />
  </svg>
)

export const XIcon: React.FC<IconProps> = ({ size = 12, className, style, strokeWidth = 1.4 }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" />
  </svg>
)

export const MoreIcon: React.FC<IconProps> = ({ size = 14, className, style, strokeWidth = 1.4 }) => (
  <svg {...base(size)} className={className} style={style}>
    <circle cx="3" cy="8" r="1" fill="currentColor" />
    <circle cx="8" cy="8" r="1" fill="currentColor" />
    <circle cx="13" cy="8" r="1" fill="currentColor" />
  </svg>
)

export const AgentsIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="2" y="2" width="5" height="5" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <rect x="9" y="2" width="5" height="5" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <rect x="2" y="9" width="5" height="5" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <rect x="9" y="9" width="5" height="5" stroke="currentColor" strokeWidth="1.2" fill="none" />
  </svg>
)

export const SkillsIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <path d="M8 1l2 4 4 .5-3 3 .8 4.5L8 11l-3.8 2 .8-4.5-3-3 4-.5z" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinejoin="round" />
  </svg>
)

export const InstructionsIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="2" y="2" width="12" height="12" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <path d="M5 5h6M5 8h6M5 11h4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
  </svg>
)

export const HooksIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <circle cx="5" cy="11" r="2" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <circle cx="11" cy="5" r="2" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <path d="M6 9l4-3" stroke="currentColor" strokeWidth="1.2" />
  </svg>
)

export const MCPIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="1.5" y="1.5" width="13" height="13" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <rect x="4" y="4" width="8" height="8" stroke="currentColor" strokeWidth="1.2" fill="none" />
  </svg>
)

export const NetworkIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="2" y="9" width="2" height="5" fill="currentColor" />
    <rect x="6" y="6" width="2" height="8" fill="currentColor" />
    <rect x="10" y="3" width="2" height="11" fill="currentColor" />
  </svg>
)

export const DropboxIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <path d="M8 1.5l4 2.5-4 2.5L4 4l4-2.5zM2 8l4 2.5 2-1.25L4 7 2 8zm12 0L10 10.5 8 9.25 12 7l2 1zM4 11l4 2.5 4-2.5L8 9 4 11z" fill="currentColor" />
  </svg>
)

export const AudioIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <path d="M3 6h2l3-3v10l-3-3H3z" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinejoin="round" />
    <path d="M10 5a3 3 0 010 6" stroke="currentColor" strokeWidth="1.2" fill="none" strokeLinecap="round" />
  </svg>
)

export const BellIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <path d="M8 2a4 4 0 014 4v3l1 2H3l1-2V6a4 4 0 014-4zM6.5 12a1.5 1.5 0 003 0" stroke="currentColor" strokeWidth="1.2" fill="none" />
  </svg>
)

export const BatteryIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="2" y="5" width="10" height="6" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <rect x="12" y="7" width="1.5" height="2" fill="currentColor" />
    <rect x="3" y="6" width="6" height="4" fill="currentColor" />
  </svg>
)

export const LockIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="3" y="7" width="10" height="7" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <path d="M5 7V5a3 3 0 016 0v2" stroke="currentColor" strokeWidth="1.2" fill="none" />
  </svg>
)

export const MinimizeIcon: React.FC<IconProps> = ({ size = 12, className, style }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M2 6h8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
  </svg>
)

export const MaximizeIcon: React.FC<IconProps> = ({ size = 12, className, style }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <rect x="2" y="2" width="8" height="8" stroke="currentColor" strokeWidth="1.2" fill="none" />
  </svg>
)

export const CloseIcon: React.FC<IconProps> = ({ size = 12, className, style }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
  </svg>
)

export const JSFileIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="3" y="1.5" width="10" height="13" rx="1" fill="#1e1e1e" stroke="#3a3a3a" strokeWidth="0.6" />
    <text x="8" y="11" fontSize="6.5" fontWeight="700" fill="#f0b429" textAnchor="middle" fontFamily="system-ui">JS</text>
  </svg>
)

export const TSFileIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="3" y="1.5" width="10" height="13" rx="1" fill="#1e1e1e" stroke="#3a3a3a" strokeWidth="0.6" />
    <text x="8" y="11" fontSize="6.5" fontWeight="700" fill="#4a9eff" textAnchor="middle" fontFamily="system-ui">TS</text>
  </svg>
)

export const JsonFileIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="3" y="1.5" width="10" height="13" rx="1" fill="#1e1e1e" stroke="#3a3a3a" strokeWidth="0.6" />
    <text x="8" y="10.5" fontSize="7" fontWeight="700" fill="#f0b429" textAnchor="middle" fontFamily="system-ui">{'{}'}</text>
  </svg>
)

export const MdFileIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="3" y="1.5" width="10" height="13" rx="1" fill="#1e1e1e" stroke="#3a3a3a" strokeWidth="0.6" />
    <text x="8" y="11" fontSize="6.5" fontWeight="700" fill="#4a9eff" textAnchor="middle" fontFamily="system-ui">M</text>
  </svg>
)

export const HtmlFileIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <rect x="3" y="1.5" width="10" height="13" rx="1" fill="#1e1e1e" stroke="#3a3a3a" strokeWidth="0.6" />
    <text x="8" y="11" fontSize="6.5" fontWeight="700" fill="#ff8c42" textAnchor="middle" fontFamily="system-ui">{'</>'}</text>
  </svg>
)

export const GenericFileIcon: React.FC<IconProps> = ({ size = 14, className, style }) => (
  <svg {...base(size)} className={className} style={style}>
    <path d="M3 1.5h6L13 5.5v9H3z" fill="#1e1e1e" stroke="#3a3a3a" strokeWidth="0.6" />
    <path d="M9 1.5v4h4" stroke="#3a3a3a" strokeWidth="0.6" fill="none" />
  </svg>
)

export const ClockIcon: React.FC<IconProps> = ({ size = 11, className, style }) => (
  <svg {...base(size)} className={className} style={style} viewBox="0 0 12 12">
    <circle cx="6" cy="6" r="4.5" stroke="currentColor" strokeWidth="1.1" fill="none" />
    <path d="M6 3.5V6l1.5 1.5" stroke="currentColor" strokeWidth="1.1" fill="none" strokeLinecap="round" />
  </svg>
)

export const BranchIcon: React.FC<IconProps> = ({ size = 12, className, style, strokeWidth = 1.2 }) => (
  <svg {...base(size)} className={className} style={style}>
    <circle cx="3" cy="3" r="1.5" stroke="currentColor" strokeWidth={strokeWidth} fill="none" />
    <circle cx="3" cy="13" r="1.5" stroke="currentColor" strokeWidth={strokeWidth} fill="none" />
    <circle cx="11" cy="6" r="1.5" stroke="currentColor" strokeWidth={strokeWidth} fill="none" />
    <path d="M3 4.5v7M3 6c0-2 2-2 4-2s4 1 4 0" stroke="currentColor" strokeWidth={strokeWidth} fill="none" />
  </svg>
)

export function FileIcon({ name, size = 14, className, style }: IconProps & { name: string }) {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return <JSFileIcon size={size} className={className} style={style} />
  if (ext === 'ts' || ext === 'tsx') return <TSFileIcon size={size} className={className} style={style} />
  if (ext === 'json') return <JsonFileIcon size={size} className={className} style={style} />
  if (ext === 'md' || ext === 'mdx') return <MdFileIcon size={size} className={className} style={style} />
  if (ext === 'html' || ext === 'htm') return <HtmlFileIcon size={size} className={className} style={style} />
  return <GenericFileIcon size={size} className={className} style={style} />
}
