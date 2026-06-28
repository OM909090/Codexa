import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { getSharedPage, cleanupSharedBrowser, invalidateSharedPage } from '../browserShared'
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

export function createBrowserTools(): ToolDefinition[] {
  const browserNavigate: ToolDefinition = {
    name: 'browser_navigate',
    description:
      'Navigate to a URL in headless Chromium. Output: "Navigated to <url>\\nTitle: <title>\\n\\nContent preview:\\n<first 2000 chars of page text>". The page stays open for subsequent browser_* tools.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to navigate to' }
      },
      required: ['url']
    },
    timeoutMs: 30_000,
    async execute(input) {
      const url = String(input.url ?? '')
      if (!url) return { text: 'Error: url is required', isError: true }
      try {
        const parsed = new URL(url)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { text: 'Error: only http: and https: URLs are allowed', isError: true }
        }
        const h = parsed.hostname
        if (isIP(h)) {
          if (isPrivateIP(h)) {
            return { text: 'Error: private/internal URLs are blocked', isError: true }
          }
        } else {
          try {
            const addresses = await lookup(h, { all: true })
            for (const addr of addresses) {
              if (isPrivateIP(addr.address)) {
                return { text: `Error: URL resolves to private IP (${addr.address})`, isError: true }
              }
            }
          } catch {
            /* DNS resolution failed — let the browser try */
          }
        }
        const p = await getSharedPage()
        try {
          await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 })
        } catch (e) {
          // M-6: navigation error leaves the page in a bad state. Reset so
          // subsequent browser_* tools get a fresh page.
          invalidateSharedPage()
          return { text: `Navigation failed: ${(e as Error).message}`, isError: true }
        }
        const title = await p.title()
        const text = await p.textContent('body')
        const snippet = (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000)
        return { text: `Navigated to ${url}\nTitle: ${title}\n\nContent preview:\n${snippet}` }
      } catch (e) {
        invalidateSharedPage()
        return { text: `Navigation failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const browserClick: ToolDefinition = {
    name: 'browser_click',
    description: 'Click an element by CSS selector or visible text. Output: "Clicked <selector>" or "Clicked element with text \\"<text>\\"".',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector to click' },
        text: { type: 'string', description: 'Text content of element to click (alternative to selector)' }
      }
    },
    timeoutMs: 15_000,
    async execute(input) {
      try {
        const p = await getSharedPage()
        const selector = input.selector as string | undefined
        const text = input.text as string | undefined
        if (text) {
          await p.getByText(text).first().click({ timeout: 10_000 })
          return { text: `Clicked element with text "${text}"` }
        }
        if (selector) {
          await p.click(selector, { timeout: 10_000 })
          return { text: `Clicked ${selector}` }
        }
        return { text: 'Error: provide either selector or text', isError: true }
      } catch (e) {
        return { text: `Click failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const browserType: ToolDefinition = {
    name: 'browser_type',
    description: 'Type text into an input field by CSS selector. Output: "Typed \\"<text>\\" into <selector>".',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the input field' },
        text: { type: 'string', description: 'Text to type' }
      },
      required: ['selector', 'text']
    },
    timeoutMs: 15_000,
    async execute(input) {
      const selector = String(input.selector ?? '')
      const text = String(input.text ?? '')
      if (!selector || !text) return { text: 'Error: selector and text are required', isError: true }
      try {
        const p = await getSharedPage()
        await p.fill(selector, text, { timeout: 10_000 })
        return { text: `Typed "${text}" into ${selector}` }
      } catch (e) {
        return { text: `Type failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const browserKey: ToolDefinition = {
    name: 'browser_key',
    description: 'Press a keyboard key or shortcut in the current browser page, e.g. Enter, Escape, Tab, Control+A. Output: "Pressed <key>".',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Playwright key or shortcut to press, e.g. Enter, Escape, Tab, Control+A' }
      },
      required: ['key']
    },
    timeoutMs: 10_000,
    async execute(input) {
      const key = String(input.key ?? '')
      if (!key) return { text: 'Error: key is required', isError: true }
      try {
        const p = await getSharedPage()
        await p.keyboard.press(key)
        return { text: `Pressed ${key}` }
      } catch (e) {
        return { text: `Key press failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const browserScroll: ToolDefinition = {
    name: 'browser_scroll',
    description: 'Scroll the current browser page or a scrollable element. Output: "Scrolled page by <x>,<y>" or "Scrolled <selector> by <x>,<y>".',
    inputSchema: {
      type: 'object',
      properties: {
        deltaX: { type: 'number', description: 'Horizontal scroll delta in pixels. Default: 0' },
        deltaY: { type: 'number', description: 'Vertical scroll delta in pixels. Default: 700' },
        selector: { type: 'string', description: 'Optional CSS selector for a scrollable element' }
      }
    },
    timeoutMs: 10_000,
    async execute(input) {
      const deltaX = Number(input.deltaX ?? 0)
      const deltaY = Number(input.deltaY ?? 700)
      const selector = typeof input.selector === 'string' && input.selector.trim() ? input.selector.trim() : ''
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
        return { text: 'Error: deltaX and deltaY must be finite numbers', isError: true }
      }
      try {
        const p = await getSharedPage()
        if (selector) {
          const locator = p.locator(selector).first()
          await locator.scrollIntoViewIfNeeded({ timeout: 5_000 })
          await locator.evaluate((el, args) => {
            ;(el as HTMLElement).scrollBy(args.deltaX, args.deltaY)
          }, { deltaX, deltaY })
          return { text: `Scrolled ${selector} by ${deltaX},${deltaY}` }
        }
        await p.mouse.wheel(deltaX, deltaY)
        return { text: `Scrolled page by ${deltaX},${deltaY}` }
      } catch (e) {
        return { text: `Scroll failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const browserScreenshot: ToolDefinition = {
    name: 'browser_screenshot',
    description: 'Take a screenshot of the current browser page. Output: "Screenshot captured (<width>x<height>)". The image is shown in the UI automatically. Use fullPage=true to capture the entire scrollable page.',
    inputSchema: {
      type: 'object',
      properties: {
        fullPage: { type: 'boolean', description: 'Capture full scrollable page. Default: false' }
      }
    },
    timeoutMs: 15_000,
    async execute(input) {
      try {
        const p = await getSharedPage()
        const fullPage = (input.fullPage as boolean) ?? false
        const buf = await p.screenshot({ fullPage, type: 'png' })
        return { text: 'Screenshot captured', images: [buf.toString('base64')] }
      } catch (e) {
        return { text: `Screenshot failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const browserExtractText: ToolDefinition = {
    name: 'browser_extract_text',
    description:
      'Extract text content from the current page. Output: plain text (max 5000 chars). Use selector to extract from a specific element only.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS selector to extract text from a specific element' }
      }
    },
    timeoutMs: 10_000,
    async execute(input) {
      try {
        const p = await getSharedPage()
        const selector = input.selector as string | undefined
        const text = selector
          ? await p.textContent(selector)
          : await p.textContent('body')
        const cleaned = (text ?? '').replace(/\s+/g, ' ').trim()
        return { text: cleaned.slice(0, 5000) + (cleaned.length > 5000 ? '\n...(truncated)' : '') }
      } catch (e) {
        return { text: `Extract failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const browserClose: ToolDefinition = {
    name: 'browser_close',
    description: 'Close the browser instance and release resources. Output: "Browser closed."',
    inputSchema: { type: 'object', properties: {} },
    timeoutMs: 5_000,
    async execute() {
      try {
        await cleanupSharedBrowser()
        return { text: 'Browser closed.' }
      } catch (e) {
        return { text: `Close failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  return [browserNavigate, browserClick, browserType, browserKey, browserScroll, browserScreenshot, browserExtractText, browserClose]
}

export { cleanupSharedBrowser as cleanupBrowser }
