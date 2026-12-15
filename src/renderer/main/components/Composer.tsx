import {
  useLayoutEffect,
  useRef,
  useState,
  useEffect,
  useMemo,
  useCallback,
  type KeyboardEvent,
  type ReactNode,
  type DragEvent,
  type ClipboardEvent,
  type CSSProperties
} from 'react'
import { createPortal } from 'react-dom'
import {
  Mic,
  Plus,
  ArrowUp,
  Square,
  ChevronDown,
  Gauge,
  X,
  Image as ImageIcon,
  FileText,
  EyeOff,
  UploadCloud,
  Shield,
  ShieldOff,
  Users,
  Bot,
  Hash
} from 'lucide-react'
import type { ModelInfo, ChatAttachment } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import type { ReasoningEffort } from '@shared/settings'
import type { CodeExecMode } from '@shared/team'
import { Tooltip } from './Tooltip'
import { ContextGauge } from './ContextGauge'
import type { AgentActivityState } from './AgentActivity'
import { pushToast } from './Toast'
import { useFullAccess } from '../hooks/useFullAccess'
import { usePromptHistory } from '../hooks/usePromptHistory'
import { useDictation } from '../hooks/useDictation'
import { useInstalledSkills } from '../hooks/useInstalledSkills'
import { clipBus } from '../lib/clipBus'
import { composerSeed } from '../lib/composerSeed'
import { fileDragPath } from '../lib/fileDrag'
import { mediaKindForPath } from '@shared/fileKind'
import { codexa, hasBridge } from '../lib/api'
import { attachmentReadPlan } from '../lib/attachmentPlan'
// The SAME limits the backend firewall enforces — one declaration in `shared/`, so
// the client-side check and the authoritative boundary check cannot drift apart.
import {
  MAX_ATTACHMENTS,
  MAX_FILE_DATA_URL,
  MAX_IMAGE_DATA_URL,
  MAX_TEXT_CHARS,
  MAX_TOTAL_ATTACHMENT_BYTES
} from '@shared/attachmentLimits'
import {
  applySlashSelection,
  detectSlashQuery,
  filterSlashSuggestions,
  type SlashFilterMode,
  type SlashSuggestionItem
} from '@shared/skillSlash'
import { ImageMarkerModal } from './ImageMarkerModal'
import { Modal } from './Modal'
import { Spokes } from './Spokes'
import { ComposerGitPicker, type ComposerGitPickerProps } from './ComposerGitPicker'
import { SkillSlashMenu } from './SkillSlashMenu'
import { joinDictated } from '../lib/dictationText'
import { safeGetItem, safeSetItem } from '../lib/safeStorage'
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap'
import { swallow } from '@shared/swallow'
import './Composer.css'

export interface ComposerContext {
  webSearch: boolean
  thinkMode: boolean
  /** Execution mode for the Code workspace ('default' | 'collaborative'). */
  mode?: CodeExecMode
}

export interface Suggestion {
  id: string
  label: string
  icon: ReactNode
  prompt: string
}

/** A locally-staged attachment (read + transported to the agent on send). */
interface Attachment {
  id: string
  name: string
  isImage: boolean
  /** The underlying file, read into a transport payload at send time. */
  file?: File
  /** Object URL (or data-URL) for image previews. */
  url?: string
  /** Pre-built payload (used for clip-injected attachments, no File). */
  prebuilt?: ChatAttachment
  /** Byte size (for the upload readout); absent for clip-injected payloads. */
  size?: number
  /** True while the staging/upload animation runs; flips to a chip when done. */
  uploading?: boolean
  /** 0–100 staging progress, shown while `uploading`. */
  progress?: number
  /** A large paste captured as an attachment (see PASTE_ATTACH_THRESHOLD) so the
   *  composer stays compact — the FULL text is still sent via `prebuilt`. */
  isPaste?: boolean
  /** The complete original pasted text (for Preview + Copy + send). */
  pasteText?: string
}

const UPLOAD_ANIM_MS = 700
const UPLOAD_STEP = 7
const PASTE_ATTACH_THRESHOLD = 2000
const CODE_MODE_LS_KEY = 'cdx.codeExecMode'

function loadCodeMode(): CodeExecMode {
  return safeGetItem(CODE_MODE_LS_KEY) === 'collaborative' ? 'collaborative' : 'default'
}

function saveCodeMode(mode: CodeExecMode): void {
  safeSetItem(CODE_MODE_LS_KEY, mode)
}

/** Count lines in a blob of text (for the pasted-text card readout). */
function countLines(text: string): number {
  if (!text) return 0
  let n = 1
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++
  return n
}

/** Humanize a byte count: 2048 → "2 KB". */
function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const k = 1024
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(k)))
  return `${Number.parseFloat((bytes / k ** i).toFixed(i === 0 ? 0 : decimals))} ${units[i]}`
}

function readAttachment(a: Attachment): Promise<ChatAttachment | null> {
  if (a.prebuilt) return Promise.resolve(a.prebuilt)
  const file = a.file
  if (!file) return Promise.resolve(null)
  const plan = attachmentReadPlan(file.type, a.name)
  return new Promise((resolve) => {
    if (plan === 'text') {
      file
        .text()
        .then((text) => resolve({ name: a.name, mime: file.type || 'text/plain', kind: 'text', text }))
        .catch(() => resolve(null))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result)
      if (plan === 'image') {
        resolve({ name: a.name, mime: file.type || 'image/png', kind: 'image', dataUrl })
      } else {
        resolve({ name: a.name, mime: file.type || 'application/octet-stream', kind: 'file', dataUrl })
      }
    }
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

/** Humanize an effort key for display (no hardcoded option list). */
function effortLabel(e: ReasoningEffort): string {
  if (e === 'off') return 'Off'
  if (e === 'xhigh') return 'Extra high'
  return e.charAt(0).toUpperCase() + e.slice(1)
}

function compactEffortLabel(e: ReasoningEffort): string {
  if (e === 'off') return 'Off'
  if (e === 'low') return 'Low'
  if (e === 'medium') return 'Med'
  if (e === 'high') return 'High'
  if (e === 'xhigh') return 'Max'
  return effortLabel(e)
}

/** Humanize model name for the compact pill (e.g. "Flash", "Pro", "Sonnet"). */
function formatModelPillName(raw: string): string {
  if (!raw || raw === 'Auto') return 'Flash'
  const clean = raw.includes('/') ? (raw.split('/').pop() ?? raw) : raw
  if (/flash/i.test(clean)) return 'Flash'
  if (/pro/i.test(clean)) return 'Pro'
  if (/sonnet/i.test(clean)) return 'Sonnet'
  if (/haiku/i.test(clean)) return 'Haiku'
  if (/opus/i.test(clean)) return 'Opus'
  if (/crouton/i.test(clean)) return 'Flash'
  return clean.length > 10 ? `${clean.slice(0, 9)}…` : clean
}

function modelCapabilities(m: ModelInfo): string[] {
  const caps = ['text']
  if (m.vision) caps.push('vision')
  if (m.audio) caps.push('audio')
  if (m.video) caps.push('video')
  if (m.reasoning) caps.push('thinking')
  return caps
}

interface ComposerProps {
  onSend: (text: string, ctx: ComposerContext, attachments?: ChatAttachment[]) => void
  placeholder?: string
  suggestions?: Suggestion[]
  busy?: boolean
  onCancel?: () => void
  mic?: boolean
  /** Workspace this composer serves — powers the under-input context meter. */
  workspace?: WorkspaceId
  /** Optional agent-panel model + reasoning-effort controls. */
  models?: ModelInfo[]
  activeModel?: string
  onModelChange?: (id: string) => void
  effort?: ReasoningEffort
  onEffortChange?: (e: ReasoningEffort) => void
  supportsReasoning?: boolean
  /** Effort levels to offer (derived per-model by the backend). */
  efforts?: ReasoningEffort[]

  /** Compact 2-row Kiro-style layout for narrow panels (e.g. the code agent panel). */
  compact?: boolean
  /** Optional callback for the '#' file-context picker button. */
  onPickContext?: () => void
  /** Optional git target picker for the left toolbar (code workspace). */
  gitTarget?: ComposerGitPickerProps
  activity?: AgentActivityState
}

export function Composer({
  onSend,
  placeholder = 'Ask anything…',
  suggestions = [],
  busy = false,
  onCancel,
  mic = true,
  workspace,
  models,
  activeModel,
  onModelChange,
  effort = 'off',
  onEffortChange,
  supportsReasoning = false,
  efforts = [],
  compact = false,
  onPickContext,
  activity,
  gitTarget
}: ComposerProps) {
  const [value, setValue] = useState('')
  const [caret, setCaret] = useState(0)
  const [dismissedSlashStart, setDismissedSlashStart] = useState<number | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const [slashFilter, setSlashFilter] = useState<SlashFilterMode>('all')
  const [slashMenuStyle, setSlashMenuStyle] = useState<CSSProperties | undefined>(undefined)
  const dictationBase = useRef('')
  const dictation = useDictation({
    onCommit: (text) => {
      const next = joinDictated(dictationBase.current, text)
      setValue(next)
      setCaret(next.length)
      ref.current?.focus()
    }
  })
  const promptHistory = usePromptHistory(workspace ?? 'global')
  const { full: fullAccess, toggle: toggleFullAccess } = useFullAccess(workspace)
  const { catalog: skillCatalog, loading: skillsLoading } = useInstalledSkills(workspace)
  const [codeMode, setCodeMode] = useState<CodeExecMode>(loadCodeMode)
  const [modelOpen, setModelOpen] = useState(false)
  const [accessOpen, setAccessOpen] = useState(false)
  const [modelQuery, setModelQuery] = useState('')
  const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>(undefined)
  const [accessMenuStyle, setAccessMenuStyle] = useState<CSSProperties | undefined>(undefined)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [dragOver, setDragOver] = useState(false)
  const [markerFor, setMarkerFor] = useState<string | null>(null)
  const [previewPaste, setPreviewPaste] = useState<string | null>(null)
  const [pasteCopied, setPasteCopied] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const shaftRef = useRef<HTMLDivElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const submittingRef = useRef(false)
  const modelBtnRef = useRef<HTMLButtonElement>(null)
  const accessBtnRef = useRef<HTMLButtonElement>(null)
  const accessMenuRef = useRef<HTMLDivElement>(null)
  const uploadTimersRef = useRef<Map<string, ReturnType<typeof setInterval>>>(new Map())

  useDialogFocusTrap(accessOpen, accessMenuRef, () => setAccessOpen(false))

  const slashMatch = useMemo(() => detectSlashQuery(value, caret), [value, caret])
  const slashOpen = slashMatch !== null && dismissedSlashStart !== slashMatch.start
  const slashItems = useMemo(
    () => (slashOpen && slashMatch ? filterSlashSuggestions(skillCatalog, slashMatch.fragment, slashFilter) : []),
    [slashOpen, slashMatch, skillCatalog, slashFilter]
  )
  const clampedSlashIndex = slashItems.length > 0 ? Math.min(slashIndex, slashItems.length - 1) : 0

  const updateSlashMenuPos = useCallback((): void => {
    const el = shaftRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const maxW = Math.min(520, window.innerWidth - 16)
    const width = Math.max(Math.min(r.width, maxW), Math.min(280, window.innerWidth - 16))
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    const spaceAbove = r.top - 12
    const spaceBelow = window.innerHeight - r.bottom - 12
    const openBelow = spaceAbove < 220 && spaceBelow > spaceAbove
    setSlashMenuStyle(
      openBelow
        ? {
            position: 'fixed',
            left,
            top: Math.max(8, r.bottom + 8),
            bottom: 'auto',
            right: 'auto',
            width
          }
        : {
            position: 'fixed',
            left,
            bottom: Math.max(8, window.innerHeight - r.top + 8),
            top: 'auto',
            right: 'auto',
            width
          }
    )
  }, [])

  useEffect(() => {
    if (dismissedSlashStart !== null && (!slashMatch || slashMatch.start !== dismissedSlashStart)) {
      setDismissedSlashStart(null)
    }
  }, [slashMatch, dismissedSlashStart])

  useEffect(() => {
    setSlashIndex(0)
  }, [slashMatch?.fragment, slashFilter, slashOpen])

  useEffect(() => {
    if (!slashOpen) {
      setSlashFilter('all')
      return
    }
    setModelOpen(false)
    setAccessOpen(false)
  }, [slashOpen])

  useEffect(() => {
    if (!slashOpen || !slashMatch) return
    const slashStart = slashMatch.start
    const onDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement | null
      if (t?.closest('.cdx-slash-menu') || t?.closest('.cdx-composer__shaft')) return
      setDismissedSlashStart(slashStart)
    }
    const onResize = (): void => updateSlashMenuPos()
    const onScroll = (e: Event): void => {
      const t = e.target as HTMLElement | null
      if (t?.closest?.('.cdx-slash-menu')) return
      updateSlashMenuPos()
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [slashOpen, slashMatch, updateSlashMenuPos])

  const selectSlashItem = useCallback(
    (item: SlashSuggestionItem): void => {
      if (!slashMatch) return
      const { nextText, nextCaret } = applySlashSelection(value, slashMatch, item.slug)
      setValue(nextText)
      setCaret(nextCaret)
      setDismissedSlashStart(null)
      promptHistory.noteEdit()
      requestAnimationFrame(() => {
        const el = ref.current
        if (!el) return
        el.focus()
        el.setSelectionRange(nextCaret, nextCaret)
      })
    },
    [slashMatch, value, promptHistory]
  )

  const selectCodeMode = (next: CodeExecMode): void => {
    setCodeMode(next)
    saveCodeMode(next)
  }

  /** Anchor a dropdown above its trigger button, clamped to the viewport. */
  const menuPosFor = (btn: HTMLButtonElement | null): CSSProperties | undefined => {
    if (!btn) return undefined
    const r = btn.getBoundingClientRect()
    const MENU_W = 280
    const isRightHalf = r.left + r.width / 2 > window.innerWidth / 2 || window.innerWidth - r.left < 340
    if (isRightHalf) {
      return {
        position: 'fixed',
        right: Math.max(8, window.innerWidth - r.right),
        left: 'auto',
        bottom: Math.max(8, window.innerHeight - r.top + 6),
        top: 'auto',
        minWidth: Math.max(r.width, 220),
        maxWidth: 'min(360px, calc(100vw - 16px))'
      }
    }
    return {
      position: 'fixed',
      left: Math.max(8, Math.min(r.left, window.innerWidth - MENU_W - 8)),
      right: 'auto',
      bottom: Math.max(8, window.innerHeight - r.top + 6),
      top: 'auto',
      minWidth: Math.max(r.width, 220),
      maxWidth: 'min(360px, calc(100vw - 16px))'
    }
  }

  const toggleModel = (): void => {
    setAccessOpen(false)
    if (slashMatch) setDismissedSlashStart(slashMatch.start)
    setModelOpen((v) => {
      const next = !v
      if (next) {
        setMenuStyle(menuPosFor(modelBtnRef.current))
        setModelQuery('')
      }
      return next
    })
  }

  const toggleAccessMenu = (): void => {
    setModelOpen(false)
    if (slashMatch) setDismissedSlashStart(slashMatch.start)
    setAccessOpen((v) => {
      const next = !v
      if (next) {
        setAccessMenuStyle(menuPosFor(accessBtnRef.current))
      }
      return next
    })
  }

  useEffect(() => {
    if (!modelOpen && !accessOpen) return
    const close = (): void => {
      setModelOpen(false)
      setAccessOpen(false)
    }
    const onDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement
      if (!t?.closest('.cdx-composer__picker') && !t?.closest('.cdx-composer__menu')) close()
    }
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    const onScroll = (e: Event): void => {
      const t = e.target as HTMLElement | null
      if (t?.closest?.('.cdx-composer__menu')) return
      close()
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [modelOpen, accessOpen])

  const activeModelName = activeModel
    ? (models?.find((m) => m.id === activeModel)?.name ?? activeModel)
    : 'Auto'
  const activeVision = models?.find((m) => m.id === activeModel)?.vision
  const shownModels = ((): ModelInfo[] => {
    const all = models ?? []
    const q = modelQuery.trim().toLowerCase()
    if (!q) return all
    return all.filter((m) => `${m.id} ${m.name ?? ''}`.toLowerCase().includes(q))
  })()

  const [expanded, setExpanded] = useState(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (value.length === 0) {
      el.style.height = ''
      setExpanded(false)
      return
    }
    el.style.height = 'auto'
    const minH = compact ? 44 : 22
    const h = Math.min(Math.max(el.scrollHeight, minH), 200)
    el.style.height = `${h}px`
    setExpanded((cur) => (compact ? cur || h > 52 : h > 34))
  }, [value, compact])

  useLayoutEffect(() => {
    if (!slashOpen) return
    updateSlashMenuPos()
  }, [slashOpen, value, expanded, attachments.length, updateSlashMenuPos])

  const attachmentsRef = useRef(attachments)
  useEffect(() => {
    attachmentsRef.current = attachments
  }, [attachments])
  const uploadTimers = uploadTimersRef.current
  useEffect(() => {
    return () => {
      for (const a of attachmentsRef.current) if (a.url?.startsWith('blob:')) URL.revokeObjectURL(a.url)
      for (const timer of uploadTimers.values()) clearInterval(timer)
      uploadTimers.clear()
    }
  }, [uploadTimers])

  useEffect(() => {
    return clipBus.on((clip) => {
      if (clip.workspace !== workspace) return
      const staged: Attachment[] = [
        {
          id: `clipctx-${Date.now()}`,
          name: 'clip-context.json',
          isImage: false,
          prebuilt: { name: 'clip-context.json', mime: 'application/json', kind: 'text', text: clip.payloadJson }
        }
      ]
      if (activeVision === false) {
        pushToast('Current model can\u2019t see images — attaching the region\u2019s DOM context as text only.', 'info', 4200)
      } else {
        staged.unshift({
          id: `clipimg-${Date.now()}`,
          name: 'clip.png',
          isImage: true,
          url: clip.imageDataUrl,
          prebuilt: { name: 'clip.png', mime: 'image/png', kind: 'image', dataUrl: clip.imageDataUrl }
        })
      }
      setAttachments((prev) => [...prev, ...staged])
      setValue((prev) => (prev.trim() ? prev : clip.contextText))
      ref.current?.focus()
    })
  }, [workspace, activeVision])

  // Load a previously-sent user message back into the composer: replace attachments cleanly
  // (revoking old blob URLs and enforcing MAX_ATTACHMENTS so repeated Edit clicks never duplicate images).
  // `appendImages` seeds (editor marking → chat) instead APPEND to the current draft without
  // touching the typed text — the marked copy joins whatever is already staged.
  useEffect(() => {
    return composerSeed.on((seed) => {
      if (seed.workspace && seed.workspace !== workspace) return
      if (seed.appendImages && seed.images && seed.images.length > 0) {
        const room = MAX_ATTACHMENTS - attachmentsRef.current.length
        if (room <= 0) {
          pushToast(`You can attach up to ${MAX_ATTACHMENTS} files per message. Remove one to add another.`, 'error', 4200)
          return
        }
        const additions = seed.images.slice(0, room).map((dataUrl, i) => {
          const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? 'image/png'
          const name = `marked-${i + 1}.${mime.split('/')[1] ?? 'png'}`
          return {
            id: `mark-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
            name,
            isImage: true,
            url: dataUrl,
            prebuilt: { name, mime, kind: 'image' as const, dataUrl }
          }
        })
        setAttachments((prev) => [...prev, ...additions])
        ref.current?.focus()
        return
      }
      setValue(seed.text)
      const seedImages = seed.images
      if (seedImages && seedImages.length > 0) {
        setAttachments((prev) => {
          for (const a of prev) if (a.url?.startsWith('blob:')) URL.revokeObjectURL(a.url)
          return seedImages.slice(0, MAX_ATTACHMENTS).map((dataUrl, i) => {
            const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? 'image/png'
            const name = `image-${i + 1}.${mime.split('/')[1] ?? 'png'}`
            return {
              id: `edit-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
              name,
              isImage: true,
              url: dataUrl,
              prebuilt: { name, mime, kind: 'image' as const, dataUrl }
            }
          })
        })
      }
      ref.current?.focus()
    })
  }, [workspace])

  const startUploadAnim = (id: string): void => {
    const existing = uploadTimersRef.current.get(id)
    if (existing) clearInterval(existing)
    let pct = 0
    const timer = setInterval(() => {
      pct = Math.min(100, pct + UPLOAD_STEP)
      const done = pct >= 100
      setAttachments((prev) =>
        prev.map((a) => (a.id === id ? { ...a, progress: pct, ...(done ? { uploading: false } : {}) } : a))
      )
      if (done) {
        clearInterval(timer)
        uploadTimersRef.current.delete(id)
      }
    }, Math.max(16, UPLOAD_ANIM_MS / (100 / UPLOAD_STEP)))
    uploadTimersRef.current.set(id, timer)
  }

  const addFiles = (files: FileList | File[]) => {
    const list = Array.from(files)
    if (list.length === 0) return
    let blockedImage = false
    const accepted = list.filter((f) => {
      if (f.type.startsWith('image/') && activeVision === false) {
        blockedImage = true
        return false
      }
      return true
    })
    if (blockedImage) {
      pushToast('This model doesn\u2019t support image input — switch to a vision model to attach images.', 'error', 4200)
    }
    if (accepted.length === 0) return

    const current = attachmentsRef.current
    const room = MAX_ATTACHMENTS - current.length
    if (room <= 0) {
      pushToast(`You can attach up to ${MAX_ATTACHMENTS} files per message. Remove one to add another.`, 'error', 4200)
      return
    }
    const withinCount = accepted.slice(0, room)
    if (withinCount.length < accepted.length) {
      pushToast(
        `Only ${withinCount.length} of ${accepted.length} files were added — the limit is ${MAX_ATTACHMENTS} per message.`,
        'error',
        4200
      )
    }

    const oversized: string[] = []
    const withinSize = withinCount.filter((f) => {
      const cap = f.type.startsWith('image/') ? MAX_IMAGE_DATA_URL : MAX_FILE_DATA_URL
      if (Math.ceil((f.size * 4) / 3) > cap) {
        oversized.push(f.name)
        return false
      }
      return true
    })
    if (oversized.length > 0) {
      const mb = Math.floor(MAX_FILE_DATA_URL / (1024 * 1024))
      pushToast(`Too large to attach (limit ~${mb} MB): ${oversized.slice(0, 3).join(', ')}`, 'error', 5000)
    }
    if (withinSize.length === 0) return

    const stagedBytes = current.reduce((sum, a) => sum + (a.size ?? 0), 0)
    let running = stagedBytes
    const withinTotal: File[] = []
    let totalExceeded = false
    for (const f of withinSize) {
      if (running + f.size > MAX_TOTAL_ATTACHMENT_BYTES) {
        totalExceeded = true
        continue
      }
      running += f.size
      withinTotal.push(f)
    }
    if (totalExceeded) {
      const mb = Math.floor(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))
      pushToast(`That would exceed the ~${mb} MB total attachment size for one message.`, 'error', 5000)
    }
    if (withinTotal.length === 0) return
    const staged: Attachment[] = withinTotal.map((f) => {
      const isImage = f.type.startsWith('image/')
      return {
        id: `${f.name}-${f.size}-${Math.random().toString(36).slice(2, 8)}`,
        name: f.name,
        isImage,
        file: f,
        size: f.size,
        uploading: true,
        progress: 0,
        url: isImage ? URL.createObjectURL(f) : undefined
      }
    })
    setAttachments((prev) => [...prev, ...staged])
    for (const a of staged) startUploadAnim(a.id)
  }

  const addPastedText = (text: string): void => {
    const current = attachmentsRef.current
    if (current.length >= MAX_ATTACHMENTS) {
      pushToast(`You can attach up to ${MAX_ATTACHMENTS} files per message. Remove one to add another.`, 'error', 4200)
      return
    }
    const clipped = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text
    const byteSize = new Blob([clipped]).size
    const stagedBytes = current.reduce((sum, a) => sum + (a.size ?? 0), 0)
    if (stagedBytes + byteSize > MAX_TOTAL_ATTACHMENT_BYTES) {
      const mb = Math.floor(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))
      pushToast(`That would exceed the ~${mb} MB total attachment size for one message.`, 'error', 5000)
      return
    }
    if (clipped.length < text.length) {
      pushToast(
        `Pasted text was truncated to ${Math.floor(MAX_TEXT_CHARS / 1000)}k characters (the per-message limit).`,
        'error',
        5000
      )
    }
    setAttachments((prev) => [
      ...prev,
      {
        id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: clipped.length < text.length ? 'Pasted text (truncated)' : 'Pasted text',
        isImage: false,
        isPaste: true,
        pasteText: clipped,
        size: byteSize,
        prebuilt: { name: 'pasted-text.txt', mime: 'text/plain', kind: 'text', text: clipped }
      }
    ])
  }

  const removeAttachment = (id: string) => {
    const timer = uploadTimersRef.current.get(id)
    if (timer) {
      clearInterval(timer)
      uploadTimersRef.current.delete(id)
    }
    setAttachments((prev) => {
      const found = prev.find((a) => a.id === id)
      if (found?.url?.startsWith('blob:')) URL.revokeObjectURL(found.url)
      return prev.filter((a) => a.id !== id)
    })
  }

  const clearAttachments = () => {
    for (const timer of uploadTimersRef.current.values()) clearInterval(timer)
    uploadTimersRef.current.clear()
    setAttachments((prev) => {
      for (const a of prev) if (a.url?.startsWith('blob:')) URL.revokeObjectURL(a.url)
      return []
    })
  }

  const applyAnnotation = (id: string, dataUrl: string) => {
    setAttachments((prev) =>
      prev.map((a) => {
        if (a.id !== id) return a
        if (a.url?.startsWith('blob:')) URL.revokeObjectURL(a.url)
        return { ...a, url: dataUrl, prebuilt: { name: a.name, mime: 'image/png', kind: 'image', dataUrl } }
      })
    )
    setMarkerFor(null)
  }

  const marking = markerFor ? attachments.find((a) => a.id === markerFor) : undefined

  const submit = () => {
    if (submittingRef.current) return
    const text = value.trim()
    if (busy) return
    if (!text && attachments.length === 0) return
    submittingRef.current = true
    if (dictation.listening || dictation.refining) dictation.reset()
    dictationBase.current = ''
    promptHistory.record(text)
    const staged = attachments
    const ctx: ComposerContext = {
      webSearch: false,
      thinkMode: false,
      ...(workspace === 'code' ? { mode: codeMode } : {})
    }
    setValue('')
    setCaret(0)
    setDismissedSlashStart(null)
    if (staged.length > 0) {
      void Promise.allSettled(staged.map(readAttachment))
        .then((results) => {
          const payload: ChatAttachment[] = []
          const unreadable: string[] = []
          results.forEach((res, i) => {
            if (res.status === 'fulfilled' && res.value) {
              payload.push(res.value)
            } else {
              if (res.status === 'rejected') {
                swallow(res.reason, 'ui.composer_read_attachment_failed', { name: staged[i]?.name })
              }
              unreadable.push(staged[i]?.name ?? 'a file')
            }
          })
          if (unreadable.length > 0) {
            const what = unreadable.length === 1 ? unreadable[0] : `${unreadable.length} files`
            pushToast(
              payload.length > 0 || text
                ? `Couldn't read ${what} — sent without ${unreadable.length === 1 ? 'it' : 'them'}.`
                : `Couldn't read ${what} — nothing was sent.`,
              'error'
            )
          }
          if (!text && payload.length === 0) return
          onSend(text, ctx, payload)
        })
        .catch((err) => {
          swallow(err, 'ui.composer_submit_attachments_failed')
          pushToast('Failed to send attachments.', 'error')
        })
        .finally(() => {
          submittingRef.current = false
        })
      clearAttachments()
    } else {
      onSend(text, ctx)
      queueMicrotask(() => {
        submittingRef.current = false
      })
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashOpen && slashMatch && !e.nativeEvent.isComposing) {
      if (e.key === 'ArrowDown' && slashItems.length > 0) {
        e.preventDefault()
        setSlashIndex((i) => (i + 1) % slashItems.length)
        return
      }
      if (e.key === 'ArrowUp' && slashItems.length > 0) {
        e.preventDefault()
        setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length)
        return
      }
      if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && slashItems.length > 0) {
        e.preventDefault()
        const picked = slashItems[clampedSlashIndex]
        if (picked) selectSlashItem(picked)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissedSlashStart(slashMatch.start)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      submit()
      return
    }
    if (!e.nativeEvent.isComposing && promptHistory.handleKeyDown(e, value, setValue)) return
  }

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files)
    if (files.length > 0) {
      e.preventDefault()
      addFiles(files)
      return
    }
    const text = e.clipboardData.getData('text/plain')
    if (text.length >= PASTE_ATTACH_THRESHOLD) {
      e.preventDefault()
      addPastedText(text)
    }
  }

  // Stage a workspace file dragged in from an editor tab / viewer (custom
  // CODEXA_FILE_DRAG_MIME payload carrying its absolute path): read the bytes
  // through the same jailed IPC the previews use, then run the file through
  // the EXACT addFiles staging (vision gating, size/total caps, read plan).
  const stageDroppedPath = async (absPath: string): Promise<void> => {
    const name = absPath.split(/[\\/]/).pop() || 'file'
    try {
      if (!hasBridge) return
      const mediaKind = mediaKindForPath(absPath)
      if (!mediaKind && attachmentReadPlan('', name) === 'text') {
        const text = await codexa.readFile(absPath)
        addFiles([new File([text], name, { type: 'text/plain' })])
        return
      }
      const res = await codexa.readMediaFile(absPath, mediaKind ?? 'image')
      const bytes = new Uint8Array(res.bytes)
      const lower = name.toLowerCase()
      const mime = lower.endsWith('.pdf')
        ? 'application/pdf'
        : lower.endsWith('.docx')
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : res.mime
      addFiles([new File([bytes.buffer], name, { type: mime })])
    } catch (err) {
      pushToast(`Could not attach ${name}: ${err instanceof Error ? err.message : String(err)}`, 'error', 5000)
    }
  }

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOver(false)
    const dragPath = fileDragPath(e.dataTransfer)
    if (dragPath) {
      void stageDroppedPath(dragPath)
      return
    }
    if (e.dataTransfer.files.length > 0) addFiles(e.dataTransfer.files)
  }

  useEffect(() => {
    if (!dictation.listening) return
    setValue(joinDictated(dictationBase.current, dictation.text))
  }, [dictation.listening, dictation.text])

  const toggleDictation = (): void => {
    if (dictation.listening) {
      dictation.stop()
      return
    }
    dictationBase.current = value
    dictation.start()
    ref.current?.focus()
  }

  const dictationStatus = dictation.refining
    ? 'Cleaning up'
    : dictation.transcribing
      ? 'Transcribing'
      : dictation.listening
        ? 'Listening'
        : ''

  const empty = value.trim().length === 0
  const isCollab = workspace === 'code' && codeMode === 'collaborative'

  const cycleEffort = (): void => {
    if (!onEffortChange || efforts.length === 0) return
    const idx = efforts.indexOf(effort)
    const next = efforts[(idx + 1) % efforts.length]
    if (next) onEffortChange(next)
  }

  const codeAccessPicker =
    workspace === 'code' ? (
      <div className="cdx-composer__picker">
        <Tooltip
          label={`Mode: ${codeMode === 'collaborative' ? 'Collaborative (Planners + Workers + Worktrees)' : 'Default'} · Permissions: ${
            fullAccess ? 'Bypass permissions (Full access)' : 'Ask before risky actions'
          }`}
        >
          <button
            ref={accessBtnRef}
            type="button"
            className={`cdx-composer__access cdx-composer__access--unified ${fullAccess ? 'full' : ''} ${
              isCollab ? 'collab' : ''
            }`}
            aria-haspopup="dialog"
            aria-expanded={accessOpen}
            onClick={toggleAccessMenu}
          >
            {isCollab ? <Users size={13} /> : fullAccess ? <ShieldOff size={13} /> : <Shield size={13} />}
            <span className="cdx-composer__access-label">
              {isCollab ? 'Collab' : 'Default'} · {fullAccess ? 'Full' : 'Ask'}
            </span>
            <span className="cdx-composer__access-compact-badge" aria-hidden="true">
              {isCollab ? 'Collab' : fullAccess ? 'Full' : 'Ask'}
            </span>
            <ChevronDown size={11} className="cdx-composer__model-chev" />
          </button>
        </Tooltip>

        {accessOpen &&
          createPortal(
            <div
              ref={accessMenuRef}
              tabIndex={-1}
              className="cdx-composer__menu cdx-composer__menu--mode"
              role="dialog"
              aria-modal="true"
              aria-label="Execution mode and permissions"
              style={accessMenuStyle}
            >
              <div className="cdx-composer__menu-section cdx-composer__menu-section--first">
                <span className="cdx-composer__menu-section-label">
                  <Users size={11} /> Code Workspace Mode
                </span>
                <div className="cdx-composer__menu-list">
                  <button
                    type="button"
                    role="option"
                    aria-selected={codeMode === 'default'}
                    className={`cdx-composer__menu-item ${codeMode === 'default' ? 'active' : ''}`}
                    onClick={() => {
                      selectCodeMode('default')
                      setAccessOpen(false)
                    }}
                  >
                    <div className="cdx-composer__menu-item-info">
                      <span className="cdx-composer__menu-name">
                        <Bot size={12} style={{ marginRight: 5, verticalAlign: '-1px' }} />
                        Normal (Default)
                      </span>
                      <span className="cdx-composer__menu-desc">
                        Single agent or flat parallel subagents for everyday coding tasks
                      </span>
                    </div>
                    {codeMode === 'default' && <span className="cdx-composer__menu-check">✓</span>}
                  </button>

                  <button
                    type="button"
                    role="option"
                    aria-selected={codeMode === 'collaborative'}
                    className={`cdx-composer__menu-item ${codeMode === 'collaborative' ? 'active' : ''}`}
                    onClick={() => {
                      selectCodeMode('collaborative')
                      setAccessOpen(false)
                    }}
                  >
                    <div className="cdx-composer__menu-item-info">
                      <span className="cdx-composer__menu-name">
                        <Users size={12} style={{ marginRight: 5, verticalAlign: '-1px' }} />
                        Collaborative Mode
                      </span>
                      <span className="cdx-composer__menu-desc">
                        Planners + Workers (≤5/planner), cold-hold dossiers, council board, Lead Worker &amp; worktrees
                      </span>
                    </div>
                    {codeMode === 'collaborative' && <span className="cdx-composer__menu-check">✓</span>}
                  </button>
                </div>
              </div>

              <div className="cdx-composer__menu-section">
                <span className="cdx-composer__menu-section-label">
                  {fullAccess ? <ShieldOff size={11} /> : <Shield size={11} />} Permissions
                </span>
                <div className="cdx-composer__effort-row">
                  <button
                    type="button"
                    role="option"
                    aria-selected={!fullAccess}
                    className={`cdx-composer__effort-opt ${!fullAccess ? 'active' : ''}`}
                    onClick={() => {
                      if (fullAccess) toggleFullAccess()
                      setAccessOpen(false)
                    }}
                  >
                    Ask first
                  </button>
                  <button
                    type="button"
                    role="option"
                    aria-selected={fullAccess}
                    className={`cdx-composer__effort-opt cdx-composer__effort-opt--warn ${fullAccess ? 'active' : ''}`}
                    onClick={() => {
                      if (!fullAccess) toggleFullAccess()
                      setAccessOpen(false)
                    }}
                  >
                    Bypass (Full)
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )}
      </div>
    ) : null

  return (
    <div
      className={`cdx-composer ${busy ? 'cdx-composer--busy' : ''} ${dragOver ? 'cdx-composer--drag' : ''} ${compact ? 'cdx-composer--compact' : ''}${expanded || attachments.length > 0 ? ' cdx-composer--expanded' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={onDrop}
    >
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) addFiles(e.target.files)
          e.target.value = ''
        }}
      />

      {dragOver && (
        <div className="cdx-composer__dropzone" aria-hidden="true">
          <div className="cdx-composer__dropzone-inner">
            <UploadCloud size={22} className="cdx-composer__dropzone-icon" />
            <span className="cdx-composer__dropzone-title">Drop to attach</span>
            <span className="cdx-composer__dropzone-hint">Images, PDFs, code — any file</span>
          </div>
        </div>
      )}

      <div ref={shaftRef} className="cdx-composer__shaft">
        {attachments.length > 0 && (
          <div className="cdx-composer__attachments cdx-composer__attachments--in-shaft" role="list" aria-label="Attachments">
            {attachments.map((a) =>
              a.isPaste ? (
                <div key={a.id} className="cdx-composer__paste-card" role="listitem">
                  <FileText size={15} className="cdx-composer__paste-glyph" />
                  <span className="cdx-composer__paste-body">
                    <span className="cdx-composer__paste-title">Pasted text</span>
                    <span className="cdx-composer__paste-meta">
                      {formatBytes(a.size ?? 0)} · {countLines(a.pasteText ?? '')} lines
                    </span>
                  </span>
                  <button
                    type="button"
                    className="cdx-composer__paste-preview"
                    onClick={() => {
                      setPreviewPaste(a.pasteText ?? '')
                      setPasteCopied(false)
                    }}
                    aria-label="Preview pasted text"
                  >
                    Preview
                  </button>
                  <button
                    type="button"
                    className="cdx-composer__chip-x"
                    onClick={() => removeAttachment(a.id)}
                    aria-label="Remove pasted text"
                  >
                    <X size={11} />
                  </button>
                </div>
              ) : a.uploading ? (
                <div key={a.id} className="cdx-composer__uploading" role="listitem" aria-label={`Attaching ${a.name}`}>
                  <span className="cdx-composer__uploading-glyph">
                    {a.isImage ? <ImageIcon size={14} /> : <FileText size={14} />}
                  </span>
                  <span className="cdx-composer__uploading-body">
                    <span className="cdx-composer__uploading-top">
                      <span className="cdx-composer__uploading-name">{a.name}</span>
                      <span className="cdx-composer__uploading-pct">{Math.round(a.progress ?? 0)}%</span>
                    </span>
                    <span className="cdx-composer__uploading-track">
                      <span className="cdx-composer__uploading-bar" style={{ width: `${a.progress ?? 0}%` }} />
                    </span>
                    <span className="cdx-composer__uploading-meta">{formatBytes(a.size ?? 0)} · attaching…</span>
                  </span>
                  <button
                    type="button"
                    className="cdx-composer__chip-x"
                    onClick={() => removeAttachment(a.id)}
                    aria-label={`Cancel ${a.name}`}
                  >
                    <X size={11} />
                  </button>
                </div>
              ) : a.isImage && a.url ? (
                <div key={a.id} className="cdx-composer__thumb-card" role="listitem">
                  <img
                    className="cdx-composer__thumb-img"
                    src={a.url}
                    alt={a.name}
                    title={`${a.name} — click to mark up`}
                    onClick={() => setMarkerFor(a.id)}
                  />
                  <button
                    type="button"
                    className="cdx-composer__thumb-x"
                    onClick={() => removeAttachment(a.id)}
                    aria-label={`Remove ${a.name}`}
                  >
                    <X size={12} />
                  </button>
                </div>
              ) : (
                <div key={a.id} className="cdx-composer__chip-file" role="listitem">
                  <span className="cdx-composer__chip-glyph">
                    {a.isImage ? <ImageIcon size={13} /> : <FileText size={13} />}
                  </span>
                  <span className="cdx-composer__chip-name">{a.name}</span>
                  <button
                    type="button"
                    className="cdx-composer__chip-x"
                    onClick={() => removeAttachment(a.id)}
                    aria-label={`Remove ${a.name}`}
                  >
                    <X size={11} />
                  </button>
                </div>
              )
            )}
          </div>
        )}

        <div className="cdx-composer__input-row">
          <Tooltip
            label={
              activeVision === false
                ? 'Attach a text file — this model can’t see images'
                : 'Attach image or file'
            }
          >
            <button
              type="button"
              className="cdx-composer__add-btn cdx-composer__add--collapsed"
              onClick={() => fileRef.current?.click()}
              aria-label="Attach file or image"
            >
              <Plus size={18} />
            </button>
          </Tooltip>
          <textarea
            ref={ref}
            className="cdx-composer__textarea"
            value={value}
            rows={1}
            placeholder={
              dictationStatus
                ? `${dictationStatus}\u2026`
                : activity?.active
                  ? `${activity.label}\u2026`
                  : isCollab
                    ? 'Ask the collaborative team (Planners + Workers)…'
                    : placeholder
            }
            onChange={(e) => {
              const nextVal = e.target.value
              setValue(nextVal)
              setCaret(e.target.selectionStart ?? nextVal.length)
              promptHistory.noteEdit()
            }}
            onClick={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onKeyUp={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            aria-label="Message"
            aria-autocomplete="list"
            aria-expanded={slashOpen}
            aria-activedescendant={slashOpen && slashItems.length > 0 ? `cdx-slash-opt-${clampedSlashIndex}` : undefined}
          />
        </div>

        <div className="cdx-composer__pill">
          <div className="cdx-composer__actions cdx-composer__actions--left">
            <Tooltip
              label={
                activeVision === false
                  ? 'Attach a text file — this model can’t see images'
                  : 'Attach image or file'
              }
            >
              <button
                type="button"
                className="cdx-composer__add-btn cdx-composer__add--expanded"
                onClick={() => fileRef.current?.click()}
                aria-label="Attach file or image"
              >
                <Plus size={compact ? 15 : 18} />
              </button>
            </Tooltip>
            {onPickContext && (
              <Tooltip label="Add file context (#)">
                <button
                  type="button"
                  className="cdx-composer__ctx-btn"
                  onClick={onPickContext}
                  aria-label="Add file context"
                >
                  <Hash size={14} />
                </button>
              </Tooltip>
            )}
            {gitTarget && <ComposerGitPicker {...gitTarget} />}
            {models && onModelChange && (
              <div className="cdx-composer__picker">
                <button
                  ref={modelBtnRef}
                  type="button"
                  className="cdx-composer__model-btn"
                  onClick={toggleModel}
                  aria-haspopup="listbox"
                  aria-expanded={modelOpen}
                  title={`Select model (${activeModelName}${supportsReasoning && effort !== 'off' ? ` · Thinking: ${effortLabel(effort)}` : ''})`}
                >
                  <span className="cdx-composer__model-name">{formatModelPillName(activeModelName)}</span>
                  {activeVision === false && (
                    <span
                      className="cdx-composer__chip-novision"
                      title="No image support on this model"
                      role="img"
                      aria-label="No image support"
                    >
                      <EyeOff size={11} />
                    </span>
                  )}
                  <ChevronDown size={12} className="cdx-composer__model-chev" />
                </button>
                {modelOpen &&
                  createPortal(
                    <div className="cdx-composer__menu" role="listbox" style={menuStyle}>
                      {models.length > 8 && (
                        <input
                          className="cdx-composer__menu-search"
                          type="text"
                          autoFocus
                          spellCheck={false}
                          autoComplete="off"
                          value={modelQuery}
                          placeholder={`Search ${models.length} models…`}
                          aria-label="Search models"
                          onClick={(e) => e.stopPropagation()}
                          onMouseDown={(e) => e.stopPropagation()}
                          onKeyDown={(e) => e.stopPropagation()}
                          onChange={(e) => setModelQuery(e.target.value)}
                        />
                      )}
                      {models.length === 0 && (
                        <div className="cdx-composer__menu-empty" role="note">
                          No models available. Add your provider API key in Settings.
                        </div>
                      )}
                      {models.length > 0 && shownModels.length === 0 && (
                        <div className="cdx-composer__menu-empty" role="note">
                          No model matches “{modelQuery}”.
                        </div>
                      )}
                      <div className="cdx-composer__menu-list">
                        {shownModels.map((m) => (
                          <button
                            key={m.id}
                            role="option"
                            aria-selected={m.id === activeModel}
                            className={`cdx-composer__menu-item ${m.id === activeModel ? 'active' : ''}`}
                            onClick={() => {
                              onModelChange(m.id)
                              setModelOpen(false)
                            }}
                          >
                            <div className="cdx-composer__menu-item-info">
                              <span className="cdx-composer__menu-name">{m.name}</span>
                              <span className="cdx-composer__menu-caps">
                                {modelCapabilities(m).map((cap) => (
                                  <span key={cap} className={`cdx-composer__cap cdx-composer__cap--${cap}`}>
                                    {cap}
                                  </span>
                                ))}
                              </span>
                            </div>
                            {m.id === activeModel && <span className="cdx-composer__menu-check">✓</span>}
                          </button>
                        ))}
                      </div>

                      {onEffortChange && supportsReasoning && efforts.length > 0 && (
                        <div className="cdx-composer__menu-section">
                          <span className="cdx-composer__menu-section-label">
                            <Gauge size={11} /> Thinking level
                          </span>
                          <div className="cdx-composer__effort-row">
                            {efforts.map((e) => (
                              <button
                                key={e}
                                type="button"
                                role="option"
                                aria-selected={e === effort}
                                className={`cdx-composer__effort-opt ${e === effort ? 'active' : ''}`}
                                onClick={() => {
                                  onEffortChange(e)
                                  setModelOpen(false)
                                }}
                              >
                                {effortLabel(e)}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>,
                    document.body
                  )}
              </div>
            )}

            {/* Assistant workspace: standard 1-click Ask / Full toggle */}
            {workspace === 'assistant' && (
              <Tooltip
                label={
                  fullAccess
                    ? 'Full access — the agent acts without asking and can work outside the workspace. Click for Ask mode.'
                    : 'Ask — the agent asks before edits, risky actions, or reaching outside the workspace. Click for Full access.'
                }
              >
                <button
                  type="button"
                  className={`cdx-composer__access ${fullAccess ? 'full' : ''}`}
                  aria-pressed={fullAccess}
                  onClick={toggleFullAccess}
                >
                  {fullAccess ? <ShieldOff size={13} /> : <Shield size={13} />}
                  <span className="cdx-composer__access-label">{fullAccess ? 'Full' : 'Ask'}</span>
                </button>
              </Tooltip>
            )}

            {compact && onEffortChange && supportsReasoning && efforts.length > 0 && (
              <Tooltip label={`Thinking effort: ${effortLabel(effort)} — click to cycle`}>
                <button
                  type="button"
                  className={`cdx-composer__effort-pill ${effort !== 'off' ? 'active' : ''}`}
                  onClick={cycleEffort}
                  aria-label={`Thinking effort: ${effortLabel(effort)}`}
                >
                  <Gauge size={11} />
                  <span>{compactEffortLabel(effort)}</span>
                </button>
              </Tooltip>
            )}

            {!compact && codeAccessPicker}
          </div>

          <div className="cdx-composer__spacer" />

          <div className="cdx-composer__actions cdx-composer__actions--right">
            {compact && codeAccessPicker}
            {workspace && <ContextGauge workspace={workspace} />}

            {mic && (
              <Tooltip
                label={
                  dictation.refining
                    ? 'Cleaning up what you said…'
                    : dictation.listening
                      ? 'Stop dictation'
                      : 'Use microphone'
                }
              >
                <button
                  type="button"
                  className={`cdx-composer__mic-btn ${dictation.listening ? 'listening' : ''} ${
                    dictation.refining ? 'refining' : ''
                  }`}
                  onClick={toggleDictation}
                  disabled={dictation.refining}
                  aria-label={dictation.listening ? 'Stop dictation' : 'Start dictation'}
                  aria-pressed={dictation.listening}
                >
                  {dictation.listening || dictation.refining ? <Spokes size={16} /> : <Mic size={17} />}
                  <span className="cdx-sr-only" role="status" aria-live="polite">
                    {dictationStatus}
                  </span>
                </button>
              </Tooltip>
            )}

            {busy ? (
              <button
                type="button"
                className="cdx-composer__action-btn cdx-composer__action-btn--stop"
                onClick={onCancel}
                aria-label="Stop"
              >
                <Square size={12} fill="currentColor" />
              </button>
            ) : !empty || attachments.length > 0 ? (
              <button
                type="button"
                className="cdx-composer__action-btn cdx-composer__action-btn--send"
                onClick={submit}
                aria-label="Send"
              >
                <ArrowUp size={15} strokeWidth={2.5} />
              </button>
            ) : compact ? (
              <button
                type="button"
                className="cdx-composer__action-btn cdx-composer__action-btn--send cdx-composer__action-btn--disabled"
                disabled
                aria-label="Send"
              >
                <ArrowUp size={15} strokeWidth={2.5} />
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {dictation.error && (
        <div className="cdx-composer__mic-error" role="alert">
          {dictation.error}
        </div>
      )}

      {empty && suggestions.length > 0 && (
        <div className="cdx-composer__suggestions" role="list">
          {suggestions.map((s) => (
            <button
              key={s.id}
              type="button"
              className="cdx-composer__suggestion"
              role="listitem"
              onClick={() => {
                setValue(s.prompt)
                ref.current?.focus()
              }}
            >
              <span className="cdx-composer__suggestion-icon">{s.icon}</span>
              {s.label}
            </button>
          ))}
        </div>
      )}

      {marking && marking.url && (
        <ImageMarkerModal
          src={marking.url}
          name={marking.name}
          onClose={() => setMarkerFor(null)}
          onSave={(dataUrl) => applyAnnotation(marking.id, dataUrl)}
        />
      )}

      {previewPaste !== null && (
        <Modal
          open
          onClose={() => setPreviewPaste(null)}
          title="Pasted text"
          description={`${formatBytes(new Blob([previewPaste]).size)} · ${countLines(previewPaste)} lines`}
          size="lg"
          footer={
            <>
              <button
                type="button"
                className="cdx-paste-preview__btn"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(previewPaste)
                    .then(() => {
                      setPasteCopied(true)
                      window.setTimeout(() => setPasteCopied(false), 1500)
                    })
                    .catch(() => pushToast('Copy failed', 'error'))
                }}
                aria-label="Copy pasted text"
              >
                {pasteCopied ? 'Copied ✓' : 'Copy'}
              </button>
              <button
                type="button"
                className="cdx-paste-preview__btn"
                onClick={() => setPreviewPaste(null)}
                aria-label="Close preview"
              >
                Close
              </button>
            </>
          }
        >
          <pre className="cdx-paste-preview__body">{previewPaste}</pre>
        </Modal>
      )}
      <SkillSlashMenu
        open={slashOpen}
        query={slashMatch?.fragment ?? ''}
        items={slashItems}
        totalCategories={skillCatalog.categories.length}
        totalSkills={skillCatalog.skills.length}
        activeIndex={clampedSlashIndex}
        filterMode={slashFilter}
        loading={skillsLoading}
        style={slashMenuStyle}
        onSelect={selectSlashItem}
        onHoverIndex={setSlashIndex}
        onFilterChange={setSlashFilter}
      />
    </div>
  )
}
