import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { getSharedPage, cleanupSharedBrowser } from '../browserShared'
import type { ToolDefinition } from '../../types'

function isPrivateIP(ip: string): boolean {
  if (ip === '0.0.0.0') return true
  if (ip.startsWith('127.')) return true
  if (ip === '::1') return true
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true
  if (/^fe[89ab]/.test(ip)) return true
  if (ip.startsWith('10.')) return true
  if (ip.startsWith('192.168.')) return true
  if (ip.startsWith('169.254.')) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true
  if (ip.startsWith('100.')) {
    const second = parseInt(ip.split('.')[1] ?? '0', 10)
    if (second >= 64 && second <= 127) return true
  }
  return false
}

async function isPrivateURL(url: string): Promise<boolean> {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true
    const h = parsed.hostname
    if (isIP(h)) return isPrivateIP(h)
    const addresses = await lookup(h, { all: true })
    return addresses.some((addr) => isPrivateIP(addr.address))
  } catch {
    return false
  }
}

/**
 * Web UI/UX Inspector tools. The user opens a web page inside the embedded
 * preview (Code workspace → Inspector), clicks any element, and the agent can
 * inspect/edit that element by source-file coordinates (for component
 * frameworks) or by CSS selector (for plain HTML).
 *
 * Text-first design: every tool returns a small, structured text payload
 * the LLM can reason about (tag/classes/file/line/computed styles). We never
 * rely on screenshots to do the reasoning — vision is only used to confirm
 * the agent's edits visually at the end.
 */

export { cleanupSharedBrowser as cleanupInspectorBrowser }

export function createWebInspectorTools(): ToolDefinition[] {
  const inspect: ToolDefinition = {
    name: 'web_inspect_element',
    description:
      'Inspect a DOM element on a web page. Input: a CSS selector (preferred) and a ' +
      'URL (the page must already be navigated to via browser_navigate). ' +
      'Output: tag, classes, id, attributes, ancestor chain (max 6), and key computed ' +
      'styles (color, background, font-size, padding, border, display). For component ' +
      'frameworks that expose `data-codexa-source`, returns the source file:line. ' +
      'For everything else, returns the selector + URL so the agent can open it in the editor.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Page URL (must match the page already navigated to)' },
        selector: { type: 'string', description: 'CSS selector of the element to inspect' }
      },
      required: ['url', 'selector']
    },
    timeoutMs: 15_000,
    async execute(input) {
      try {
        const p = await getSharedPage()
        const url = String(input.url ?? '')
        const selector = String(input.selector ?? '')
        if (p.url() !== url) {
          if (await isPrivateURL(url)) {
            return { text: 'Error: private/internal URLs are blocked', isError: true }
          }
          await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 10_000 })
        }
        const handle = await p.locator(selector).first()
        if ((await handle.count()) === 0) {
          return { text: `web_inspect_element: no element matched "${selector}" on ${url}`, isError: true }
        }
        const data = await handle.evaluate((el) => {
          const chain: string[] = []
          let n: Element | null = el
          for (let i = 0; i < 6 && n; i++) {
            chain.push(n.tagName.toLowerCase() + (n.id ? `#${n.id}` : '') + (n.className && typeof n.className === 'string' ? `.${n.className.trim().split(/\s+/).join('.')}` : ''))
            n = n.parentElement
          }
          const cs = window.getComputedStyle(el as Element)
          return {
            tag: el.tagName.toLowerCase(),
            id: (el as HTMLElement).id || null,
            classes: typeof el.className === 'string' ? el.className.trim() : '',
            text: (el.textContent ?? '').trim().slice(0, 240),
            attrs: Object.fromEntries(Array.from(el.attributes).map((a) => [a.name, a.value])),
            source: el.getAttribute('data-codexa-source'),
            chain,
            styles: {
              color: cs.color,
              background: cs.backgroundColor,
              fontSize: cs.fontSize,
              fontWeight: cs.fontWeight,
              padding: cs.padding,
              margin: cs.margin,
              border: cs.border,
              display: cs.display,
              borderRadius: cs.borderRadius
            }
          }
        })
        const lines: string[] = []
        lines.push(`Element: ${data.tag}${data.id ? `#${data.id}` : ''}${data.classes ? '.' + data.classes.split(/\s+/).join('.') : ''}`)
        lines.push(`Selector: ${selector}`)
        lines.push(`URL: ${url}`)
        if (data.text) lines.push(`Text: ${JSON.stringify(data.text)}`)
        if (data.source) lines.push(`Source: ${data.source}`)
        lines.push('Ancestors:')
        for (const a of data.chain) lines.push(`  ${a}`)
        lines.push('Computed styles:')
        for (const [k, v] of Object.entries(data.styles)) lines.push(`  ${k}: ${v}`)
        if (Object.keys(data.attrs).length > 0) {
          lines.push('Attributes:')
          for (const [k, v] of Object.entries(data.attrs)) lines.push(`  ${k}=${JSON.stringify(v)}`)
        }
        return { text: lines.join('\n') }
      } catch (e) {
        return { text: `web_inspect_element failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const screenshotElement: ToolDefinition = {
    name: 'web_screenshot_element',
    description:
      'Capture a screenshot of a single DOM element. Output: "Screenshot saved (WxH)". ' +
      'The image is shown in the UI. Use sparingly — most inspection is text-only.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Page URL' },
        selector: { type: 'string', description: 'CSS selector of the element to screenshot' }
      },
      required: ['url', 'selector']
    },
    timeoutMs: 15_000,
    async execute(input) {
      try {
        const p = await getSharedPage()
        const url = String(input.url ?? '')
        const selector = String(input.selector ?? '')
        if (p.url() !== url) {
          if (await isPrivateURL(url)) {
            return { text: 'Error: private/internal URLs are blocked', isError: true }
          }
          await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 10_000 })
        }
        const handle = await p.locator(selector).first()
        if ((await handle.count()) === 0) return { text: `No element matched ${selector}`, isError: true }
        const buf = await handle.screenshot({ type: 'png' })
        return { text: `Screenshot captured (${buf.length}B)`, images: [buf.toString('base64')] }
      } catch (e) {
        return { text: `Screenshot failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const editCss: ToolDefinition = {
    name: 'web_edit_css',
    description:
      'Inject or update a CSS rule on the current page so the user can preview a ' +
      'change before the agent commits it to source. Output: "Applied rule <selector> ' +
      '{ ... }". This is ephemeral (in-memory stylesheet) — use apply_patch or edit_file ' +
      'to make it permanent in the source CSS file.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Page URL' },
        selector: { type: 'string', description: 'CSS selector to add/update' },
        declarations: { type: 'string', description: 'CSS declarations block, e.g. "color: red; padding: 8px;"' }
      },
      required: ['url', 'selector', 'declarations']
    },
    timeoutMs: 10_000,
    async execute(input) {
      try {
        const p = await getSharedPage()
        const url = String(input.url ?? '')
        if (p.url() !== url) {
          if (await isPrivateURL(url)) {
            return { text: 'Error: private/internal URLs are blocked', isError: true }
          }
          await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 10_000 })
        }
        const selector = String(input.selector ?? '')
        const decls = String(input.declarations ?? '')
        const css = `${selector} { ${decls} }`
        // V9: Block CSS injection vectors — url(), @import, expression(),
        // behavior (IE HTA), -moz-binding (old Firefox XBL) (case-insensitive)
        if (/url\s*\(/i.test(css) || /@import\b/i.test(css) || /expression\s*\(/i.test(css) || /\bbehavior\s*:/i.test(css) || /-moz-binding\s*:/i.test(css)) {
          return { text: 'Error: CSS contains blocked patterns (url(), @import, expression(), behavior, -moz-binding). These are not allowed for security reasons.', isError: true }
        }
        await p.addStyleTag({ content: css })
        return { text: `Applied rule ${css}` }
      } catch (e) {
        return { text: `web_edit_css failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  // C-1: web_evaluate (arbitrary JS via new Function) is REMOVED. Replaced
  // by two safe tools below — no eval, no expression language.

  const queryDom: ToolDefinition = {
    name: 'web_query_dom',
    description:
      'Read a DOM element\'s textContent or a named attribute (no JS eval). ' +
      'Output: the matched element\'s text (truncated to 4000 chars) or the ' +
      'attribute value. Use this to inspect rendered DOM without executing code.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Page URL (must match the page already navigated to)' },
        selector: { type: 'string', description: 'CSS selector of the element to read' },
        attribute: { type: 'string', description: 'Optional attribute name to read instead of textContent' }
      },
      required: ['url', 'selector']
    },
    timeoutMs: 10_000,
    async execute(input) {
      try {
        const p = await getSharedPage()
        const url = String(input.url ?? '')
        const selector = String(input.selector ?? '')
        const attr = input.attribute != null ? String(input.attribute) : null
        if (!selector) return { text: 'Error: selector is required', isError: true }
        if (attr != null && !/^[a-zA-Z][a-zA-Z0-9_\-:.]*$/.test(attr)) {
          return { text: `Error: attribute name must match /^[a-zA-Z][a-zA-Z0-9_\\-:.]*$/`, isError: true }
        }
        if (p.url() !== url) {
          if (await isPrivateURL(url)) {
            return { text: 'Error: private/internal URLs are blocked', isError: true }
          }
          await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 10_000 })
        }
        const handle = p.locator(selector).first()
        if ((await handle.count()) === 0) {
          return { text: `web_query_dom: no element matched "${selector}" on ${url}`, isError: true }
        }
        const value = attr != null
          ? await handle.getAttribute(attr)
          : ((await handle.textContent()) ?? '').trim()
        if (value == null) return { text: `(attribute ${attr} not present)`, isError: true }
        const out = attr != null ? value : (value as string).slice(0, 4000)
        return { text: out }
      } catch (e) {
        return { text: `web_query_dom failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const queryState: ToolDefinition = {
    name: 'web_query_state',
    description:
      'Read a single data-* attribute from a DOM element (no JS eval). ' +
      'Useful for component frameworks that expose source location via ' +
      'data-codexa-source or similar. The dataKey must match ' +
      '/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Page URL' },
        selector: { type: 'string', description: 'CSS selector of the element to inspect' },
        dataKey: { type: 'string', description: 'data-* key without the "data-" prefix, e.g. "codexa-source"' }
      },
      required: ['url', 'selector', 'dataKey']
    },
    timeoutMs: 10_000,
    async execute(input) {
      try {
        const p = await getSharedPage()
        const url = String(input.url ?? '')
        const selector = String(input.selector ?? '')
        const dataKey = String(input.dataKey ?? '')
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(dataKey)) {
          return { text: 'Error: dataKey must match /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/', isError: true }
        }
        if (p.url() !== url) {
          if (await isPrivateURL(url)) {
            return { text: 'Error: private/internal URLs are blocked', isError: true }
          }
          await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 10_000 })
        }
        const handle = p.locator(selector).first()
        if ((await handle.count()) === 0) {
          return { text: `web_query_state: no element matched "${selector}" on ${url}`, isError: true }
        }
        const value = await handle.getAttribute(`data-${dataKey}`)
        if (value == null) return { text: `(no data-${dataKey} on matched element)`, isError: true }
        return { text: value }
      } catch (e) {
        return { text: `web_query_state failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  return [inspect, screenshotElement, editCss, queryDom, queryState]
}