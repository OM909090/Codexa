import {
  useLayoutEffect,
  useRef,
  useState,
  useEffect,
  type KeyboardEvent,
  type ReactNode,
  type DragEvent,
  type ClipboardEvent,
  type CSSProperties
} from 'react'
import { createPortal } from 'react-dom'
import { Shield, ShieldOff, Mic, Plus, ArrowUp, Square, ChevronDown, Cpu, Gauge, X, Image as ImageIcon, FileText, PanelRight, PenTool, EyeOff, UploadCloud } from 'lucide-react'
import type { ModelInfo, ChatAttachment } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import type { ReasoningEffort } from '@shared/settings'
import { Tooltip } from './Tooltip'
import { ContextGauge } from './ContextGauge'
import type { AgentActivityState } from './AgentActivity'
import { pushToast } from './Toast'
import { useFullAccess } from '../hooks/useFullAccess'
import { usePromptHistory } from '../hooks/usePromptHistory'
import { useDictation } from '../hooks/useDictation'
import { clipBus } from '../lib/clipBus'
import { composerSeed } from '../lib/composerSeed'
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
import { ImageMarkerModal } from './ImageMarkerModal'
import { Spokes } from './Spokes'
import { joinDictated } from '../lib/dictationText'
import './Composer.css'

export interface ComposerContext {
  webSearch: boolean
  thinkMode: boolean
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

/** Milliseconds the staging/upload progress animation runs before an attachment
 *  settles into its chip. Cosmetic — the bytes are read at send time — but it
 *  gives dropped/pasted files the same tactile "uploading" feedback the rest of
 *  the app uses. */
const UPLOAD_ANIM_MS = 700
const UPLOAD_STEP = 7

/**
 * Paste length (characters) at/above which a text paste becomes a compact
 * "Pasted text" attachment instead of flooding the composer. Single, clearly
 * named knob (surface to settings later if needed).
 */
const PASTE_ATTACH_THRESHOLD = 2000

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

/**
 * Read one staged file into the IPC attachment payload. The read STRATEGY is
 * decided by {@link attachmentReadPlan}, not by a naive image/non-image split:
 *   • images  → base64 data URL (kind:'image');
 *   • binaries (PDF, audio, video, stickers, any file) → base64 data URL
 *     (kind:'file') so the bytes survive intact — the OLD code read these with
 *     File.text() and corrupted them;
 *   • genuine text/code → UTF-8 text (kind:'text').
 */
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

/** The input modalities a model supports, for the dropdown capability badges.
 *  Text is universal; image/audio/video are shown only when the provider
 *  reported that modality (so we never claim an unverified capability). */
function modelCapabilities(m: ModelInfo): string[] {
  const caps = ['text']
  if (m.vision) caps.push('vision')
  if (m.audio) caps.push('audio')
  if (m.video) caps.push('video')
  // Thinking is a capability, not an input modality — surfaced so the picker
  // shows at a glance which models reason (extended-thinking / reasoning-effort).
  if (m.reasoning) caps.push('thinking')
  return caps
}

interface ComposerProps {
  onSend: (text: string, ctx: ComposerContext, attachments?: ChatAttachment[]) => void
  placeholder?: string
  suggestions?: Suggestion[]
  busy?: boolean
  onCancel?: () => void
  /**
   * Show the dictation mic. Dictation is owned INTERNALLY (see `useDictation`)
   * because it writes into this component's own textarea — a parent cannot supply
   * it without also owning `value`.
   *
   * This replaced an `onMic` callback the parents wired to a push-to-talk hook,
   * i.e. push-to-talk that sent the clip straight to the agent as a spoken turn.
   * The words never reached the input box, so there was no way to review or edit
   * what was heard before it was acted on.
   */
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

  /** Compact single-row layout for narrow panels (e.g. the code agent panel). */
  compact?: boolean
  /** Opens this workspace's embedded browser pane (the reserved right-side render region). */
  onBrowser?: () => void
  /** Opens this workspace's whiteboard pane (tldraw, full manual tools) so the
   *  user can draw/design by hand — the escape hatch when the agent's auto-
   *  diagram isn't enough (or fails). */
  onWhiteboard?: () => void
  /** Live agent phase surfaced INSIDE the input as its placeholder (e.g.
   *  "Responding…", "Reading files…") while the agent works — so the working
   *  state never adds a row that grows the composer's height. When `active` is
   *  false the normal placeholder shows. Derive it with
   *  `deriveAgentActivity(runningTask)`. */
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
  onBrowser,
  onWhiteboard,
  activity
}: ComposerProps) {
  const [value, setValue] = useState('')
  /**
   * What the input held when dictation started. Dictation APPENDS to it rather
   * than replacing the box, so starting the mic never destroys text the user had
   * already typed — and the live tail can be re-rendered from scratch on every
   * partial without having to diff it against their typing.
   */
  const dictationBase = useRef('')
  const dictation = useDictation({
    // Fires once, after the refine pass. Replaces the raw live text with the
    // cleaned version in place.
    onCommit: (text) => {
      setValue(joinDictated(dictationBase.current, text))
      ref.current?.focus()
    }
  })
  // ↑/↓ prompt recall, scoped to THIS workspace's conversation and persisted, so
  // every chat panel gets the same shell-style history independently.
  const promptHistory = usePromptHistory(workspace ?? 'global')
  // Ask/Full-access toggle (owner surfaces only). Full = the agent acts without
  // approval prompts and outside the workspace jail for this workspace.
  const { full: fullAccess, toggle: toggleFullAccess } = useFullAccess(workspace)
  const [modelOpen, setModelOpen] = useState(false)
  // Free-text filter for the model menu. A provider/gateway can serve hundreds
  // of models (600+ is normal for an aggregator), and an unfiltered list makes a
  // specific id effectively unreachable — you cannot scroll to what you cannot
  // find. Matching is substring, case-insensitive, over id + display name.
  const [modelQuery, setModelQuery] = useState('')
  // Fixed-position coordinates for the open picker menu. Using `position: fixed`
  // (anchored to the trigger's viewport rect) lets the dropdown escape the
  // compact toolbar's `overflow: hidden` — which is exactly why the code panel's
  // model/effort menus couldn't populate before.
  const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>(undefined)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [dragOver, setDragOver] = useState(false)
  // Id of the image attachment currently open in the fullscreen annotator (null = closed).
  const [markerFor, setMarkerFor] = useState<string | null>(null)
  // Full text of the pasted-text attachment open in the preview overlay (null = closed).
  const [previewPaste, setPreviewPaste] = useState<string | null>(null)
  // Transient "Copied" feedback inside the paste preview.
  const [pasteCopied, setPasteCopied] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  // Synchronous single-flight guard for submit(). `busy` is a PROP that only
  // flips after the parent starts the agent stream (a later tick), so two rapid
  // Enters (or Enter+click) in the same tick would otherwise dispatch the SAME
  // snapshot twice — and ChatService single-flight then cancels the first task.
  // This ref blocks the second dispatch immediately, before any re-render.
  const submittingRef = useRef(false)
  const modelBtnRef = useRef<HTMLButtonElement>(null)
  // Per-attachment staging/upload progress timers, so each can be cleared on
  // removal or unmount without leaking intervals.
  const uploadTimersRef = useRef<Map<string, ReturnType<typeof setInterval>>>(new Map())

  /** Anchor a dropdown above its trigger button, clamped to the viewport. */
  const menuPosFor = (btn: HTMLButtonElement | null): CSSProperties | undefined => {
    if (!btn) return undefined
    const r = btn.getBoundingClientRect()
    const MENU_W = 240
    return {
      position: 'fixed',
      left: Math.max(8, Math.min(r.left, window.innerWidth - MENU_W - 8)),
      bottom: Math.max(8, window.innerHeight - r.top + 6),
      top: 'auto',
      minWidth: Math.max(r.width, 200)
    }
  }

  const toggleModel = (): void => {
    setModelOpen((v) => {
      const next = !v
      if (next) {
        setMenuStyle(menuPosFor(modelBtnRef.current))
        // Always open on the FULL list: a stale filter would hide models and
        // look exactly like "the model isn't there".
        setModelQuery('')
      }
      return next
    })
  }

  // Close any open picker on outside-click, Escape, or viewport change (a fixed
  // menu's anchored coords go stale on scroll/resize).
  useEffect(() => {
    if (!modelOpen) return
    const close = (): void => setModelOpen(false)
    const onDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement
      // The menu is portaled to <body>, so it's outside `.cdx-composer__picker`
      // — treat clicks inside the menu itself as "inside" too, or selecting an
      // option would close the menu before its onClick fires.
      if (!t?.closest('.cdx-composer__picker') && !t?.closest('.cdx-composer__menu')) close()
    }
    const onKey = (e: globalThis.KeyboardEvent): void => { if (e.key === 'Escape') close() }
    // Only close on scrolls that move the ANCHOR (the page/panel behind the
    // menu) — those make the fixed menu's coords go stale. Scrolling INSIDE the
    // menu list itself (the user browsing a long model list) must NOT close it;
    // that was the "dropdown vanishes when I scroll to pick another model" bug.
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
  }, [modelOpen])

  // An empty activeModel means "Auto" — no explicit pick, so the backend resolves
  // a real model at send time (and on every provider switch the stored model is
  // reset to ''). `??` won't catch '' (not nullish), so branch on it explicitly
  // to avoid rendering a blank chip label.
  const activeModelName = activeModel
    ? (models?.find((m) => m.id === activeModel)?.name ?? activeModel)
    : 'Auto'
  // Vision capability of the active model: true = supports images, false = does
  // NOT (image attachment is blocked below and flagged on the model chip),
  // undefined = unknown (allowed optimistically — if the model turns out to
  // reject the image, the send returns a CLEAR error; images are never silently
  // stripped and re-sent).
  const activeVision = models?.find((m) => m.id === activeModel)?.vision
  // The models the open menu actually lists: everything when the search box is
  // empty, otherwise a case-insensitive substring match on id + display name.
  const shownModels = ((): ModelInfo[] => {
    const all = models ?? []
    const q = modelQuery.trim().toLowerCase()
    if (!q) return all
    return all.filter((m) => `${m.id} ${m.name ?? ''}`.toLowerCase().includes(q))
  })()

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 192)}px`
  }, [value])

  // Revoke any object URLs on unmount so image previews don't leak memory.
  // Reads from a ref (kept in sync below) rather than closing over `attachments`
  // directly: with an empty dep array the cleanup would otherwise always see
  // the EMPTY array captured at mount, never revoking URLs for attachments
  // staged after mount — every image pasted/dropped into the composer and
  // never sent (e.g. the user navigates away instead) leaked its blob: URL for
  // the lifetime of the app.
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

  // Receive clipped regions from the embedded browser (same workspace) and
  // stage them: DOM context always (as text), the cropped image only when the
  // model can see (otherwise tell the user), then seed the prompt.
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

  // Load a previously-sent user message back into the composer (the "Edit" action
  // on a user message): restore its exact text and re-stage its images so it can
  // be modified and resent. Scoped to THIS workspace's composer.
  useEffect(() => {
    return composerSeed.on((seed) => {
      if (seed.workspace && seed.workspace !== workspace) return
      setValue(seed.text)
      if (seed.images && seed.images.length > 0) {
        setAttachments((prev) => [
          ...prev,
          ...seed.images!.map((dataUrl, i) => {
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
        ])
      }
      ref.current?.focus()
    })
  }, [workspace])

  /** Ramp a staged attachment's progress 0→100, then settle it into a chip. The
   *  bytes are read at send time, so this is purely tactile feedback that a
   *  drop/paste/pick landed — mirroring the app's other upload affordances. */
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
    // Vision guard: block image attachments on models that can't see them.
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

    // ── CLIENT-SIDE CAPS, mirroring the backend firewall ─────────────────────
    //
    // Staging was unbounded. Each file is held as a `File`, an object-URL blob AND
    // — once `FileReader.readAsDataURL` runs — a base64 string ~33% larger than the
    // original, all live at once in the renderer. Dropping a folder of photos onto
    // the composer allocated hundreds of megabytes before anything was sent, and
    // the backend's own caps (12 files / 16 MB image / 17 MB file / 200k text) only
    // applied at the IPC boundary — by which point the renderer had already paid
    // for everything, and the user's over-limit attachments were dropped SILENTLY.
    //
    // Enforcing the same numbers here means the limit is felt where the user can
    // act on it, and the memory is never allocated. `attachmentFirewall.ts` remains
    // authoritative — this is the same policy applied earlier, not a substitute.
    const room = MAX_ATTACHMENTS - attachments.length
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

    // Per-file size, against the cap that applies to THIS kind. Compared against
    // the pre-encode size with base64 overhead accounted for, so a file that would
    // be rejected at the boundary is rejected here for the same reason.
    const oversized: string[] = []
    const withinSize = withinCount.filter((f) => {
      const cap = f.type.startsWith('image/') ? MAX_IMAGE_DATA_URL : MAX_FILE_DATA_URL
      // base64 inflates by 4/3; the data-URL prefix is negligible next to the cap.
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

    // Running TOTAL across everything already staged, so many medium files cannot
    // add up to the same memory problem one huge file was stopped from causing.
    const stagedBytes = attachments.reduce((sum, a) => sum + (a.size ?? 0), 0)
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

  /**
   * Capture a large text paste as a compact attachment. The full text rides in
   * `prebuilt` (kind:'text'), so on send the AttachmentGateway inlines the
   * COMPLETE content into the prompt — the composer stays compact while the
   * model still receives everything. No upload animation (nothing read from disk).
   */
  const addPastedText = (text: string): void => {
    // Capped to the SAME `MAX_TEXT_CHARS` the backend applies, and the truncation is
    // stated. The gateway used to clamp this silently at the IPC boundary, so a user
    // who pasted a 2 MB log saw "Pasted text" attached, sent it, and the model
    // received the first 200k characters with no indication the rest was gone.
    const clipped = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text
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
        size: new Blob([clipped]).size,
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

  /**
   * Replace the annotated image IN THE COMPOSER only: swap its preview `url` to
   * the marked-up data URL and set `prebuilt` (which `readAttachment` prefers
   * over the underlying File), so the model receives the annotated image while
   * the original device file is never modified. The old blob: URL is revoked.
   */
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
    // Synchronous duplicate-submit guard (see submittingRef): a second Enter/
    // click in the same tick is ignored until this dispatch settles.
    if (submittingRef.current) return
    const text = value.trim()
    // Block sending while the agent is working — the user must let it finish or
    // press Stop first. Prevents accidentally interrupting/queuing a new task.
    if (busy) return
    if (!text && attachments.length === 0) return
    submittingRef.current = true
    // Sending ends the dictation session. Without this the mic stayed open after
    // Enter and the next utterance appended to an input the user had just
    // emptied — text arriving in a box they thought they had cleared. `reset()`
    // (not `stop()`) is right here: the message is already on its way, so there
    // is nothing left to refine and no commit to deliver.
    if (dictation.listening || dictation.refining) dictation.reset()
    dictationBase.current = ''
    // Remember the prompt (verbatim, before the box is cleared) so ↑ can recall
    // it — including multi-line and attachment-bearing sends.
    promptHistory.record(text)
    // Snapshot + clear staged attachments immediately for responsive UI, then
    // read them into transport payloads and dispatch alongside the text.
    const staged = attachments
    setValue('')
    if (staged.length > 0) {
      void Promise.all(staged.map(readAttachment))
        .then((read) => {
          const payload: ChatAttachment[] = []
          const unreadable: string[] = []
          read.forEach((a, i) => {
            if (a) payload.push(a)
            else unreadable.push(staged[i]?.name ?? 'a file')
          })
          // A file that could not be read (moved, deleted, permission) used to
          // be dropped without a word, and the agent answered as if it had it.
          if (unreadable.length > 0) {
            const what = unreadable.length === 1 ? unreadable[0] : `${unreadable.length} files`
            pushToast(
              payload.length > 0 || text
                ? `Couldn't read ${what} — sent without ${unreadable.length === 1 ? 'it' : 'them'}.`
                : `Couldn't read ${what} — nothing was sent.`,
              'error'
            )
          }
          // Nothing left to send: don't dispatch an empty turn.
          if (!text && payload.length === 0) return
          onSend(text, { webSearch: false, thinkMode: false }, payload)
        })
        .finally(() => {
          submittingRef.current = false
        })
      clearAttachments()
    } else {
      onSend(text, { webSearch: false, thinkMode: false })
      // Release on the next microtask so a same-tick double Enter is still
      // blocked, but the next genuine turn can send once `busy` clears.
      queueMicrotask(() => {
        submittingRef.current = false
      })
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // `isComposing` guards IME input (CJK, accented chars): pressing Enter to
    // commit a composition candidate must NOT send the message prematurely.
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      submit()
      return
    }
    // ↑/↓ recall previously sent prompts for THIS conversation. Caret-aware, so
    // it only takes over the arrows at the edges of the draft and leaves ordinary
    // multi-line cursor movement untouched (see usePromptHistory).
    if (!e.nativeEvent.isComposing && promptHistory.handleKeyDown(e, value, setValue)) return
  }

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files)
    if (files.length > 0) {
      e.preventDefault()
      addFiles(files)
      return
    }
    // A large text paste becomes a compact attachment instead of flooding the
    // input. Only the composer's VISUAL representation changes — the full text is
    // preserved and still sent to the model on submit.
    const text = e.clipboardData.getData('text/plain')
    if (text.length >= PASTE_ATTACH_THRESHOLD) {
      e.preventDefault()
      addPastedText(text)
    }
  }

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOver(false)
    if (e.dataTransfer.files.length > 0) addFiles(e.dataTransfer.files)
  }

  // LIVE FILL: mirror the growing transcript into the textarea while listening.
  // Gated on `listening` so the refined value written by `onCommit` (which lands
  // after the session ends) is not immediately overwritten by a stale render.
  useEffect(() => {
    if (!dictation.listening) return
    setValue(joinDictated(dictationBase.current, dictation.text))
  }, [dictation.listening, dictation.text])

  const toggleDictation = (): void => {
    if (dictation.listening) {
      dictation.stop()
      return
    }
    // Snapshot BEFORE starting so the first partial appends rather than clobbers.
    dictationBase.current = value
    dictation.start()
    ref.current?.focus()
  }

  /** The dictation session's state as a single word, or '' when idle.
   *  Worded in ONE place: the placeholder renders it for sighted users and the
   *  button's live region announces it, so the two can never disagree. */
  const dictationStatus = dictation.refining
    ? 'Cleaning up'
    : dictation.transcribing
      ? 'Transcribing'
      : dictation.listening
        ? 'Listening'
        : ''

  const empty = value.trim().length === 0

  return (
    <div
      className={`cdx-composer cdx-glow-field ${busy ? 'cdx-composer--busy' : ''} ${dragOver ? 'cdx-composer--drag' : ''} ${compact ? 'cdx-composer--compact' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
      onDragLeave={() => setDragOver(false)}
      onDrop={onDrop}
    >
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = '' }}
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

      {attachments.length > 0 && (
        <div className="cdx-composer__attachments" role="list" aria-label="Attachments">
          {attachments.map((a) =>
            a.isPaste ? (
              // Large paste → compact card (the full text is sent via `prebuilt`).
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
              // Staging/upload progress card — settles into the chip/thumb below
              // once the animation completes.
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
              // Image → smart-paste preview card: the thumbnail IS the label, with
              // a remove button overlaid at the corner (revealed on hover/focus).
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
              // Non-image file → glyph + name + remove.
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

      <div className="cdx-composer__input">
        <textarea
          ref={ref}
          className="cdx-composer__textarea"
          value={value}
          rows={1}
          /* Dictation outranks agent activity here. It describes what is
             happening to THIS box, it lasts seconds, and the agent's state has
             its own dedicated readout plus the stop button. The other order
             would suppress the dictation state entirely whenever the user
             dictates a follow-up while a turn is still running. */
          placeholder={
            dictationStatus
              ? `${dictationStatus}\u2026`
              : activity?.active
                ? `${activity.label}\u2026`
                : placeholder
          }
          onChange={(e) => {
            setValue(e.target.value)
            // Typing leaves history-navigation mode, so the next ↑ starts from
            // the newest prompt again instead of continuing an old walk.
            promptHistory.noteEdit()
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          aria-label="Message Codexa"
        />
      </div>

      {/* A capture failure used to be swallowed entirely (the old hook’s `error`
          was never rendered anywhere), so a denied or missing microphone looked
          exactly like a microphone that was listening and hearing nothing. */}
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

      <div className="cdx-composer__toolbar">
        <div className="cdx-composer__group">
          <Tooltip
            label={
              activeVision === false
                ? 'Attach a text file — this model can\u2019t see images'
                : 'Attach image or file'
            }
          >
            <button
              type="button"
              className="cdx-composer__add"
              onClick={() => fileRef.current?.click()}
              aria-label={
                activeVision === false
                  ? 'Attach a text file (this model cannot see images)'
                  : 'Attach image or file'
              }
            >
              <Plus size={16} />
            </button>
          </Tooltip>

          {models && onModelChange && (
            <div className="cdx-composer__picker">
              <button
                ref={modelBtnRef}
                type="button"
                className="cdx-composer__chip"
                onClick={toggleModel}
                aria-haspopup="listbox"
                aria-expanded={modelOpen}
              >
                <Cpu size={13} />
                <span className="cdx-composer__chip-text">{activeModelName}</span>
                {supportsReasoning && effort !== 'off' && (
                  <span className="cdx-composer__chip-effort" title={`Reasoning effort: ${effortLabel(effort)}`}>
                    {effortLabel(effort)}
                  </span>
                )}
                {activeVision === false && (
                  <span
                    className="cdx-composer__chip-novision"
                    title={'This model can\u2019t see images \u2014 you can attach text files only'}
                    role="img"
                    aria-label="No image support"
                  >
                    <EyeOff size={12} />
                  </span>
                )}
                <ChevronDown size={12} />
              </button>
              {modelOpen && createPortal(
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
                      // Keep clicks/keys inside the menu from bubbling to the
                      // outside-click / Escape handlers that close it.
                      onClick={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                      onChange={(e) => setModelQuery(e.target.value)}
                      style={{
                        width: '100%',
                        boxSizing: 'border-box',
                        padding: '7px 10px',
                        margin: '0 0 4px',
                        fontSize: 12,
                        color: 'inherit',
                        background: 'var(--cdx-surface-2, rgba(255,255,255,0.06))',
                        border: '1px solid var(--cdx-border, rgba(255,255,255,0.12))',
                        borderRadius: 6,
                        outline: 'none'
                      }}
                    />
                  )}
                  {models.length === 0 && (
                    <div
                      className="cdx-composer__menu-empty"
                      role="note"
                      style={{ padding: '10px 12px', fontSize: 12, lineHeight: 1.4, color: 'var(--cdx-text-muted, #8a8a8a)', maxWidth: 240 }}
                    >
                      No models available. Add your provider API key in Settings, then Refresh.
                    </div>
                  )}
                  {models.length > 0 && shownModels.length === 0 && (
                    <div
                      className="cdx-composer__menu-empty"
                      role="note"
                      style={{ padding: '10px 12px', fontSize: 12, lineHeight: 1.4, color: 'var(--cdx-text-muted, #8a8a8a)', maxWidth: 240 }}
                    >
                      No model matches “{modelQuery}”. Clear the search to see all {models.length}.
                    </div>
                  )}
                  {shownModels.map((m) => (
                    <button
                      key={m.id}
                      role="option"
                      aria-selected={m.id === activeModel}
                      className={`cdx-composer__menu-item ${m.id === activeModel ? 'active' : ''}`}
                      // Stay open after picking a model so the effort row below can
                      // be set in the same pass ("choose the model, then the effort").
                      onClick={() => onModelChange(m.id)}
                    >
                      <span className="cdx-composer__menu-name">{m.name}</span>
                      <span className="cdx-composer__menu-caps">
                        {modelCapabilities(m).map((cap) => (
                          <span key={cap} className={`cdx-composer__cap cdx-composer__cap--${cap}`} title={cap === 'thinking' ? 'reasoning / thinking' : cap === 'text' ? 'text input' : `${cap} input`}>
                            {cap}
                          </span>
                        ))}
                      </span>
                      {m.contextLength ? (
                        <span
                          className="cdx-composer__menu-meta"
                          title={m.contextInferred ? 'Estimated context window (not reported by the provider)' : 'Context window reported by the provider'}
                        >
                          {m.contextInferred ? '~' : ''}{Math.round(m.contextLength / 1000)}K
                        </span>
                      ) : null}
                    </button>
                  ))}

                  {/* Reasoning effort lives INSIDE the model menu: the two settings
                      belong together (effort is a property OF the chosen model, and
                      which levels exist depends on it), so picking a model and then
                      its effort is one flow instead of two separate chips. */}
                  {onEffortChange && supportsReasoning && efforts.length > 0 && (
                    <div className="cdx-composer__menu-section">
                      <span className="cdx-composer__menu-section-label">
                        <Gauge size={11} /> Reasoning effort
                      </span>
                      <div className="cdx-composer__effort-row">
                        {efforts.map((e) => (
                          <button
                            key={e}
                            type="button"
                            role="option"
                            aria-selected={e === effort}
                            className={`cdx-composer__effort-opt ${e === effort ? 'active' : ''}`}
                            onClick={() => { onEffortChange(e); setModelOpen(false) }}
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

          {(workspace === 'assistant' || workspace === 'code') && (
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
                {fullAccess ? <ShieldOff size={15} /> : <Shield size={15} />}
                <span className="cdx-composer__access-label">{fullAccess ? 'Full access' : 'Ask'}</span>
              </button>
            </Tooltip>
          )}
        </div>

        <div className="cdx-composer__spacer" />

        {onBrowser && (
          <Tooltip label="Open browser">
            <button
              type="button"
              className="cdx-composer__tool"
              onClick={onBrowser}
              aria-label="Open browser"
            >
              <PanelRight size={16} />
            </button>
          </Tooltip>
        )}

        {onWhiteboard && (
          <Tooltip label="Open whiteboard">
            <button
              type="button"
              className="cdx-composer__tool"
              onClick={onWhiteboard}
              aria-label="Open whiteboard"
            >
              <PenTool size={16} />
            </button>
          </Tooltip>
        )}

        {workspace && <ContextGauge workspace={workspace} />}

        {mic && (
          <Tooltip
            label={
              dictation.refining
                ? 'Cleaning up what you said…'
                : dictation.listening
                  ? 'Stop dictation'
                  : 'Dictate — speak, then click to stop'
            }
          >
            <button
              type="button"
              className={`cdx-composer__mic ${dictation.listening ? 'listening' : ''} ${
                dictation.refining ? 'refining' : ''
              }`}
              onClick={toggleDictation}
              disabled={dictation.refining}
              aria-label={dictation.listening ? 'Stop dictation' : 'Start dictation'}
              aria-pressed={dictation.listening}
            >
              {dictation.listening || dictation.refining ? (
                /* The rolling spokes indicator, in the mic glyph's own 16px box so
                   the button keeps its 32px tool footprint and opening the mic
                   never reflows the toolbar. It reads the same whether listening or
                   refining — both are "busy, tap to stop" — and the exact state is
                   spelled out in the placeholder + the live region below. */
                <Spokes size={16} />
              ) : (
                <Mic size={16} />
              )}
              {/* The state WORD is rendered in the placeholder (see `dictationStatus`),
                  not here. A screen reader still needs it announced, and an
                  `aria-live` placeholder change is not reliably spoken — so keep the
                  live region, just with no visual footprint. */}
              <span className="cdx-sr-only" role="status" aria-live="polite">
                {dictationStatus}
              </span>
            </button>
          </Tooltip>
        )}

        {busy ? (
          <button type="button" className="cdx-composer__send cdx-composer__send--stop" onClick={onCancel} aria-label="Stop">
            <Square size={13} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className="cdx-composer__send"
            onClick={submit}
            disabled={empty && attachments.length === 0}
            aria-label="Send"
          >
            <ArrowUp size={17} strokeWidth={2.4} />
          </button>
        )}
      </div>

      {marking && marking.url && (
        <ImageMarkerModal
          src={marking.url}
          name={marking.name}
          onClose={() => setMarkerFor(null)}
          onSave={(dataUrl) => applyAnnotation(marking.id, dataUrl)}
        />
      )}

      {previewPaste !== null && createPortal(
        <div
          className="cdx-paste-preview"
          role="dialog"
          aria-modal="true"
          aria-label="Pasted text preview"
          onClick={() => setPreviewPaste(null)}
        >
          <div className="cdx-paste-preview__panel" onClick={(e) => e.stopPropagation()}>
            <div className="cdx-paste-preview__head">
              <span className="cdx-paste-preview__title">
                Pasted text · {formatBytes(new Blob([previewPaste]).size)} · {countLines(previewPaste)} lines
              </span>
              <div className="cdx-paste-preview__actions">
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
                  {pasteCopied ? 'Copied \u2713' : 'Copy'}
                </button>
                <button
                  type="button"
                  className="cdx-paste-preview__btn"
                  onClick={() => setPreviewPaste(null)}
                  aria-label="Close preview"
                >
                  Close
                </button>
              </div>
            </div>
            <pre className="cdx-paste-preview__body">{previewPaste}</pre>
          </div>
        </div>,
        document.body
      )}

    </div>
  )
}
