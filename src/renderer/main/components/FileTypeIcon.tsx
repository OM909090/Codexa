import {
  File as FileIcon,
  FileAudio,
  FileCode,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileVideo,
  FileArchive,
  Terminal,
  Database,
  Globe,
  Palette,
  Settings2,
  BookOpen,
  Lock,
  GitBranch,
  Package,
  Folder,
  FolderOpen,
  FolderGit2,
  FolderCode,
  FolderCog,
} from 'lucide-react'

const EXT_COLORS: Record<string, string> = {
  ts: '#3178c6',
  tsx: '#38bdf8',
  mts: '#3178c6',
  cts: '#3178c6',
  js: '#f7df1e',
  jsx: '#61dafb',
  mjs: '#f7df1e',
  cjs: '#f7df1e',
  py: '#3776ab',
  pyw: '#3776ab',
  rs: '#dea584',
  go: '#00add8',
  java: '#f89820',
  kt: '#a97bff',
  c: '#a8b9cc',
  cpp: '#659ad2',
  cc: '#659ad2',
  h: '#a8b9cc',
  hpp: '#659ad2',
  cs: '#512bd4',
  rb: '#cc342d',
  php: '#777bb4',
  swift: '#f05138',
  html: '#e34f26',
  htm: '#e34f26',
  vue: '#41b883',
  svelte: '#ff3e00',
  css: '#38bdf8',
  scss: '#cd6799',
  sass: '#cd6799',
  less: '#1d365d',
  json: '#f59e0b',
  jsonl: '#f59e0b',
  yaml: '#cb171e',
  yml: '#cb171e',
  toml: '#9c4221',
  xml: '#f97316',
  env: '#eab308',
  lock: '#94a3b8',
  md: '#60a5fa',
  mdx: '#60a5fa',
  txt: '#94a3b8',
  log: '#64748b',
  pdf: '#ef4444',
  doc: '#2563eb',
  docx: '#2563eb',
  ppt: '#f97316',
  pptx: '#f97316',
  csv: '#10b981',
  tsv: '#10b981',
  xlsx: '#10b981',
  xls: '#10b981',
  sql: '#a855f7',
  db: '#a855f7',
  sqlite: '#a855f7',
  sqlite3: '#a855f7',
  png: '#ec4899',
  jpg: '#ec4899',
  jpeg: '#ec4899',
  gif: '#ec4899',
  svg: '#f97316',
  webp: '#ec4899',
  ico: '#ec4899',
  bmp: '#ec4899',
  mp3: '#8b5cf6',
  wav: '#8b5cf6',
  ogg: '#8b5cf6',
  oga: '#8b5cf6',
  m4a: '#8b5cf6',
  flac: '#8b5cf6',
  aac: '#8b5cf6',
  mp4: '#f43f5e',
  mov: '#f43f5e',
  webm: '#f43f5e',
  mkv: '#f43f5e',
  avi: '#f43f5e',
  zip: '#d97706',
  tar: '#d97706',
  gz: '#d97706',
  bz2: '#d97706',
  '7z': '#d97706',
  sh: '#22c55e',
  bash: '#22c55e',
  zsh: '#22c55e',
  fish: '#22c55e',
}

export function fileTypeColor(name: string): string {
  const lower = (name || '').toLowerCase()
  if (lower === 'package.json' || lower === 'package-lock.json') return '#cb3837'
  if (lower.startsWith('tsconfig')) return '#3178c6'
  if (lower.startsWith('vite.config') || lower.startsWith('vitest.config')) return '#a855f7'
  if (lower.startsWith('tailwind.config') || lower.startsWith('postcss.config')) return '#38bdf8'
  if (lower.startsWith('.env') || lower === '.npmrc') return '#eab308'
  if (lower.startsWith('.git') || lower === '.gitignore') return '#f05032'
  if (lower === 'dockerfile' || lower.startsWith('docker-compose')) return '#2496ed'
  if (lower === 'readme.md' || lower === 'license') return '#60a5fa'
  const ext = lower.split('.').pop() ?? ''
  return EXT_COLORS[ext] ?? '#94a3b8'
}

export function FileTypeIcon({
  name,
  size = 14,
  className,
}: {
  name: string
  size?: number
  className?: string
}) {
  const lower = (name || '').toLowerCase()
  const ext = lower.split('.').pop() ?? ''
  const color = fileTypeColor(name)

  if (lower === 'package.json' || lower === 'package-lock.json' || lower === 'pnpm-lock.yaml' || lower === 'yarn.lock') {
    return <Package size={size} color={color} className={className} />
  }
  if (lower.startsWith('.git') || lower === '.gitignore' || lower === '.gitattributes') {
    return <GitBranch size={size} color={color} className={className} />
  }
  if (lower === 'readme.md' || lower === 'changelog.md') {
    return <BookOpen size={size} color={color} className={className} />
  }
  if (ext === 'lock') {
    return <Lock size={size} color={color} className={className} />
  }
  if (['html', 'htm', 'xml', 'svg'].includes(ext)) {
    return <Globe size={size} color={color} className={className} />
  }
  if (['css', 'scss', 'sass', 'less'].includes(ext)) {
    return <Palette size={size} color={color} className={className} />
  }
  if (['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'rs', 'py', 'pyw', 'go', 'c', 'cpp', 'cc', 'h', 'hpp', 'java', 'kt', 'rb', 'php', 'cs', 'swift', 'vue', 'svelte'].includes(ext)) {
    return <FileCode size={size} color={color} className={className} />
  }
  if (['json', 'jsonl', 'yaml', 'yml', 'toml'].includes(ext)) {
    return <FileJson size={size} color={color} className={className} />
  }
  if (lower.startsWith('.env') || lower === '.npmrc' || ['env', 'config', 'ini', 'conf'].includes(ext)) {
    return <Settings2 size={size} color={color} className={className} />
  }
  if (['csv', 'xlsx', 'xls', 'tsv'].includes(ext)) {
    return <FileSpreadsheet size={size} color={color} className={className} />
  }
  if (['sql', 'db', 'sqlite', 'sqlite3'].includes(ext)) {
    return <Database size={size} color={color} className={className} />
  }
  if (['md', 'mdx', 'txt', 'log', 'pdf', 'doc', 'docx', 'ppt', 'pptx', 'rtf'].includes(ext)) {
    return <FileText size={size} color={color} className={className} />
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp'].includes(ext)) {
    return <FileImage size={size} color={color} className={className} />
  }
  if (['mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'aac'].includes(ext)) {
    return <FileAudio size={size} color={color} className={className} />
  }
  if (['mp4', 'mov', 'webm', 'mkv', 'avi'].includes(ext)) {
    return <FileVideo size={size} color={color} className={className} />
  }
  if (['zip', 'tar', 'gz', 'bz2', '7z', 'rar'].includes(ext)) {
    return <FileArchive size={size} color={color} className={className} />
  }
  if (['sh', 'bash', 'zsh', 'fish'].includes(ext)) {
    return <Terminal size={size} color={color} className={className} />
  }
  return <FileIcon size={size} color={color} className={className} />
}

export function FolderTypeIcon({
  name,
  open = false,
  size = 14,
  className,
}: {
  name: string
  open?: boolean
  size?: number
  className?: string
}) {
  const lower = (name || '').toLowerCase()
  if (lower === '.git' || lower === '.github') {
    return <FolderGit2 size={size} color="#f97316" className={className} />
  }
  if (['src', 'components', 'pages', 'views', 'hooks', 'lib', 'utils', 'services', 'main', 'renderer', 'shared'].includes(lower)) {
    return open ? (
      <FolderOpen size={size} color="#60a5fa" className={className} />
    ) : (
      <FolderCode size={size} color="#60a5fa" className={className} />
    )
  }
  if (['config', '.vscode', 'scripts', 'build', 'dist', 'out'].includes(lower)) {
    return <FolderCog size={size} color="#a78bfa" className={className} />
  }
  return open ? (
    <FolderOpen size={size} color="#7aa2f7" className={className} />
  ) : (
    <Folder size={size} color="#7aa2f7" className={className} />
  )
}
