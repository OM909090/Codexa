import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Per-workspace UI state persistence across workspace switches.
 *
 * The bug: switching workspaces UNMOUNTED every view except `code`, which
 * destroyed each view's `useAgentStream` state (so the running/thinking
 * indicator rebuilt as `done` → showed IDLE while the agent was still working),
 * the studio render area, and the embedded browser. The fix generalizes the
 * proven code-only keep-mounted latch to every agent-stream workspace view:
 * they mount once, then toggle VISIBILITY instead of unmounting.
 *
 * This vitest env is node (no jsdom), so — like ui-preservation.test.ts — we
 * assert against App.tsx SOURCE: the strongest robust signal that the views are
 * kept alive is that they render inside a visibility-toggled holder gated by the
 * mounted-set, and are NOT rendered via the `{view === X && <View/>}` unmount
 * pattern that caused the regression.
 */
const app = readFileSync(fileURLToPath(new URL('../renderer/main/App.tsx', import.meta.url)), 'utf8')

describe('workspace view persistence — agent-stream views are kept mounted', () => {
  it('declares every agent-stream workspace view as persistent', () => {
    expect(app).toMatch(
      /PERSISTENT_VIEWS[^\n]*=\s*\[[^\]]*'dashboard'[^\]]*'code'[^\]]*'telegram'[^\]]*'whatsapp'[^\]]*\]/
    )
  })

  it('renders persistent views in a VISIBILITY-toggled holder (mounted once, never torn down on switch)', () => {
    // Gated by the mounted set …
    expect(app).toMatch(/mountedViews\.has\(v\)/)
    // … and toggled via display, not unmounted (the code-view latch, generalized).
    expect(app).toMatch(/display:\s*view === v \? 'contents' : 'none'/)
  })

  it('latches a view as mounted the first time it becomes active', () => {
    expect(app).toMatch(/setMountedViews\(\(m\) => \(m\.has\(view\)/)
  })

  it('does NOT render the agent-stream views via the unmount-on-switch pattern (regression guard)', () => {
    // These were the exact lines that tore down state on every switch.
    expect(app).not.toMatch(/\{\s*view === 'telegram' && <TelegramView/)
    expect(app).not.toMatch(/\{\s*view === 'whatsapp' && <WhatsAppView/)
    expect(app).not.toMatch(/\{\s*view === 'dashboard' && <Dashboard/)
  })

  it('no longer ships the retired Content Studio view', () => {
    // Video editing moved to MCP servers; the built-in studio view was removed.
    expect(app).not.toMatch(/ContentStudioView/)
    expect(app).not.toMatch(/'studio'/)
  })

  it('still mounts genuinely transient views on demand (browser/knowledge/marketplace/settings)', () => {
    // These hold no live agent stream to preserve, so on-demand mount is correct.
    expect(app).toMatch(/\{\s*view === 'browser' && <BrowserView/)
    expect(app).toMatch(/\{\s*view === 'settings' && <Settings/)
  })
})
