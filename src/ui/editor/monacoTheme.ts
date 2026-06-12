/** Monochrome Monaco editor theme — white text on black background */
export const MONOCHROME_MONACO_THEME = {
  base: 'vs-dark' as const,
  inherit: true,
  rules: [
    { token: '', foreground: 'ffffff', background: '000000' },
    { token: 'comment', foreground: '666666', fontStyle: 'italic' },
    { token: 'keyword', foreground: 'ffffff', fontStyle: 'bold' },
    { token: 'string', foreground: 'cccccc' },
    { token: 'number', foreground: 'aaaaaa' },
    { token: 'type', foreground: 'ffffff' },
    { token: 'function', foreground: 'eeeeee' },
    { token: 'variable', foreground: 'dddddd' },
    { token: 'operator', foreground: '999999' },
    { token: 'delimiter', foreground: '888888' },
  ],
  colors: {
    'editor.background': '#000000',
    'editor.foreground': '#ffffff',
    'editor.lineHighlightBackground': '#111111',
    'editor.selectionBackground': '#333333',
    'editor.inactiveSelectionBackground': '#222222',
    'editorCursor.foreground': '#ffffff',
    'editorLineNumber.foreground': '#555555',
    'editorLineNumber.activeForeground': '#888888',
    'editorGutter.background': '#000000',
    'editorIndentGuide.background': '#222222',
    'editorIndentGuide.activeBackground': '#444444',
    'editorBracketMatch.background': '#333333',
    'editorBracketMatch.border': '#666666',
    'scrollbarSlider.background': '#33333388',
    'scrollbarSlider.hoverBackground': '#55555588',
    'minimap.background': '#000000',
  },
}

export const MONOCHROME_THEME_NAME = 'antigravity-monochrome'
