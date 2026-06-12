import React, { useCallback, useEffect, useState } from 'react'
import Editor from '@monaco-editor/react'
import { useEditorStore } from '../../store/editorStore'
import { useSettingsStore } from '../../store/settingsStore'
import { MONOCHROME_MONACO_THEME, MONOCHROME_THEME_NAME } from './monacoTheme'

export const EditorPane: React.FC = () => {
  const openFiles = useEditorStore((s) => s.openFiles)
  const activeFilePath = useEditorStore((s) => s.activeFilePath)
  const updateFileContent = useEditorStore((s) => s.updateFileContent)
  const saveFile = useEditorStore((s) => s.saveFile)
  const setCursorPosition = useEditorStore((s) => s.setCursorPosition)

  const fontSize = useSettingsStore((s) => s.fontSize)
  const fontFamily = useSettingsStore((s) => s.fontFamily)
  const showMinimap = useSettingsStore((s) => s.showMinimap)
  const showLineNumbers = useSettingsStore((s) => s.showLineNumbers)
  const wordWrap = useSettingsStore((s) => s.wordWrap)

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const activeFile = openFiles.find((f) => f.path === activeFilePath)

  const handleChange = useCallback(
    (value: string | undefined) => {
      if (activeFilePath && value !== undefined) {
        updateFileContent(activeFilePath, value)
      }
    },
    [activeFilePath, updateFileContent],
  )

  const handleSave = useCallback(async (content: string) => {
    if (!activeFile) return
    setSaving(true)
    setError(null)
    try {
      const result = await window.agentAPI.writeFile(activeFile.path, content)
      if (result.success) {
        saveFile(activeFile.path)
      } else {
        setError(result.error ?? 'Save failed')
      }
    } catch (e: any) {
      setError(e.message)
    } finally {
      setSaving(false)
    }
  }, [activeFile, saveFile])

  const handleEditorMount = useCallback(
    (editor: any, monaco: any) => {
      monaco.editor.defineTheme(MONOCHROME_THEME_NAME, MONOCHROME_MONACO_THEME)
      monaco.editor.setTheme(MONOCHROME_THEME_NAME)

      editor.onDidChangeCursorPosition((e: any) => {
        setCursorPosition({ line: e.position.lineNumber, column: e.position.column })
      })
      editor.addCommand(
        monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS,
        () => { if (activeFile) void handleSave(editor.getValue()) },
      )
    },
    [activeFile, setCursorPosition, handleSave],
  )

  useEffect(() => { setError(null) }, [activeFilePath])
  if (!activeFile) return null

  return (
    <div className="flex flex-col h-full bg-black">
      <div className="flex items-center justify-between h-[22px] px-2 bg-[var(--bg-sidebar)] border-b border-[var(--border-default)] text-[11px] text-[var(--text-muted)]">
        <div className="flex items-center gap-2">
          {activeFile.isDirty && <span className="text-white">● Modified</span>}
          {saving && <span>Saving…</span>}
          {error && <span className="text-[var(--text-secondary)]">{error}</span>}
        </div>
        <div className="flex items-center gap-3 font-mono">
          <span>{activeFile.language}</span>
          <span>UTF-8</span>
        </div>
      </div>
      <div className="flex-1 overflow-hidden">
        <Editor
          height="100%"
          language={activeFile.language}
          value={activeFile.content}
          theme={MONOCHROME_THEME_NAME}
          onChange={handleChange}
          onMount={handleEditorMount}
          path={activeFile.path}
          options={{
            fontSize,
            fontFamily,
            minimap: { enabled: showMinimap },
            scrollBeyondLastLine: false,
            padding: { top: 8 },
            renderLineHighlight: 'gutter',
            automaticLayout: true,
            lineNumbers: showLineNumbers ? 'on' : 'off',
            bracketPairColorization: { enabled: false },
            tabSize: 2,
            wordWrap: wordWrap ? 'on' : 'off',
            smoothScrolling: true,
            cursorBlinking: 'smooth',
            'semanticHighlighting.enabled': false,
          }}
        />
      </div>
    </div>
  )
}
