import { useState, useEffect, useRef, useCallback } from 'react'
import { Search, FileText, X, ArrowRight } from 'lucide-react'
import { useEditorStore } from '@/stores/use-editor-store'
import { useFileTreeStore } from '@/stores/use-file-tree-store'

export function SearchPanel() {
  const [isOpen, setIsOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<{ file: string; line: number; content: string }[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const openTab = useEditorStore((s) => s.openTab)
  const rootPath = useFileTreeStore((s) => s.rootPath)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const handler = () => setIsOpen((v) => {
      if (!v) { setQuery(''); setResults([]) }
      return !v
    })
    window.addEventListener('toggle-search-panel', handler)
    return () => window.removeEventListener('toggle-search-panel', handler)
  }, [])

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false)
    }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [])

  useEffect(() => {
    if (isOpen) {
      setTimeout(() => inputRef.current?.focus(), 50)
    }
  }, [isOpen])

  const handleSearch = (q: string) => {
    setQuery(q)
    setSelectedIndex(0)
    if (q.length < 2) {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
      setResults([])
      return
    }
    
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    searchTimerRef.current = setTimeout(async () => {
      setIsSearching(true)
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        const matches = await invoke<{ file: string; line: number; content: string }[]>('search_files', {
          directory: rootPath || '.',
          pattern: q,
        })
        setResults(matches.slice(0, 20))
      } catch {
        const store = useEditorStore.getState()
        const allTabs = store.tabs
        const local = allTabs
          .map(t => ({ tab: t, content: store.getContent(t.id) ?? '' }))
          .filter(({ tab, content }) =>
            tab.name.toLowerCase().includes(q.toLowerCase()) ||
            content.toLowerCase().includes(q.toLowerCase())
          )
          .map(({ tab, content }) => ({
            file: tab.name,
            line: 1,
            content: content.split('\n').find(l => l.toLowerCase().includes(q.toLowerCase())) ?? '',
          }))
        setResults(local.slice(0, 10))
      }
      setIsSearching(false)
    }, 300)  // 300ms debounce
  }

  const handleOpenFile = useCallback(async (filename: string) => {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const content = await invoke<string>('read_file', {
        path: filename.startsWith('/') ? filename : `${rootPath}/${filename}`,
      })
      const name = filename.split('/').pop() ?? filename
      const ext = name.split('.').pop()?.toLowerCase() ?? ''
      const langMap: Record<string, string> = {
        'ts': 'typescript', 'tsx': 'typescript', 'js': 'javascript',
        'jsx': 'javascript', 'json': 'json', 'css': 'css', 'md': 'markdown',
        'py': 'python', 'rs': 'rust', 'html': 'html',
      }
      openTab({
        id: filename,
        path: filename,
        name,
        language: langMap[ext] ?? 'plaintext',
        isDirty: false,
        content,
      })
    } catch {
      // file not on disk
    }
    setIsOpen(false)
  }, [rootPath, openTab])

  const highlightMatch = (text: string, q: string) => {
    if (!q) return text
    const idx = text.toLowerCase().indexOf(q.toLowerCase())
    if (idx === -1) return text
    return (
      <>
        {text.slice(0, idx)}
        <mark className="bg-yellow-300/30 text-foreground rounded-sm px-0.5">{text.slice(idx, idx + q.length)}</mark>
        {text.slice(idx + q.length)}
      </>
    )
  }

  useEffect(() => {
    if (!isOpen || results.length === 0) return
    const nav = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSelectedIndex((i) => (i + 1) % results.length)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSelectedIndex((i) => (i - 1 + results.length) % results.length)
      } else if (e.key === 'Enter') {
        e.preventDefault()
        const r = results[selectedIndex]
        if (r) handleOpenFile(r.file)
      }
    }
    window.addEventListener('keydown', nav)
    return () => window.removeEventListener('keydown', nav)
  }, [isOpen, results, selectedIndex, handleOpenFile])

  useEffect(() => {
    const el = resultsRef.current?.querySelector(`[data-index="${selectedIndex}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[20vh]">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-sm" onClick={() => setIsOpen(false)} />
      <div className="relative bg-popover border border-border rounded-xl shadow-2xl w-full max-w-lg overflow-hidden z-10">
        <div className="flex items-center gap-2 p-3 border-b border-border">
          <Search className="size-4 text-muted-foreground shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => handleSearch(e.target.value)}
            placeholder="Search files and symbols..."
            className="flex-1 bg-transparent outline-none text-sm"
          />
          {isSearching && (
            <span className="size-3 border-2 border-[#38bdf8] border-t-transparent rounded-full animate-spin" />
          )}
          <button onClick={() => setIsOpen(false)} className="p-1 hover:bg-accent rounded-sm">
            <X className="size-3.5" />
          </button>
        </div>
        {results.length > 0 && (
          <div ref={resultsRef} className="max-h-60 overflow-y-auto p-1">
            {results.map((r, i) => (
              <button
                key={i}
                data-index={i}
                className={`w-full flex items-center gap-2 px-3 py-2 text-left text-xs rounded-md transition-colors group ${
                  i === selectedIndex ? 'bg-accent' : 'hover:bg-accent'
                }`}
                onClick={() => handleOpenFile(r.file)}
                onMouseEnter={() => setSelectedIndex(i)}
              >
                <FileText className="size-3.5 text-muted-foreground shrink-0" />
                <span className="truncate font-medium">{highlightMatch(r.file.split('/').pop() ?? '', query)}</span>
                <span className="text-[10px] text-muted-foreground">:{r.line}</span>
                <span className="truncate text-muted-foreground flex-1 text-right">{highlightMatch(r.content.slice(0, 60), query)}</span>
                <ArrowRight className="size-3 opacity-0 group-hover:opacity-100 text-[#38bdf8]" />
              </button>
            ))}
          </div>
        )}
        {query.length >= 2 && results.length === 0 && !isSearching && (
          <div className="p-4 text-center text-xs text-muted-foreground">
            No results found
          </div>
        )}
      </div>
    </div>
  )
}
