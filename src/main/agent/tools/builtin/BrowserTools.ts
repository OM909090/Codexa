import type { WorkspaceId } from '@shared/types'
import type { IBrowserController, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

const norm = { type: 'number', description: 'Normalized coordinate in [0,1].' }

/** The calling workspace (from the injected `__workspace`), so each browser tool
 *  drives THAT workspace's own embedded browser view — never another's. */
function wsOf(input: Record<string, unknown>): WorkspaceId | undefined {
  return typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined
}

/**
 * Tools for the embedded, agent-controlled browser. Navigation/reads are safe;
 * clicks/typing are destructive (they can submit forms or trigger actions).
 *
 * Available on ALL FOUR surfaces including whatsapp — this comment previously
 * claimed whatsapp was excluded from every browser tool, which the `workspaces`
 * arrays below have contradicted since the bridges were granted full tool access.
 * The gate is at the bridge, not here: Telegram is owner-only, and WhatsApp
 * answers nobody until the owner adds a JID to `whatsapp.allowedJids` (or sets
 * the explicitly-dangerous `allowAll`). See the rationale at the `isFullAccess`
 * definition in createBackend.
 *
 * Worth knowing when changing that policy: an allowlisted CONTACT is not the
 * owner, and these tools drive the owner's already-authenticated browser
 * session. "May talk to the agent" and "may act as the owner on the web" are
 * separate grants that the allowlist currently merges.
 */
export function createBrowserTools(browser: IBrowserController): Tool[] {
  const navigate: Tool = {
    name: 'browser_navigate',
    description:
      'Open a URL in the embedded browser and reveal it. WHEN: starting or redirecting a web task. RETURNS: ' +
      'the resolved URL and page title after load. Then perceive the page: a vision model can ' +
      'browser_screenshot and act on what it sees; otherwise browser_snapshot for a ref map, or ' +
      'browser_extract_text to read it.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: false,
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Absolute URL to open, e.g. "https://example.com".' } }, required: ['url'] },
    async run(input): Promise<ToolResult> {
      const url = String(input.url ?? '').trim()
      if (!url) return { text: 'Provide `url` — an absolute URL to open, e.g. "https://example.com".', isError: true }
      const ws = wsOf(input)
      // No explicit show() — the AgentControlCoordinator reveals THIS workspace's
      // browser pane on the first browser_ tool, and the renderer drives
      // visibility, so a background workspace never bleeds over the current view.
      await browser.navigate(url, ws)
      const s = browser.state(ws)
      return { text: `Navigated to ${s.url || url} — "${s.title}".` }
    }
  }

  const screenshot: Tool = {
    name: 'browser_screenshot',
    description:
      'See the current page as an image (vision models). PRIMARY perception step when you can see: capture, ' +
      'look, then act on what you see with browser_click (coordinates) / browser_type. Use browser_extract_text ' +
      'when you only need the text content.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      const ws = wsOf(input)
      const dataUrl = await browser.screenshot(ws)
      if (!dataUrl) {
        return {
          text: `Could not capture the page at ${browser.state(ws).url || '(no page)'} — it may be blank or still loading. Use browser_extract_text or browser_snapshot to read it instead.`
        }
      }
      return { text: `Page captured — ${browser.state(ws).url}`, images: [dataUrl] }
    }
  }

  const extract: Tool = {
    name: 'browser_extract_text',
    description:
      'Read the visible text of the current page (no vision needed). WHEN: you need the page CONTENT rather ' +
      'than its clickable elements. RETURNS: the readable text, or "(empty page)" when there is none. For ' +
      'elements to click/fill use browser_snapshot; for pixel layout use browser_screenshot.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      return { text: (await browser.extractText(wsOf(input))) || '(empty page)' }
    }
  }

  const snapshot: Tool = {
    name: 'browser_snapshot',
    description:
      'List the page\'s interactive elements as a numbered map (#ref <tag> label [href]) — the PRECISE ' +
      'targeting path, and the way to act when the model cannot see. Use it to find what to click or fill, ' +
      'then act with browser_click_ref / browser_fill using the #ref number. (A vision model may instead ' +
      'browser_screenshot and act by coordinates.)',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      return { text: await browser.snapshot(wsOf(input)) }
    }
  }

  const clickRef: Tool = {
    name: 'browser_click_ref',
    description:
      'Click an interactive element by its #ref number from browser_snapshot — precise DOM targeting that ' +
      'needs no vision. WHEN: you have a snapshot ref, or the model cannot see the page. RETURNS: the ' +
      'URL and title after the click. If the ref is stale, re-run browser_snapshot for fresh numbers. ' +
      '(A vision model seeing the page may instead click by coordinates with browser_click.)',
    // Browser CONTROL is owner-surfaces only (assistant/code/telegram) and
    // excluded from the external whatsapp surface entirely — a contact must not
    // drive the owner's embedded browser (action injection / takeover). In the
    // UI workspaces these destructive actions are approval-prompted.
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: true,
    inputSchema: { type: 'object', properties: { ref: { type: 'number' } }, required: ['ref'] },
    async run(input): Promise<ToolResult> {
      const ws = wsOf(input)
      const ok = await browser.clickRef(num(input.ref), ws)
      const s = browser.state(ws)
      return ok
        ? { text: `Clicked element #${num(input.ref)}. Now at ${s.url} — "${s.title}".` }
        : { text: `No element with ref #${num(input.ref)} — call browser_snapshot again.`, isError: true }
    }
  }

  const fill: Tool = {
    name: 'browser_fill',
    description:
      'Type text into an input/textarea by its #ref number from browser_snapshot — precise field targeting ' +
      'that needs no vision. WHEN: filling a form field you found in a snapshot. ' +
      'RETURNS: confirmation. Use browser_type only to type into the already-focused element.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: { ref: { type: 'number' }, text: { type: 'string' } },
      required: ['ref', 'text']
    },
    async run(input): Promise<ToolResult> {
      const ok = await browser.fillRef(num(input.ref), String(input.text ?? ''), wsOf(input))
      return ok
        ? { text: `Filled element #${num(input.ref)}.` }
        : { text: `No fillable element with ref #${num(input.ref)}.`, isError: true }
    }
  }

  const click: Tool = {
    name: 'browser_click',
    description:
      'Click the page at normalized [0,1] viewport coordinates (0,0 = top-left) — the primary click for a ' +
      'VISION model acting on what it sees in a browser_screenshot, and the only way to hit targets with no ' +
      'snapshot ref (e.g. a canvas). Aim at the CENTER of what you see. For exact DOM elements without ' +
      'vision, use browser_click_ref instead. RETURNS: the clicked coordinates.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: true,
    inputSchema: { type: 'object', properties: { x: norm, y: norm }, required: ['x', 'y'] },
    async run(input): Promise<ToolResult> {
      await browser.click(num(input.x), num(input.y), wsOf(input))
      return { text: `Clicked page at (${num(input.x).toFixed(3)}, ${num(input.y).toFixed(3)}).` }
    }
  }

  const type: Tool = {
    name: 'browser_type',
    description:
      'Type text into whatever element is CURRENTLY FOCUSED on the page. WHEN: you already focused a field ' +
      '(e.g. right after a browser_click). To target a specific field by its number, prefer browser_fill. ' +
      'Typing is human-paced (~110ms/char), so long text is SLOW — this tool has a generous time ceiling so a ' +
      'long caption is NOT cut off (the old 30s default was why a full Instagram caption reported a timeout). ' +
      'OPTIONS: `clear` selects-all + deletes the field FIRST (replace, not append); `submit` presses Enter ' +
      'after. RETURNS: confirmation.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: true,
    // Human-paced typing (~110ms/char) makes a long caption exceed the registry's
    // 30s default and get killed mid-type; a generous ceiling lets it finish.
    timeoutMs: 120_000,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        clear: { type: 'boolean', description: 'Select-all + delete the field BEFORE typing (replace, not append).' },
        submit: { type: 'boolean', description: 'Press Enter/Return after typing (submit/confirm).' }
      },
      required: ['text']
    },
    async run(input, signal): Promise<ToolResult> {
      const ws = wsOf(input)
      if (input.clear === true) {
        await browser.key('ctrl+a', ws)
        await browser.key('Delete', ws)
      }
      await browser.type(String(input.text ?? ''), ws, { signal })
      if (input.submit === true) await browser.key('Return', ws)
      const did = [input.clear === true ? 'cleared' : '', 'typed', input.submit === true ? 'submitted' : ''].filter(Boolean).join(', ')
      return { text: `Done (${did}) into the page.` }
    }
  }

  const key: Tool = {
    name: 'browser_key',
    description: 'Press a key/combo in the page (e.g. "Return", "ctrl+a").',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: true,
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    async run(input): Promise<ToolResult> {
      await browser.key(String(input.key ?? ''), wsOf(input))
      return { text: `Pressed ${String(input.key)} in page.` }
    }
  }

  const scroll: Tool = {
    name: 'browser_scroll',
    description: 'Scroll the page at normalized [0,1] coordinates. Positive dy scrolls down.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: { x: norm, y: norm, dy: { type: 'number' } },
      required: ['x', 'y', 'dy']
    },
    async run(input): Promise<ToolResult> {
      await browser.scroll(num(input.x), num(input.y), num(input.dy), wsOf(input))
      return { text: 'Scrolled page.' }
    }
  }

  const back: Tool = {
    name: 'browser_back',
    description: 'Navigate back in the embedded browser history.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      browser.goBack(wsOf(input))
      return { text: 'Went back.' }
    }
  }

  const reload: Tool = {
    name: 'browser_reload',
    description:
      'Hard-reload the current page (bypassing cache) so you see the latest content on disk. ' +
      'Use this after editing a file the page loads, instead of assuming the page changed.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      const ws = wsOf(input)
      browser.reload(ws)
      // Give the reload a moment to start, then report the fresh state.
      await new Promise((r) => setTimeout(r, 600))
      const s = browser.state(ws)
      return { text: `Reloaded (cache bypassed) — now at ${s.url || '(no page)'} "${s.title}". Use browser_snapshot or browser_extract_text to verify the current content.` }
    }
  }

  const close: Tool = {
    name: 'browser_close',
    description:
      'Close the embedded browser and return the UI to its normal layout. ' +
      'Call this once you have finished the browsing part of the task — the ' +
      'browser does NOT close on its own.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp', 'studio'],
    destructive: false,
    inputSchema: { type: 'object', properties: {} },
    async run(input): Promise<ToolResult> {
      // Visibility is renderer-driven; the AgentControlCoordinator turns the
      // browser surface off for this workspace on browser_close, which unmounts
      // the pane (hiding the native view). Hide directly too as a safety net.
      browser.show(false, wsOf(input))
      return { text: 'Closed the embedded browser.' }
    }
  }

  return [navigate, screenshot, extract, snapshot, clickRef, fill, click, type, key, scroll, back, reload, close]
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0
}
