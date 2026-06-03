import { useState, useEffect, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { FolderOpen, Folder } from 'lucide-react'
import { open } from '@tauri-apps/plugin-dialog'
import { SparklesCore } from '@/components/ui/sparkles-core'
import { TextEffect } from '@/components/ui/text-effect'
import RealismButton from '@/components/ui/realism-button'
import { useAppStore } from '@/stores/use-app-store'
import { useFileTreeStore } from '@/stores/use-file-tree-store'
import { openWelcomeFiles } from '@/lib/welcome-files'

const RECENT_PROJECTS_KEY = 'antigravity-recent-projects'
const MAX_RECENT = 5

interface RecentProject {
  path: string
  name: string
  openedAt: number
}

function getRecentProjects(): RecentProject[] {
  try {
    const raw = localStorage.getItem(RECENT_PROJECTS_KEY)
    if (raw) return JSON.parse(raw)
  } catch { /* ignore */ }
  return []
}

function addRecentProject(path: string): void {
  const projects = getRecentProjects().filter(p => p.path !== path)
  projects.unshift({ path, name: path.split('/').pop() || path, openedAt: Date.now() })
  localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(projects.slice(0, MAX_RECENT)))
}

export function WelcomeScreen() {
  const setPhase = useAppStore((s) => s.setPhase)
  const [step, setStep] = useState<'loading' | 'input'>('loading')
  const [inputValue, setInputValue] = useState('')
  // FIX: react-hooks/set-state-in-effect — populate recent projects on the
  // first render via a lazy initializer instead of a post-mount effect. The
  // effect-based version caused a cascading render (empty → populated) and
  // the localStorage read is cheap enough to do at construction time.
  const [recentProjects] = useState<RecentProject[]>(() => getRecentProjects())

  useEffect(() => {
    const t = setTimeout(() => setStep('input'), 3000)
    return () => clearTimeout(t)
  }, [])

  // Inject/remove keyframe CSS for loading animation
  useEffect(() => {
    const style = document.createElement('style')
    style.textContent = `
      @keyframes loaderCircle {
        0% { transform: rotate(90deg); box-shadow: 0 6px 12px 0 #38bdf8 inset, 0 12px 18px 0 #005dff inset, 0 36px 36px 0 #1e40af inset, 0 0 3px 1.2px rgba(56,189,248,0.3), 0 0 6px 1.8px rgba(0,93,255,0.2); }
        50% { transform: rotate(270deg); box-shadow: 0 6px 12px 0 #60a5fa inset, 0 12px 6px 0 #0284c7 inset, 0 24px 36px 0 #005dff inset, 0 0 3px 1.2px rgba(56,189,248,0.3), 0 0 6px 1.8px rgba(0,93,255,0.2); }
        100% { transform: rotate(450deg); box-shadow: 0 6px 12px 0 #4dc8fd inset, 0 12px 18px 0 #005dff inset, 0 36px 36px 0 #1e40af inset, 0 0 3px 1.2px rgba(56,189,248,0.3), 0 0 6px 1.8px rgba(0,93,255,0.2); }
      }
      @keyframes loaderLetter { 0%,100% { opacity: 0.4; transform: translateY(0); } 20% { opacity: 1; transform: scale(1.15); } 40% { opacity: 0.7; transform: translateY(0); } }
    `
    document.head.appendChild(style)
    return () => { document.head.removeChild(style) }
  }, [])

  const handleEnter = useCallback(() => {
    try { openWelcomeFiles() } catch { /* ignore */ }
    setPhase('editor')
  }, [setPhase])

  return (
    <motion.div
      key="welcome"
      className="h-screen w-screen relative overflow-hidden bg-[#0f172a]"
      exit={{ opacity: 0, transition: { duration: 0.3 } }}
    >
      <SparklesCore
        className="absolute inset-0 pointer-events-none"
        background="transparent"
        particleColor="#38bdf8"
        particleDensity={60}
        speed={1.5}
        minSize={1}
        maxSize={3}
      />

      <AnimatePresence mode="wait">
      {/* Step 1: Loader with Antigravity text */}
      {step === 'loading' && (
        <motion.div
          key="loader"
          className="absolute inset-0 flex items-center justify-center"
          exit={{ opacity: 0, transition: { duration: 0.4 } }}
        >
          <div className="relative flex items-center justify-center select-none" style={{ width: 200, height: 200 }}>
            {"Antigravity".split("").map((l, i) => (
              <span key={i} className="inline-block text-white text-lg font-bold opacity-40" style={{ animation: `loaderLetter 3s infinite ${i * 0.1}s` }}>
                {l}
              </span>
            ))}
            <div className="absolute inset-0 rounded-full" style={{ animation: 'loaderCircle 5s linear infinite' }} />
          </div>
        </motion.div>
      )}

      {/* Step 2: Morphing box + input */}
      {step === 'input' && (
        <motion.div
          key="input"
          className="absolute inset-0 flex flex-col items-center justify-center gap-6"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.5 }}
        >
          <motion.div
            initial={{ width: 200, height: 200, borderRadius: '50%', background: 'radial-gradient(circle at 30% 30%, rgba(56,189,248,0.3), rgba(15,23,42,0.8))' }}
            animate={{ width: 520, height: 'auto', borderRadius: 24, background: 'rgba(30,41,59,0.8)' }}
            transition={{ duration: 0.8, ease: [0.16, 1, 0.3, 1], delay: 0.2 }}
            className="backdrop-blur-xl border border-[#38bdf8]/20 shadow-2xl shadow-[#38bdf8]/10 overflow-hidden"
          >
            <div className="p-8 min-w-[480px]">
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.8, duration: 0.5 }}>
                <TextEffect preset="blur" per="word" className="text-3xl font-bold text-white text-center mb-6">
                  Hello, Welcome
                </TextEffect>
              </motion.div>

              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 1.2, duration: 0.4 }}
                className="relative"
              >
                <div className="absolute -inset-1 bg-gradient-to-r from-[#38bdf8] via-[#818cf8] to-[#c084fc] rounded-2xl blur-lg opacity-50 animate-pulse" />
                <div className="relative bg-[#0f172a] rounded-2xl border border-[#38bdf8]/30 p-1">
                  <input
                    type="text"
                    value={inputValue}
                    onChange={(e) => setInputValue(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleEnter()}
                    placeholder="Ask Antigravity anything..."
                    className="w-full bg-transparent text-white text-lg px-6 py-4 outline-none placeholder:text-slate-500"
                    autoFocus
                  />
                </div>
              </motion.div>

              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 1.5, duration: 0.4 }}
                className="flex flex-col items-center gap-3 mt-6"
              >
                <RealismButton text="Enter Workspace" onClick={handleEnter} />
                <button
                  onClick={async () => {
                    try {
                      const selected = await open({ directory: true, multiple: false })
                      const path = Array.isArray(selected) ? selected[0] : selected
                      if (path && typeof path === 'string') {
                        addRecentProject(path)
                        await useFileTreeStore.getState().loadDirectory(path)
                        useAppStore.getState().setPhase('editor')
                      }
                    } catch (err) {
                      console.error('Failed to open folder:', err)
                    }
                  }}
                  className="flex items-center justify-center gap-2 px-4 py-2 rounded-lg border border-[#38bdf8]/30 text-[#38bdf8] text-sm font-medium hover:bg-[#38bdf8]/10 transition-colors"
                >
                  <FolderOpen className="size-4" />
                  Open Folder
                </button>
              </motion.div>

              {recentProjects.length > 0 && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 1.8, duration: 0.4 }}
                  className="mt-6 border-t border-[#38bdf8]/10 pt-4"
                >
                  <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-2 text-center">Recent Projects</p>
                  <div className="space-y-1">
                    {recentProjects.map((project) => (
                      <button
                        key={project.path}
                        onClick={async () => {
                          addRecentProject(project.path)
                          await useFileTreeStore.getState().loadDirectory(project.path)
                          useAppStore.getState().setPhase('editor')
                        }}
                        className="flex items-center gap-2.5 w-full px-3 py-2 rounded-lg hover:bg-white/5 text-sm text-slate-400 hover:text-white transition-colors"
                      >
                        <Folder className="size-3.5 text-[#38bdf8]/60 shrink-0" />
                        <span className="truncate">{project.name}</span>
                        <span className="ml-auto text-[10px] text-slate-600 shrink-0">{project.path}</span>
                      </button>
                    ))}
                  </div>
                </motion.div>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
      </AnimatePresence>
    </motion.div>
  )
}
