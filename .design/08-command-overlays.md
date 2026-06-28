# 08 — Command Palette, Modals, Toasts & Error Boundaries

> Design infrastructure for all overlay surfaces in Codexa.
> Goal: Raycast/Spotlight-quality command palette, consistent modal architecture,
> delightful toast notifications, and graceful error recovery.

---

## Table of Contents

1. [Current State Analysis](#1-current-state-analysis)
2. [New Design Vision](#2-new-design-vision)
3. [Z-Index & Layer Architecture](#3-z-index--layer-architecture)
4. [Command Palette Redesign](#4-command-palette-redesign)
5. [Modal System](#5-modal-system)
6. [Tool Approval Modal](#6-tool-approval-modal)
7. [Toast System](#7-toast-system)
8. [Error Boundary](#8-error-boundary)
9. [About Dialog](#9-about-dialog)
10. [Motion & Animation Spec](#10-motion--animation-spec)
11. [Accessibility](#11-accessibility)
12. [Implementation Files](#12-implementation-files)

---

## 1. Current State Analysis

### What Works

| Component | Status | Notes |
|-----------|--------|-------|
| **CommandPalette** | Functional | Basic fuzzy filter, keyboard nav (↑↓ Enter Esc), clean glass morphism styling |
| **ToolApprovalModal** | Functional | Shows tool name, input preview, destructive flag, Allow/Deny buttons |
| **Toast** | Functional | Singleton event bus via `pushToast()`, 4 types, auto-dismiss, stacking |
| **ErrorBoundary** | Functional | Catches React errors, shows fallback with "Try again" button |
| **AboutCodexa** | Functional | Uses framer-motion for enter/exit, shows capabilities grid |

### What's Broken / Dated

| Issue | Component | Severity |
|-------|-----------|----------|
| **No fuzzy matching** — `includes()` is case-sensitive substring, no typo tolerance | CommandPalette | High |
| **No categories** — flat list of 6 hardcoded quick actions | CommandPalette | High |
| **No recent commands** — no memory of what user last ran | CommandPalette | Medium |
| **No keyboard shortcut hints** — kbd badges missing from items | CommandPalette | Medium |
| **No live preview** — can't see what an action does before selecting | CommandPalette | Medium |
| **No focus trap** — tab can escape modal into background DOM | All modals | High |
| **No slide-up animation** — modals just fade/scale, no vertical entrance | ToolApprovalModal | Low |
| **No "always allow" toggle** — user must approve every single tool call | ToolApprovalModal | High |
| **No risk visualization** — destructive flag exists but isn't visually prominent | ToolApprovalModal | Medium |
| **No progress bar on toasts** — auto-dismiss has no visual countdown | Toast | Low |
| **No action buttons on toasts** — can't undo or retry from notification | Toast | Medium |
| **No toast sound/vibration** — silent notifications | Toast | Low |
| **No error illustration** — fallback is plain text + button | ErrorBoundary | Low |
| **No error details expandable** — `componentStack` only logged to console | ErrorBoundary | Medium |
| **No logo animation** — static Sparkles icon | AboutCodexa | Low |
| **No version info** — no app version displayed | AboutCodexa | Medium |
| **No system info** — no OS/Electron/Node version shown | AboutCodexa | Low |

---

## 2. New Design Vision

**Target quality bar: Raycast command palette + Linear modals + macOS notification Center toasts.**

Core principles:
- **Keyboard-first** — every action reachable without mouse
- **Instant feedback** — sub-50ms response to input, animated transitions
- **Glassmorphism depth** — layered translucency with backdrop blur
- **Spatial consistency** — all overlays share the same design tokens from `dashboard.css`
- **Graceful degradation** — every overlay works with reduced-motion

### Design Tokens (add to `:root`)

```css
/* ── Overlay tokens ────────────────────────────────────────────────────── */
--overlay-backdrop: rgba(0, 0, 0, 0.65);
--overlay-backdrop-blur: 12px;
--overlay-surface: rgba(18, 26, 28, 0.82);
--overlay-surface-border: rgba(95, 191, 199, 0.1);
--overlay-surface-shadow:
  0 32px 80px rgba(0, 0, 0, 0.7),
  0 0 0 1px rgba(95, 191, 199, 0.06),
  inset 0 1px 0 rgba(255, 255, 255, 0.04);
--overlay-radius: 16px;
--overlay-radius-lg: 20px;

/* ── Toast tokens ──────────────────────────────────────────────────────── */
--toast-width: 380px;
--toast-radius: 12px;
--toast-gap: 10px;
--toast-progress-height: 3px;

/* ── Modal tokens ──────────────────────────────────────────────────────── */
--modal-sm: 400px;
--modal-md: 520px;
--modal-lg: 680px;
--modal-fullscreen: calc(100vh - 80px);
```

---

## 3. Z-Index & Layer Architecture

| Layer | z-index | Purpose |
|-------|---------|---------|
| Base app content | `1` | Main pane, sidebar |
| Sidebar dropdowns | `100` | Context menus, tooltips |
| Titlebar dropdowns | `200` | Palette trigger hover |
| Toast container | `9000` | Notifications stack here |
| Command palette | `9500` | Always above toasts |
| Modal backdrop | `9600` | Generic modal layer |
| Tool approval | `9700` | Safety-critical, above all |
| Error boundary overlay | `9800` | Worst-case, topmost |
| Drag overlay | `9999` | Native drag feedback |

---

## 4. Command Palette Redesign

### 4.1 Architecture

```
┌─────────────────────────────────────────────────┐
│  ⌘K  Search commands, actions, or type anything │  ← Input row
├─────────────────────────────────────────────────┤
│                                                 │
│  RECENT                                         │  ← Section label
│  ↳  Summarise clipboard          Ctrl+Shift+S   │
│  ↳  Open browser                  Ctrl+Shift+B  │
│                                                 │
│  NAVIGATION                                     │
│  →  Go to Dashboard               Ctrl+1        │
│  →  Go to Code Workspace          Ctrl+2        │
│  →  Go to Settings                Ctrl+,        │
│                                                 │
│  ACTIONS                                        │
│  ⚡  Take screenshot               Ctrl+Shift+P  │
│  ⚡  System info                                 │
│  ⚡  List running apps                           │
│                                                 │
│  ─────────────────────────────────────────────  │
│  Send: "{query}"                   ↵             │  ← Free-text fallback
│                                                 │
├─────────────────────────────────────────────────┤
│  ↑↓ navigate  ↵ select  ⇥ switch section  esc   │  ← Footer hints
└─────────────────────────────────────────────────┘
```

### 4.2 Command Registry

Each command is an object in a typed registry:

```typescript
type CommandCategory = 'recent' | 'navigation' | 'actions' | 'settings' | 'tools'

interface Command {
  id: string
  label: string
  description?: string
  category: CommandCategory
  icon: LucideIcon            // from lucide-react
  shortcut?: string           // e.g. "Ctrl+1"
  keywords?: string[]         // extra fuzzy search terms
  action: () => void          // called on select
  enabled?: boolean           // false = greyed out
  destructive?: boolean       // true = red highlight
}
```

### 4.3 Fuzzy Search Algorithm

Use **fuzzy-matching** (not substring). Implementation:

```typescript
function fuzzyMatch(query: string, target: string): { score: number; ranges: [number, number][] } {
  // 1. Lowercase both
  // 2. Walk query chars sequentially through target
  // 3. Score: +10 for exact match, +5 for camelCase boundary, +1 for sequential
  // 4. Penalize gaps: -2 per gap char
  // 5. Return score + highlight ranges for rendering
  // 6. Minimum score threshold: 0.2 (tunable)
}
```

Library alternative: `fuse.js` with these options:

```typescript
{
  keys: ['label', 'description', 'keywords'],
  threshold: 0.3,
  includeMatches: true,
  minMatchCharLength: 1,
  ignoreLocation: true,
}
```

### 4.4 Input Row

```css
/* ── Palette input ─────────────────────────────────────────────────────── */
.palette-input-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--hair);
}

.palette-input-row .search-icon {
  color: var(--accent);
  flex-shrink: 0;
}

.palette-input {
  flex: 1;
  background: none;
  border: none;
  outline: none;
  color: var(--text);
  font: inherit;
  font-size: 16px;
  font-weight: 500;
  letter-spacing: -0.01em;
}

.palette-input::placeholder {
  color: var(--text-dim);
  font-weight: 400;
}
```

### 4.5 Results List

```css
/* ── Section headers ───────────────────────────────────────────────────── */
.palette-section {
  padding: 10px 18px 4px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
  user-select: none;
}

/* ── Command items ─────────────────────────────────────────────────────── */
.palette-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 18px;
  border-radius: 10px;
  margin: 2px 8px;
  cursor: pointer;
  transition: background 0.1s ease;
  position: relative;
}

.palette-item:hover,
.palette-item.selected {
  background: var(--sel);
}

/* Fuzzy match highlight */
.palette-item .highlight {
  color: var(--accent);
  font-weight: 600;
}

.palette-item .cmd-icon {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--hover);
  border: 1px solid var(--hair);
  color: var(--text-dim);
  flex-shrink: 0;
  transition: color 0.12s, background 0.12s, border-color 0.12s;
}

.palette-item:hover .cmd-icon,
.palette-item.selected .cmd-icon {
  color: var(--accent);
  background: var(--accent-soft);
  border-color: rgba(95, 191, 199, 0.25);
}

.palette-item .cmd-label {
  flex: 1;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text);
}

.palette-item .cmd-desc {
  font-size: 12px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 200px;
}

.palette-item .cmd-shortcut {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}

.palette-item .cmd-shortcut kbd {
  background: var(--hover);
  border: 1px solid var(--hair);
  border-radius: 5px;
  padding: 2px 6px;
  font-size: 11px;
  color: var(--text-dim);
  font-family: inherit;
}

/* Destructive commands */
.palette-item.destructive .cmd-icon {
  color: #f87171;
  background: rgba(248, 113, 113, 0.08);
  border-color: rgba(248, 113, 113, 0.15);
}

.palette-item.destructive:hover .cmd-icon {
  background: rgba(248, 113, 113, 0.12);
}

/* Disabled commands */
.palette-item[aria-disabled="true"] {
  opacity: 0.4;
  pointer-events: none;
}
```

### 4.6 Footer Hints

```css
.palette-footer {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 10px 18px;
  border-top: 1px solid var(--hair);
  font-size: 11.5px;
  color: var(--text-faint);
}

.palette-footer .hint {
  display: flex;
  align-items: center;
  gap: 5px;
}

.palette-footer kbd {
  background: var(--hover);
  border: 1px solid var(--hair);
  border-radius: 4px;
  padding: 1px 5px;
  font-size: 10px;
  font-family: inherit;
}
```

### 4.7 Scroll & Virtualization

- Max visible items: **8** before scroll
- Container max-height: `calc(8 * 52px + padding)` = ~450px
- Smooth scroll-into-view on keyboard navigation
- Use `scrollIntoView({ block: 'nearest', behavior: 'smooth' })`

### 4.8 Empty State

```css
.palette-empty {
  padding: 32px 18px;
  text-align: center;
  color: var(--text-dim);
}

.palette-empty .empty-icon {
  font-size: 28px;
  margin-bottom: 8px;
  opacity: 0.4;
}

.palette-empty .empty-text {
  font-size: 13px;
  line-height: 1.5;
}
```

### 4.9 Keyboard Behavior

| Key | Action |
|-----|--------|
| `↑` / `↓` | Move selection |
| `Enter` | Execute selected command |
| `Escape` | Close palette |
| `Tab` | Cycle through sections (recent → nav → actions → settings) |
| `Ctrl+K` | Toggle palette (global) |
| Typing | Instant filter, debounced 0ms (synchronous) |

### 4.10 Recent Commands

- Persist last 10 commands in `localStorage` key `codexa:recent-commands`
- Stored as `{ id: string, timestamp: number }[]`
- Shown in "RECENT" section, auto-demoted after 7 days
- "Clear recent" action available via `>` prefix or dedicated command

---

## 5. Modal System

### 5.1 Architecture

All modals share a base `Modal` wrapper component:

```tsx
interface ModalProps {
  open: boolean
  onClose: () => void
  size?: 'sm' | 'md' | 'lg' | 'fullscreen'
  children: ReactNode
  'aria-label': string
}
```

### 5.2 Backdrop

```css
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9600;
  background: var(--overlay-backdrop);
  backdrop-filter: blur(var(--overlay-backdrop-blur));
  -webkit-backdrop-filter: blur(var(--overlay-backdrop-blur));
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 28px;
}
```

### 5.3 Panel (Slide-Up Entrance)

```css
.modal-panel {
  position: relative;
  width: 100%;
  max-width: var(--modal-md);       /* default size */
  max-height: var(--modal-fullscreen);
  overflow-y: auto;
  overscroll-behavior: contain;
  background: var(--overlay-surface);
  backdrop-filter: blur(40px) saturate(140%);
  -webkit-backdrop-filter: blur(40px) saturate(140%);
  border: 1px solid var(--overlay-surface-border);
  border-radius: var(--overlay-radius-lg);
  box-shadow: var(--overlay-surface-shadow);
  animation: modalSlideUp 0.28s cubic-bezier(0.22, 1, 0.36, 1) both;
}

/* Size variants */
.modal-panel.sm   { max-width: var(--modal-sm); }
.modal-panel.md   { max-width: var(--modal-md); }
.modal-panel.lg   { max-width: var(--modal-lg); }
.modal-panel.fullscreen {
  max-width: calc(100% - 56px);
  max-height: var(--modal-fullscreen);
}

@keyframes modalSlideUp {
  from {
    opacity: 0;
    transform: translateY(24px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
```

### 5.4 Exit Animation

```css
.modal-panel.exiting {
  animation: modalSlideDown 0.18s cubic-bezier(0.4, 0, 1, 1) forwards;
}

@keyframes modalSlideDown {
  to {
    opacity: 0;
    transform: translateY(12px) scale(0.98);
  }
}
```

### 5.5 Focus Management

```typescript
// Focus trap hook
function useFocusTrap(ref: React.RefObject<HTMLElement>, active: boolean) {
  useEffect(() => {
    if (!active || !ref.current) return
    const container = ref.current
    const focusable = container.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )
    const first = focusable[0]
    const last = focusable[focusable.length - 1]

    // Auto-focus first element
    first?.focus()

    function handleTab(e: KeyboardEvent) {
      if (e.key !== 'Tab') return
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last?.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first?.focus()
      }
    }

    container.addEventListener('keydown', handleTab)
    return () => container.removeEventListener('keydown', handleTab)
  }, [ref, active])
}
```

### 5.6 Close Behavior

- **Escape key**: calls `onClose()`
- **Backdrop click**: calls `onClose()`
- **Panel click**: `stopPropagation()` (does NOT close)
- **Body scroll lock**: `document.body.style.overflow = 'hidden'` while open

---

## 6. Tool Approval Modal

### 6.1 Layout

```
┌─────────────────────────────────────────────────────┐
│                                                     │
│                   ⚡ (32px icon)                     │
│                                                     │
│            Tool Approval Required                    │
│      Codexa wants to run a tool action               │
│                                                     │
│  ┌─────────────────────────────────────────────┐    │
│  │  TOOL                                       │    │
│  │  ⚡ bash_exec                              │    │
│  │  Destructive · workspace: code · #t-003    │    │
│  └─────────────────────────────────────────────┘    │
│                                                     │
│  ┌─────────────────────────────────────────────┐    │
│  │  INPUT                                      │    │
│  │  {                                           │    │
│  │    "command": "rm -rf /tmp/cache/*",         │    │
│  │    "cwd": "/home/user/project"               │    │
│  │  }                                           │    │
│  └─────────────────────────────────────────────┘    │
│                                                     │
│  ┌─────────────────────────────────────────────┐    │
│  │  ⚠ This action is marked as DESTRUCTIVE     │    │
│  └─────────────────────────────────────────────┘    │
│                                                     │
│  ☐ Always allow this tool in this workspace         │
│                                                     │
│  ┌──────────┐  ┌──────────────────────────────┐    │
│  │   Deny   │  │         Allow                │    │
│  └──────────┘  └──────────────────────────────┘    │
│                                                     │
└─────────────────────────────────────────────────────┘
```

### 6.2 Risk Visualization

```css
/* Destructive warning banner */
.approval-risk-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-radius: 10px;
  background: rgba(248, 113, 113, 0.06);
  border: 1px solid rgba(248, 113, 113, 0.2);
  font-size: 12.5px;
  color: #fca5a5;
  font-weight: 500;
}

.approval-risk-banner .risk-icon {
  color: #f87171;
  flex-shrink: 0;
}

/* Non-destructive banner */
.approval-safe-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-radius: 10px;
  background: rgba(95, 191, 199, 0.06);
  border: 1px solid rgba(95, 191, 199, 0.15);
  font-size: 12.5px;
  color: var(--accent);
  font-weight: 500;
}
```

### 6.3 "Always Allow" Toggle

```css
.approval-always {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 10px;
  background: rgba(4, 11, 15, 0.3);
  border: 1px solid var(--hair);
  cursor: pointer;
  font-size: 12.5px;
  color: var(--text-dim);
  transition: background 0.12s, border-color 0.12s;
  user-select: none;
}

.approval-always:hover {
  background: rgba(95, 191, 199, 0.04);
  border-color: rgba(95, 191, 199, 0.12);
}

/* Custom toggle switch */
.approval-always .toggle {
  width: 36px;
  height: 20px;
  border-radius: 10px;
  background: var(--slate);
  border: 1px solid var(--hair);
  position: relative;
  transition: background 0.2s, border-color 0.2s;
  flex-shrink: 0;
}

.approval-always .toggle::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--text-dim);
  transition: transform 0.2s, background 0.2s;
}

.approval-always .toggle.on {
  background: var(--accent);
  border-color: var(--accent);
}

.approval-always .toggle.on::after {
  transform: translateX(16px);
  background: var(--ink);
}
```

### 6.4 Action Buttons

```css
.approval-actions {
  display: flex;
  gap: 10px;
  margin-top: 6px;
}

.approval-deny {
  flex: 0 0 auto;
  padding: 11px 24px;
  border-radius: 10px;
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  background: rgba(248, 113, 113, 0.1);
  color: #fca5a5;
  border: 1px solid rgba(248, 113, 113, 0.25);
  transition: filter 0.15s, transform 0.1s, background 0.15s;
}

.approval-deny:hover {
  filter: brightness(1.15);
  transform: translateY(-1px);
  background: rgba(248, 113, 113, 0.15);
}

.approval-allow {
  flex: 1;
  padding: 11px 24px;
  border-radius: 10px;
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  background: var(--accent);
  color: var(--ink);
  border: 1px solid transparent;
  transition: filter 0.15s, transform 0.1s, box-shadow 0.15s;
}

.approval-allow:hover {
  filter: brightness(1.08);
  transform: translateY(-1px);
  box-shadow: 0 0 20px var(--accent-soft);
}

.approval-allow:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
```

### 6.5 Input Preview

```css
.approval-code {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-dim);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 160px;
  overflow-y: auto;
}
```

---

## 7. Toast System

### 7.1 Position Options

```css
.toast-container {
  position: fixed;
  z-index: 9000;
  display: flex;
  flex-direction: column;
  gap: var(--toast-gap);
  max-width: var(--toast-width);
  pointer-events: none;
}

/* Bottom-right (default) */
.toast-container.pos-bottom-right {
  bottom: 20px;
  right: 20px;
}

/* Top-right */
.toast-container.pos-top-right {
  top: 20px;
  right: 20px;
}

/* Top-left */
.toast-container.pos-top-left {
  top: 20px;
  left: 20px;
}
```

### 7.2 Toast Anatomy

```
┌──────────────────────────────────────────────────┐
│  ✓  Operation completed successfully    ✕  undo  │
│  ▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓░░░░░░░░░░░░░░░░░░░░░░░  │  ← Progress bar
└──────────────────────────────────────────────────┘
```

### 7.3 Toast Styles

```css
.toast {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  background: var(--overlay-surface);
  backdrop-filter: blur(30px) saturate(140%);
  -webkit-backdrop-filter: blur(30px) saturate(140%);
  border: 1px solid var(--overlay-surface-border);
  border-radius: var(--toast-radius);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5),
    inset 0 1px 0 rgba(255, 255, 255, 0.04);
  font-size: 13px;
  pointer-events: all;
  position: relative;
  overflow: hidden;
  animation: toastSlideIn 0.28s cubic-bezier(0.22, 1, 0.36, 1) both;
}

@keyframes toastSlideIn {
  from {
    opacity: 0;
    transform: translateX(24px) scale(0.96);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

.toast.exiting {
  animation: toastSlideOut 0.2s cubic-bezier(0.4, 0, 1, 1) forwards;
}

@keyframes toastSlideOut {
  to {
    opacity: 0;
    transform: translateX(24px) scale(0.96);
  }
}

/* Type indicators */
.toast-info    { border-left: 3px solid #60a5fa; }
.toast-success { border-left: 3px solid #34d399; }
.toast-warning { border-left: 3px solid #fbbf24; }
.toast-error   { border-left: 3px solid #f87171; }

/* Icon */
.toast-icon {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 12px;
}

.toast-info    .toast-icon { background: rgba(96, 165, 250, 0.15); color: #60a5fa; }
.toast-success .toast-icon { background: rgba(52, 211, 153, 0.15); color: #34d399; }
.toast-warning .toast-icon { background: rgba(251, 191, 36, 0.15); color: #fbbf24; }
.toast-error   .toast-icon { background: rgba(248, 113, 113, 0.15); color: #f87171; }

/* Message */
.toast-msg {
  flex: 1;
  color: var(--text);
  line-height: 1.4;
}

/* Close button */
.toast-close {
  background: none;
  border: none;
  color: var(--text-faint);
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
  padding: 2px;
  width: auto;
  flex: 0 0 auto;
  border-radius: 4px;
  transition: color 0.12s, background 0.12s;
}

.toast-close:hover {
  color: var(--text);
  background: var(--hover);
}

/* Action button */
.toast-action {
  background: none;
  border: 1px solid var(--hair);
  border-radius: 6px;
  padding: 4px 10px;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
  flex: 0 0 auto;
  transition: background 0.12s, border-color 0.12s;
}

.toast-action:hover {
  background: var(--accent-soft);
  border-color: rgba(95, 191, 199, 0.3);
}
```

### 7.4 Progress Bar

```css
.toast-progress {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: var(--toast-progress-height);
  background: rgba(95, 191, 199, 0.08);
  overflow: hidden;
}

.toast-progress-bar {
  height: 100%;
  background: var(--accent);
  border-radius: 0 var(--toast-progress-height) var(--toast-progress-height) 0;
  transform-origin: left;
  transition: transform 0.1s linear;
}

/* Animate from full width to zero */
.toast-progress-bar.animate {
  animation: progressShrink var(--toast-duration, 3500ms) linear forwards;
}

@keyframes progressShrink {
  from { transform: scaleX(1); }
  to   { transform: scaleX(0); }
}

/* Pause on hover */
.toast:hover .toast-progress-bar.animate {
  animation-play-state: paused;
}
```

### 7.5 Stack Management

- Max visible toasts: **5**
- Oldest removed when exceeding limit (FIFO)
- Toasts animate out individually before removal
- Stack gap: `10px`
- Each toast has unique `id` for precise removal

### 7.6 Toast API

```typescript
interface ToastOptions {
  type: 'info' | 'success' | 'warning' | 'error'
  message: string
  duration?: number          // ms, default: 3500 (error: 6000)
  action?: {
    label: string
    onClick: () => void
  }
  onDismiss?: () => void
  position?: 'bottom-right' | 'top-right' | 'top-left'
}

// Global function (no hook needed)
function pushToast(options: ToastOptions): string  // returns toast ID

// Hook for components that manage their own container
function useToasts(): {
  toasts: Toast[]
  add: (options: ToastOptions) => void
  remove: (id: string) => void
  pause: (id: string) => void
  resume: (id: string) => void
}
```

---

## 8. Error Boundary

### 8.1 Layout

```
┌─────────────────────────────────────────────────┐
│                                                 │
│              ┌───────────────┐                  │
│              │   🌊 (wave)   │  ← Animated SVG  │
│              │   illustration│                  │
│              └───────────────┘                  │
│                                                 │
│         Something went wrong                     │
│                                                 │
│   A component in the {featureName} view          │
│   crashed unexpectedly. Here's what you          │
│   can do:                                       │
│                                                 │
│   ┌────────────────────────────┐                │
│   │    🔄 Try Again            │                │
│   └────────────────────────────┘                │
│                                                 │
│   ┌────────────────────────────┐                │
│   │    ↩ Go to Dashboard       │                │
│   └────────────────────────────┘                │
│                                                 │
│   ▸ Show error details                          │
│     ┌────────────────────────────────────┐      │
│     │ TypeError: Cannot read property    │      │
│     │   'map' of undefined               │      │
│     │                                    │      │
│     │   at TaskList (TaskList.tsx:42)    │      │
│     │   at Dashboard (Dashboard.tsx:18)  │      │
│     └────────────────────────────────────┘      │
│                                                 │
│   Error ID: err-a1b2c3d4                        │
│                                                 │
└─────────────────────────────────────────────────┘
```

### 8.2 Styles

```css
.error-boundary-fallback {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  padding: 48px 32px;
  text-align: center;
  min-height: 400px;
}

/* Illustration */
.error-illustration {
  width: 120px;
  height: 120px;
  margin-bottom: 8px;
  opacity: 0.6;
  animation: errorFloat 3s ease-in-out infinite;
}

@keyframes errorFloat {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-8px); }
}

/* Title */
.error-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--text);
}

/* Description */
.error-description {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--text-dim);
  max-width: 40ch;
}

/* Action buttons */
.error-actions {
  display: flex;
  gap: 10px;
  margin-top: 8px;
}

.error-btn-primary {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 20px;
  border-radius: 10px;
  font: inherit;
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
  background: var(--accent);
  color: var(--ink);
  border: 1px solid transparent;
  transition: filter 0.15s, transform 0.1s;
}

.error-btn-primary:hover {
  filter: brightness(1.08);
  transform: translateY(-1px);
}

.error-btn-secondary {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 20px;
  border-radius: 10px;
  font: inherit;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  background: var(--hover);
  color: var(--text);
  border: 1px solid var(--hair);
  transition: background 0.15s;
}

.error-btn-secondary:hover {
  background: rgba(95, 191, 199, 0.08);
}

/* Expandable details */
.error-details-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  background: none;
  border: none;
  color: var(--text-dim);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  padding: 6px 12px;
  border-radius: 8px;
  transition: color 0.12s, background 0.12s;
}

.error-details-toggle:hover {
  color: var(--text);
  background: var(--hover);
}

.error-details-toggle .chevron {
  transition: transform 0.2s ease;
}

.error-details-toggle.open .chevron {
  transform: rotate(90deg);
}

.error-details {
  margin-top: 4px;
  padding: 12px 16px;
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--hair);
  border-radius: 10px;
  max-height: 200px;
  overflow-y: auto;
  text-align: left;
  font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-dim);
  white-space: pre-wrap;
  word-break: break-word;
}

/* Error ID footer */
.error-id {
  font-size: 11px;
  color: var(--text-faint);
  font-family: ui-monospace, monospace;
}
```

### 8.3 Recovery Actions

| Action | Behavior |
|--------|----------|
| **Try Again** | Resets `hasError` state, re-renders children |
| **Go to Dashboard** | Navigates to dashboard view (calls `setView('dashboard')`) |
| **Copy Error** | Copies error message + stack to clipboard |
| **Show Details** | Toggles expandable error info panel |

### 8.4 Error ID Generation

```typescript
// Generate short, copyable error ID
function generateErrorId(): string {
  return `err-${crypto.randomUUID().slice(0, 8)}`
}
```

---

## 9. About Dialog

### 9.1 Layout

```
┌─────────────────────────────────────────────────┐
│  ✕                                              │
│                                                 │
│            ┌──────────────┐                     │
│            │  ✨ (sparkle) │  ← Animated logo   │
│            └──────────────┘                     │
│                                                 │
│              I'm Codexa                         │
│         v1.2.3 · Electron 28                    │
│                                                 │
│  ┌────────┐ ┌────────┐ ┌────────┐ ┌────────┐   │
│  │ 🌐     │ │ 🖥     │ │ 📁     │ │ ⌨️     │   │
│  │Browser │ │Desktop │ │ Files  │ │Terminal│   │
│  └────────┘ └────────┘ └────────┘ └────────┘   │
│                                                 │
│  ┌─────────────────┐ ┌─────────────────┐       │
│  │ 🧠 How I think  │ │ 📱 What I can   │       │
│  │ Brain delegates  │ │ operate         │       │
│  │ per workspace    │ │ browser, apps   │       │
│  └─────────────────┘ └─────────────────┘       │
│  ┌─────────────────┐ ┌─────────────────┐       │
│  │ ⌨️ How to reach │ │ 🛡 Privacy      │       │
│  │ ⌘K, voice, DI  │ │ Runs locally    │       │
│  └─────────────────┘ └─────────────────┘       │
│                                                 │
│  ─────────────────────────────────────────────  │
│  🎤 Say the wake-word, hit ⌘K, or just type.   │
│                                                 │
│  Built with ♥ by the Codexa team               │
│  github.com/codexa/codexa                       │
│                                                 │
└─────────────────────────────────────────────────┘
```

### 9.2 Logo Animation

```css
.about-mark {
  width: 64px;
  height: 64px;
  margin: 0 auto 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 20px;
  color: var(--accent);
  background: var(--accent-soft);
  box-shadow:
    0 0 0 1px rgba(95, 191, 199, 0.2),
    0 0 40px rgba(95, 191, 199, 0.15);
  animation: markPulse 3s ease-in-out infinite;
}

@keyframes markPulse {
  0%, 100% {
    box-shadow:
      0 0 0 1px rgba(95, 191, 199, 0.2),
      0 0 40px rgba(95, 191, 199, 0.15);
  }
  50% {
    box-shadow:
      0 0 0 1px rgba(95, 191, 199, 0.3),
      0 0 60px rgba(95, 191, 199, 0.25);
  }
}
```

### 9.3 Version & System Info

```typescript
// Add to AboutCodexa component
const version = window.codexa.getVersion()       // e.g. "1.2.3"
const electron = window.codexa.getElectronVersion() // e.g. "28.1.0"
const node = window.codexa.getNodeVersion()         // e.g. "18.18.0"
const os = window.codexa.getOSInfo()                // e.g. "Linux 6.5.0"
```

```css
.about-version {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 4px;
  font-size: 13px;
  color: var(--text-dim);
}

.about-version .ver-badge {
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 11.5px;
  font-weight: 600;
  font-family: ui-monospace, monospace;
}

.about-sysinfo {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--text-faint);
  font-family: ui-monospace, monospace;
}

.about-sysinfo span {
  display: flex;
  align-items: center;
  gap: 4px;
}
```

### 9.4 Credits & Links

```css
.about-credits {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 16px;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--hair);
  font-size: 12px;
  color: var(--text-faint);
}

.about-credits a {
  color: var(--accent);
  text-decoration: none;
  display: flex;
  align-items: center;
  gap: 4px;
  transition: opacity 0.12s;
}

.about-credits a:hover {
  opacity: 0.8;
}
```

---

## 10. Motion & Animation Spec

### 10.1 Timing Functions

| Purpose | Bezier | Duration |
|---------|--------|----------|
| Modal entrance | `cubic-bezier(0.22, 1, 0.36, 1)` | 280ms |
| Modal exit | `cubic-bezier(0.4, 0, 1, 1)` | 180ms |
| Toast entrance | `cubic-bezier(0.22, 1, 0.36, 1)` | 280ms |
| Toast exit | `cubic-bezier(0.4, 0, 1, 1)` | 200ms |
| Command palette entrance | `cubic-bezier(0.22, 1, 0.36, 1)` | 220ms |
| Hover transitions | `ease` | 120ms |
| Progress bar shrink | `linear` | Matches duration |

### 10.2 Reduced Motion

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
```

### 10.3 Framer Motion Variants

Reuse from existing `motion.ts`:
- `springIn` — modal/panel entrance
- `fadeUp` — content sections
- `listStagger` + `listItem` — capability cards
- `viewSwitch` — view transitions

Add new variants:

```typescript
/** Slide up from below — modal entrance */
export const slideUp: Variants = {
  hidden: { opacity: 0, y: 24, scale: 0.97 },
  show: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { type: 'spring', stiffness: 260, damping: 28 }
  },
  exit: {
    opacity: 0,
    y: 12,
    scale: 0.98,
    transition: { duration: 0.18, ease: [0.4, 0, 1, 1] }
  }
}

/** Slide in from right — toast entrance */
export const slideRight: Variants = {
  hidden: { opacity: 0, x: 24, scale: 0.96 },
  show: {
    opacity: 1,
    x: 0,
    scale: 1,
    transition: { type: 'spring', stiffness: 300, damping: 28 }
  },
  exit: {
    opacity: 0,
    x: 24,
    scale: 0.96,
    transition: { duration: 0.2, ease: [0.4, 0, 1, 1] }
  }
}
```

---

## 11. Accessibility

### 11.1 Keyboard Navigation

| Component | Focus Behavior |
|-----------|---------------|
| **Command Palette** | Auto-focus input on open. Arrow keys move selection. Enter executes. Tab cycles sections. |
| **Modal** | Focus trap. First focusable element auto-focused. Escape closes. Tab wraps within modal. |
| **Tool Approval** | "Allow" button auto-focused. Tab cycles Deny ↔ Allow ↔ Always Allow toggle. |
| **Toast** | Not focusable by default. Close button and action button are focusable. |
| **Error Boundary** | "Try Again" auto-focused. Tab cycles through all action buttons. |

### 11.2 ARIA Attributes

```tsx
// Command Palette
<div role="dialog" aria-modal="true" aria-label="Command palette">
  <input aria-label="Search commands" aria-autocomplete="list" aria-controls="palette-listbox" aria-activedescendant="..." />
  <div id="palette-listbox" role="listbox" aria-label="Commands">
    <div id="palette-option-0" role="option" aria-selected="true">...</div>
  </div>
</div>

// Modal
<div role="dialog" aria-modal="true" aria-labelledby="modal-title">
  <h2 id="modal-title">...</h2>
</div>

// Toast container
<div aria-live="polite" aria-atomic="false">
  <div role="status" aria-live="polite">...</div>  // info/success
  <div role="alert" aria-live="assertive">...</div> // error/warning
</div>

// Error boundary
<div role="alert">
  <p>Something went wrong</p>
</div>
```

### 11.3 Screen Reader

- All overlays announce themselves via `role="dialog"` or `role="alert"`
- Command palette results count announced: `"3 results found"`
- Toast count announced: `"2 new notifications"`
- Error boundary announces error state immediately

---

## 12. Implementation Files

### New Files to Create

| File | Purpose |
|------|---------|
| `src/renderer/main/overlays/CommandPalette.tsx` | Redesigned command palette |
| `src/renderer/main/overlays/CommandRegistry.ts` | Command type definitions + registry |
| `src/renderer/main/overlays/fuzzy.ts` | Fuzzy matching algorithm |
| `src/renderer/main/overlays/Modal.tsx` | Shared modal wrapper component |
| `src/renderer/main/overlays/useFocusTrap.ts` | Focus trap hook |
| `src/renderer/main/overlays/ToolApprovalModal.tsx` | Redesigned approval modal |
| `src/renderer/main/overlays/Toast.tsx` | Redesigned toast system |
| `src/renderer/main/overlays/ToastContainer.tsx` | Toast container + positioning |
| `src/renderer/main/overlays/ErrorFallback.tsx` | Illustrated error boundary fallback |
| `src/renderer/main/overlays/AboutCodexa.tsx` | Redesigned about dialog |
| `src/renderer/main/overlays/overlays.css` | All overlay styles (single file) |

### Modified Files

| File | Changes |
|------|---------|
| `src/renderer/main/App.tsx` | Import from `overlays/`, update overlay rendering |
| `src/renderer/main/dashboard.css` | Remove old overlay styles (palette, approval, toast, about) |
| `src/renderer/main/motion.ts` | Add `slideUp`, `slideRight` variants |

### Dependencies

| Package | Purpose | Required? |
|---------|---------|-----------|
| `fuse.js` | Fuzzy search | Optional (custom impl possible) |
| `framer-motion` | Already installed | Yes |
| `lucide-react` | Already installed | Yes |

---

## Appendix: Full Overlay CSS Reset

Remove these old classes from `dashboard.css` and move to `overlays.css`:

```
.palette-backdrop, .palette-box, .palette-input-row, .palette-icon, .palette-input,
.palette-esc, .palette-list, .palette-item, .palette-item-icon, .palette-item-label,
.palette-item-sub, .palette-hint, .palette-trigger, .palette-trigger-text,
.toast-container, .toast, .toast-info, .toast-success, .toast-warning, .toast-error,
.toast-icon, .toast-msg, .toast-close,
.approval-backdrop, .approval-modal, .approval-icon, .approval-title, .approval-reason,
.approval-label, .approval-tool-info, .approval-tool-input, .approval-tool-name,
.approval-code, .approval-actions, .approval-deny, .approval-allow, .approval-tool-meta,
.about-backdrop, .about-panel, .about-close, .about-hero, .about-mark, .about-title,
.about-lede, .about-operates, .about-chip, .about-grid, .about-card, .about-card-ico,
.about-card-text, .about-foot
```

---

*This document is the canonical reference for all overlay surfaces in Codexa.
All new overlay work must follow this spec. Last updated: 2026-06-26.*
