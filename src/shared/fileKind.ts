/**
 * File-kind helpers for the Code workspace — PURE (no React, no Monaco, no
 * IPC) so the tree, the editor, and the tests all agree on the SAME mapping.
 *
 * Two maps that had drifted into "most code falls to plaintext / grey dot":
 *   • `languageForPath` covered ~14 extensions, so .c/.h/.java/.kt/.swift/.rb/
 *     .php/.vue/.svelte/.sql/.dockerfile etc. all opened as plaintext (no
 *     highlighting, no indentation rules).
 *   • `fileIconColor` had the same narrow coverage, so the tree scanned as a
 *     wall of grey.
 *
 * Monaco language ids are the `language=` prop of <Editor/>; unknown ids fall
 * back to plaintext safely, so extending this is strictly additive.
 */

/** Map a file path's extension (or special basename) to a Monaco language id. */
export function languageForPath(path: string | null): string {
  if (!path) return 'plaintext'
  const base = path.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  // Special basenames without a useful extension.
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile'
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile'
  if (base === 'cmakelists.txt') return 'cmake'
  const ext = base.includes('.') ? (base.split('.').pop()?.toLowerCase() ?? '') : ''
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    json: 'json',
    jsonc: 'json',
    css: 'css',
    scss: 'scss',
    less: 'less',
    html: 'html',
    htm: 'html',
    xhtml: 'html',
    vue: 'html',
    svelte: 'html',
    xml: 'xml',
    svg: 'xml',
    md: 'markdown',
    mdx: 'markdown',
    markdown: 'markdown',
    py: 'python',
    pyi: 'python',
    rs: 'rust',
    go: 'go',
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    fish: 'shell',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'ini',
    ini: 'ini',
    cfg: 'ini',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    cxx: 'cpp',
    cc: 'cpp',
    hpp: 'cpp',
    hxx: 'cpp',
    java: 'java',
    kt: 'kotlin',
    kts: 'kotlin',
    swift: 'swift',
    rb: 'ruby',
    php: 'php',
    cs: 'csharp',
    sql: 'sql',
    lua: 'lua',
    r: 'r',
    pl: 'perl',
    pm: 'perl',
    scala: 'scala',
    hs: 'haskell',
    ex: 'elixir',
    exs: 'elixir',
    erl: 'erlang',
    clj: 'clojure',
    dart: 'dart',
    tf: 'hcl',
    dockerfile: 'dockerfile',
    cmake: 'cmake',
    graphql: 'graphql',
    gql: 'graphql',
    proto: 'protobuf',
    tex: 'latex',
    diff: 'diff',
    patch: 'diff'
  }
  return map[ext] ?? 'plaintext'
}

/**
 * MEDIA kinds — the files a text editor cannot show. Opening one of these in
 * the editor rendered raw bytes (or nothing at all), so the workspace previews
 * them instead: an image, a video, an audio track.
 *
 * SVG is deliberately NOT here: it is XML text, so a developer opens it to
 * EDIT it (and the editor highlights it). The agent's document viewer treats
 * it as an image — that is a different surface with a different job.
 */
export type MediaKind = 'image' | 'video' | 'audio'

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.tif', '.tiff'])
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.flac', '.aac', '.wma'])
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v', '.ogv', '.mpeg', '.mpg'])

/** The media kind of a path, or null when it is an ordinary text file. */
export function mediaKindForPath(path: string | null | undefined): MediaKind | null {
  if (!path) return null
  const ext = (path.split(/[\\/]/).pop() ?? '').toLowerCase()
  const dot = ext.lastIndexOf('.')
  if (dot <= 0) return null
  const suffix = ext.slice(dot)
  if (IMAGE_EXT.has(suffix)) return 'image'
  if (AUDIO_EXT.has(suffix)) return 'audio'
  if (VIDEO_EXT.has(suffix)) return 'video'
  return null
}

/** The MIME type a media file is served with. */
export function mimeForPath(path: string, kind: MediaKind): string {
  const ext = (path.split(/[\\/]/).pop() ?? '').toLowerCase()
  const suffix = ext.slice(Math.max(ext.lastIndexOf('.'), 0))
  if (kind === 'image') {
    if (suffix === '.png') return 'image/png'
    if (suffix === '.gif') return 'image/gif'
    if (suffix === '.webp') return 'image/webp'
    if (suffix === '.bmp') return 'image/bmp'
    if (suffix === '.ico') return 'image/x-icon'
    if (suffix === '.avif') return 'image/avif'
    if (suffix === '.tif' || suffix === '.tiff') return 'image/tiff'
    return 'image/jpeg'
  }
  if (kind === 'audio') {
    if (suffix === '.wav') return 'audio/wav'
    if (suffix === '.ogg' || suffix === '.oga') return 'audio/ogg'
    if (suffix === '.m4a') return 'audio/mp4'
    if (suffix === '.flac') return 'audio/flac'
    if (suffix === '.aac') return 'audio/aac'
    if (suffix === '.wma') return 'audio/x-ms-wma'
    return 'audio/mpeg'
  }
  if (suffix === '.webm') return 'video/webm'
  if (suffix === '.mov') return 'video/quicktime'
  if (suffix === '.mkv') return 'video/x-matroska'
  if (suffix === '.avi') return 'video/x-msvideo'
  if (suffix === '.m4v') return 'video/mp4'
  if (suffix === '.ogv') return 'video/ogg'
  if (suffix === '.mpeg' || suffix === '.mpg') return 'video/mpeg'
  return 'video/mp4'
}

/** A distinct icon tint per file type so the tree scans quickly (VS Code-ish). */export function fileIconColor(name: string): string {
  const base = name.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return '#2496ed'
  if (base === 'makefile' || base === 'gnumakefile' || base === 'cmakelists.txt') return '#d99e64'
  const ext = base.includes('.') ? (base.split('.').pop()?.toLowerCase() ?? '') : ''
  const map: Record<string, string> = {
    ts: '#3178c6',
    tsx: '#3178c6',
    mts: '#3178c6',
    cts: '#3178c6',
    js: '#f1e05a',
    jsx: '#f1e05a',
    mjs: '#f1e05a',
    cjs: '#f1e05a',
    json: '#cbcb41',
    jsonc: '#cbcb41',
    css: '#563d7c',
    scss: '#c6538c',
    less: '#1d365d',
    html: '#e34c26',
    htm: '#e34c26',
    vue: '#41b883',
    svelte: '#ff3e00',
    xml: '#8b949e',
    md: '#519aba',
    mdx: '#519aba',
    markdown: '#519aba',
    py: '#3572A5',
    pyi: '#3572A5',
    rs: '#dea584',
    go: '#00ADD8',
    sh: '#89e051',
    bash: '#89e051',
    zsh: '#89e051',
    yml: '#cb171e',
    yaml: '#cb171e',
    toml: '#9c4221',
    ini: '#8b949e',
    cfg: '#8b949e',
    c: '#555555',
    h: '#555555',
    cpp: '#f34b7d',
    hpp: '#f34b7d',
    java: '#b07219',
    kt: '#7f52ff',
    kts: '#7f52ff',
    swift: '#f05138',
    rb: '#701516',
    php: '#4f5d95',
    cs: '#178600',
    sql: '#e38c00',
    lua: '#000080',
    r: '#198ce7',
    scala: '#c22d40',
    hs: '#5e5086',
    ex: '#6e4a7e',
    dart: '#00b4ab',
    tf: '#844fba',
    graphql: '#e10098',
    gql: '#e10098',
    proto: '#8b949e',
    tex: '#3d6117',
    diff: '#8b949e',
    patch: '#8b949e',
    png: '#a074c4',
    jpg: '#a074c4',
    jpeg: '#a074c4',
    gif: '#a074c4',
    svg: '#ffb13b',
    webp: '#a074c4',
    lock: '#8b949e'
  }
  return map[ext] ?? '#8b949e'
}
