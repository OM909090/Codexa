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
import { clipBus } from '../lib/clipBus'
import { attachmentReadPlan } from '../lib/attachmentPlan'
import { ImageMarkerModal } from './ImageMarkerModal'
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
}

/** Milliseconds the staging/upload progress animation runs before an attachment
 *  settles into its chip. Cosmetic — the bytes are read at send time — but it
 *  gives dropped/pasted files the same tactile "uploading" feedback the rest of
 *  the app uses. */
const UPLOAD_ANIM_MS = 700
const UPLOAD_STEP = 7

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
  onMic?: () => void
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
  /** Whether the mic is actively recording. */
  recording?: boolean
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
  onMic,
  /** Whether the mic is actively recording (for the mic button state). */
  recording = false,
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
  // Ask/Full-access toggle (owner surfaces only). Full = the agent acts without
  // approval prompts and outside the workspace jail for this workspace.
  const { full: fullAccess, toggle: toggleFullAccess } = useFullAccess(workspace)
  const [modelOpen, setModelOpen] = useState(false)
  // Fixed-position coordinates for the open picker menu. Using `position: fixed`
  // (anchored to the trigger's viewport rect) lets the dropdown escape the
  // compact toolbar's `overflow: hidden` — which is exactly why the code panel's
  // model/effort menus couldn't populate before.
  const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>(undefined)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [dragOver, setDragOver] = useState(false)
  // Id of the image attachment currently open in the fullscreen annotator (null = closed).
  const [markerFor, setMarkerFor] = useState<string | null>(null)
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
      if (next) setMenuStyle(menuPosFor(modelBtnRef.current))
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
    const staged: Attachment[] = accepted.map((f) => {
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
    // Snapshot + clear staged attachments immediately for responsive UI, then
    // read them into transport payloads and dispatch alongside the text.
    const staged = attachments
    setValue('')
    if (staged.length > 0) {
      void Promise.all(staged.map(readAttachment))
        .then((read) => {
          const payload = read.filter((a): a is ChatAttachment => a !== null)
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
    }
  }

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files)
    if (files.length > 0) {
      e.preventDefault()
      addFiles(files)
    }
  }

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOver(false)
    if (e.dataTransfer.files.length > 0) addFiles(e.dataTransfer.files)
  }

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
            a.uploading ? (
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
          placeholder={activity?.active ? `${activity.label}\u2026` : placeholder}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          aria-label="Message Codexa"
        />
      </div>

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
                  {models.length === 0 && (
                    <div
                      className="cdx-composer__menu-empty"
                      role="note"
                      style={{ padding: '10px 12px', fontSize: 12, lineHeight: 1.4, color: 'var(--cdx-text-muted, #8a8a8a)', maxWidth: 240 }}
                    >
                      No models available. Add your provider API key in Settings, then Refresh.
                    </div>
                  )}
                  {models.map((m) => (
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

          {(workspace === 'assistant' || workspace === 'code' || workspace === 'studio') && (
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

        {onMic && (
          <Tooltip label={recording ? 'Stop recording' : 'Voice input'}>
            <button
              type="button"
              className={`cdx-composer__tool ${recording ? 'recording' : ''}`}
              onClick={onMic}
              aria-label={recording ? 'Stop recording' : 'Voice input'}
              aria-pressed={recording}
            >
              <Mic size={16} />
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

    </div>
  )
}
