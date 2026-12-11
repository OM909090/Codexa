import ReactMarkdown, { type Components } from 'react-markdown'
import { Children, cloneElement, isValidElement, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { FileText } from 'lucide-react'
import remarkGfm from 'remark-gfm'
import { sanitizeHref, sanitizeImageSrc } from '@shared/href'
import { swallow } from '@shared/swallow'
import {
  parseInlineFileRef,
  parseMarkdownFileHref,
  splitTextWithFileLinks,
  type ParsedFileRef
} from '../lib/fileLinkParser'
import './SafeMarkdown.css'

/**
 * The ONE Markdown renderer for model- and file-authored content.
 *
 * Security invariants:
 *   1. `urlTransform` filters every URL before any component sees it —
 *      `javascript:`, `data:`, `vbscript:` etc. are always stripped to `''`.
 *   2. Local workspace file links are routed through an explicit sentinel
 *      (`codexa-file:`) ONLY when `onOpenFile` is provided, and always render as
 *      an interactive `<button>` calling `onOpenFile(path, line)` — NEVER as an
 *      `<a href="file://...">` or arbitrary scheme navigation.
 *   3. Inline code tokens and plain-text file paths/names (e.g. `src/App.tsx:42`,
 *      `report.pdf`) are also promoted to clickable file-viewer buttons when
 *      `onOpenFile` is wired, shared across Code, Assistant, WhatsApp & Telegram.
 */

const FILE_LINK_PREFIX = 'codexa-file:'

function makeUrlTransform(allowFileLinks: boolean) {
  return function urlTransform(url: string, key: string): string {
    if (key === 'src') {
      return sanitizeImageSrc(url) ?? ''
    }
    const safeWeb = sanitizeHref(url)
    if (safeWeb) return safeWeb
    if (allowFileLinks && parseMarkdownFileHref(url)) {
      return `${FILE_LINK_PREFIX}${encodeURIComponent(url)}`
    }
    return ''
  }
}

function SafeImg({ src, alt }: { src: string; alt?: string }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    setFailed(false)
  }, [src])
  if (failed) {
    return (
      <span className="cdx-md__deadimg" title="Image failed to load">
        {alt || '[image]'} (failed to load)
      </span>
    )
  }
  return (
    <img
      key={src}
      src={src}
      alt={alt ?? ''}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      className="cdx-md__img"
      onError={() => setFailed(true)}
    />
  )
}

function FileLinkButton({
  fileRef,
  label,
  codeStyle,
  onOpenFile
}: {
  fileRef: ParsedFileRef
  label?: ReactNode
  codeStyle?: boolean
  onOpenFile: (path: string, line?: number) => void
}) {
  const title = `Open ${fileRef.path}${fileRef.line ? `:${fileRef.line}` : ''}`
  return (
    <button
      type="button"
      className={`cdx-md__filelink${codeStyle ? ' cdx-md__filelink--code' : ''}`}
      title={title}
      onClick={(e) => {
        e.stopPropagation()
        onOpenFile(fileRef.path, fileRef.line)
      }}
    >
      <FileText size={11} className="cdx-md__filelink-ic" aria-hidden="true" />
      <span>{label ?? fileRef.label}</span>
    </button>
  )
}

/**
 * Walk plain text children of prose elements (`p`, `li`, `td`, `th`, `strong`, `em`)
 * and turn detected file paths/names into clickable file-viewer buttons.
 */
function linkifyNode(node: ReactNode, onOpenFile: (path: string, line?: number) => void): ReactNode {
  if (typeof node === 'string') {
    const segs = splitTextWithFileLinks(node)
    if (segs.length === 0) return node
    if (segs.length === 1 && segs[0]?.type === 'text') return node
    return segs.map((seg, idx) =>
      seg.type === 'text' ? (
        seg.value
      ) : (
        <FileLinkButton key={`fl-${idx}-${seg.ref.path}`} fileRef={seg.ref} onOpenFile={onOpenFile} />
      )
    )
  }
  if (Array.isArray(node)) {
    return Children.map(node, (child) => linkifyNode(child, onOpenFile))
  }
  // Never recurse into existing links, buttons, code blocks, or custom components.
  if (isValidElement<{ children?: ReactNode }>(node) && typeof node.type === 'string') {
    if (node.type === 'a' || node.type === 'button' || node.type === 'code' || node.type === 'pre') {
      return node
    }
    if (node.props && node.props.children !== undefined) {
      return cloneElement(node, undefined, linkifyNode(node.props.children, onOpenFile))
    }
  }
  return node
}

function createComponents(onOpenFile?: (path: string, line?: number) => void): Components {
  const base: Components = {
    a: ({ href, children, ...rest }) => {
      if (onOpenFile && href && href.startsWith(FILE_LINK_PREFIX)) {
        const rawTarget = (() => {
          try {
            return decodeURIComponent(href.slice(FILE_LINK_PREFIX.length))
          } catch (err) {
            swallow(err, 'ui.markdown_decode_file_href_failed', {}, 'warn')
            return href.slice(FILE_LINK_PREFIX.length)
          }
        })()
        const fileRef = parseMarkdownFileHref(rawTarget)
        if (fileRef) {
          return <FileLinkButton fileRef={fileRef} label={children} onOpenFile={onOpenFile} />
        }
      }
      const safe = sanitizeHref(href)
      if (!safe) {
        return (
          <span className="cdx-md__deadlink" title="Link removed: unsupported or unsafe URL scheme">
            {children}
          </span>
        )
      }
      return (
        <a {...rest} href={safe} title={safe} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      )
    },
    img: ({ src, alt, ...rest }) => {
      const safe = sanitizeImageSrc(src)
      if (!safe) {
        return <span className="cdx-md__deadimg" title="Image removed: unsupported or unsafe source">{alt || '[image]'}</span>
      }
      void rest
      return <SafeImg src={safe} alt={alt} />
    }
  }

  if (!onOpenFile) return base

  return {
    ...base,
    code: ({ className, children, ...rest }) => {
      // Fenced code blocks carry a `language-*` class or multi-line content; leave them untouched.
      const text = typeof children === 'string'
        ? children
        : Array.isArray(children) && children.every((c) => typeof c === 'string')
          ? children.join('')
          : null
      if (!className && text && !text.includes('\n')) {
        const fileRef = parseInlineFileRef(text)
        if (fileRef) {
          return <FileLinkButton fileRef={fileRef} label={text} codeStyle onOpenFile={onOpenFile} />
        }
      }
      return (
        <code {...rest} className={className}>
          {children}
        </code>
      )
    },
    p: ({ children, ...rest }) => <p {...rest}>{linkifyNode(children, onOpenFile)}</p>,
    li: ({ children, ...rest }) => <li {...rest}>{linkifyNode(children, onOpenFile)}</li>,
    td: ({ children, ...rest }) => <td {...rest}>{linkifyNode(children, onOpenFile)}</td>,
    th: ({ children, ...rest }) => <th {...rest}>{linkifyNode(children, onOpenFile)}</th>
  }
}

const DEFAULT_COMPONENTS = createComponents(undefined)
const DEFAULT_URL_TRANSFORM = makeUrlTransform(false)
const FILE_URL_TRANSFORM = makeUrlTransform(true)
const REMARK_PLUGINS = [remarkGfm]

export interface SafeMarkdownProps {
  children: string
  /** Extra class on the wrapper so each surface keeps its own typography. */
  className?: string
  /** When set, file paths/names and markdown file links open directly in the viewer/editor. */
  onOpenFile?: (path: string, line?: number) => void
}

/** Render untrusted Markdown with link + image hardening and clickable file links. */
export const SafeMarkdown = memo(function SafeMarkdown({ children, className, onOpenFile }: SafeMarkdownProps) {
  const onOpenFileRef = useRef(onOpenFile)
  onOpenFileRef.current = onOpenFile
  const hasFileHandler = Boolean(onOpenFile)
  const stableOpenFile = useCallback((path: string, line?: number) => {
    onOpenFileRef.current?.(path, line)
  }, [])
  const components = useMemo(
    () => (hasFileHandler ? createComponents(stableOpenFile) : DEFAULT_COMPONENTS),
    [hasFileHandler, stableOpenFile]
  )
  const urlTransform = hasFileHandler ? FILE_URL_TRANSFORM : DEFAULT_URL_TRANSFORM
  return (
    <div className={className}>
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} urlTransform={urlTransform} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  )
})
