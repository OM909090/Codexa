/**
 * Decide HOW a staged file should be read into an IPC attachment payload:
 *   • 'image' → read as a base64 data URL, sent as a vision block;
 *   • 'text'  → read as UTF-8 text (documents/code/config the model reads);
 *   • 'file'  → read as a base64 data URL (PDF, audio, video, any binary) so
 *     the bytes survive intact to the gateway (which extracts/verifies/flags).
 *
 * The previous composer read EVERY non-image via File.text(), which corrupted
 * PDFs/audio/binaries (UTF-8 mojibake) and mislabeled them 'text'. This pure
 * classifier drives the corrected read path and is unit-tested in isolation.
 */
export type AttachmentReadKind = 'image' | 'text' | 'file'

const TEXT_MIME =
  /^(text\/|application\/(json|xml|javascript|typescript|x-yaml|yaml|x-sh|x-www-form-urlencoded)|application\/[a-z0-9.+-]*\+(json|xml))/i

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'heif'])

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonc', 'xml', 'csv', 'tsv', 'log', 'yml', 'yaml', 'toml', 'ini', 'cfg',
  'conf', 'env', 'properties', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt',
  'c', 'h', 'cpp', 'cc', 'hpp', 'cs', 'php', 'swift', 'sh', 'bash', 'zsh', 'sql', 'html', 'htm', 'css',
  'scss', 'less', 'vue', 'svelte', 'graphql', 'gql', 'proto', 'dockerfile', 'gitignore'
])

/** Classify a staged file by its MIME type, falling back to its extension. */
export function attachmentReadPlan(mime: string, name: string): AttachmentReadKind {
  const m = (mime || '').toLowerCase().split(';')[0]?.trim() ?? ''
  if (m.startsWith('image/')) return 'image'
  if (m && TEXT_MIME.test(m)) return 'text'

  // No (or unhelpful) MIME type — infer from the file extension.
  if (!m) {
    const dot = name.lastIndexOf('.')
    if (dot > 0) {
      const ext = name.slice(dot + 1).toLowerCase()
      if (IMAGE_EXT.has(ext)) return 'image'
      if (TEXT_EXT.has(ext)) return 'text'
    }
  }
  return 'file'
}
