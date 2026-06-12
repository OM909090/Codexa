export function getLanguageFromExt(ext: string): string {
  const map: Record<string, string> = {
    '.ts': 'typescript', '.tsx': 'typescript',
    '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript',
    '.py': 'python', '.rs': 'rust', '.go': 'go',
    '.html': 'html', '.css': 'css', '.scss': 'scss',
    '.json': 'json', '.md': 'markdown',
    '.sh': 'shell', '.bash': 'shell',
    '.yaml': 'yaml', '.yml': 'yaml',
    '.sql': 'sql',
  }
  return map[ext] ?? 'plaintext'
}
