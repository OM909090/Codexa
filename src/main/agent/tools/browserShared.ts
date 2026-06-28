import { chromium, type Browser, type Page } from 'playwright-core'

let browser: Browser | null = null
let page: Page | null = null

export async function getSharedBrowser(): Promise<Browser> {
  if (browser && browser.isConnected()) return browser
  browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-extensions', '--disable-background-networking']
  })
  return browser
}

export async function getSharedPage(): Promise<Page> {
  const b = await getSharedBrowser()
  // M-6: if the current page is in a bad state (e.g. navigation error tore
  // down the underlying context), drop it so the next caller gets a fresh
  // page instead of a stale one that throws on every operation.
  if (page && !page.isClosed() && isPageUsable(page)) return page
  if (page && !page.isClosed()) {
    try { await page.close() } catch { /* ignore */ }
  }
  page = await b.newPage()
  return page
}

function isPageUsable(p: Page): boolean {
  try {
    // page.url() throws if the page has been closed or the context is torn
    // down. A simple property read is not enough.
    p.url()
    return true
  } catch {
    return false
  }
}

/** M-6: mark the current page as unusable so getSharedPage() replaces it. */
export function invalidateSharedPage(): void {
  if (page) {
    try { if (!page.isClosed()) page.close() } catch { /* ignore */ }
  }
  page = null
}

export async function cleanupSharedBrowser(): Promise<void> {
  try {
    if (page && !page.isClosed()) await page.close()
  } catch { /* ignore */ }
  try {
    if (browser) await browser.close()
  } catch { /* ignore */ }
  browser = null
  page = null
}
