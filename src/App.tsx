import { useEffect } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useAppStore } from '@/stores/use-app-store'
import { useThemeStore } from '@/stores/use-theme-store'
import { useFileTreeStore } from '@/stores/use-file-tree-store'
import { AppShell } from '@/components/layout/app-shell'
import { WelcomeScreen } from '@/components/editor/welcome-screen'

export default function App() {
  const phase = useAppStore((s) => s.phase)
  const setPhase = useAppStore((s) => s.setPhase)
  const rootPath = useFileTreeStore((s) => s.rootPath)

  useEffect(() => {
    const t = useThemeStore.getState()
    t.setTheme(t.theme)
  }, [])

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = () => {
      const t = useThemeStore.getState()
      if (t.theme === 'system') t.setTheme('system')
    }
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])

  useEffect(() => {
    const t = setTimeout(() => setPhase('welcome'), 2000)
    return () => clearTimeout(t)
  }, [setPhase])

  // Inject/remove keyframe CSS for loading animation
  useEffect(() => {
    const style = document.createElement('style')
    style.textContent = `
      @keyframes loaderCircle{0%{transform:rotate(90deg);box-shadow:0 6px 12px 0 #38bdf8 inset,0 12px 18px 0 #005dff inset,0 36px 36px 0 #1e40af inset}50%{transform:rotate(270deg);box-shadow:0 6px 12px 0 #60a5fa inset,0 12px 6px 0 #0284c7 inset,0 24px 36px 0 #005dff inset}100%{transform:rotate(450deg);box-shadow:0 6px 12px 0 #4dc8fd inset,0 12px 18px 0 #005dff inset,0 36px 36px 0 #1e40af inset}}
      @keyframes loaderLetter{0%,100%{opacity:.4;transform:translateY(0)}20%{opacity:1;transform:scale(1.15)}40%{opacity:.7;transform:translateY(0)}}
    `
    document.head.appendChild(style)
    return () => { document.head.removeChild(style) }
  }, [])

  // Transition to editor phase when a project is opened
  useEffect(() => {
    if (rootPath && phase === 'welcome') {
      setPhase('editor')
    }
  }, [rootPath, phase, setPhase])

  return (
    <AnimatePresence mode="wait">
      {phase === 'loading' && (
        <motion.div
          key="loading"
          className="h-screen w-screen bg-gradient-to-b from-[#1a3379] via-[#0f172a] to-black flex items-center justify-center"
          exit={{ opacity: 0, transition: { duration: 0.3 } }}
        >
          <div className="relative flex items-center justify-center" style={{ width: 180, height: 180 }}>
            {"Antigravity".split("").map((l, i) => (
              <span key={i} className="inline-block text-white opacity-40" style={{ animation: `loaderLetter 3s infinite ${i * 0.1}s` }}>
                {l}
              </span>
            ))}
            <div className="absolute inset-0 rounded-full" style={{ animation: 'loaderCircle 5s linear infinite' }} />
          </div>
        </motion.div>
      )}
      {phase === 'welcome' && (
        <WelcomeScreen key="welcome" />
      )}
      {phase === 'editor' && (
        <AppShell key="editor" />
      )}
    </AnimatePresence>
  )
}
