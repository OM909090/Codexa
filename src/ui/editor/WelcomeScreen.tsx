import React, { useEffect, useState } from 'react'
import { useSessionStore } from '../../store/sessionStore'
import { useUIStore } from '../../store/uiStore'
import {
  FolderIcon, ChevronDown, SparkleIcon, ArrowUpIcon, PencilIcon,
} from '../icons/Icons'

interface WelcomeScreenProps {
  onSubmit: (text: string) => void
  disabled?: boolean
}

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({ onSubmit, disabled }) => {
  const activeSession = useSessionStore((s) => s.activeSession)
  const availableModels = useSessionStore((s) => s.availableModels)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const projectRoot = useUIStore((s) => s.projectRoot)
  const projectName = useUIStore((s) => s.projectName)
  const setProject = useUIStore((s) => s.setProject)

  const [text, setText] = useState('')
  const [modelOpen, setModelOpen] = useState(false)
  const [folderOpen, setFolderOpen] = useState(false)

  useEffect(() => {
    if (activeSession) {
      const last = activeSession.messages[activeSession.messages.length - 1]
      if (last && last.role === 'user') setText(last.rawText)
    }
  }, [activeSession?.id])

  const selectedModel = activeSession?.model ?? availableModels[0]
  const folderName = projectName ?? projectRoot?.split('/').pop() ?? 'antigravity'

  const handleOpenFolder = async () => {
    try {
      const res: any = await window.agentAPI.openProject()
      if (res.success && res.data) {
        setProject(res.data.name, res.data.path)
      }
    } catch (e) {
      console.error(e)
    }
  }

  const handleSelectModel = async (model: any) => {
    setModelOpen(false)
    if (activeSession) {
      try {
        await window.agentAPI.switchModel(activeSession.id, model)
        setActiveSession({ ...activeSession, model })
      } catch (e) {
        console.error(e)
      }
    }
  }

  const handleSubmit = () => {
    const t = text.trim()
    if (!t || disabled) return
    onSubmit(t)
    setText('')
  }

  const quickActions = [
    {
      title: 'Analyze Codebase',
      description: 'Explore project layout & architecture',
      prompt: 'Can you analyze the current codebase and explain its architecture and key components?',
      icon: '🔍',
      color: 'var(--accent-blue)'
    },
    {
      title: 'Create New Feature',
      description: 'Scaffold new modules or components',
      prompt: 'Help me design and implement a new feature in this project.',
      icon: '✨',
      color: 'var(--accent-mauve)'
    },
    {
      title: 'Find & Fix Bugs',
      description: 'Audit errors and repair code logic',
      prompt: 'Let\'s search for bugs or syntax errors and fix them.',
      icon: '🐞',
      color: 'var(--accent-red)'
    },
    {
      title: 'Explain Agent System',
      description: 'Understand internal execution flows',
      prompt: 'Explain how the Antigravity agent system works under the hood.',
      icon: '🤖',
      color: 'var(--accent-green)'
    }
  ]

  const shortcuts = [
    { label: 'New Agent', keys: ['Ctrl', 'Shift', 'L'] },
    { label: 'Show Terminal', keys: ['Ctrl', 'J'] },
    { label: 'Search Files', keys: ['Ctrl', 'P'] }
  ]

  return (
    <div className="flex-1 flex flex-col bg-[var(--bg-canvas)] relative overflow-hidden select-none">
      {/* Floating background particles */}
      <div className="absolute inset-0 overflow-hidden pointer-events-none select-none z-0">
        <div className="absolute top-1/4 left-1/4 w-32 h-32 rounded-full bg-[var(--accent-mauve-soft)] blur-[80px] opacity-20 anim-breathe" style={{ animationDuration: '6s' }} />
        <div className="absolute bottom-1/3 right-1/4 w-40 h-40 rounded-full bg-[var(--accent-blue-soft)] blur-[90px] opacity-20 anim-breathe" style={{ animationDuration: '8s', animationDelay: '2s' }} />
        <div className="absolute top-12 left-1/4 w-2 h-2 rounded-full bg-[var(--accent-mauve)] opacity-10 anim-float" style={{ animationDelay: '0s', animationDuration: '4s' }} />
        <div className="absolute top-1/3 right-1/3 w-3 h-3 rounded-full bg-[var(--accent-blue)] opacity-10 anim-float" style={{ animationDelay: '1.5s', animationDuration: '5s' }} />
        <div className="absolute bottom-1/4 left-1/3 w-1.5 h-1.5 rounded-full bg-[var(--accent-teal)] opacity-15 anim-float" style={{ animationDelay: '0.8s', animationDuration: '3.5s' }} />
        <div className="absolute bottom-1/3 right-1/2 w-2 h-2 rounded-full bg-[var(--accent-pink)] opacity-10 anim-float" style={{ animationDelay: '2.2s', animationDuration: '4.5s' }} />
      </div>

      <div className="flex-1 flex flex-col items-center justify-center px-8 z-10 overflow-y-auto py-12 scroll-hover">
        <div className="w-full max-w-[680px] flex flex-col items-center gap-6 text-center">
          
          {/* Tilted, rotating 3D wireframe cube */}
          <div className="relative w-24 h-24 [perspective:800px] mb-2 cursor-pointer group flex items-center justify-center">
            <div className="w-16 h-16 [transform-style:preserve-3d] [transform:rotateX(20deg)_rotateY(30deg)] transition-transform duration-500 group-hover:scale-110">
              <div className="absolute inset-0 w-full h-full [transform-style:preserve-3d] animate-rotate-y">
                {/* Cube faces */}
                <div className="absolute inset-0 border border-[var(--accent-mauve)] bg-[var(--accent-mauve-soft)] rounded-md opacity-60 [transform:translateZ(24px)] flex items-center justify-center font-mono font-bold text-[var(--accent-mauve)] text-xs">A</div>
                <div className="absolute inset-0 border border-[var(--accent-blue)] bg-[var(--accent-blue-soft)] rounded-md opacity-60 [transform:rotateY(180deg)_translateZ(24px)] flex items-center justify-center font-mono font-bold text-[var(--accent-blue)] text-xs">G</div>
                <div className="absolute inset-0 border border-[var(--accent-teal)] bg-[var(--accent-teal-soft)] rounded-md opacity-60 [transform:rotateY(-90deg)_translateZ(24px)] flex items-center justify-center font-mono font-bold text-[var(--accent-teal)] text-xs">V</div>
                <div className="absolute inset-0 border border-[var(--accent-pink)] bg-[var(--accent-pink-soft)] rounded-md opacity-60 [transform:rotateY(90deg)_translateZ(24px)] flex items-center justify-center font-mono font-bold text-[var(--accent-pink)] text-xs">T</div>
                <div className="absolute inset-0 border border-[var(--accent-lavender)] bg-[var(--accent-lavender-soft)] rounded-md opacity-60 [transform:rotateX(90deg)_translateZ(24px)] flex items-center justify-center font-mono font-bold text-[var(--accent-lavender)] text-xs">R</div>
                <div className="absolute inset-0 border border-[var(--accent-yellow)] bg-[var(--accent-yellow-soft)] rounded-md opacity-60 [transform:rotateX(-90deg)_translateZ(24px)] flex items-center justify-center font-mono font-bold text-[var(--accent-yellow)] text-xs">Y</div>
              </div>
            </div>
          </div>

          {/* Heading */}
          <div className="space-y-1 animate-slide-up">
            <h1 className="text-3xl font-extrabold tracking-tight gradient-text-mauve">
              ANTIGRAVITY
            </h1>
            <p className="text-[11px] text-[var(--text-muted)] tracking-widest uppercase">
              Autonomous Agentic Workspace
            </p>
          </div>

          {/* New Session Context Badges */}
          <div className="flex items-center gap-1.5 text-xs flex-wrap justify-center bg-[var(--bg-mantle)] px-3 py-1.5 rounded-full border border-[var(--border-default)] animate-slide-up [animation-delay:100ms] shadow-sm">
            <span className="text-[var(--text-muted)]">Session in</span>
            <div className="relative">
              <button
                onClick={() => setFolderOpen((v) => !v)}
                className="flex items-center gap-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-1.5 py-0.5 rounded transition-all"
              >
                <FolderIcon size={11} className="text-[var(--accent-blue)]" />
                <span className="font-medium">{folderName}</span>
                <ChevronDown size={8} className="text-[var(--text-faint)]" />
              </button>
              {folderOpen && (
                <div className="absolute top-full left-1/2 -translate-x-1/2 mt-2 w-56 bg-[var(--bg-sidebar)] border border-[var(--border-strong)] rounded-lg shadow-xl z-50 animate-scale-in p-1">
                  <button
                    onClick={handleOpenFolder}
                    className="w-full text-left px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded flex items-center gap-2 transition-all"
                  >
                    <FolderIcon size={12} className="text-[var(--text-muted)]" />
                    <span>Open folder…</span>
                  </button>
                  {projectRoot && (
                    <div className="px-2.5 py-1 text-[9px] text-[var(--text-faint)] truncate font-mono border-t border-[var(--border-default)] mt-1 pt-1">
                      {projectRoot}
                    </div>
                  )}
                </div>
              )}
            </div>
            <span className="text-[var(--text-faint)]">•</span>
            <div className="relative">
              <button
                onClick={() => setModelOpen((v) => !v)}
                disabled={!selectedModel}
                className="flex items-center gap-1 text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-1.5 py-0.5 rounded transition-all disabled:opacity-50"
              >
                <SparkleIcon size={11} className="text-[var(--accent-mauve)]" />
                <span className="font-medium">{selectedModel?.name ?? 'No model'}</span>
                <ChevronDown size={8} className="text-[var(--text-faint)]" />
              </button>
              {modelOpen && availableModels.length > 0 && (
                <div className="absolute top-full left-1/2 -translate-x-1/2 mt-2 w-72 max-h-64 overflow-y-auto bg-[var(--bg-sidebar)] border border-[var(--border-strong)] rounded-lg shadow-xl z-50 animate-scale-in p-1 scroll-hover">
                  {availableModels.map((m) => (
                    <button
                      key={m.id}
                      onClick={() => handleSelectModel(m)}
                      className={`w-full text-left px-2.5 py-1.5 text-[11px] hover:bg-[var(--bg-hover)] rounded flex items-center gap-2 transition-all ${
                        m.id === selectedModel?.id ? 'bg-[var(--accent-mauve-soft)] text-[var(--accent-mauve)]' : 'text-[var(--text-primary)]'
                      }`}
                    >
                      <SparkleIcon size={10} className="opacity-60" />
                      <span className="flex-1 truncate">{m.name}</span>
                      <span className="text-[9px] opacity-60 font-mono">
                        {Math.round(m.capabilities.maxContextTokens / 1000)}k
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Text Area Card (Glassmorphism) */}
          <div className="w-full glass-card border border-[var(--border-default)] focus-within:border-[var(--border-focus)] rounded-xl shadow-lg focus-within:shadow-[0_0_15px_rgba(203,166,247,0.12)] transition-all duration-300 p-2 animate-slide-up [animation-delay:150ms]">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  handleSubmit()
                }
              }}
              placeholder="What are you trying to achieve?"
              rows={3}
              className="w-full bg-transparent px-3 py-2.5 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] resize-none outline-none leading-relaxed"
            />
            <div className="flex items-center justify-between border-t border-[var(--border-default)]/60 pt-2 px-1">
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setModelOpen((v) => !v)}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-[var(--bg-surface0)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-all border border-[var(--border-default)]"
                >
                  <SparkleIcon size={10} className="text-[var(--accent-mauve)] animate-pulse" />
                  <span>{selectedModel?.name ?? 'No model'}</span>
                </button>
              </div>
              <button
                onClick={handleSubmit}
                disabled={!text.trim() || disabled}
                className="w-7 h-7 flex items-center justify-center bg-[var(--accent-mauve)] text-[var(--bg-crust)] hover:bg-[var(--accent-mauve)]/90 disabled:opacity-30 disabled:hover:bg-[var(--accent-mauve)] rounded-lg shadow-md hover:shadow-lg active:scale-95 transition-all"
              >
                <ArrowUpIcon size={11} strokeWidth={2} />
              </button>
            </div>
          </div>

          {/* Quick Action Cards with Hover Lift */}
          <div className="grid grid-cols-2 gap-3 w-full animate-slide-up [animation-delay:200ms] mt-2">
            {quickActions.map((act) => (
              <div
                key={act.title}
                onClick={() => {
                  if (!disabled) setText(act.prompt)
                }}
                className="group border border-[var(--border-default)] bg-[var(--bg-mantle)] rounded-xl p-3 text-left cursor-pointer transition-all duration-300 hover:-translate-y-1 hover:shadow-md hover:bg-[var(--bg-hover)] hover:border-[var(--accent-mauve)]/40"
              >
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-[14px]">{act.icon}</span>
                  <h3 className="text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent-mauve)] transition-colors">
                    {act.title}
                  </h3>
                </div>
                <p className="text-[10px] text-[var(--text-muted)] leading-relaxed">
                  {act.description}
                </p>
              </div>
            ))}
          </div>

          {/* Keyboard Shortcuts (Staggered Entrance) */}
          <div className="flex items-center justify-center gap-6 text-[10px] text-[var(--text-muted)] animate-slide-up [animation-delay:250ms] pt-4 border-t border-[var(--border-default)]/40 w-full mt-2">
            <div className="flex items-center gap-1">
              <PencilIcon size={10} className="text-[var(--accent-green)]" />
              <span>Edit Automatically</span>
            </div>
            {shortcuts.map((sc) => (
              <div key={sc.label} className="flex items-center gap-2">
                <span>{sc.label}</span>
                <span className="flex items-center gap-0.5">
                  {sc.keys.map((k, idx) => (
                    <React.Fragment key={idx}>
                      {idx > 0 && <span className="text-[var(--text-faint)]">+</span>}
                      <kbd className="kbd">{k}</kbd>
                    </React.Fragment>
                  ))}
                </span>
              </div>
            ))}
          </div>

        </div>
      </div>
    </div>
  )
}

