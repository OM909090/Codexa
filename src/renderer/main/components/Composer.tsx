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
import { Globe, Mic, Plus, ArrowUp, Square, ChevronDown, Cpu, Gauge, X, Image as ImageIcon, FileText, PanelRight } from 'lucide-react'
import type { ModelInfo, ChatAttachment } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import type { ReasoningEffort } from '@shared/settings'
import { Tooltip } from './Tooltip'
import { ContextGauge } from './ContextGauge'
import { pushToast } from './Toast'
import { clipBus } from '../lib/clipBus'
import { openImage } from '../lib/imageViewer'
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
}

/** Read one staged file into the IPC attachment payload (image → data URL). */
function readAttachment(a: Attachment): Promise<ChatAttachment | null> {
  if (a.prebuilt) return Promise.resolve(a.prebuilt)
  const file = a.file
  if (!file) return Promise.resolve(null)
  return new Promise((resolve) => {
    if (a.isImage) {
      const reader = new FileReader()
      reader.onload = () =>
        resolve({ name: a.name, mime: file.type || 'image/png', kind: 'image', dataUrl: String(reader.result) })
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(file)
    } else {
      file
        .text()
        .then((text) => resolve({ name: a.name, mime: file.type || 'text/plain', kind: 'text', text }))
        .catch(() => resolve(null))
    }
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
  onBrowser
}: ComposerProps) {
  const [value, setValue] = useState('')
  const [web, setWeb] = useState(false)
  const [modelOpen, setModelOpen] = useState(false)
  const [effortOpen, setEffortOpen] = useState(false)
  // Fixed-position coordinates for the open picker menu. Using `position: fixed`
  // (anchored to the trigger's viewport rect) lets the dropdown escape the
  // compact toolbar's `overflow: hidden` — which is exactly why the code panel's
  // model/effort menus couldn't populate before.
  const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>(undefined)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [dragOver, setDragOver] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const modelBtnRef = useRef<HTMLButtonElement>(null)
  const effortBtnRef = useRef<HTMLButtonElement>(null)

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
    setEffortOpen(false)
    setModelOpen((v) => {
      const next = !v
      if (next) setMenuStyle(menuPosFor(modelBtnRef.current))
      return next
    })
  }
  const toggleEffort = (): void => {
    setModelOpen(false)
    setEffortOpen((v) => {
      const next = !v
      if (next) setMenuStyle(menuPosFor(effortBtnRef.current))
      return next
    })
  }

  // Close any open picker on outside-click, Escape, or viewport change (a fixed
  // menu's anchored coords go stale on scroll/resize).
  useEffect(() => {
    if (!modelOpen && !effortOpen) return
    const close = (): void => { setModelOpen(false); setEffortOpen(false) }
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
  }, [modelOpen, effortOpen])

  const activeModelName =
    models?.find((m) => m.id === activeModel)?.name ?? activeModel ?? 'Model'
  // Vision capability of the active model: true = supports images, false = does
  // not, undefined = unknown (allow; the provider strips + retries if needed).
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
  useEffect(() => {
    return () => {
      for (const a of attachmentsRef.current) if (a.url?.startsWith('blob:')) URL.revokeObjectURL(a.url)
    }
  }, [])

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
    setAttachments((prev) => [
      ...prev,
      ...accepted.map((f) => {
        const isImage = f.type.startsWith('image/')
        return {
          id: `${f.name}-${f.size}-${Math.random().toString(36).slice(2, 8)}`,
          name: f.name,
          isImage,
          file: f,
          url: isImage ? URL.createObjectURL(f) : undefined
        }
      })
    ])
  }

  const removeAttachment = (id: string) => {
    setAttachments((prev) => {
      const found = prev.find((a) => a.id === id)
      if (found?.url?.startsWith('blob:')) URL.revokeObjectURL(found.url)
      return prev.filter((a) => a.id !== id)
    })
  }

  const clearAttachments = () => {
    setAttachments((prev) => {
      for (const a of prev) if (a.url?.startsWith('blob:')) URL.revokeObjectURL(a.url)
      return []
    })
  }

  const submit = () => {
    const text = value.trim()
    // Block sending while the agent is working — the user must let it finish or
    // press Stop first. Prevents accidentally interrupting/queuing a new task.
    if (busy) return
    if (!text && attachments.length === 0) return
    // Snapshot + clear staged attachments immediately for responsive UI, then
    // read them into transport payloads and dispatch alongside the text.
    const staged = attachments
    setValue('')
    if (staged.length > 0) {
      void Promise.all(staged.map(readAttachment)).then((read) => {
        const payload = read.filter((a): a is ChatAttachment => a !== null)
        onSend(text, { webSearch: web, thinkMode: false }, payload)
      })
      clearAttachments()
    } else {
      onSend(text, { webSearch: web, thinkMode: false })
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

      {attachments.length > 0 && (
        <div className="cdx-composer__attachments" role="list" aria-label="Attachments">
          {attachments.map((a) =>
            a.isImage && a.url ? (
              // Image → smart-paste preview card: the thumbnail IS the label, with
              // a remove button overlaid at the corner (revealed on hover/focus).
              <div key={a.id} className="cdx-composer__thumb-card" role="listitem">
                <img
                  className="cdx-composer__thumb-img"
                  src={a.url}
                  alt={a.name}
                  title={a.name}
                  onClick={() => a.url && openImage(a.url)}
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
          placeholder={busy ? 'Agent is working… press Stop to interrupt' : placeholder}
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
          <Tooltip label="Attach image or file">
            <button
              type="button"
              className="cdx-composer__add"
              onClick={() => fileRef.current?.click()}
              aria-label="Attach image or file"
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
                <ChevronDown size={12} />
              </button>
              {modelOpen && createPortal(
                <div className="cdx-composer__menu" role="listbox" style={menuStyle}>
                  {models.map((m) => (
                    <button
                      key={m.id}
                      role="option"
                      aria-selected={m.id === activeModel}
                      className={`cdx-composer__menu-item ${m.id === activeModel ? 'active' : ''}`}
                      onClick={() => { onModelChange(m.id); setModelOpen(false) }}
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
                </div>,
                document.body
              )}
            </div>
          )}

          {onEffortChange && supportsReasoning && (
            <div className="cdx-composer__picker">
              <button
                ref={effortBtnRef}
                type="button"
                className={`cdx-composer__chip ${effort !== 'off' ? 'active' : ''}`}
                onClick={toggleEffort}
                aria-haspopup="listbox"
                aria-expanded={effortOpen}
                title="Reasoning effort level"
              >
                <Gauge size={13} />
                <span className="cdx-composer__chip-text">{effort === 'off' ? 'Effort' : `Effort: ${effortLabel(effort)}`}</span>
                <ChevronDown size={12} />
              </button>
              {effortOpen && createPortal(
                <div className="cdx-composer__menu" role="listbox" style={menuStyle}>
                  {efforts.map((e) => (
                    <button
                      key={e}
                      role="option"
                      aria-selected={e === effort}
                      className={`cdx-composer__menu-item ${e === effort ? 'active' : ''}`}
                      onClick={() => { onEffortChange(e); setEffortOpen(false) }}
                    >
                      <span className="cdx-composer__menu-name">{effortLabel(e)}</span>
                    </button>
                  ))}
                </div>,
                document.body
              )}
            </div>
          )}

          <Tooltip label="Web search">
            <button
              type="button"
              className={`cdx-composer__tool ${web ? 'active' : ''}`}
              aria-pressed={web}
              onClick={() => setWeb((v) => !v)}
            >
              <Globe size={16} />
            </button>
          </Tooltip>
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

    </div>
  )
}
