# Dashboard & Home Screen — Design Infrastructure

> Codexa v2.0 — From spatial HUD to purposeful minimalism
> Author: UI/UX Architecture · June 2026

---

## 1. Current State Analysis

### What Exists

The current dashboard is a single-column scrollable feed inside a `chat-shell` layout. It renders, top-to-bottom:

1. **Capabilities panel** (`Capabilities.tsx`) — shown only when empty (no tasks, no fleet). A 3-column grid of 9 static cards describing what Codexa can do.
2. **Fleet cards** — a `grid-template-columns: repeat(auto-fill, minmax(190px, 1fr))` grid of workspace status cards with left-border accent, status dot, title, tool count, and stop button.
3. **Live task timeline** — chat-style messages with user bubbles (right-aligned), agent text, collapsible thinking blocks, and compact tool entries.
4. **Subagent orchestration** — rendered inside a `.sec-block` div, minimal styling.
5. **Session history** — grouped by platform (Desktop, Code Editor, Telegram), each session is a flat row with dot, title, token count, and time-ago.
6. **App grid** — `repeat(auto-fill, minmax(90px, 1fr))` with generic `<Desktop />` icons for every app, no categories, no search.
7. **Usage bar** — inline flex of token counts and cost, no visualization.
8. **Composer** — sticky bottom, auto-grow textarea, toolbar with attach (disabled), web search toggle, think toggle, mic, and send button.

### What Works

- **Spatial design system**: The `--void`, `--graphite`, `--cyan-glow` token system is coherent. Glass surfaces with `backdrop-filter: blur(20px) saturate(120%)` feel premium.
- **Motion system** (`motion.ts`): Well-structured framer-motion variants (`fadeUp`, `listStagger`, `listItem`, `popIn`, `hoverLift`). Spring constants are tuned well (stiffness 400, damping 30).
- **Chat timeline**: The `LiveCard` → `ChatItem` → `ToolEntry` decomposition is clean. Tool labels are human-readable. Diff badges (+added/-removed) are useful.
- **Fleet cards**: Status pulse animation, workspace accent colors via CSS custom properties, stop button.
- **Composer auto-grow**: The `useLayoutEffect` textarea height calculation works correctly.
- **Radix tooltips**: Properly implemented with portal, arrow, and delay.

### What's Broken or Dated

| Problem | Impact |
|---------|--------|
| **No visual hierarchy** — everything is the same weight. Capabilities, fleet, sessions, apps, usage all scroll at the same pace with no focal point. | User doesn't know where to look first. |
| **Capabilities panel is a dead end** — static cards that describe features but don't let you DO anything. No quick-start actions, no suggestions. | First-time users see a brochure, not a product. |
| **App grid is a placeholder** — every app gets the same `<Desktop />` icon. No real app icons, no categories, no search. | Useless for more than ~12 apps. |
| **Session history has no search** — just a flat list grouped by platform. No filtering, no full-text search, no pinning. | Hard to find old sessions. |
| **Usage display is invisible** — raw numbers in a single flex row. No trends, no per-session breakdown, no cost visualization. | Users can't understand their usage patterns. |
| **No onboarding** — empty state shows capabilities, but there's no guided first-use flow, no tutorial prompts, no "try this" suggestions. | Steep learning curve for new users. |
| **Fleet cards are functional but flat** — no progress indicators, no mini-sparklines, no expandable detail. | Hard to monitor multi-workspace activity. |
| **Chat UX is basic** — no message grouping, no rich markdown rendering in user bubbles, no copy按钮, no reaction/feedback, no retry. | Feels like a prototype, not a product. |
| **Composer has no context** — no file attachments, no workspace selector, no prompt templates, no recent actions. | Power users are limited. |
| **Single-column layout wastes space** — on wide screens (>1200px), content stretches across the full width with no sidebar content, no split view. | Poor use of screen real estate. |
| **No keyboard navigation** — limited `tabIndex` and `onKeyDown` handling. | Accessibility gap. |
| **CSS is 2400+ lines** — monolithic, no CSS modules, no scoping. Risk of style collisions. | Maintenance burden. |

---

## 2. New Design Vision

### Design Philosophy: **Purposeful Density**

Inspired by Linear (structured information density), Arc (spatial context), and Raycast (keyboard-first speed). The dashboard should feel like a **mission control center** — not a chat room, not a landing page.

**Core principles:**

1. **Progressive disclosure** — Show the most important thing first. Everything else is one interaction away.
2. **Contextual density** — On a 1920px screen, show 3 panels. On a 1024px screen, collapse to 1 panel + tabs.
3. **Keyboard-first** — Every action reachable via `Cmd+K` / `Ctrl+K`. The mouse is optional.
4. **Living surface** — The dashboard is never static. It shows real-time state: running tasks, active workspaces, live token counts.
5. **Beautiful emptiness** — Empty states are not blank. They are invitations with actions.

### Visual Direction

Move from the current "spatial HUD" (dark, glassy, teal accents) toward a **warm dark** palette with **one dominant accent** and **structural whitespace**.

```
Before: void-black + translucent glass + cyan glow everywhere
After:  deep charcoal + opaque surfaces + cyan as a functional accent (not decorative)
```

The goal: information should be the visual hero, not the chrome.

---

## 3. Layout System

### Grid Architecture

The dashboard uses a **CSS Grid with named areas** that adapts to 3 breakpoints:

```
┌──────────────────────────────────────────────────────┐
│                    HEADER BAR                         │
├──────────┬───────────────────────────────────────────┤
│          │                                           │
│  SIDEBAR │              PRIMARY CONTENT              │
│  (240px) │                                           │
│          │  ┌─────────────┬────────────────────────┐ │
│          │  │  SECONDARY   │      TERTIARY          │ │
│          │  │  (280px)     │      (fluid)           │ │
│          │  └─────────────┴────────────────────────┘ │
│          │                                           │
├──────────┴───────────────────────────────────────────┤
│                  COMPOSER (sticky)                    │
└──────────────────────────────────────────────────────┘
```

### Breakpoints

| Name | Width | Layout |
|------|-------|--------|
| `compact` | < 768px | Single column, sidebar hidden (overlay), composer full-width |
| `standard` | 768px – 1200px | Two-column: sidebar (collapsed icons) + single content area |
| `expanded` | > 1200px | Three-panel: sidebar + primary + secondary sidebar |

### CSS Grid Definition

```css
/* Expanded (>1200px) */
.dashboard-layout {
  display: grid;
  grid-template-columns: 240px 1fr 320px;
  grid-template-rows: 48px 1fr auto;
  grid-template-areas:
    "header  header   header"
    "sidebar primary  secondary"
    "composer composer composer";
  height: 100vh;
  gap: 0;
}

/* Standard (768–1200px) */
@media (max-width: 1200px) {
  .dashboard-layout {
    grid-template-columns: 56px 1fr;
    grid-template-areas:
      "header  header"
      "sidebar primary"
      "composer composer";
  }
}

/* Compact (<768px) */
@media (max-width: 768px) {
  .dashboard-layout {
    grid-template-columns: 1fr;
    grid-template-areas:
      "header"
      "primary"
      "composer";
  }
}
```

### Spacing Scale (8px base)

| Token | Value | Use |
|-------|-------|-----|
| `--space-1` | 4px | Tight gaps (icon-to-label) |
| `--space-2` | 8px | Default gaps (between items in a list) |
| `--space-3` | 12px | Card internal padding |
| `--space-4` | 16px | Card padding, section gaps |
| `--space-5` | 20px | Section padding |
| `--space-6` | 24px | Page-level padding |
| `--space-8` | 32px | Major section dividers |
| `--space-10` | 40px | Hero spacing |

### Vertical Rhythm

All text uses a **4px baseline grid**:

```css
--leading-tight: 20px;    /* headings */
--leading-normal: 24px;   /* body text */
--leading-relaxed: 28px;  /* descriptions */
--leading-loose: 32px;    /* hero text */
```

---

## 4. Component Redesigns

### 4.1 Omni-Input Composer

**Current state**: Simple textarea with toolbar row (attach, web, think, mic, send).
**New state**: Command center with suggestions, quick actions, and contextual awareness.

#### Layout

```
┌──────────────────────────────────────────────────────────┐
│  ⚡ Codexa                                    ⌘K  ⌘/   │
├──────────────────────────────────────────────────────────┤
│  ┌────────────────────────────────────────────────────┐  │
│  │ Ask anything, or try:                              │  │
│  │ ┌──────────┐ ┌──────────┐ ┌──────────┐            │  │
│  │ │ 📁 Fix   │ │ 🔍 Find  │ │ 🌐 Web   │            │  │
│  │ │ my bug   │ │ patterns │ │ search   │            │  │
│  │ └──────────┘ └──────────┘ └──────────┘            │  │
│  │                                                    │  │
│  │                                                    │  │
│  ├────────────────────────────────────────────────────┤  │
│  │ 📎  🌐  🧠  │            🎤           ↗ Send      │  │
│  └────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────┘
```

#### Component Spec

```tsx
// Composer.tsx
interface ComposerProps {
  onSend: (text: string, context?: ComposerContext) => void;
  workspace?: WorkspaceId;
  suggestions?: Suggestion[];
}

interface ComposerContext {
  webSearch: boolean;
  thinkMode: boolean;
  attachments: FileRef[];
  workspace: WorkspaceId;
}

interface Suggestion {
  id: string;
  label: string;
  icon: ReactNode;
  prompt: string;
  category: 'quick' | 'recent' | 'contextual';
}
```

#### CSS Specification

```css
.composer-v3 {
  /* Surface */
  background: var(--surface-primary);
  border: 1px solid var(--border-subtle);
  border-radius: 16px;
  padding: 0;
  box-shadow:
    0 0 0 1px var(--border-subtle),
    0 2px 8px rgba(0, 0, 0, 0.12),
    0 8px 32px rgba(0, 0, 0, 0.08);

  /* Focus ring */
  transition: border-color 200ms ease, box-shadow 200ms ease;
}

.composer-v3:focus-within {
  border-color: var(--accent-primary);
  box-shadow:
    0 0 0 2px var(--accent-soft),
    0 2px 8px rgba(0, 0, 0, 0.12),
    0 8px 32px rgba(0, 0, 0, 0.08);
}

/* Input area */
.composer-v3__input {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-4) var(--space-2);
}

.composer-v3__textarea {
  flex: 1;
  background: none;
  border: none;
  outline: none;
  resize: none;
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 24px;
  min-height: 24px;
  max-height: 192px; /* 8 rows × 24px */
  padding: 0;
  &::placeholder {
    color: var(--text-tertiary);
  }
}

/* Suggestions row (shown when empty) */
.composer-v3__suggestions {
  display: flex;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4) var(--space-3);
  overflow-x: auto;
  scrollbar-width: none;
  &::-webkit-scrollbar { display: none; }
}

.composer-v3__suggestion {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 6px 12px;
  background: var(--surface-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: all 150ms ease;
  &:hover {
    background: var(--surface-hover);
    border-color: var(--border-hover);
    color: var(--text-primary);
  }
  &:active {
    transform: scale(0.97);
  }
}

/* Toolbar */
.composer-v3__toolbar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4) var(--space-3);
  border-top: 1px solid var(--border-faint);
}

.composer-v3__toolbar-group {
  display: flex;
  align-items: center;
  gap: 4px;
}

.composer-v3__toolbar-spacer {
  flex: 1;
}

/* Toolbar button */
.composer-v3__tool-btn {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 8px;
  color: var(--text-tertiary);
  cursor: pointer;
  transition: all 150ms ease;
  &:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }
  &.active {
    background: var(--accent-soft);
    color: var(--accent-primary);
    border-color: var(--accent-border);
  }
}

/* Send button */
.composer-v3__send {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--accent-primary);
  border: none;
  border-radius: 8px;
  color: var(--surface-primary);
  cursor: pointer;
  transition: all 150ms ease;
  &:hover {
    filter: brightness(1.08);
  }
  &:active {
    transform: scale(0.94);
  }
  &:disabled {
    opacity: 0.3;
    cursor: not-allowed;
  }
}
```

#### Interaction States

| State | Visual |
|-------|--------|
| **Empty** | Placeholder text + suggestion chips visible |
| **Typing** | Suggestions hide, textarea grows, send button appears (spring-in 200ms) |
| **Focused** | 2px accent ring, border color transition 200ms |
| **Dragging file** | Dashed border overlay, "Drop to attach" label |
| **Sending** | Brief scale-down (0.94) → send animation → textarea clears |

---

### 4.2 Workspace Cards (Fleet)

**Current state**: Flat cards with left-border accent, status dot, title, tool count.
**New state**: Rich status cards with progress, mini-timeline, and actions.

#### Layout

```
┌──────────────────────────────────────┐
│  ● code               running    ⏹  │
│                                      │
│  Implementing user auth flow         │
│  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━  │
│  ▐▐▐▐▐░░░░░░░░░░░░░░░  62%         │
│                                      │
│  12 tools  ·  3 files  ·  2m 34s    │
│  ┌──────┐ ┌──────┐ ┌──────┐         │
│  │ 📄   │ │ 📄   │ │ 📄   │         │
│  │auth.ts│ │login │ │test  │         │
│  └──────┘ └──────┘ └──────┘         │
└──────────────────────────────────────┘
```

#### CSS Specification

```css
.fleet-card-v2 {
  background: var(--surface-primary);
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  transition: all 180ms ease;
  cursor: default;
  &:hover {
    border-color: var(--border-hover);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
  }
}

/* Status bar */
.fleet-card-v2__status-bar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.fleet-card-v2__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-quaternary);
  &.running {
    background: var(--status-success);
    box-shadow: 0 0 8px var(--status-success-glow);
    animation: fleet-pulse 2s ease-in-out infinite;
  }
  &.error {
    background: var(--status-error);
  }
}

.fleet-card-v2__workspace {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  text-transform: capitalize;
}

.fleet-card-v2__badge {
  margin-left: auto;
  font-size: 11px;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-tertiary);
  padding: 2px 8px;
  background: var(--surface-secondary);
  border-radius: 999px;
}

.fleet-card-v2__stop {
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  color: var(--text-tertiary);
  cursor: pointer;
  transition: all 150ms ease;
  &:hover {
    background: var(--status-error-soft);
    color: var(--status-error);
    border-color: var(--status-error-border);
  }
}

/* Title */
.fleet-card-v2__title {
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* Progress bar */
.fleet-card-v2__progress {
  height: 3px;
  background: var(--surface-tertiary);
  border-radius: 2px;
  overflow: hidden;
}

.fleet-card-v2__progress-fill {
  height: 100%;
  background: var(--accent-primary);
  border-radius: 2px;
  transition: width 600ms cubic-bezier(0.22, 1, 0.36, 1);
}

/* Meta row */
.fleet-card-v2__meta {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 12px;
  color: var(--text-tertiary);
}

.fleet-card-v2__meta-sep {
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: var(--text-quaternary);
}

/* Recent files */
.fleet-card-v2__files {
  display: flex;
  gap: var(--space-2);
}

.fleet-card-v2__file-chip {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  background: var(--surface-secondary);
  border: 1px solid var(--border-faint);
  border-radius: 6px;
  font-size: 11px;
  font-family: var(--font-mono);
  color: var(--text-secondary);
  max-width: 100px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
```

---

### 4.3 Session History

**Current state**: Flat list grouped by platform. No search, no filtering.
**New state**: Searchable, filterable, grouped timeline with preview on hover.

#### Layout

```
┌──────────────────────────────────────┐
│  Sessions                        🔍  │
├──────────────────────────────────────┤
│  ┌──────────────────────────────────┐│
│  │ Search sessions...          ⌘F  ││
│  └──────────────────────────────────┘│
│                                      │
│  TODAY                               │
│  ┌──────────────────────────────────┐│
│  │ 🟢  Implement auth flow     2m  ││
│  │     Desktop  ·  12K tokens      ││
│  ├──────────────────────────────────┤│
│  │ ⚪  Fix login bug           1h  ││
│  │     Code Editor  ·  8K tokens   ││
│  └──────────────────────────────────┘│
│                                      │
│  YESTERDAY                           │
│  ┌──────────────────────────────────┐│
│  │ ⚪  Refactor API layer      1d  ││
│  │     Desktop  ·  24K tokens      ││
│  └──────────────────────────────────┘│
│                                      │
│  LAST WEEK                           │
│  ┌──────────────────────────────────┐│
│  │ ⚪  Database migration      5d  ││
│  │     Telegram  ·  6K tokens      ││
│  └──────────────────────────────────┘│
└──────────────────────────────────────┘
```

#### CSS Specification

```css
.sessions-v2 {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.sessions-v2__search {
  position: relative;
}

.sessions-v2__search-input {
  width: 100%;
  padding: 8px 12px 8px 32px;
  background: var(--surface-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  color: var(--text-primary);
  font-size: 13px;
  outline: none;
  transition: border-color 150ms ease, box-shadow 150ms ease;
  &:focus {
    border-color: var(--accent-primary);
    box-shadow: 0 0 0 2px var(--accent-soft);
  }
  &::placeholder {
    color: var(--text-quaternary);
  }
}

.sessions-v2__search-icon {
  position: absolute;
  left: 10px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--text-quaternary);
  pointer-events: none;
}

/* Time group */
.sessions-v2__group {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.sessions-v2__group-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-quaternary);
  padding: 0 var(--space-1);
  margin-bottom: var(--space-1);
}

/* Session row */
.sessions-v2__item {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: 8px;
  cursor: pointer;
  transition: background 120ms ease;
  &:hover {
    background: var(--surface-hover);
  }
}

.sessions-v2__item-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-quaternary);
  flex-shrink: 0;
  &.active {
    background: var(--status-success);
  }
}

.sessions-v2__item-content {
  flex: 1;
  min-width: 0;
}

.sessions-v2__item-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sessions-v2__item-meta {
  font-size: 12px;
  color: var(--text-tertiary);
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.sessions-v2__item-tokens {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-quaternary);
  flex-shrink: 0;
}

.sessions-v2__item-time {
  font-size: 11px;
  color: var(--text-quaternary);
  flex-shrink: 0;
}
```

---

### 4.4 App Launcher Grid

**Current state**: Uniform grid with generic `<Desktop />` icons, no categories, no search.
**New state**: Categorized, searchable, with real app icons and quick-launch.

#### Layout

```
┌──────────────────────────────────────┐
│  Applications                    🔍  │
├──────────────────────────────────────┤
│  ┌──────────────────────────────────┐│
│  │ Search apps...                   ││
│  └──────────────────────────────────┘│
│                                      │
│  FREQUENT                            │
│  ┌─────┐ ┌─────┐ ┌─────┐ ┌─────┐  │
│  │ 📁  │ │ 💻  │ │ 🌐  │ │ 📝  │  │
│  │Files │ │Code │ │Web  │ │Note │  │
│  └─────┘ └─────┘ └─────┘ └─────┘  │
│                                      │
│  DEVELOPMENT                         │
│  ┌─────┐ ┌─────┐ ┌─────┐ ┌─────┐  │
│  │ 🐙  │ │ 📦  │ │ 🔧  │ │ 📊  │  │
│  │Git  │ │Docker│ │Term │ │Data │  │
│  └─────┘ └─────┘ └─────┘ └─────┘  │
│                                      │
│  ALL                                 │
│  ┌─────┐ ┌─────┐ ┌─────┐ ┌─────┐  │
│  │ ... │ │ ... │ │ ... │ │ ... │  │
│  └─────┘ └─────┘ └─────┘ └─────┘  │
└──────────────────────────────────────┘
```

#### CSS Specification

```css
.app-launcher {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.app-launcher__search {
  position: relative;
}

.app-launcher__search-input {
  width: 100%;
  padding: 8px 12px 8px 32px;
  background: var(--surface-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  color: var(--text-primary);
  font-size: 13px;
  outline: none;
  transition: border-color 150ms ease, box-shadow 150ms ease;
  &:focus {
    border-color: var(--accent-primary);
    box-shadow: 0 0 0 2px var(--accent-soft);
  }
}

/* Category */
.app-launcher__category {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.app-launcher__category-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-quaternary);
  padding: 0 var(--space-1);
}

/* Grid */
.app-launcher__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(80px, 1fr));
  gap: var(--space-2);
}

/* Tile */
.app-launcher__tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-2);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 10px;
  cursor: pointer;
  transition: all 150ms ease;
  &:hover {
    background: var(--surface-hover);
    border-color: var(--border-subtle);
  }
  &:active {
    transform: scale(0.95);
  }
}

.app-launcher__tile-icon {
  width: 40px;
  height: 40px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 20px;
  background: var(--surface-secondary);
  border: 1px solid var(--border-faint);
  transition: all 150ms ease;
  .app-launcher__tile:hover & {
    border-color: var(--border-hover);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
  }
}

.app-launcher__tile-name {
  font-size: 11px;
  color: var(--text-secondary);
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 72px;
}
```

---

### 4.5 Usage / Analytics Display

**Current state**: Inline flex with raw numbers (`In: 12.3K  Out: 4.5K  Total: 16.8K  $0.0234`).
**New state**: Compact card with mini-chart, cost breakdown, and trend indicator.

#### Layout

```
┌──────────────────────────────────────┐
│  Usage                               │
│                                      │
│  16.8K tokens  ·  $0.0234           │
│  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━  │
│  ▐▐▐▐▐▐▐░░░░░░░░░░░░░░░░░░░░░░░░  │
│  input ████████ 12.3K (73%)          │
│  output ████ 4.5K (27%)              │
│                                      │
│  ↑ 12% from yesterday                │
└──────────────────────────────────────┘
```

#### CSS Specification

```css
.usage-card {
  background: var(--surface-primary);
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.usage-card__header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}

.usage-card__title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.usage-card__total {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.usage-card__cost {
  font-size: 12px;
  color: var(--accent-primary);
  font-variant-numeric: tabular-nums;
}

/* Bar chart */
.usage-card__bar {
  height: 6px;
  background: var(--surface-tertiary);
  border-radius: 3px;
  overflow: hidden;
  display: flex;
}

.usage-card__bar-input {
  height: 100%;
  background: var(--accent-primary);
  border-radius: 3px 0 0 3px;
  transition: width 600ms cubic-bezier(0.22, 1, 0.36, 1);
}

.usage-card__bar-output {
  height: 100%;
  background: var(--accent-secondary);
  border-radius: 0 3px 3px 0;
  transition: width 600ms cubic-bezier(0.22, 1, 0.36, 1);
}

/* Legend */
.usage-card__legend {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.usage-card__legend-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 12px;
  color: var(--text-secondary);
}

.usage-card__legend-dot {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex-shrink: 0;
  &.input { background: var(--accent-primary); }
  &.output { background: var(--accent-secondary); }
}

.usage-card__legend-value {
  font-variant-numeric: tabular-nums;
  margin-left: auto;
  color: var(--text-tertiary);
}

/* Trend */
.usage-card__trend {
  font-size: 12px;
  color: var(--status-success);
  display: flex;
  align-items: center;
  gap: 4px;
  &.down { color: var(--status-error); }
}
```

---

### 4.6 Empty States (Onboarding)

**Current state**: Capabilities panel — 9 static cards describing features.
**New state**: Guided onboarding flow with actionable suggestions, not descriptions.

#### Layout

```
┌──────────────────────────────────────────────────────────┐
│                                                          │
│                   ✦                                      │
│                                                          │
│            Welcome to Codexa                             │
│     Your AI assistant that can see,                      │
│     think, and build for you.                            │
│                                                          │
│  ┌────────────────────────────────────────────────────┐  │
│  │  Try it now:                                        │  │
│  │                                                     │  │
│  │  ┌─────────────────────────────────────────────┐   │  │
│  │  │  📁 "Explain the structure of my project"   │   │  │
│  │  ├─────────────────────────────────────────────┤   │  │
│  │  │  🔍 "Find all TODO comments in my codebase" │   │  │
│  │  ├─────────────────────────────────────────────┤   │  │
│  │  │  🌐 "What's new in React 19?"               │   │  │
│  │  ├─────────────────────────────────────────────┤   │  │
│  │  │  🖥️ "Take a screenshot of my desktop"       │   │  │
│  │  └─────────────────────────────────────────────┘   │  │
│  └────────────────────────────────────────────────────┘  │
│                                                          │
│  ┌──────┐ ┌──────┐ ┌──────┐ ┌──────┐ ┌──────┐         │
│  │ 🌐   │ │ 🖥️   │ │ 📁   │ │ 🔍   │ │ 🗣️   │         │
│  │Browse│ │Screen│ │Files │ │Search│ │Voice │         │
│  └──────┘ └──────┘ └──────┘ └──────┘ └──────┘         │
│                                                          │
└──────────────────────────────────────────────────────────┘
```

#### CSS Specification

```css
.onboarding {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: var(--space-10) var(--space-6);
  max-width: 640px;
  margin: 0 auto;
}

.onboarding__icon {
  width: 64px;
  height: 64px;
  border-radius: 20px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--accent-primary);
  margin-bottom: var(--space-6);
  box-shadow: 0 0 40px var(--accent-glow);
}

.onboarding__title {
  font-size: 28px;
  font-weight: 700;
  color: var(--text-primary);
  text-align: center;
  margin: 0 0 var(--space-3);
  letter-spacing: -0.02em;
}

.onboarding__subtitle {
  font-size: 15px;
  line-height: 1.6;
  color: var(--text-secondary);
  text-align: center;
  margin: 0 0 var(--space-8);
  max-width: 420px;
}

/* Quick start cards */
.onboarding__quickstart {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-bottom: var(--space-8);
}

.onboarding__quickstart-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-quaternary);
  padding: 0 var(--space-1);
  margin-bottom: var(--space-1);
}

.onboarding__quickstart-item {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  background: var(--surface-primary);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  cursor: pointer;
  transition: all 150ms ease;
  &:hover {
    background: var(--surface-hover);
    border-color: var(--border-hover);
    transform: translateX(4px);
  }
  &:active {
    transform: scale(0.99);
  }
}

.onboarding__quickstart-icon {
  font-size: 18px;
  flex-shrink: 0;
}

.onboarding__quickstart-text {
  font-size: 14px;
  color: var(--text-primary);
}

.onboarding__quickstart-arrow {
  margin-left: auto;
  color: var(--text-quaternary);
  transition: transform 150ms ease, color 150ms ease;
  .onboarding__quickstart-item:hover & {
    transform: translateX(2px);
    color: var(--accent-primary);
  }
}

/* Capability pills */
.onboarding__capabilities {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-2);
}

.onboarding__capability {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 8px 14px;
  background: var(--surface-secondary);
  border: 1px solid var(--border-faint);
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  transition: all 150ms ease;
  &:hover {
    background: var(--surface-hover);
    border-color: var(--border-subtle);
    color: var(--text-primary);
  }
}
```

#### Animation Sequence

```tsx
// Onboarding entrance choreography
const onboardingVariants = {
  hidden: {},
  show: {
    transition: { staggerChildren: 0.08, delayChildren: 0.1 }
  }
};

const itemVariants = {
  hidden: { opacity: 0, y: 16 },
  show: {
    opacity: 1,
    y: 0,
    transition: { type: 'spring', stiffness: 300, damping: 24 }
  }
};

// Stagger order:
// 1. Icon (0ms)
// 2. Title (80ms)
// 3. Subtitle (160ms)
// 4. Quickstart cards (240ms, staggered 50ms each)
// 5. Capability pills (400ms, staggered 30ms each)
```

---

### 4.7 Live Task Timeline

**Current state**: Chat-style messages with user bubbles, agent text, thinking blocks, tool entries.
**New state**: Structured timeline with avatars, message grouping, rich actions, and copy/retry.

#### Layout

```
┌──────────────────────────────────────┐
│  🟢 Implement auth flow       2m 34s │
├──────────────────────────────────────┤
│                                      │
│  ┌──────────────────────────────┐    │
│  │ 👤  "Implement user auth"     │    │
│  └──────────────────────────────┘    │
│                                      │
│  ┌──────────────────────────────┐    │
│  │ 🤖  I'll implement the       │    │
│  │     auth flow. Let me start  │    │
│  │     by examining the project.│    │
│  │                              │    │
│  │     ┌────────────────────┐   │    │
│  │     │ ▸ Thinking         │   │    │
│  │     │   Analyzing...     │   │    │
│  │     └────────────────────┘   │    │
│  │                              │    │
│  │     ▸ Read src/auth.ts      │    │
│  │     ▸ Edited src/auth.ts +12│    │
│  │     ▸ Read src/login.ts     │    │
│  │     ▸ Wrote src/auth.ts +45 │    │
│  │                              │    │
│  │     Done! I've implemented  │    │
│  │     the auth flow with...   │    │
│  │                              │    │
│  │     📋 Copy  ↻ Retry  👍 👎 │    │
│  └──────────────────────────────┘    │
│                                      │
└──────────────────────────────────────┘
```

#### CSS Specification

```css
.task-timeline {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

/* Task header */
.task-timeline__header {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-1);
}

.task-timeline__status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  &.streaming {
    background: var(--status-success);
    animation: task-pulse 2s ease-in-out infinite;
  }
  &.done { background: var(--text-quaternary); }
  &.error { background: var(--status-error); }
}

@keyframes task-pulse {
  0%, 100% { opacity: 1; box-shadow: 0 0 0 0 var(--status-success-glow); }
  50% { opacity: 0.7; box-shadow: 0 0 0 4px var(--status-success-glow); }
}

.task-timeline__title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  flex: 1;
}

.task-timeline__duration {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-quaternary);
}

/* Message row */
.task-timeline__msg {
  display: flex;
  gap: var(--space-3);
  padding: var(--space-3) 0;
}

.task-timeline__avatar {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  flex-shrink: 0;
  &.user {
    background: var(--surface-secondary);
    border: 1px solid var(--border-faint);
  }
  &.assistant {
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent-primary);
  }
}

.task-timeline__content {
  flex: 1;
  min-width: 0;
}

/* User message */
.task-timeline__user-text {
  font-size: 14px;
  line-height: 1.5;
  color: var(--text-primary);
}

/* Agent message */
.task-timeline__agent-text {
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}

/* Tool steps */
.task-timeline__tools {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: var(--space-2) 0;
}

.task-timeline__tool {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 5px var(--space-3);
  background: var(--surface-secondary);
  border: 1px solid var(--border-faint);
  border-radius: 6px;
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--text-secondary);
  transition: background 100ms ease;
  &:hover {
    background: var(--surface-hover);
  }
  &.running {
    border-color: var(--accent-border);
  }
  &.error {
    border-color: var(--status-error-border);
    background: var(--status-error-soft);
  }
}

.task-timeline__tool-icon {
  color: var(--accent-primary);
  flex-shrink: 0;
  &.error { color: var(--status-error); }
}

.task-timeline__tool-label {
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.task-timeline__tool-status {
  flex-shrink: 0;
  color: var(--accent-primary);
  &.error { color: var(--status-error); }
}

/* Actions bar */
.task-timeline__actions {
  display: flex;
  gap: var(--space-2);
  margin-top: var(--space-2);
  opacity: 0;
  transition: opacity 150ms ease;
  .task-timeline__msg:hover & {
    opacity: 1;
  }
}

.task-timeline__action {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  background: var(--surface-secondary);
  border: 1px solid var(--border-faint);
  border-radius: 6px;
  color: var(--text-tertiary);
  font-size: 12px;
  cursor: pointer;
  transition: all 120ms ease;
  &:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
    border-color: var(--border-subtle);
  }
}
```

---

## 5. Micro-Interactions

### Hover States

Every interactive element follows a 3-tier hover system:

| Tier | Elements | Effect |
|------|----------|--------|
| **Subtle** | Text links, menu items | Color shift only (150ms ease) |
| **Elevated** | Cards, tiles | `translateY(-2px)` + shadow increase (200ms spring) |
| **Emphasized** | Primary buttons, CTAs | Scale(1.02) + glow (200ms spring) |

```css
/* Subtle hover */
.hover-subtle {
  transition: color 150ms ease;
  &:hover { color: var(--text-primary); }
}

/* Elevated hover */
.hover-elevated {
  transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1),
              box-shadow 200ms cubic-bezier(0.22, 1, 0.36, 1);
  &:hover {
    transform: translateY(-2px);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
  }
}

/* Emphasized hover */
.hover-emphasized {
  transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1),
              filter 200ms ease;
  &:hover {
    transform: scale(1.02);
    filter: brightness(1.05);
  }
}
```

### Loading Skeletons

```css
.skeleton {
  background: linear-gradient(
    90deg,
    var(--surface-secondary) 0%,
    var(--surface-tertiary) 50%,
    var(--surface-secondary) 100%
  );
  background-size: 200% 100%;
  animation: skeleton-shimmer 1.5s ease-in-out infinite;
  border-radius: 6px;
}

@keyframes skeleton-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

/* Skeleton variants */
.skeleton-text {
  height: 12px;
  width: 100%;
  &:nth-child(2) { width: 80%; }
  &:nth-child(3) { width: 60%; }
}

.skeleton-card {
  height: 120px;
  border-radius: 12px;
}

.skeleton-avatar {
  width: 28px;
  height: 28px;
  border-radius: 8px;
}
```

### Transitions

| Element | Property | Duration | Easing |
|---------|----------|----------|--------|
| Card hover | transform, box-shadow | 200ms | `cubic-bezier(0.22, 1, 0.36, 1)` |
| Focus ring | box-shadow | 150ms | `ease` |
| Button press | transform | 100ms | `ease` |
| Panel open | opacity, transform | 220ms | `cubic-bezier(0.22, 1, 0.36, 1)` |
| Panel close | opacity, transform | 140ms | `cubic-bezier(0.4, 0, 1, 1)` |
| Stagger children | opacity, y | spring | stiffness: 300, damping: 24 |
| Send button appear | opacity, scale | 200ms | spring |
| Composer focus | border-color, box-shadow | 200ms | `ease` |

### Framer Motion Variants (Updated)

```typescript
// motion-v2.ts

/** Canonical spring — snappy, settled, premium feel */
export const SPRING_V2: Transition = {
  type: 'spring',
  stiffness: 300,
  damping: 24,
};

/** Softer spring for large surfaces */
export const SOFT_SPRING_V2: Transition = {
  type: 'spring',
  stiffness: 200,
  damping: 22,
};

/** Fade + rise — default entrance for cards */
export const fadeUpV2: Variants = {
  hidden: { opacity: 0, y: 16 },
  show: {
    opacity: 1,
    y: 0,
    transition: SPRING_V2,
  },
};

/** Spring-in for emphasis */
export const springInV2: Variants = {
  hidden: { opacity: 0, scale: 0.96, y: 8 },
  show: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: SPRING_V2,
  },
};

/** Pop — for buttons/badges */
export const popInV2: Variants = {
  hidden: { opacity: 0, scale: 0.8 },
  show: {
    opacity: 1,
    scale: 1,
    transition: SPRING_V2,
  },
  exit: {
    opacity: 0,
    scale: 0.8,
    transition: { duration: 0.1 },
  },
};

/** Container stagger */
export const listStaggerV2: Variants = {
  hidden: {},
  show: {
    transition: {
      staggerChildren: 0.04,
      delayChildren: 0.06,
    },
  },
};

/** Child of stagger container */
export const listItemV2: Variants = {
  hidden: { opacity: 0, y: 12 },
  show: {
    opacity: 1,
    y: 0,
    transition: SPRING_V2,
  },
};

/** Hover lift for interactive cards */
export const hoverLiftV2 = {
  whileHover: { y: -2, scale: 1.01 },
  whileTap: { scale: 0.985 },
  transition: SPRING_V2,
};

/** Onboarding entrance choreography */
export const onboardingStagger: Variants = {
  hidden: {},
  show: {
    transition: {
      staggerChildren: 0.06,
      delayChildren: 0.1,
    },
  },
};

export const onboardingItem: Variants = {
  hidden: { opacity: 0, y: 20, scale: 0.98 },
  show: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: {
      type: 'spring',
      stiffness: 260,
      damping: 20,
    },
  },
};
```

---

## 6. Color & Typography

### Color Tokens

```css
:root {
  /* ── Core palette ──────────────────────────────────────────────────────── */

  /* Backgrounds (layered depth) */
  --bg-base: #0c0c0e;           /* deepest background */
  --bg-primary: #111113;        /* main content area */
  --bg-secondary: #18181b;      /* cards, panels */
  --bg-tertiary: #1e1e22;       /* elevated surfaces */
  --bg-hover: #252529;          /* hover state background */
  --bg-active: #2a2a2f;         /* active/pressed state */

  /* Surface (translucent overlays) */
  --surface-primary: rgba(24, 24, 27, 0.8);
  --surface-secondary: rgba(30, 30, 34, 0.6);
  --surface-tertiary: rgba(37, 37, 41, 0.4);
  --surface-hover: rgba(37, 37, 41, 0.6);

  /* Borders */
  --border-faint: rgba(255, 255, 255, 0.04);
  --border-subtle: rgba(255, 255, 255, 0.06);
  --border-default: rgba(255, 255, 255, 0.08);
  --border-hover: rgba(255, 255, 255, 0.12);
  --border-active: rgba(255, 255, 255, 0.16);

  /* Text */
  --text-primary: #ededef;       /* headings, primary content */
  --text-secondary: #a0a0a6;     /* body text, descriptions */
  --text-tertiary: #6b6b73;      /* meta, labels, placeholders */
  --text-quaternary: #45454d;    /* disabled, faint */

  /* Accent — Cyan (functional) */
  --accent-primary: #22d3ee;
  --accent-secondary: #06b6d4;
  --accent-soft: rgba(34, 211, 238, 0.12);
  --accent-border: rgba(34, 211, 238, 0.24);
  --accent-glow: rgba(34, 211, 238, 0.16);

  /* Status */
  --status-success: #22c55e;
  --status-success-soft: rgba(34, 197, 94, 0.12);
  --status-success-border: rgba(34, 197, 94, 0.24);
  --status-success-glow: rgba(34, 197, 94, 0.2);

  --status-warning: #f59e0b;
  --status-warning-soft: rgba(245, 158, 11, 0.12);
  --status-warning-border: rgba(245, 158, 11, 0.24);

  --status-error: #ef4444;
  --status-error-soft: rgba(239, 68, 68, 0.12);
  --status-error-border: rgba(239, 68, 68, 0.24);

  --status-info: #3b82f6;
  --status-info-soft: rgba(59, 130, 246, 0.12);

  /* Workspace accent colors */
  --ws-code: #a855f7;
  --ws-browser: #22d3ee;
  --ws-desktop: #22c55e;
  --ws-telegram: #3b82f6;
}
```

### Typography

```css
:root {
  /* ── Font stacks ─────────────────────────────────────────────────────── */
  --font-sans: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  --font-mono: 'JetBrains Mono', 'SF Mono', 'Fira Code', 'Cascadia Code', ui-monospace, monospace;
  --font-display: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;

  /* ── Sizes ────────────────────────────────────────────────────────────── */
  --text-xs: 11px;     /* labels, badges */
  --text-sm: 12px;     /* meta, descriptions */
  --text-base: 13px;   /* body text */
  --text-md: 14px;     /* emphasis body */
  --text-lg: 15px;     /* large body, composer input */
  --text-xl: 18px;     /* section headings */
  --text-2xl: 22px;    /* page titles */
  --text-3xl: 28px;    /* hero/onboarding title */

  /* ── Weights ──────────────────────────────────────────────────────────── */
  --weight-normal: 400;
  --weight-medium: 500;
  --weight-semibold: 600;
  --weight-bold: 700;

  /* ── Line heights ─────────────────────────────────────────────────────── */
  --leading-tight: 1.25;     /* headings */
  --leading-snug: 1.375;     /* compact text */
  --leading-normal: 1.5;     /* body text */
  --leading-relaxed: 1.625;  /* descriptions */

  /* ── Letter spacing ───────────────────────────────────────────────────── */
  --tracking-tight: -0.02em;  /* large headings */
  --tracking-normal: 0;
  --tracking-wide: 0.04em;    /* uppercase labels */
  --tracking-wider: 0.06em;   /* section labels */

  /* ── Type scale (rem-based for accessibility) ─────────────────────────── */
  /* Using px for Electron consistency, but structure mirrors rem scale */
}
```

### Text Hierarchy Map

| Level | CSS | Use | Example |
|-------|-----|-----|---------|
| H1 | `--text-3xl`, `--weight-bold`, `--tracking-tight` | Page/hero title | "Welcome to Codexa" |
| H2 | `--text-2xl`, `--weight-bold`, `--tracking-tight` | Section title | "Recent Sessions" |
| H3 | `--text-xl`, `--weight-semibold` | Card heading | "Code Workspace" |
| Body | `--text-base`, `--weight-normal`, `--leading-normal` | Content | Agent text, descriptions |
| Body strong | `--text-base`, `--weight-medium` | Emphasized content | User messages |
| Caption | `--text-sm`, `--weight-normal` | Meta info | Token counts, timestamps |
| Label | `--text-xs`, `--weight-semibold`, `--tracking-wide` | Uppercase labels | "TODAY", "FREQUENT" |
| Code | `--font-mono`, `--text-sm` | Code blocks, tool labels | `read_file(path)` |

### Gradient Definitions

```css
:root {
  /* Subtle background gradients */
  --gradient-radial: radial-gradient(
    ellipse 60% 50% at 50% 0%,
    rgba(34, 211, 238, 0.04),
    transparent 70%
  );

  /* Composer fade-to-base */
  --gradient-fade-bottom: linear-gradient(
    to top,
    var(--bg-base) 0%,
    transparent 100%
  );

  /* Status bar gradient */
  --gradient-success: linear-gradient(90deg, var(--status-success), #16a34a);
  --gradient-accent: linear-gradient(90deg, var(--accent-primary), var(--accent-secondary));
}
```

---

## 7. Responsive Behavior

### Breakpoint System

| Name | Width | Sidebar | Content | Composer |
|------|-------|---------|---------|----------|
| **Compact** | < 768px | Hidden (overlay) | Single column, full width | Full width, no suggestions |
| **Standard** | 768–1200px | Collapsed (icons only, 56px) | Single column, max-width 800px | Full width |
| **Expanded** | > 1200px | Full (240px) | Two columns (primary + secondary) | Centered, max-width 640px |
| **Wide** | > 1600px | Full (240px) | Three columns (primary + secondary + tertiary) | Centered, max-width 640px |

### Compact (< 768px)

```css
@media (max-width: 768px) {
  .dashboard-layout {
    grid-template-columns: 1fr;
    grid-template-areas:
      "header"
      "primary"
      "composer";
  }

  /* Sidebar becomes overlay */
  .sidebar {
    position: fixed;
    inset: 0;
    z-index: 100;
    transform: translateX(-100%);
    transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
    &.open {
      transform: translateX(0);
    }
  }

  /* Content takes full width */
  .primary-content {
    padding: var(--space-4);
  }

  /* Composer simplified */
  .composer-v3__suggestions {
    display: none;
  }

  /* Cards go single column */
  .fleet-grid {
    grid-template-columns: 1fr;
  }

  .app-launcher__grid {
    grid-template-columns: repeat(4, 1fr);
  }
}
```

### Standard (768–1200px)

```css
@media (min-width: 768px) and (max-width: 1200px) {
  .dashboard-layout {
    grid-template-columns: 56px 1fr;
    grid-template-areas:
      "header  header"
      "sidebar primary"
      "composer composer";
  }

  /* Sidebar collapsed to icons */
  .sidebar {
    width: 56px;
    .sidebar__label,
    .sidebar__section-title {
      display: none;
    }
  }

  /* Primary content centered */
  .primary-content {
    max-width: 800px;
    margin: 0 auto;
    padding: var(--space-5) var(--space-6);
  }

  /* Fleet grid adapts */
  .fleet-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}
```

### Expanded (> 1200px)

```css
@media (min-width: 1200px) {
  .dashboard-layout {
    grid-template-columns: 240px 1fr 320px;
    grid-template-areas:
      "header  header   header"
      "sidebar primary  secondary"
      "composer composer composer";
  }

  /* Secondary panel for sessions, usage, fleet */
  .secondary-panel {
    padding: var(--space-4);
    border-left: 1px solid var(--border-faint);
    overflow-y: auto;
  }

  /* Primary content constrained */
  .primary-content {
    max-width: 720px;
    margin: 0 auto;
    padding: var(--space-5) var(--space-6);
  }
}
```

### Wide (> 1600px)

```css
@media (min-width: 1600px) {
  .dashboard-layout {
    grid-template-columns: 240px 1fr 360px 280px;
    grid-template-areas:
      "header  header   header     header"
      "sidebar primary  secondary  tertiary"
      "composer composer composer  composer";
  }

  /* Tertiary panel for analytics, fleet detail */
  .tertiary-panel {
    padding: var(--space-4);
    border-left: 1px solid var(--border-faint);
    overflow-y: auto;
  }
}
```

### Content Density Rules

| Width | Fleet cards per row | Apps per row | Sessions shown |
|-------|-------------------|--------------|----------------|
| < 768px | 1 | 4 | 3 |
| 768–1200px | 2 | 6 | 4 |
| 1200–1600px | 3 | 8 | 6 |
| > 1600px | 3 | 8 | 8 |

---

## 8. Implementation Roadmap

### Phase 1: Foundation (Week 1–2)

1. Create `tokens.css` with all new color, typography, and spacing tokens
2. Create `dashboard-v2.css` with grid layout system
3. Refactor `motion.ts` → `motion-v2.ts` with updated variants
4. Build `Composer.tsx` v2 with suggestions and toolbar

### Phase 2: Core Components (Week 3–4)

5. Rebuild `FleetCard.tsx` with progress bars and file chips
6. Rebuild `SessionHistory.tsx` with search, filtering, and time groups
7. Rebuild `AppLauncher.tsx` with categories and real icons
8. Rebuild `UsageCard.tsx` with bar chart and trend

### Phase 3: Empty States & Timeline (Week 5–6)

9. Build `Onboarding.tsx` with staggered entrance animation
10. Rebuild `TaskTimeline.tsx` with avatars, tool steps, and actions
11. Add skeleton loading states to all components
12. Add keyboard navigation (arrow keys, Enter, Escape)

### Phase 4: Polish & Responsive (Week 7–8)

13. Implement all 4 breakpoints with proper CSS Grid
14. Add micro-interactions (hover states, transitions, focus rings)
15. Add `Cmd+K` command palette integration
16. Accessibility audit (ARIA labels, focus management, screen reader)
17. Performance audit (bundle size, re-render optimization)

---

## Appendix A: File Structure

```
src/renderer/main/
├── Dashboard.tsx              → Dashboard.tsx (refactored)
├── dashboard.css              → dashboard-v2.css (new)
├── tokens.css                 (new — design tokens)
├── motion.ts                  → motion-v2.ts (refactored)
├── components/
│   ├── Composer/
│   │   ├── Composer.tsx       (new)
│   │   ├── Composer.css       (new)
│   │   └── Suggestion.tsx     (new)
│   ├── FleetCard/
│   │   ├── FleetCard.tsx      (refactored)
│   │   └── FleetCard.css      (new)
│   ├── SessionHistory/
│   │   ├── SessionHistory.tsx (refactored)
│   │   ├── SessionItem.tsx    (new)
│   │   └── SessionHistory.css (new)
│   ├── AppLauncher/
│   │   ├── AppLauncher.tsx    (refactored)
│   │   ├── AppTile.tsx        (new)
│   │   └── AppLauncher.css    (new)
│   ├── UsageCard/
│   │   ├── UsageCard.tsx      (refactored)
│   │   └── UsageCard.css      (new)
│   ├── Onboarding/
│   │   ├── Onboarding.tsx     (refactored from Capabilities.tsx)
│   │   └── Onboarding.css     (new)
│   └── TaskTimeline/
│       ├── TaskTimeline.tsx   (refactored from LiveCard)
│       ├── TaskMessage.tsx    (new)
│       ├── ToolStep.tsx       (new)
│       └── TaskTimeline.css   (new)
└── hooks/
    └── useLiveTasks.ts        (unchanged)
```

## Appendix B: Component API Summary

```tsx
// Composer
<Composer onSend={handleSend} workspace="assistant" suggestions={quickActions} />

// FleetCard
<FleetCard entry={fleetEntry} onStop={cancelWorkspace} onExpand={showDetail} />

// SessionHistory
<SessionHistory sessions={grouped} onRestore={restoreSession} onSearch={filterSessions} />

// AppLauncher
<AppLauncher apps={apps} categories={categories} onLaunch={launchApp} />

// UsageCard
<UsageCard usage={usageSummary} trend={usageTrend} />

// Onboarding
<Onboarding onQuickAction={handleQuickAction} capabilities={capabilities} />

// TaskTimeline
<TaskTimeline tasks={liveTasks} onCancel={cancelTask} onRetry={retryTask} />
```

---

*End of design document. All values are production-ready specifications for implementation.*
