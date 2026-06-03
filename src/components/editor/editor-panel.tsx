import { Suspense, lazy, useRef, useEffect, useState } from 'react'
import { X, Circle, ChevronDown } from 'lucide-react'
import { useEditorStore } from '@/stores/use-editor-store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

const MonacoEditor = lazy(() => import('@monaco-editor/react'))

export function TabBar() {
  const tabs = useEditorStore((s) => s.tabs)
  const activeTabId = useEditorStore((s) => s.activeTabId)
  const setActiveTab = useEditorStore((s) => s.setActiveTab)
  const closeTab = useEditorStore((s) => s.closeTab)
  const [showDrop, setShowDrop] = useState(false)

  return (
    <div className="flex items-center bg-[#0d1117] border-b border-border overflow-x-auto shrink-0">
      {tabs.map((tab) => (
        <div
          key={tab.id}
          className={cn(
            'group relative flex items-center gap-1.5 px-3 py-1.5 text-[12px] cursor-pointer border-r border-border min-w-0 select-none transition-colors',
            activeTabId === tab.id
              ? 'bg-card text-foreground border-t-2 border-t-[#58a6ff] -mt-px'
              : 'text-muted-foreground hover:bg-card/50'
          )}
          onClick={() => setActiveTab(tab.id)}
        >
          {tab.isDirty && <Circle className="size-2 fill-current shrink-0 text-foreground/30" />}
          <span className="truncate max-w-[140px]">{tab.name}</span>
          <button
            className="p-0.5 rounded-sm opacity-0 group-hover:opacity-100 hover:bg-accent shrink-0"
            onClick={(e) => { e.stopPropagation(); closeTab(tab.id) }}
          >
            <X className="size-3" />
          </button>
        </div>
      ))}
      {tabs.length > 1 && (
        <div className="relative ml-auto mr-1">
          <Button variant="ghost" size="icon" className="h-5 w-5" onClick={() => setShowDrop(!showDrop)}>
            <ChevronDown className="size-3" />
          </Button>
          {showDrop && (
            <div className="absolute right-0 top-full mt-1 bg-popover border border-border rounded-md shadow-xl py-1 z-50 min-w-[130px]" onMouseLeave={() => setShowDrop(false)}>
              <button className="w-full text-left px-3 py-1 text-[11px] hover:bg-accent" onClick={() => { tabs.forEach(t => useEditorStore.getState().closeTab(t.id)); setShowDrop(false) }}>Close All</button>
              <button className="w-full text-left px-3 py-1 text-[11px] hover:bg-accent" onClick={() => { const a = useEditorStore.getState().activeTabId; tabs.forEach(t => { if (t.id !== a) useEditorStore.getState().closeTab(t.id) }); setShowDrop(false) }}>Close Others</button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function EditorPanel() {
  const tabs = useEditorStore((s) => s.tabs)
  const activeTabId = useEditorStore((s) => s.activeTabId)
  const updateContent = useEditorStore((s) => s.updateContent)
  const getContent = useEditorStore((s) => s.getContent)
  const activeTab = tabs.find((t) => t.id === activeTabId)

  const editorRef = useRef<import('monaco-editor').editor.IStandaloneCodeEditor | null>(null)
  const monacoRef = useRef<typeof import('monaco-editor') | null>(null)
  const modelsRef = useRef<Map<string, import('monaco-editor').editor.ITextModel>>(new Map())
  const inlineCompletionsRef = useRef<{ dispose: () => void } | null>(null)
  const activeTabIdRef = useRef(activeTabId)
  const activeTabRef = useRef(activeTab)
  const prevTabIdsRef = useRef<string[]>([])
  const isSettingModelRef = useRef(false)

  useEffect(() => {
    activeTabIdRef.current = activeTabId
    activeTabRef.current = activeTab
    if (editorRef.current && activeTab && monacoRef.current) {
      const editor = editorRef.current
      const monaco = monacoRef.current
      let model = modelsRef.current.get(activeTab.id)
      if (!model) {
        // FIX: read content from the registry (audit finding #12). The
        // store snapshot no longer carries tab.content.
        const initialContent = getContent(activeTab.id) ?? ''
        model = monaco.editor.createModel(initialContent, activeTab.language)
        modelsRef.current.set(activeTab.id, model)
      }
      if (editor.getModel() !== model) {
        isSettingModelRef.current = true
        editor.setModel(model)
        isSettingModelRef.current = false
      }
    }
  }, [activeTabId, activeTab])

  useEffect(() => {
    return () => {
      inlineCompletionsRef.current?.dispose()
      const currentModel = editorRef.current?.getModel()
      modelsRef.current.forEach((model) => {
        if (model !== currentModel) {
          model.dispose()
        }
      })
      modelsRef.current.clear()
    }
  }, [])

  useEffect(() => {
    const prev = prevTabIdsRef.current
    const curr = tabs.map((t) => t.id)
    const editor = editorRef.current
    for (const id of prev) {
      if (!curr.includes(id)) {
        const model = modelsRef.current.get(id)
        if (model && (!editor || model !== editor.getModel())) {
          model.dispose()
        }
        modelsRef.current.delete(id)
      }
    }
    prevTabIdsRef.current = curr
  }, [tabs])

  useEffect(() => {
    const hasDirty = tabs.some((t) => t.isDirty)
    if (hasDirty) {
      const handler = (e: BeforeUnloadEvent) => {
        e.preventDefault()
        e.returnValue = ''
      }
      window.addEventListener('beforeunload', handler)
      return () => window.removeEventListener('beforeunload', handler)
    }
  }, [tabs])

  if (!activeTab) {
    return (
      <div className="flex-1 flex flex-col min-h-0">
        <TabBar />
        <div className="flex-1 flex items-center justify-center bg-card text-muted-foreground select-none">
          <div className="flex flex-col items-center gap-3">
            <div className="size-12 rounded-xl bg-gradient-to-br from-[#58a6ff]/10 to-[#bc8cff]/10 flex items-center justify-center">
              <svg viewBox="0 0 24 24" className="size-6 text-[#58a6ff]/40" fill="currentColor">
                <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2zM14 2v6h6"/>
              </svg>
            </div>
            <div className="text-center">
              <p className="text-sm font-medium text-foreground/60">No file open</p>
              <p className="text-[11px] text-muted-foreground mt-0.5">Ctrl+P to search · Ctrl+O to open folder</p>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <TabBar />
      <div className="flex-1 overflow-hidden bg-card">
        <Suspense fallback={
          <div className="flex items-center justify-center h-full">
            <div className="flex gap-1.5">
              <span className="size-2 rounded-full bg-[#58a6ff] animate-bounce" style={{ animationDelay: '0ms' }} />
              <span className="size-2 rounded-full bg-[#bc8cff] animate-bounce" style={{ animationDelay: '100ms' }} />
              <span className="size-2 rounded-full bg-[#39c5cf] animate-bounce" style={{ animationDelay: '200ms' }} />
            </div>
          </div>
        }>
          <MonacoEditor
            height="100%"
            language={activeTab.language}
            theme="vs-dark"
            onChange={(v) => {
              if (v !== undefined && !isSettingModelRef.current) {
                const tab = activeTabRef.current
                if (tab) updateContent(tab.id, v)
              }
            }}
            onMount={(_editor, _monaco) => {
              editorRef.current = _editor
              monacoRef.current = _monaco

              const model = _editor.getModel()
              if (model && activeTabRef.current) {
                modelsRef.current.set(activeTabRef.current.id, model)
              }

              _editor.onDidChangeModel(() => {
                const newModel = _editor.getModel()
                if (newModel && activeTabRef.current) {
                  modelsRef.current.set(activeTabRef.current.id, newModel)
                }
              })

              import('./inline-completion').then(({ registerInlineCompletions }) => {
                inlineCompletionsRef.current = registerInlineCompletions(_monaco)
              }).catch(() => {})
            }}
            options={{
              fontSize: 13,
              fontFamily: "'JetBrains Mono','Fira Code','Cascadia Code',monospace",
              minimap: { enabled: true, scale: 1, showSlider: 'mouseover' },
              scrollBeyondLastLine: false,
              wordWrap: 'off',
              lineNumbers: 'on',
              renderWhitespace: 'selection',
              tabSize: 2,
              bracketPairColorization: { enabled: true },
              autoClosingBrackets: 'always',
              autoClosingQuotes: 'always',
              formatOnPaste: true,
              suggest: { showWords: true, showSnippets: true },
              folding: true,
              smoothScrolling: true,
              cursorBlinking: 'smooth',
              cursorSmoothCaretAnimation: 'on',
              padding: { top: 8 },
              guides: { indentation: true, bracketPairs: true },
              inlineSuggest: { enabled: true },
            }}
          />
        </Suspense>
      </div>
    </div>
  )
}
