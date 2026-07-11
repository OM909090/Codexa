# Codexa Sidebar & Navigation System — Design Document

> Version 2.0 — Complete rearchitecture of the sidebar navigation infrastructure.
> Design reference: Linear, Arc Browser, Notion, Raycast, VS Code sidebar.

---

## 1. Current State Analysis

### 1.1 What Works

| Aspect | Detail |
|---|---|
| **Spatial design system** | CSS custom properties (`--sidebar-bg`, `--sidebar-hover`, `--sidebar-active`) provide a consistent dark glassmorphic palette. The translucent `backdrop-filter: blur(30px)` is modern and cohesive with the window shell. |
| **Session grouping** | `useSessionsGrouped()` groups sessions by platform (Desktop, Code Editor, Telegram) with collapsible sections. The grouping data model is clean. |
| **Framer Motion integration** | `SPRING` transitions (`stiffness: 400, damping: 30`) are snappy. Hover `x: 2` micro-interactions add tactile feel. `AnimatePresence` on group collapse/expand is correct. |
| **Accessibility baseline** | `role="navigation"`, `aria-label`, `aria-expanded`, `aria-selected`, keyboard handlers on `Enter`/`Space` exist. |
| **Token usage display** | `sess-tokens` badge shows `inputTokens + outputTokens` with K-formatting. |

### 1.2 What's Broken / Problematic

| Problem | Impact |
|---|---|
| **Fixed 236px width, no collapse** | Wastes horizontal real estate. On smaller screens (1366px), the 236px sidebar + main pane feels cramped. No icon-only mode exists. |
| **"New Task" button is a plain button** | Positioned at the very top, competing with workspace tabs. No visual hierarchy — it doesn't feel like the primary action. |
| **Workspace tabs are tiny icon-only pills** | The two `.icon-tab` elements (Sparkle, Code) are 34px tall with 15px icons. No labels, no tooltips, no workspace switching context. They feel like an afterthought. |
| **Home nav row is redundant** | Clicking "Home" navigates to `dashboard`, same as the Assistant workspace tab. This duplicates the workspace tabs conceptually. |
| **Session list lacks metadata** | Sessions show only a title and token count. No timestamps, no status indicators, no pin/archive, no workspace color coding. The `createdAt` field from `SessionEntry` is unused. |
| **Search is inline and basic** | A plain `<input>` that expands inline. No spotlight overlay, no fuzzy matching, no keyboard shortcut to invoke. The toggle button (`showSearch`) is cramped next to "Sort". |
| **No context menu on sessions** | The `Dots` icon appears on hover but has no `onClick` handler — it's purely decorative. No rename, pin, delete, archive actions. |
| **Bottom zone is flat** | "About Codexa" and "Settings" are plain `.nav-row` items. No visual separation, no account/status indicator, no help shortcut. |
| **Group header has no keyboard collapse** | `onKeyDown` only handles Enter/Space, not arrow keys. No focus ring management. |
| **No visual workspace identity** | Sessions don't show which workspace they belong to. The `workspace` field on `SessionEntry` is unused in the sidebar rendering. |

### 1.3 What's Dated

| Dated Pattern | Modern Alternative |
|---|---|
| Flat list of sessions with no visual hierarchy | Pinned/favorites section, recency-based grouping, visual activity indicators |
| Inline search toggle | Spotlight/Cmd+K overlay with fuzzy search |
| Icon-only workspace tabs | Labeled pill/tab switcher with active indicator bar |
| No collapse state | Persistent collapsed/expanded state with icon-only mode |
| "About Codexa" in main nav | Move to bottom zone with account/help |
| No hover preview or rich interaction | Right-click context menus, hover cards, drag-to-reorder |

---

## 2. New Design Vision

### 2.1 Design Principles

1. **Density with clarity** — Every pixel earns its place. Information-rich but never cluttered.
2. **Spatial layering** — The sidebar is a distinct spatial plane with its own depth, not just a column.
3. **Progressive disclosure** — Show the minimum by default. Expand on demand (search, context menus, collapsed metadata).
4. **Keyboard-first** — Every action reachable via keyboard. Spotlight search as the primary navigation accelerator.
5. **Workspace identity** — Each workspace has a color, an icon, a personality. Switching workspaces should feel like switching contexts.

### 2.2 Visual Identity

```
┌─────────────────────────────────────────────────┐
│  ░░░ SIDEBAR SURFACE ░░░                        │
│  Glassmorphic dark panel                        │
│  backdrop-filter: blur(30px) saturate(120%)     │
│  Background: rgba(8, 14, 16, 0.50)             │
│  Border-right: 1px hairline teal (0.06 alpha)   │
│                                                   │
│  ┌─ TOP ZONE ──────────────────────────────┐    │
│  │  Logo/Brand  ·  Quick Actions  ·  Search│    │
│  └──────────────────────────────────────────┘    │
│                                                   │
│  ┌─ WORKSPACE SWITCHER ────────────────────┐    │
│  │  [Assistant] [Code] [Settings]           │    │
│  │  Pill tabs with color accent bars        │    │
│  └──────────────────────────────────────────┘    │
│                                                   │
│  ┌─ SESSION LIST ──────────────────────────┐    │
│  │  ★ Pinned (collapsible)                  │    │
│  │    ├ Session title    12K  ·2m           │    │
│  │    └ Session title     3K  ·1h           │    │
│  │  Recent (collapsible)                    │    │
│  │    ├ Session title     8K  ·3h           │    │
│  │    └ Session title    45K  ·1d           │    │
│  │  Archived (collapsible)                  │    │
│  └──────────────────────────────────────────┘    │
│                                                   │
│  ┌─ BOTTOM ZONE ──────────────────────────┐    │
│  │  [Settings]  [Help]  [Account/Avatar]   │    │
│  └──────────────────────────────────────────┘    │
└─────────────────────────────────────────────────┘
```

---

## 3. Layout Architecture

### 3.1 Dimensions

| Property | Value | Notes |
|---|---|---|
| `--sidebar-width` | `260px` | Expanded width. Increased from 236px for better readability. |
| `--sidebar-width-collapsed` | `56px` | Icon-only mode. Fits icon + padding. |
| `--sidebar-transition` | `280ms cubic-bezier(0.22, 1, 0.36, 1)` | Smooth expand/collapse. |
| `--sidebar-z` | `10` | Above main pane content. |
| `--sidebar-padding-x` | `8px` | Horizontal padding inside sidebar. |
| `--sidebar-padding-top` | `6px` | Below titlebar. |

### 3.2 Collapse Behavior

```
EXPANDED (260px)                    COLLAPSED (56px)
┌──────────────────────┐            ┌──────────┐
│ ☰ Logo  [🔍] [+]    │            │ ☰ Logo   │
│                      │            │          │
│ [Assistant] [Code]   │   ──►      │ [✦] [⟨⟩] │
│                      │   ◄──      │          │
│ ★ Pinned             │            │ ★        │
│   Session 1   12K   │            │   ●      │
│   Session 2    3K   │            │   ●      │
│ Recent               │            │          │
│   Session 3    8K   │            │   ●      │
│                      │            │          │
│ ⚙ Settings  ? Help  │            │ ⚙  ?  👤 │
└──────────────────────┘            └──────────┘
```

**Collapse state is persisted to `localStorage`** so it survives restarts.

**Tooltips on collapsed items:** Every icon in collapsed mode gets a `data-tooltip` attribute with a CSS tooltip (not a title attribute — for styled tooltips).

### 3.3 CSS Architecture

```css
/* ── Sidebar root ─────────────────────────────────────────────────────── */
.sidebar {
  --sb-w: var(--sidebar-width);
  width: var(--sb-w);
  flex: 0 0 var(--sb-w);
  background: var(--sidebar-bg);
  backdrop-filter: blur(30px) saturate(120%);
  -webkit-backdrop-filter: blur(30px) saturate(120%);
  color: var(--sidebar-text);
  border-right: 1px solid var(--sidebar-hair);
  display: flex;
  flex-direction: column;
  padding: var(--sidebar-padding-top) var(--sidebar-padding-x) 10px;
  min-height: 0;
  position: relative;
  z-index: var(--sidebar-z);
  transition: width var(--sidebar-transition),
              flex var(--sidebar-transition),
              padding var(--sidebar-transition);
  overflow: hidden;
}

/* Collapsed state */
.sidebar.collapsed {
  --sb-w: var(--sidebar-width-collapsed);
}
.sidebar.collapsed .sidebar-label { display: none; }
.sidebar.collapsed .sb-scroll .nav-row .label,
.sidebar.collapsed .sb-section .title,
.sidebar.collapsed .sb-section .acts,
.sidebar.collapsed .sb-group-label,
.sidebar.collapsed .sb-group-count,
.sidebar.collapsed .sb-group-chevron,
.sidebar.collapsed .sess .label,
.sidebar.collapsed .sess .sess-tokens,
.sidebar.collapsed .sess .more,
.sidebar.collapsed .new-btn .grow,
.sidebar.collapsed .new-btn .end {
  display: none;
}
.sidebar.collapsed .new-btn {
  justify-content: center;
  padding: 8px;
}
.sidebar.collapsed .nav-row {
  justify-content: center;
  padding: 8px;
}
.sidebar.collapsed .icon-tab {
  justify-content: center;
}
```

### 3.4 Zone Layout (Flexbox)

```css
/* Top zone: fixed, never scrolls */
.sidebar-top-zone {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* Scroll zone: grows, contains sessions */
.sb-scroll {
  flex: 1 1 0;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 0;
}

/* Bottom zone: fixed, pinned to bottom */
.sidebar-bottom-zone {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--sidebar-hair);
}
```

---

## 4. Navigation Structure

### 4.1 Top Zone

```tsx
<div className="sidebar-top-zone">
  {/* Brand / Logo + collapse toggle */}
  <div className="sidebar-brand">
    <div className="sidebar-logo">
      <Sparkle width={18} height={18} />
    </div>
    <span className="sidebar-label sidebar-brand-text">Codexa</span>
    <button
      className="sidebar-collapse-btn"
      onClick={onToggleCollapse}
      aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
      title={collapsed ? "Expand" : "Collapse"}
    >
      {collapsed ? <ChevronRight width={14} height={14} /> : <ChevronLeft width={14} height={14} />}
    </button>
  </div>

  {/* New Task button — primary CTA */}
  <motion.button
    className="new-task-btn"
    whileHover={{ scale: 1.015 }}
    whileTap={{ scale: 0.985 }}
    transition={SPRING}
    onClick={() => onNavigate('dashboard')}
    aria-label="New task"
  >
    <Plus width={15} height={15} />
    <span className="new-task-label">New Task</span>
    <kbd className="new-task-kbd">⌘N</kbd>
  </motion.button>

  {/* Quick search */}
  <button
    className="sidebar-search-btn"
    onClick={onOpenSearch}
    aria-label="Search sessions (⌘/)"
  >
    <Search width={14} height={14} />
    <span className="sidebar-label">Search</span>
    <kbd className="sidebar-kbd">⌘/</kbd>
  </button>
</div>
```

### 4.2 Workspace Switcher (see Section 5)

### 4.3 Scroll Zone — Session List

Organized into three collapsible groups:
- **Pinned** — User-pinned sessions, always at top
- **Recent** — Sessions sorted by `createdAt` descending
- **Archived** — Soft-deleted sessions (recoverable)

### 4.4 Bottom Zone

```tsx
<div className="sidebar-bottom-zone">
  <button className="nav-row" onClick={() => onNavigate('settings')}>
    <span className="glyph"><Gear width={14} height={14} /></span>
    <span className="label">Settings</span>
    <kbd className="sidebar-kbd">⌘,</kbd>
  </button>

  <button className="nav-row" onClick={onOpenHelp}>
    <span className="glyph"><HelpCircle width={14} height={14} /></span>
    <span className="label">Help</span>
  </button>

  <button className="nav-row nav-row-account" onClick={onOpenAccount}>
    <span className="avatar-mini">
      <span className="avatar-face" />
    </span>
    <span className="label">Account</span>
    <span className="status-dot online" />
  </button>
</div>
```

---

## 5. Workspace Switcher

### 5.1 Design

The workspace switcher replaces the current tiny `.icon-tabs` with a horizontal pill/tab bar. Each workspace has:
- An icon
- A label (visible in expanded mode)
- A color accent (used for the active indicator bar)
- A keyboard shortcut badge

```
┌──────────────────────────────────────────────┐
│  [✦ Assistant]  [⟨⟩ Code]  [⚙ Settings]     │
│   ▔▔▔▔▔▔▔▔▔                                │
│   Active indicator: 2px solid bar below      │
└──────────────────────────────────────────────┘
```

### 5.2 Workspace Definitions

```tsx
const WORKSPACES: WorkspaceConfig[] = [
  {
    id: 'dashboard',
    icon: Sparkle,
    label: 'Assistant',
    color: 'var(--cyan-glow)',       // #5fbfc7
    shortcut: '⌘1',
  },
  {
    id: 'code',
    icon: Code,
    label: 'Code',
    color: '#a78bfa',                // violet
    shortcut: '⌘2',
  },
  {
    id: 'settings',
    icon: Gear,
    label: 'Settings',
    color: 'var(--muted-text)',      // #889696
    shortcut: '⌘,',
  },
]
```

### 5.3 CSS

```css
/* ── Workspace switcher ──────────────────────────────────────────────── */
.workspace-switcher {
  display: flex;
  gap: 2px;
  padding: 4px;
  background: rgba(4, 11, 15, 0.3);
  border-radius: var(--rsm);
  border: 1px solid var(--sidebar-hair);
  margin-bottom: 6px;
}

.workspace-tab {
  position: relative;
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 8px;
  border-radius: calc(var(--rsm) - 2px);
  background: transparent;
  border: none;
  color: var(--sidebar-text-dim);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  transition: color 180ms ease, background 180ms ease;
  white-space: nowrap;
}

.workspace-tab:hover {
  color: var(--sidebar-text);
  background: rgba(95, 191, 199, 0.06);
}

.workspace-tab.active {
  color: var(--text);
  background: rgba(95, 191, 199, 0.10);
}

/* Active indicator bar */
.workspace-tab.active::after {
  content: '';
  position: absolute;
  bottom: -1px;
  left: 50%;
  transform: translateX(-50%);
  width: 60%;
  height: 2px;
  border-radius: 1px;
  background: var(--ws-color, var(--accent));
  animation: indicatorIn 220ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

@keyframes indicatorIn {
  from { width: 0; opacity: 0; }
  to { width: 60%; opacity: 1; }
}

.workspace-tab-icon {
  display: flex;
  flex-shrink: 0;
}

.workspace-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
}

.workspace-tab-kbd {
  font-size: 10px;
  color: var(--sidebar-text-dim);
  opacity: 0;
  transition: opacity 120ms ease;
}
.workspace-tab:hover .workspace-tab-kbd,
.sidebar.collapsed .workspace-tab-kbd {
  opacity: 0.6;
}

/* Collapsed: show only icon, centered */
.sidebar.collapsed .workspace-tab {
  justify-content: center;
  padding: 0;
}
.sidebar.collapsed .workspace-tab-label,
.sidebar.collapsed .workspace-tab-kbd {
  display: none;
}
```

### 5.4 Collapsed Mode

In collapsed mode, workspace tabs become icon-only vertical pills:

```
┌──────┐
│  ✦   │  (active: accent background)
│  ⟨⟩  │
│  ⚙   │
└──────┘
```

---

## 6. Session List

### 6.1 Session Item Design

Each session item shows:

```
┌──────────────────────────────────────────┐
│ ●  Session Title              12.3K  ·2m │
│    ▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔  │
│    Status dot · Title · Tokens · Time    │
└──────────────────────────────────────────┘
```

**Elements per item:**
1. **Color dot** — Workspace color indicator (4px circle)
2. **Title** — Session title, truncated with ellipsis
3. **Token badge** — `12.3K` format, right-aligned, monospace
4. **Timestamp** — Relative time (`2m`, `1h`, `3d`), right-aligned
5. **Pin indicator** — Star icon, visible on hover or when pinned
6. **More button** — Opens context menu (3-dot icon)

### 6.2 Session Item CSS

```css
/* ── Session item ────────────────────────────────────────────────────── */
.sess-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--rsm);
  cursor: pointer;
  color: var(--sidebar-text);
  transition: background 120ms ease;
  position: relative;
  min-height: 32px;
}

.sess-item:hover {
  background: var(--sidebar-hover);
}

.sess-item.selected {
  background: var(--sidebar-active);
}

/* Workspace color dot */
.sess-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--ws-color, var(--accent));
}

/* Session title */
.sess-title {
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12.5px;
  font-weight: 400;
  line-height: 1.4;
}

/* Token count badge */
.sess-tokens {
  font-size: 10px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--sidebar-text-dim);
  background: rgba(95, 191, 199, 0.06);
  padding: 1px 5px;
  border-radius: 4px;
  flex-shrink: 0;
}

/* Relative timestamp */
.sess-time {
  font-size: 10.5px;
  color: var(--text-faint);
  flex-shrink: 0;
  min-width: 28px;
  text-align: right;
}

/* Pin indicator (star) */
.sess-pin {
  display: none;
  color: var(--amber);
  flex-shrink: 0;
}
.sess-item.pinned .sess-pin {
  display: flex;
}
.sess-item:hover .sess-pin {
  display: flex;
}

/* More button (context menu trigger) */
.sess-more {
  opacity: 0;
  color: var(--sidebar-text-dim);
  display: flex;
  flex-shrink: 0;
  padding: 2px;
  border-radius: 4px;
  transition: opacity 120ms ease, color 120ms ease, background 120ms ease;
}
.sess-item:hover .sess-more {
  opacity: 1;
}
.sess-more:hover {
  color: var(--accent);
  background: rgba(95, 191, 199, 0.08);
}

/* ── Pinned section highlight ─────────────────────────────────────────── */
.sess-section.pinned {
  margin-bottom: 4px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--sidebar-hair);
}
```

### 6.3 Group Headers

```css
/* ── Session group header ────────────────────────────────────────────── */
.sess-group-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px 4px;
  cursor: pointer;
  user-select: none;
  border-radius: var(--rsm);
  transition: background 120ms ease;
}

.sess-group-header:hover {
  background: var(--sidebar-hover);
}

.sess-group-icon {
  font-size: 12px;
  line-height: 1;
}

.sess-group-label {
  flex: 1;
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.6px;
  color: var(--sidebar-text-dim);
}

.sess-group-count {
  font-size: 10px;
  font-weight: 500;
  color: var(--text-faint);
  background: rgba(95, 191, 199, 0.06);
  padding: 0 5px;
  border-radius: 8px;
  min-width: 18px;
  text-align: center;
}

.sess-group-chevron {
  display: flex;
  color: var(--sidebar-text-dim);
  transition: transform 200ms ease;
  opacity: 0.5;
}

.sess-group-chevron.collapsed {
  transform: rotate(-90deg);
}

.sess-group-items {
  overflow: hidden;
}
```

### 6.4 Context Menu

A right-click or three-dot-click context menu for sessions:

```
┌─────────────────────────┐
│ 📌  Pin to top          │
│ ✏️  Rename              │
│ ─────────────────────── │
│ 📁  Archive             │
│ 🗑️  Delete              │
│ ─────────────────────── │
│ 📋  Copy session ID     │
│ 🔗  Share link          │
└─────────────────────────┘
```

**CSS for context menu:**

```css
/* ── Context Menu ────────────────────────────────────────────────────── */
.ctx-menu {
  position: fixed;
  z-index: 9999;
  min-width: 180px;
  background: var(--panel-solid);
  border: 1px solid var(--hair);
  border-radius: var(--rsm);
  padding: 4px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5),
              0 0 0 1px rgba(95, 191, 199, 0.06),
              inset 0 1px 0 rgba(255, 255, 255, 0.04);
  animation: ctxIn 140ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

@keyframes ctxIn {
  from { opacity: 0; transform: scale(0.95) translateY(-4px); }
  to { opacity: 1; transform: none; }
}

.ctx-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: calc(var(--rsm) - 2px);
  cursor: pointer;
  font-size: 12.5px;
  color: var(--sidebar-text);
  transition: background 100ms ease;
  white-space: nowrap;
}

.ctx-item:hover {
  background: var(--sel);
}

.ctx-item.danger {
  color: #f87171;
}
.ctx-item.danger:hover {
  background: rgba(248, 113, 113, 0.1);
}

.ctx-icon {
  width: 16px;
  display: flex;
  justify-content: center;
  color: var(--sidebar-text-dim);
}
.ctx-item:hover .ctx-icon {
  color: var(--sidebar-text);
}

.ctx-label { flex: 1; }

.ctx-kbd {
  font-size: 10.5px;
  color: var(--text-faint);
}

.ctx-sep {
  height: 1px;
  background: var(--hair);
  margin: 4px 8px;
}
```

### 6.5 Relative Time Formatter

```tsx
function formatRelativeTime(createdAt: number): string {
  const now = Date.now()
  const diff = now - createdAt
  const minutes = Math.floor(diff / 60_000)
  const hours = Math.floor(diff / 3_600_000)
  const days = Math.floor(diff / 86_400_000)

  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (hours < 24) return `${hours}h`
  if (days < 30) return `${days}d`
  return new Date(createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}
```

### 6.6 Session Item Component (New)

```tsx
interface SessionItemProps {
  session: SessionEntry
  isActive: boolean
  isPinned: boolean
  onRestore: (id: string) => void
  onPin: (id: string) => void
  onArchive: (id: string) => void
  onDelete: (id: string) => void
  onRename: (id: string) => void
}

const SessionItem = memo(function SessionItem({
  session, isActive, isPinned, onRestore, onPin, onArchive, onDelete, onRename
}: SessionItemProps) {
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxPos, setCtxPos] = useState({ x: 0, y: 0 })

  const tokens = (session.inputTokens ?? 0) + (session.outputTokens ?? 0)
  const tokenLabel = tokens >= 1000
    ? `${(tokens / 1000).toFixed(1)}K`
    : tokens > 0 ? String(tokens) : ''

  const relTime = formatRelativeTime(session.createdAt)
  const wsColor = WORKSPACE_COLORS[session.workspace] ?? 'var(--accent)'

  const handleContext = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setCtxPos({ x: e.clientX, y: e.clientY })
    setCtxOpen(true)
  }, [])

  return (
    <>
      <motion.div
        className={`sess-item ${isActive ? 'selected' : ''} ${isPinned ? 'pinned' : ''}`}
        style={{ '--ws-color': wsColor } as React.CSSProperties}
        whileHover={{ x: 2 }}
        transition={SPRING}
        role="button"
        tabIndex={0}
        aria-label={`Session: ${session.title}`}
        onClick={() => onRestore(session.id)}
        onContextMenu={handleContext}
      >
        <span className="sess-dot" />
        <span className="sess-title">{session.title}</span>
        {tokenLabel && <span className="sess-tokens">{tokenLabel}</span>}
        <span className="sess-time">{relTime}</span>
        <span className="sess-pin"><Star width={11} height={11} fill="currentColor" /></span>
        <button
          className="sess-more"
          onClick={(e) => { e.stopPropagation(); handleContext(e) }}
          aria-label="Session options"
        >
          <Dots width={13} height={13} />
        </button>
      </motion.div>

      {ctxOpen && (
        <ContextMenu
          x={ctxPos.x}
          y={ctxPos.y}
          onClose={() => setCtxOpen(false)}
          items={[
            { icon: <Star width={13} height={13} />, label: isPinned ? 'Unpin' : 'Pin to top', onClick: () => onPin(session.id) },
            { icon: <Edit3 width={13} height={13} />, label: 'Rename', onClick: () => onRename(session.id) },
            { sep: true },
            { icon: <Archive width={13} height={13} />, label: 'Archive', onClick: () => onArchive(session.id) },
            { icon: <Trash2 width={13} height={13} />, label: 'Delete', onClick: () => onDelete(session.id), danger: true },
            { sep: true },
            { icon: <Copy width={13} height={13} />, label: 'Copy ID', onClick: () => navigator.clipboard.writeText(session.id) },
          ]}
        />
      )}
    </>
  )
})
```

---

## 7. Search — Spotlight-Style Overlay

### 7.1 Design

Triggered by `⌘/` (or `Ctrl+/`). Opens a centered spotlight overlay similar to Raycast/Alfred.

```
┌──────────────────────────────────────────────┐
│  🔍  Search sessions, commands…        ⌘/    │
├──────────────────────────────────────────────┤
│  📌 Pinned                                  │
│    ↗ Build the sidebar redesign     12K ·2m │
│  📁 Recent                                  │
│    ↗ Debug the auth flow              3K ·1h │
│    ↗ Refactor database layer          8K ·3h │
│  ⚡ Commands                                │
│    → New Task                             │
│    → Open Code Workspace                 │
│    → Settings                            │
├──────────────────────────────────────────────┤
│  ↑↓ navigate · Enter select · Esc close     │
└──────────────────────────────────────────────┘
```

### 7.2 CSS

```css
/* ── Spotlight Search Overlay ────────────────────────────────────────── */
.spotlight-backdrop {
  position: fixed;
  inset: 0;
  z-index: 8000;
  background: rgba(0, 0, 0, 0.65);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 14vh;
  animation: fadeIn 180ms ease both;
}

.spotlight-box {
  width: min(520px, 94vw);
  background: var(--panel);
  backdrop-filter: blur(40px) saturate(140%);
  -webkit-backdrop-filter: blur(40px) saturate(140%);
  border: 1px solid var(--hair);
  border-radius: 14px;
  box-shadow: 0 32px 80px rgba(0, 0, 0, 0.7),
              inset 0 1px 0 rgba(255, 255, 255, 0.05);
  overflow: hidden;
  animation: spotlightIn 200ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

@keyframes spotlightIn {
  from { opacity: 0; transform: scale(0.96) translateY(-8px); }
  to { opacity: 1; transform: none; }
}

.spotlight-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--hair);
}

.spotlight-input {
  flex: 1;
  background: none;
  border: none;
  outline: none;
  color: var(--text);
  font: inherit;
  font-size: 15px;
  letter-spacing: -0.01em;
}

.spotlight-input::placeholder {
  color: var(--text-dim);
}

.spotlight-esc {
  background: var(--hover);
  border: 1px solid var(--hair);
  border-radius: 5px;
  color: var(--text-dim);
  font: inherit;
  font-size: 11px;
  padding: 2px 7px;
  cursor: pointer;
}

.spotlight-results {
  padding: 6px;
  max-height: 360px;
  overflow-y: auto;
}

.spotlight-section {
  padding: 6px 10px 4px;
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.6px;
  color: var(--text-faint);
}

.spotlight-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 9px;
  cursor: pointer;
  transition: background 100ms ease;
}

.spotlight-item:hover,
.spotlight-item.selected {
  background: var(--sel);
}

.spotlight-item-icon {
  width: 20px;
  display: flex;
  justify-content: center;
  color: var(--accent);
  flex-shrink: 0;
}

.spotlight-item-label {
  flex: 1;
  font-size: 13px;
  font-weight: 500;
}

.spotlight-item-meta {
  font-size: 11px;
  color: var(--text-dim);
  white-space: nowrap;
}

.spotlight-hint {
  padding: 8px 16px;
  font-size: 11px;
  color: var(--text-faint);
  border-top: 1px solid var(--hair);
}
```

### 7.3 Keyboard Navigation

```tsx
function SpotlightSearch({ open, onClose, sessions, onRestore }: SpotlightProps) {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const results = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filteredSessions = q
      ? sessions.filter(s => s.title.toLowerCase().includes(q))
      : sessions
    const pinned = filteredSessions.filter(s => pinnedIds.has(s.id))
    const recent = filteredSessions.filter(s => !pinnedIds.has(s.id))
    return { pinned, recent, total: pinned.length + recent.length }
  }, [query, sessions, pinnedIds])

  useEffect(() => {
    if (open) {
      setQuery('')
      setSelected(0)
      setTimeout(() => inputRef.current?.focus(), 50)
    }
  }, [open])

  const allItems = [
    ...results.pinned.map(s => ({ type: 'session' as const, session: s })),
    ...results.recent.map(s => ({ type: 'session' as const, session: s })),
    ...(!query.trim() ? QUICK_ACTIONS.map(a => ({ type: 'command' as const, action: a })) : []),
  ]

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { onClose(); return }
    if (e.key === 'ArrowDown') { setSelected(s => Math.min(s + 1, allItems.length - 1)); return }
    if (e.key === 'ArrowUp') { setSelected(s => Math.max(s - 1, 0)); return }
    if (e.key === 'Enter') {
      const item = allItems[selected]
      if (item?.type === 'session') onRestore(item.session.id)
      else if (item?.type === 'command') onSend(item.action.prompt)
      onClose()
    }
  }

  // ... render spotlight overlay
}
```

---

## 8. New Task Button

### 8.1 Design

The "New Task" button is now the **primary call-to-action** in the sidebar. It uses a gradient background and more prominent styling.

```
┌──────────────────────────────────────┐
│  ✦  New Task                   ⌘N   │
│  ▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔  │
│  Gradient: accent-soft → accent      │
│  Border: 1px accent at 15% alpha     │
│  Hover: scale 1.015, glow intensify  │
└──────────────────────────────────────┘
```

### 8.2 CSS

```css
/* ── New Task button ─────────────────────────────────────────────────── */
.new-task-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  background: linear-gradient(
    135deg,
    rgba(95, 191, 199, 0.10),
    rgba(95, 191, 199, 0.06)
  );
  border: 1px solid rgba(95, 191, 199, 0.15);
  color: var(--accent);
  border-radius: var(--rsm);
  padding: 8px 10px;
  font: inherit;
  font-weight: 600;
  font-size: 13px;
  cursor: pointer;
  margin-bottom: 6px;
  transition: background 180ms ease,
              border-color 180ms ease,
              box-shadow 180ms ease;
  position: relative;
  overflow: hidden;
}

.new-task-btn::before {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    135deg,
    rgba(95, 191, 199, 0.08),
    transparent 60%
  );
  opacity: 0;
  transition: opacity 180ms ease;
}

.new-task-btn:hover {
  background: linear-gradient(
    135deg,
    rgba(95, 191, 199, 0.14),
    rgba(95, 191, 199, 0.08)
  );
  border-color: rgba(95, 191, 199, 0.25);
  box-shadow: 0 0 16px rgba(95, 191, 199, 0.12);
}

.new-task-btn:hover::before {
  opacity: 1;
}

.new-task-label {
  flex: 1;
  text-align: left;
}

.new-task-kbd {
  font-size: 10px;
  font-weight: 500;
  color: var(--sidebar-text-dim);
  background: rgba(95, 191, 199, 0.08);
  padding: 1px 5px;
  border-radius: 4px;
  opacity: 0.6;
  transition: opacity 120ms ease;
}
.new-task-btn:hover .new-task-kbd {
  opacity: 1;
}

/* Collapsed: center the plus icon */
.sidebar.collapsed .new-task-btn {
  justify-content: center;
  padding: 8px;
}
.sidebar.collapsed .new-task-label,
.sidebar.collapsed .new-task-kbd {
  display: none;
}
```

### 8.3 Quick-Start Templates (Future)

When the user long-presses the New Task button or clicks the `⌘N` shortcut dropdown, show quick-start templates:

```
┌─────────────────────────────────┐
│  ✦  New Task                    │
│  ──────────────────────────────  │
│  💬  Chat (default)             │
│  🖥️  System Diagnostics         │
│  📁  File Operations            │
│  🌐  Web Research               │
│  💻  Code Review                │
│  📸  Screenshot Analysis        │
└─────────────────────────────────┘
```

---

## 9. Collapse/Expand — Icon-Only Mode

### 9.1 Toggle Button

Positioned in the brand row, a small chevron toggle:

```tsx
<button
  className="sidebar-collapse-btn"
  onClick={onToggleCollapse}
  aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
  title={collapsed ? "Expand sidebar (⌘B)" : "Collapse sidebar (⌘B)"}
>
  {collapsed ? <ChevronRight width={14} height={14} /> : <ChevronLeft width={14} height={14} />}
</button>
```

### 9.2 CSS

```css
.sidebar-collapse-btn {
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: transparent;
  border: none;
  color: var(--sidebar-text-dim);
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
  flex-shrink: 0;
}

.sidebar-collapse-btn:hover {
  background: var(--sidebar-hover);
  color: var(--sidebar-text);
}

/* ── Tooltip (collapsed mode) ──────────────────────────────────────── */
[data-tooltip] {
  position: relative;
}

[data-tooltip]::after {
  content: attr(data-tooltip);
  position: absolute;
  left: calc(100% + 8px);
  top: 50%;
  transform: translateY(-50%);
  background: var(--panel-solid);
  color: var(--text);
  border: 1px solid var(--hair);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 11.5px;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  transition: opacity 120ms ease;
  z-index: 100;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
}

[data-tooltip]:hover::after {
  opacity: 1;
}

/* Only show tooltips in collapsed mode */
.sidebar:not(.collapsed) [data-tooltip]::after {
  display: none;
}
```

### 9.3 Keyboard Shortcut

`⌘B` (or `Ctrl+B`) toggles collapse state. State is persisted:

```tsx
const [collapsed, setCollapsed] = useState(() => {
  return localStorage.getItem('sidebar-collapsed') === 'true'
})

useEffect(() => {
  localStorage.setItem('sidebar-collapsed', String(collapsed))
}, [collapsed])

useEffect(() => {
  function onKeyDown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'b') {
      e.preventDefault()
      setCollapsed(c => !c)
    }
  }
  window.addEventListener('keydown', onKeyDown)
  return () => window.removeEventListener('keydown', onKeyDown)
}, [])
```

---

## 10. Keyboard Navigation

### 10.1 Global Shortcuts

| Shortcut | Action |
|---|---|
| `⌘B` | Toggle sidebar collapse |
| `⌘/` | Open spotlight search |
| `⌘N` | New task (navigate to dashboard) |
| `⌘1` | Switch to Assistant workspace |
| `⌘2` | Switch to Code workspace |
| `⌘,` | Switch to Settings |
| `⌘K` | Command palette (existing) |
| `↑` / `↓` | Navigate session list (when sidebar focused) |
| `Enter` | Restore selected session |
| `Delete` | Archive selected session |
| `⌘F` | Focus search input (when in sidebar) |

### 10.2 Focus Management

```tsx
// Sidebar keyboard navigation
function useSidebarKeyboard(
  sessions: SessionEntry[],
  activeSessionId: string | undefined,
  onRestore: (id: string) => void,
  onNavigate: (view: View) => void
) {
  const [focusIndex, setFocusIndex] = useState(-1)
  const flatListRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // Only handle when sidebar is focused or no input is focused
      const active = document.activeElement
      if (active?.tagName === 'INPUT' || active?.tagName === 'TEXTAREA') return

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setFocusIndex(i => Math.min(i + 1, sessions.length - 1))
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setFocusIndex(i => Math.max(i - 1, 0))
      }
      if (e.key === 'Enter' && focusIndex >= 0) {
        const session = sessions[focusIndex]
        if (session) onRestore(session.id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sessions, focusIndex, onRestore])

  return { focusIndex, setFocusIndex }
}
```

### 10.3 Focus Ring

```css
/* ── Focus visible ring ─────────────────────────────────────────────── */
.sess-item:focus-visible,
.nav-row:focus-visible,
.workspace-tab:focus-visible,
.new-task-btn:focus-visible,
.sidebar-search-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
  border-radius: var(--rsm);
}

/* Remove default focus ring, use focus-visible only */
.sess-item:focus:not(:focus-visible),
.nav-row:focus:not(:focus-visible) {
  outline: none;
}
```

---

## 11. Animations

### 11.1 Timing Constants

```css
:root {
  /* Sidebar-specific timing */
  --sb-collapse-duration: 280ms;
  --sb-collapse-ease: cubic-bezier(0.22, 1, 0.36, 1);
  --sb-hover-duration: 120ms;
  --sb-hover-ease: ease;
  --sb-expand-duration: 220ms;
  --sb-expand-ease: cubic-bezier(0.22, 1, 0.36, 1);
  --sb-group-duration: 200ms;
  --sb-stagger-step: 30ms;
}
```

### 11.2 Micro-Interactions

| Element | Interaction | Animation |
|---|---|---|
| **Session item hover** | `whileHover={{ x: 2 }}` | Spring: 400 stiffness, 30 damping |
| **Session item tap** | `whileTap={{ scale: 0.99 }}` | Same spring |
| **New Task hover** | `whileHover={{ scale: 1.015 }}` | Same spring |
| **New Task tap** | `whileTap={{ scale: 0.985 }}` | Same spring |
| **Workspace tab active** | `layoutId="workspaceActive"` | Spring with 280ms layout |
| **Group collapse/expand** | `height: 0 → auto` | 200ms ease |
| **Spotlight open** | `scale(0.96) → 1, translateY(-8px) → 0` | 200ms cubic-bezier |
| **Context menu open** | `scale(0.95) translateY(-4px) → 0` | 140ms cubic-bezier |
| **Sidebar collapse** | `width: 260px → 56px` | 280ms cubic-bezier |
| **Tooltip appear** | `opacity: 0 → 1` | 120ms ease |
| **Pin star appear** | `opacity: 0 → 1` on hover | 120ms ease |

### 11.3 List Stagger Animation

Sessions within a group stagger their entrance:

```tsx
<AnimatePresence initial={false}>
  {!collapsed && filtered.length > 0 && (
    <motion.div
      className="sess-group-items"
      initial={{ height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
    >
      <motion.div
        variants={listStagger}
        initial="hidden"
        animate="show"
      >
        {filtered.map((s) => (
          <motion.div key={s.id} variants={listItem}>
            <SessionItem ... />
          </motion.div>
        ))}
      </motion.div>
    </motion.div>
  )}
</AnimatePresence>
```

### 11.4 Active Workspace Indicator Animation

The active workspace tab uses a `layoutId` animation for a smooth sliding indicator:

```tsx
{WORKSPACES.map((ws) => {
  const active = activeView === ws.id
  return (
    <motion.button
      key={ws.id}
      className={`workspace-tab ${active ? 'active' : ''}`}
      style={{ '--ws-color': ws.color } as React.CSSProperties}
      onClick={() => onNavigate(ws.id)}
      whileHover={{ scale: 1.03 }}
      whileTap={{ scale: 0.96 }}
      transition={SPRING}
    >
      {active && (
        <motion.span
          className="workspace-tab-indicator"
          layoutId="workspaceIndicator"
          transition={SPRING}
        />
      )}
      <span className="workspace-tab-icon">
        <ws.icon width={14} height={14} />
      </span>
      <span className="workspace-tab-label">{ws.label}</span>
      <span className="workspace-tab-kbd">{ws.shortcut}</span>
    </motion.button>
  )
})}
```

```css
.workspace-tab-indicator {
  position: absolute;
  bottom: -1px;
  left: 50%;
  transform: translateX(-50%);
  width: 60%;
  height: 2px;
  border-radius: 1px;
  background: var(--ws-color, var(--accent));
}
```

---

## 12. Workspace Color System

Each workspace gets a unique accent color for visual identity:

```tsx
const WORKSPACE_COLORS: Record<string, string> = {
  assistant: '#5fbfc7',   // cyan-glow
  code: '#a78bfa',        // violet
  settings: '#889696',    // muted-text
}

const PLATFORM_COLORS: Record<string, string> = {
  desktop: '#5fbfc7',     // cyan
  code_editor: '#a78bfa', // violet
  telegram: '#60a5fa',    // blue
}
```

These colors are used for:
- Session color dots in the sidebar
- Workspace tab active indicator bars
- Group header accents
- Token badge backgrounds (at 6% opacity)

---

## 13. Implementation File Map

| File | Purpose |
|---|---|
| `src/renderer/main/Sidebar.tsx` | Main sidebar component — restructure into zones |
| `src/renderer/main/Sidebar.css` | New dedicated sidebar stylesheet (extract from dashboard.css) |
| `src/renderer/main/SpotlightSearch.tsx` | New spotlight search overlay component |
| `src/renderer/main/ContextMenu.tsx` | Reusable context menu component |
| `src/renderer/main/WorkspaceSwitcher.tsx` | Extracted workspace switcher component |
| `src/renderer/main/SessionItem.tsx` | Extracted session item component |
| `src/renderer/main/hooks/useSidebarState.ts` | Collapse state, focus index, pinned sessions persistence |
| `src/renderer/main/icons.tsx` | Add missing icons: `ChevronLeft`, `ChevronRight`, `Star`, `Edit3`, `Archive`, `Trash2`, `HelpCircle` |
| `src/renderer/main/motion.ts` | Existing — reuse `SPRING`, `listStagger`, `listItem` |
| `src/renderer/main/App.tsx` | Update sidebar props (add collapse, search, context menu handlers) |

---

## 14. CSS Extraction Plan

Currently, all sidebar CSS lives in `dashboard.css` (lines 196–477). The new plan:

1. **Create `src/renderer/main/Sidebar.css`** — All sidebar-specific styles
2. **Move sidebar-related CSS** from `dashboard.css` to the new file
3. **Keep shared variables** (`:root` block) in `dashboard.css`
4. **Import Sidebar.css** in `Sidebar.tsx`

```tsx
// Sidebar.tsx
import './Sidebar.css'
```

### Files to Extract

From `dashboard.css`, move these selectors to `Sidebar.css`:
- `.sidebar`, `.sb-scroll`
- `.new-btn` → rename to `.new-task-btn`
- `.icon-tabs`, `.icon-tab`, `.icon-tab.accent`, `.icon-tab-glow`
- `.nav-row`, `.nav-row .glyph`, `.nav-row .label`, `.nav-row .trail`, `.nav-row-bottom`
- `.sb-section`, `.sb-section .title`, `.sb-section .acts`
- `.sb-search`
- `.sess`, `.sess.selected`, `.sess .ico`, `.sess .label`, `.sess .more`, `.sess .sess-tokens`
- `.sb-group`, `.sb-group-header`, `.sb-group-icon`, `.sb-group-label`, `.sb-group-count`, `.sb-group-chevron`, `.sb-group-items`

---

## 15. Data Model Extensions

### 15.1 Pinned Sessions

Add to `SessionEntry` (or use a separate localStorage map):

```tsx
// localStorage key: 'codexa-pinned-sessions'
// Value: string[] (session IDs)
const pinnedIds = new Set<string>(
  JSON.parse(localStorage.getItem('codexa-pinned-sessions') ?? '[]')
)
```

### 15.2 Archived Sessions

Add `archivedAt?: number` to `SessionEntry`:

```tsx
interface SessionEntry {
  id: string
  title: string
  workspace: string
  platform: PlatformId
  createdAt: number
  inputTokens?: number
  outputTokens?: number
  archivedAt?: number    // NEW: timestamp when archived
  isPinned?: boolean     // NEW: persisted to localStorage
}
```

### 15.3 Session Ordering

Sessions in each group are ordered:
1. **Pinned sessions** (by `pinnedOrder`, then `createdAt` descending)
2. **Recent sessions** (by `createdAt` descending)
3. **Archived sessions** (by `archivedAt` descending, hidden by default)

---

## 16. Responsive Considerations

| Window Width | Sidebar Behavior |
|---|---|
| `≥ 1200px` | Expanded (260px) |
| `900px – 1199px` | Expanded (240px) — slightly narrower |
| `700px – 899px` | Collapsed (56px) by default |
| `< 700px` | Collapsed (56px), overlay mode with backdrop |

```css
@media (max-width: 899px) {
  .sidebar {
    --sidebar-width: 240px;
  }
}

@media (max-width: 699px) {
  .sidebar {
    position: fixed;
    left: 0;
    top: 0;
    bottom: 0;
    z-index: 100;
  }
  .sidebar:not(.collapsed) {
    box-shadow: 4px 0 24px rgba(0, 0, 0, 0.4);
  }
  .sidebar-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.4);
    z-index: 99;
  }
}
```

---

## 17. Accessibility Checklist

- [ ] All interactive elements have `aria-label`
- [ ] `role="navigation"` on sidebar root
- [ ] `role="tablist"` / `role="tab"` / `aria-selected` on workspace switcher
- [ ] `aria-expanded` on collapsible group headers
- [ ] `aria-current="page"` on active workspace tab
- [ ] Focus trap in spotlight search overlay
- [ ] `Escape` closes any open overlay (search, context menu)
- [ ] Arrow key navigation in session list
- [ ] Screen reader announcements for collapse/expand state changes
- [ ] High-contrast focus rings (`2px solid var(--accent)`)
- [ ] Minimum touch target size: 32px × 32px
- [ ] `prefers-reduced-motion` disables animations:

```css
@media (prefers-reduced-motion: reduce) {
  .sidebar,
  .workspace-tab,
  .sess-item,
  .new-task-btn,
  .spotlight-box,
  .ctx-menu {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
```

---

## 18. Migration Notes

### Breaking Changes

1. CSS class renames:
   - `.new-btn` → `.new-task-btn`
   - `.icon-tabs.ws-tabs` → `.workspace-switcher`
   - `.icon-tab` → `.workspace-tab`
   - `.icon-tab-glow` → `.workspace-tab-indicator`
   - `.sess` → `.sess-item`
   - `.sb-group-header` → `.sess-group-header`

2. Component props:
   - `Sidebar` gains new props: `collapsed`, `onToggleCollapse`, `onOpenSearch`, `pinnedIds`, `onPin`, `onArchive`, `onDelete`, `onRename`

3. CSS extraction:
   - Sidebar styles move from `dashboard.css` to `Sidebar.css`
   - Import chain: `App.tsx` imports `Sidebar.tsx` which imports `Sidebar.css`

### Backward Compatibility

- Keep legacy class names as aliases for 1 release cycle
- CSS custom property names remain unchanged
- `SessionEntry` interface gains optional fields (no breaking changes)

---

*End of document.*
