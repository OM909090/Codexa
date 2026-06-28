import { useEffect, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Sparkles,
  Brain,
  Globe,
  MonitorSmartphone,
  Mic,
  Command,
  ShieldCheck,
  Terminal,
  FolderOpen,
  Plug,
  X,
  ExternalLink,
} from 'lucide-react'
import { springIn, fadeUp, listStagger, listItem, SOFT_SPRING } from './motion'

interface Props {
  open: boolean
  onClose: () => void
}

interface Capability {
  icon: typeof Sparkles
  title: string
  body: string
}

const SECTIONS: Capability[] = [
  {
    icon: Brain,
    title: 'How I think',
    body: 'A controller brain delegates to per-workspace specialist agents — each with its own context window — so deep work in one space never crowds out another.'
  },
  {
    icon: MonitorSmartphone,
    title: 'What I can operate',
    body: 'Your browser, desktop apps, files and terminal — plus any MCP server you connect. I drive real tools, not just chat.'
  },
  {
    icon: Command,
    title: 'How you reach me',
    body: 'The main window, the ⌘K command palette, a voice wake-word, and my Dynamic Island that floats above everything.'
  },
  {
    icon: ShieldCheck,
    title: 'Privacy',
    body: 'I run locally on your machine. Anything risky waits for your approval before I act.'
  }
]

const OPERATES = [
  { icon: Globe, label: 'Browser' },
  { icon: MonitorSmartphone, label: 'Desktop' },
  { icon: FolderOpen, label: 'Files' },
  { icon: Terminal, label: 'Terminal' },
  { icon: Plug, label: 'MCP servers' }
]

export function AboutCodexa({ open, onClose }: Props) {
  const [sysInfo, setSysInfo] = useState<{ version?: string; electron?: string; node?: string; os?: string }>({})

  useEffect(() => {
    if (!open) return
    try {
      const codexa = (window as any).codexa
      if (codexa) {
        Promise.allSettled([
          codexa.getVersion?.(),
          codexa.getElectronVersion?.(),
          codexa.getNodeVersion?.(),
          codexa.getOSInfo?.(),
        ]).then(([ver, ele, node, os]) => {
          setSysInfo({
            version: ver.status === 'fulfilled' ? ver.value : undefined,
            electron: ele.status === 'fulfilled' ? ele.value : undefined,
            node: node.status === 'fulfilled' ? node.value : undefined,
            os: os.status === 'fulfilled' ? os.value : undefined,
          })
        })
      }
    } catch {}

    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="about-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onClose}
        >
          <motion.div
            className="about-panel"
            role="dialog"
            aria-modal="true"
            aria-label="About Codexa"
            variants={springIn}
            initial="hidden"
            animate="show"
            exit={{ opacity: 0, scale: 0.96, y: 8, transition: { duration: 0.14 } }}
            transition={SOFT_SPRING}
            onClick={(e) => e.stopPropagation()}
          >
            <button className="about-close" onClick={onClose} aria-label="Close">
              <X width={18} height={18} />
            </button>

            <motion.div className="about-hero" variants={fadeUp} initial="hidden" animate="show">
              <motion.div
                className="about-mark"
                animate={{
                  boxShadow: [
                    '0 0 0 1px rgba(95, 191, 199, 0.2), 0 0 40px rgba(95, 191, 199, 0.15)',
                    '0 0 0 1px rgba(95, 191, 199, 0.3), 0 0 60px rgba(95, 191, 199, 0.25)',
                    '0 0 0 1px rgba(95, 191, 199, 0.2), 0 0 40px rgba(95, 191, 199, 0.15)',
                  ],
                }}
                transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut' }}
              >
                <Sparkles width={28} height={28} />
              </motion.div>
              <h2 className="about-title">I&rsquo;m Codexa</h2>
              {(sysInfo.version || sysInfo.electron) && (
                <div className="about-version">
                  {sysInfo.version && <span className="ver-badge">v{sysInfo.version}</span>}
                  {sysInfo.electron && <span>Electron {sysInfo.electron}</span>}
                </div>
              )}
              {(sysInfo.node || sysInfo.os) && (
                <div className="about-sysinfo">
                  {sysInfo.os && <span>{sysInfo.os}</span>}
                  {sysInfo.node && <span>Node {sysInfo.node}</span>}
                </div>
              )}
              <p className="about-lede">
                A desktop AI assistant that lives on your machine. I can see your screen, control
                your browser and desktop apps, search the web, write and run code, and orchestrate
                specialist sub-agents to get real work done &mdash; hands-free if you want, through
                voice and my Dynamic Island.
              </p>
            </motion.div>

            <motion.div
              className="about-operates"
              variants={listStagger}
              initial="hidden"
              animate="show"
            >
              {OPERATES.map((o) => {
                const Icon = o.icon
                return (
                  <motion.span key={o.label} className="about-chip" variants={listItem}>
                    <Icon width={14} height={14} />
                    {o.label}
                  </motion.span>
                )
              })}
            </motion.div>

            <motion.div
              className="about-grid"
              variants={listStagger}
              initial="hidden"
              animate="show"
            >
              {SECTIONS.map((s) => {
                const Icon = s.icon
                return (
                  <motion.div key={s.title} className="about-card" variants={listItem}>
                    <span className="about-card-ico">
                      <Icon width={18} height={18} />
                    </span>
                    <div className="about-card-text">
                      <h3>{s.title}</h3>
                      <p>{s.body}</p>
                    </div>
                  </motion.div>
                )
              })}
            </motion.div>

            <motion.div className="about-foot" variants={fadeUp} initial="hidden" animate="show">
              <Mic width={13} height={13} />
              <span>Say the wake-word, hit ⌘K, or just type. I&rsquo;m listening.</span>
            </motion.div>

            <motion.div className="about-credits" variants={fadeUp} initial="hidden" animate="show">
              <span>Built with ♥ by the Codexa team</span>
              <a
                href="https://github.com/codexa/codexa"
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                <ExternalLink width={13} height={13} />
                GitHub
              </a>
            </motion.div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
