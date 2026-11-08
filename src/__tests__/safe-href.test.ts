import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sanitizeHref, isSafeHref, sanitizeImageSrc, isSafeImageSrc } from '../shared/href'

/**
 * URL SCHEME FILTERING IS A RENDERER-SIDE OBLIGATION IN ELECTRON
 * ─────────────────────────────────────────────────────────────
 * `lockdown.ts` intercepts `will-navigate` for every non-app URL and routes it to
 * `shell.openExternal`, so a normal `https:` link can never replace the app
 * window. That interception does NOT fire for `javascript:` — those URLs execute
 * in the page, and this page holds the `window.codexa` IPC bridge. So a single
 * `[click](javascript:...)` in a streamed reply, a retrieved web page, a shared
 * shared document or a previewed file reached the whole IPC surface.
 *
 * The backend strips `javascript:` from STORED markdown and has a test pinning
 * it, which is why the gap survived: every dangerous path in practice is content
 * that never passes through the store.
 *
 * These cases are the evasions a scheme check has to survive, not just the
 * literal `javascript:` prefix.
 */

describe('sanitizeHref — allows the three navigable schemes', () => {
  for (const url of [
    'https://example.com/a?b=c#d',
    'http://example.com',
    'HTTPS://EXAMPLE.COM',
    'mailto:someone@example.com',
    'mailto:a@b.c?subject=hi'
  ]) {
    it(`allows ${url}`, () => {
      expect(sanitizeHref(url)).toBe(url)
    })
  }

  it('allows fragment and path-relative links (they cannot change origin)', () => {
    for (const url of ['#section', '/docs/a', './rel', '../up', 'plain/relative.md', 'file.txt']) {
      expect(sanitizeHref(url), url).toBe(url)
    }
  })

  it('preserves the original string, not a re-serialized URL', () => {
    // Re-serializing through `new URL()` would normalize away trailing dots,
    // default ports and case — enough to break an anchor a user pasted.
    expect(sanitizeHref('https://Example.com:443/A%20b')).toBe('https://Example.com:443/A%20b')
  })
})

describe('sanitizeHref — refuses script-bearing and local schemes', () => {
  const dangerous = [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'file:///etc/passwd',
    'file://C:/Windows/win.ini',
    'blob:https://example.com/uuid',
    'about:blank',
    'chrome://settings',
    'devtools://devtools/bundled/inspector.html',
    'ws://localhost:9229',
    'wss://localhost:9229'
  ]

  for (const url of dangerous) {
    it(`refuses ${url.slice(0, 42)}`, () => {
      expect(sanitizeHref(url), url).toBeNull()
      expect(isSafeHref(url)).toBe(false)
    })
  }

  it('refuses whitespace-obfuscated javascript: (the classic three)', () => {
    // Browsers ignore ASCII whitespace INSIDE a scheme, so all of these execute
    // while a naive `startsWith('javascript:')` check passes them through.
    for (const url of [
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'java\rscript:alert(1)',
      ' javascript:alert(1)',
      '\u0001javascript:alert(1)',
      'java\u0000script:alert(1)',
      '\u200bjavascript:alert(1)',
      '\ufeffjavascript:alert(1)'
    ]) {
      expect(sanitizeHref(url), JSON.stringify(url)).toBeNull()
    }
  })

  it('refuses protocol-relative URLs', () => {
    // `//evil.com` inherits the page scheme and reads as a path at a glance.
    expect(sanitizeHref('//evil.com/x')).toBeNull()
    expect(sanitizeHref('\\\\evil.com\\x')).toBeNull()
  })

  it('refuses an unknown scheme rather than assuming it is relative', () => {
    for (const url of ['gopher://x', 'ftp://x', 'tel:+1', 'sms:+1', 'intent://x', 'codexa://x']) {
      expect(sanitizeHref(url), url).toBeNull()
    }
  })

  it('refuses non-strings, empty and whitespace-only input', () => {
    for (const bad of [undefined, null, 42, {}, [], '', '   ', '\n']) {
      expect(sanitizeHref(bad), String(bad)).toBeNull()
    }
  })
})

describe('sanitizeImageSrc — raster data URLs and remote http(s) only', () => {
  it('allows raster data URLs', () => {
    for (const src of [
      'data:image/png;base64,iVBORw0KG',
      'data:image/jpeg;base64,/9j/4AAQ',
      'data:image/gif;base64,R0lGOD',
      'data:image/webp;base64,UklGR',
      'data:image/avif;base64,AAAA'
    ]) {
      expect(sanitizeImageSrc(src), src).toBe(src)
    }
  })

  it('REFUSES data:image/svg+xml — SVG carries script', () => {
    // The one place the app renders model SVG (ArtifactPane) runs it through
    // DOMPurify first and deliberately does not use this helper.
    expect(sanitizeImageSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull()
    expect(sanitizeImageSrc('data:image/svg+xml,<svg onload=alert(1)>')).toBeNull()
  })

  it('refuses non-image data URLs', () => {
    expect(sanitizeImageSrc('data:text/html;base64,PHNjcmlwdD4=')).toBeNull()
    expect(sanitizeImageSrc('data:application/javascript,alert(1)')).toBeNull()
  })

  it('allows remote http(s) images', () => {
    expect(sanitizeImageSrc('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png')
  })

  it('refuses file: images (an existence oracle, and an exfil channel)', () => {
    expect(sanitizeImageSrc('file:///home/me/.ssh/id_rsa')).toBeNull()
    expect(isSafeImageSrc('file:///etc/passwd')).toBe(false)
  })

  it('refuses javascript: and protocol-relative image sources', () => {
    expect(sanitizeImageSrc('javascript:alert(1)')).toBeNull()
    expect(sanitizeImageSrc('//tracker.example/x.png')).toBeNull()
  })
})

/**
 * Structural guard: every surface that renders untrusted Markdown must go through
 * `SafeMarkdown`. A new pane that reaches for `<ReactMarkdown>` directly gets the
 * old unhardened behaviour back, and nothing else would notice — this is the check
 * that notices.
 */
describe('no renderer surface bypasses SafeMarkdown', () => {
  const RENDERER = join(__dirname, '..', 'renderer')

  it('only SafeMarkdown.tsx imports react-markdown', () => {
    const offenders: string[] = []
    for (const file of walk(RENDERER)) {
      if (file.endsWith('SafeMarkdown.tsx')) continue
      const src = readFileSync(file, 'utf8')
      if (/from ['"]react-markdown['"]/.test(src)) offenders.push(file.slice(RENDERER.length + 1))
    }
    expect(offenders, 'these files render Markdown without the scheme allowlist').toEqual([])
  })
})

function walk(dir: string): string[] {
  const { readdirSync, statSync } = require('node:fs') as typeof import('node:fs')
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (/\.tsx?$/.test(entry)) out.push(full)
  }
  return out
}
