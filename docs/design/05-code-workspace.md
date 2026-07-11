# 05 — Code Workspace Design Infrastructure

> **Status:** Design Specification  
> **Author:** Codexa Design Architecture  
> **Date:** 2026-06-26  
> **Scope:** Complete redesign of the Code Workspace — editor, terminal, file tree, agent panel, inspector, pipelines, status bar, layout system, keyboard shortcuts, themes.

---

## Table of Contents

1. [Current State Analysis](#1-current-state-analysis)
2. [New Design Vision](#2-new-design-vision)
3. [Layout System](#3-layout-system)
4. [Editor Experience](#4-editor-experience)
5. [File Tree](#5-file-tree)
6. [Terminal](#6-terminal)
7. [Agent Panel](#7-agent-panel)
8. [Inspector Panel](#8-inspector-panel)
9. [Pipeline Panel](#9-pipeline-panel)
10. [Status Bar](#10-status-bar)
11. [Layout Picker](#11-layout-picker)
12. [Focus Mode](#12-focus-mode)
13. [Keyboard Shortcuts](#13-keyboard-shortcuts)
14. [Theme Integration](#14-theme-integration)

---

## 1. Current State Analysis

### 1.1 What Works

| Area | Assessment |
|------|------------|
| **3-column layout** | Functional left/center/right arrangement with 8 presets. Covers most use cases. |
| **Monaco editor** | Solid integration with fallback textarea on load failure. 12s watchdog is pragmatic. |
| **Terminal sessions** | Multiple sessions, PTY detection, resize observer. Good foundation. |
| **Agent panel** | Chat-style with task cards, tool calls, images, voice, file context injection. Feature-rich. |
| **File tree** | Basic navigation, search, context menu, file watching with auto-refresh. |
| **Inspector** | Element picker with computed styles, AI fix integration. Novel feature. |
| **Pipeline panel** | Live stage tracking with status indicators. Functional. |
| **Layout picker** | 8 presets with visual previews. First-run detection. |
| **Focus mode** | F11 toggle, editor + terminal + agent. Minimal but present. |
| **Status bar** | Git branch, layout switch, language, cursor, token usage. |

### 1.2 What's Broken or Missing

| Area | Issue | Severity |
|------|-------|----------|
| **Layout** | No drag-to-reorder panels. No split view (e.g., 2 editors). Terminal hardcoded to center bottom. No vertical splits. No panel undocking. | Critical |
| **Resize** | Basic mouse drag only. No snap zones, no double-click-to-reset, no min/max enforcement animation, no cursor feedback. | High |
| **Editor** | No breadcrumb navigation. No inline AI completions UI. No diff view. No split editor. No tab groups. No tab drag reorder. No tab close middle-click. Theme hardcoded to `vs-dark`. | Critical |
| **File tree** | Text-based icons ("TS", "JS"). No git status (M, A, D, ?). No file type icons. No drag-and-drop. Uses `prompt()`/`confirm()` for user input. No multi-select. No bulk actions. No collapse-all/expand-all. No file nesting (.spec.ts next to .ts). | Critical |
| **Terminal** | No split panes. No command history panel. No AI-powered command suggestions. No search within terminal output. No terminal themes matching app. | High |
| **Agent** | No file tree context picker. No diff preview before applying. No inline code actions. No conversation branching. No model selector. No context window indicator. | Medium |
| **Inspector** | No CSS editing. No responsive breakpoint preview. No accessibility audit. No performance overlay. Limited to iframe-only. | Medium |
| **Pipeline** | No visual pipeline builder (just dropdown). No pipeline templates. No custom stage configuration. No parallel stage support visualization. | Medium |
| **Status bar** | Git branch reads raw `.git/HEAD` file. No error/warning counts. No encoding indicator. No line ending indicator. No indentation indicator. No remote sync status. | High |
| **Layout picker** | No custom layout creation. No layout export/import. No layout search. | Low |
| **Focus mode** | No gradient focus levels. No auto-hide panels on idle. No ambient mode. | Low |
| **Keyboard shortcuts** | Only 3 shortcuts defined (Ctrl+L, F11, Escape). No command palette. No mnemonic shortcuts. | Critical |
| **Theme** | No syntax theme matching app theme. No theme switcher. No custom theme support. No light theme. | High |
| **CSS** | 730 lines in one file. No component CSS modules. No responsive breakpoints. No animation system. No CSS custom properties for spacing scale. | High |

### 1.3 What's Dated

- **Prompt/confirm dialogs**: Native browser dialogs break immersion. Need custom modals.
- **Text-based file icons**: Modern editors use SVG file type icons (VS Code, Cursor, Windsurf).
- **Emoji in UI**: 📌, ⚡, 💭, ✕ used as icons. Should be proper SVG icon set.
- **No animation system**: Transitions are basic `0.15s` on everything. Needs spring physics, stagger animations.
- **No virtualization**: File tree and agent timeline render all items. Large projects will lag.
- **Single arrangement model**: Rigid 3-column layout. Modern editors use flexible grid systems.

---

## 2. New Design Vision

### 2.1 Design Principles

1. **Spatial Depth**: Layered translucent panels with glass morphism. Each panel exists at a different "depth" in z-space.
2. **Progressive Disclosure**: Show essential controls by default. Advanced features appear on hover, right-click, or keyboard.
3. **Zero-Click Workflow**: Every common action should be reachable within 2 keyboard shortcuts or 1 click + 1 keyboard shortcut.
4. **Contextual Intelligence**: The workspace adapts to what you're doing — coding, debugging, chatting with AI, running pipelines.
5. **Seamless AI Integration**: AI isn't a separate panel — it's woven into every surface (editor inline, terminal suggestions, file tree annotations).

### 2.2 Visual Identity

```
Color System (extends spatial palette):
  --cw-void:       #000000          (deepest background)
  --cw-ink:        #040b0f          (editor background)
  --cw-panel:      rgba(18, 26, 28, 0.55)  (translucent glass)
  --cw-panel-solid: #0e1416         (opaque panel fallback)
  --cw-surface:    rgba(28, 38, 40, 0.45)  (elevated surface)
  --cw-glass:      rgba(18, 26, 28, 0.7)   (frosted glass)
  --cw-border:     rgba(95, 191, 199, 0.08) (hairline borders)
  --cw-accent:     #5fbfc7          (primary accent — cyan)
  --cw-accent-2:   #818cf8          (secondary accent — indigo)
  --cw-success:    #a6e3a1          (green — success states)
  --cw-warning:    #f9e2af          (yellow — warnings)
  --cw-error:      #f38ba8          (red — errors)
  --cw-text:       #c8d4d4          (primary text)
  --cw-text-dim:   #889696          (secondary text)
  --cw-text-faint: #4a5656          (disabled text)
  --cw-glow:       rgba(95, 191, 199, 0.14) (accent glow)

Typography:
  UI:       'Inter', system-ui, -apple-system, sans-serif (13px base)
  Code:     'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace (14px)
  Mono UI:  'JetBrains Mono', monospace (11px — status bar, badges)

Spacing Scale (4px grid):
  --sp-1: 4px
  --sp-2: 8px
  --sp-3: 12px
  --sp-4: 16px
  --sp-5: 20px
  --sp-6: 24px
  --sp-8: 32px
  --sp-10: 40px
  --sp-12: 48px

Radii:
  --cw-r-xs: 4px    (badges, tags)
  --cw-r-sm: 6px    (buttons, inputs)
  --cw-r-md: 8px    (cards, panels)
  --cw-r-lg: 12px   (modals, overlays)
  --cw-r-xl: 16px   (window shell)

Shadows:
  --cw-shadow-sm:   0 1px 3px rgba(0,0,0,0.3)
  --cw-shadow-md:   0 4px 12px rgba(0,0,0,0.35)
  --cw-shadow-lg:   0 8px 28px rgba(0,0,0,0.4)
  --cw-shadow-xl:   0 16px 48px rgba(0,0,0,0.5)
  --cw-shadow-glow: 0 0 20px var(--cw-glow)

Animations:
  --cw-ease:        cubic-bezier(0.16, 1, 0.3, 1)
  --cw-ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1)
  --cw-duration-fast:   120ms
  --cw-duration-normal: 200ms
  --cw-duration-slow:   350ms
```

### 2.3 Component Architecture

```
CodeWorkspace (root)
├── LayoutEngine (grid-based, drag-to-resize, snap zones)
│   ├── SidebarPanel
│   │   ├── FileTree
│   │   ├── SearchPanel (global search)
│   │   └── SourceControl (git)
│   ├── EditorPanel (flex: 1)
│   │   ├── EditorBreadcrumb
│   │   ├── EditorTabs (drag-reorderable, groups)
│   │   ├── EditorPane (Monaco, split view support)
│   │   │   ├── InlineAI (ghost text, suggestions)
│   │   │   └── DiffOverlay
│   │   └── TerminalPanel (split panes)
│   └── RightPanel
│       ├── AgentPanel
│       ├── InspectorPanel
│       └── PipelinePanel
├── StatusBar
├── CommandPalette (global overlay)
├── LayoutPicker (modal)
└── FocusMode (fullscreen variant)
```

---

## 3. Layout System

### 3.1 Grid Engine

Replace the rigid 3-column layout with a CSS Grid-based system that supports arbitrary panel arrangements.

```css
/* Core grid definition */
.cw-layout {
  display: grid;
  grid-template-columns: var(--cw-left-width, 240px) 1fr var(--cw-right-width, 360px);
  grid-template-rows: 1fr;
  height: 100%;
  gap: 0;
  position: relative;
}

/* Panel zones */
.cw-zone {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.cw-zone-left {
  grid-column: 1;
  border-right: 1px solid var(--cw-border);
}

.cw-zone-center {
  grid-column: 2;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.cw-zone-right {
  grid-column: 3;
  border-left: 1px solid var(--cw-border);
}

/* When a zone is collapsed, hide it and let center expand */
.cw-zone.collapsed {
  display: none;
}

.cw-zone.collapsed + .cw-zone-center {
  grid-column: 1 / -1;
}
```

### 3.2 Panel Sizes (Zustand Store Enhancement)

```typescript
// stores/layoutStore.ts — new structure
interface LayoutState {
  // Grid configuration
  arrangementId: string
  zones: {
    left: { panel: PanelId | null; width: number; minWidth: number; maxWidth: number }
    center: { panel: PanelId | null }  // always fills remaining space
    right: { panel: PanelId | null; width: number; minWidth: number; maxWidth: number }
  }

  // Terminal is a special sub-panel inside center zone
  terminal: {
    position: 'bottom' | 'right' | 'floating'
    height: number  // when bottom
    width: number   // when right
    visible: boolean
    split: TerminalSplit[]
  }

  // Panel visibility
  collapsed: Record<PanelId, boolean>

  // Focus mode
  focusMode: boolean
  focusLevel: 'full' | 'editor-only' | 'zen'  // F11 cycles through

  // Picker
  showPicker: boolean

  // Panel stack (for right zone: agent, inspector, pipeline)
  rightPanelStack: PanelId[]
  rightActivePanel: PanelId

  // Actions
  setZonePanel: (zone: 'left' | 'right', panel: PanelId | null) => void
  setZoneWidth: (zone: 'left' | 'right', width: number) => void
  togglePanel: (panel: PanelId) => void
  setTerminalPosition: (pos: 'bottom' | 'right' | 'floating') => void
  setTerminalHeight: (height: number) => void
  cycleFocusMode: () => void
  setArrangement: (id: string) => void
}
```

### 3.3 Resize Handles

```css
/* Resize handle — vertical (left/right panels) */
.cw-resize-v {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 5px;
  cursor: col-resize;
  z-index: 100;
  transition: background var(--cw-duration-fast) var(--cw-ease);
}

.cw-resize-v::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 1px;
  height: 32px;
  background: var(--cw-text-faint);
  border-radius: 1px;
  opacity: 0;
  transition: opacity var(--cw-duration-fast);
}

.cw-resize-v:hover {
  background: rgba(95, 191, 199, 0.08);
}

.cw-resize-v:hover::after {
  opacity: 1;
}

.cw-resize-v:active {
  background: rgba(95, 191, 199, 0.15);
}

/* During drag — full height indicator */
.cw-resize-v.dragging {
  background: rgba(95, 191, 199, 0.2);
  width: 3px;
}

/* Horizontal resize (terminal bottom panel) */
.cw-resize-h {
  position: absolute;
  left: 0;
  right: 0;
  height: 5px;
  cursor: row-resize;
  z-index: 100;
}

.cw-resize-h::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 32px;
  height: 1px;
  background: var(--cw-text-faint);
  border-radius: 1px;
  opacity: 0;
  transition: opacity var(--cw-duration-fast);
}

.cw-resize-h:hover::after {
  opacity: 1;
}
```

### 3.4 Snap Zones

```typescript
// When dragging a resize handle, show snap indicators
const SNAP_THRESHOLD = 8  // px from edge to trigger snap
const SNAP_RATIOS = [0.2, 0.25, 0.33, 0.5, 0.67, 0.75, 0.8]  // common widths

// Visual indicator during drag
function showSnapIndicator(ratio: number) {
  // Render a vertical blue line at the snap position
  // Animate in with scale spring
  // Show ratio label ("33%", "50%", "67%")
}

// Double-click handle to reset to default width
function resetToDefault(panelId: PanelId) {
  const defaults = { left: 240, right: 360 }
  animateWidth(defaults[zone], 300)  // spring animation
}
```

### 3.5 Arrangement Presets

```typescript
const ARRANGEMENTS: Record<string, Arrangement> = {
  // ── Primary layouts ──
  sidekick: {
    id: 'sidekick',
    name: 'Sidekick',
    description: 'Files left, editor center, agent right',
    icon: 'layout-sidekick',  // SVG icon instead of emoji
    left: 'files',
    center: 'editor',
    right: 'agent',
    terminal: 'bottom',
  },
  commander: {
    id: 'commander',
    name: 'Commander',
    description: 'Agent left, editor center, files right',
    icon: 'layout-commander',
    left: 'agent',
    center: 'editor',
    right: 'files',
    terminal: 'bottom',
  },
  focus: {
    id: 'focus',
    name: 'Focus',
    description: 'Full editor with agent sidebar',
    icon: 'layout-focus',
    left: null,
    center: 'editor',
    right: 'agent',
    terminal: 'bottom',
  },
  preview: {
    id: 'preview',
    name: 'Preview',
    description: 'Files + editor left, inspector right',
    icon: 'layout-preview',
    left: 'files',
    center: 'editor',
    right: 'inspector',
    terminal: 'bottom',
  },
  pipelines: {
    id: 'pipelines',
    name: 'Pipelines',
    description: 'Files left, pipeline builder center',
    icon: 'layout-pipelines',
    left: 'files',
    center: 'pipeline',
    right: 'agent',
    terminal: 'bottom',
  },

  // ── New layouts ──
  'dual-editor': {
    id: 'dual-editor',
    name: 'Dual Editor',
    description: 'Side-by-side editors with file tree',
    icon: 'layout-dual',
    left: 'files',
    center: 'editor',  // center supports vertical split
    right: null,
    terminal: 'bottom',
    centerSplit: true,  // vertical split in center
  },
  'terminal-focus': {
    id: 'terminal-focus',
    name: 'Terminal Focus',
    description: 'Large terminal with editor above',
    icon: 'layout-terminal',
    left: 'files',
    center: 'editor',
    right: null,
    terminal: 'right',  // terminal takes right side
    terminalWidth: 480,
  },
}
```

---

## 4. Editor Experience

### 4.1 Tab Bar

```css
/* Tab bar container */
.editor-tabs {
  display: flex;
  align-items: stretch;
  height: 36px;
  background: var(--cw-panel);
  backdrop-filter: blur(20px) saturate(120%);
  border-bottom: 1px solid var(--cw-border);
  padding: 0 2px;
  overflow-x: auto;
  overflow-y: hidden;
  flex-shrink: 0;
  scrollbar-width: none;  /* hide scrollbar, show on hover */
}

.editor-tabs::-webkit-scrollbar {
  display: none;
}

.editor-tabs:hover::-webkit-scrollbar {
  display: block;
}

/* Individual tab */
.editor-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px;
  height: 100%;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  color: var(--cw-text-dim);
  border-right: 1px solid transparent;
  white-space: nowrap;
  user-select: none;
  position: relative;
  transition:
    color var(--cw-duration-fast) var(--cw-ease),
    background var(--cw-duration-fast) var(--cw-ease);
  min-width: 0;
  flex-shrink: 0;
}

.editor-tab:hover {
  background: var(--cw-hover);
  color: var(--cw-text);
}

/* Active tab — matches editor background for seamless look */
.editor-tab.active {
  background: var(--cw-ink);
  color: var(--cw-text);
}

/* Active tab top accent line */
.editor-tab.active::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--cw-accent);
  border-radius: 0 0 2px 2px;
}

/* Modified indicator (replaces emoji ●) */
.editor-tab-dirty {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--cw-accent);
  flex-shrink: 0;
  animation: cw-pulse 2s ease-in-out infinite;
}

@keyframes cw-pulse {
  0%, 100% { opacity: 0.6; }
  50% { opacity: 1; }
}

/* Close button */
.editor-tab-close {
  width: 18px;
  height: 18px;
  border-radius: var(--cw-r-xs);
  background: transparent;
  border: none;
  color: var(--cw-text-faint);
  font-size: 14px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  opacity: 0;
  transition: all var(--cw-duration-fast);
}

.editor-tab:hover .editor-tab-close {
  opacity: 1;
}

.editor-tab-close:hover {
  background: rgba(239, 68, 68, 0.15);
  color: #f38ba8;
}

/* Pinned tab */
.editor-tab.pinned {
  padding-right: 8px;
}

.editor-tab.pinned .editor-tab-close {
  display: none;
}

/* File icon in tab */
.editor-tab-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  opacity: 0.7;
}

/* Tab context menu */
.editor-tab-menu {
  position: fixed;
  background: var(--cw-glass);
  backdrop-filter: blur(40px) saturate(140%);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-md);
  padding: 4px;
  z-index: 500;
  min-width: 180px;
  box-shadow: var(--cw-shadow-lg);
}

.editor-tab-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--cw-r-sm);
  font-size: 12.5px;
  color: var(--cw-text);
  cursor: pointer;
  transition: background var(--cw-duration-fast);
}

.editor-tab-menu-item:hover {
  background: var(--cw-hover);
}

.editor-tab-menu-item .shortcut {
  margin-left: auto;
  color: var(--cw-text-faint);
  font-size: 11px;
  font-family: 'JetBrains Mono', monospace;
}

.editor-tab-menu-separator {
  height: 1px;
  background: var(--cw-border);
  margin: 4px 0;
}
```

**Tab Interactions:**
- **Middle-click**: Close tab
- **Ctrl+Shift+T**: Reopen last closed tab
- **Ctrl+Tab / Ctrl+Shift+Tab**: Cycle tabs (with preview overlay)
- **Ctrl+1..9**: Switch to tab by position
- **Drag tab**: Reorder (with drop indicator line)
- **Right-click**: Context menu (Close, Close Others, Close All, Pin, Split Right, Copy Path, Reveal in File Tree)
- **Double-click tab bar**: New file
- **Ctrl+Click tab**: Duplicate editor (split view)

### 4.2 Breadcrumb

```css
.editor-breadcrumb {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 12px;
  height: 24px;
  background: var(--cw-ink);
  border-bottom: 1px solid var(--cw-border);
  font-size: 11.5px;
  color: var(--cw-text-dim);
  overflow: hidden;
  flex-shrink: 0;
}

.editor-breadcrumb-item {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px 4px;
  border-radius: var(--cw-r-xs);
  cursor: pointer;
  transition: background var(--cw-duration-fast);
  white-space: nowrap;
}

.editor-breadcrumb-item:hover {
  background: var(--cw-hover);
  color: var(--cw-text);
}

.editor-breadcrumb-sep {
  color: var(--cw-text-faint);
  font-size: 10px;
}

/* Symbol breadcrumb (function/class at cursor) */
.editor-breadcrumb-symbol {
  color: var(--cw-accent);
  font-weight: 500;
}
```

**Breadcrumb shows:** `project / src / components / Editor.tsx / function handleMount`

Click any segment to navigate. Shows code symbols (functions, classes, methods) based on cursor position via Monaco's `DocumentSymbolProvider`.

### 4.3 Inline AI (Ghost Text)

```css
/* Inline suggestion overlay */
.editor-inline-ai {
  position: absolute;
  pointer-events: none;
  z-index: 10;
}

/* Ghost text styling (Monaco decoration) */
.editor-inline-ai .ghost-text {
  color: rgba(95, 191, 199, 0.4);
  font-style: italic;
}

/* Accept/reject widget */
.editor-inline-ai-widget {
  position: absolute;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  background: var(--cw-glass);
  backdrop-filter: blur(20px);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  font-size: 11px;
  pointer-events: all;
  box-shadow: var(--cw-shadow-sm);
}

.editor-inline-ai-accept {
  color: var(--cw-success);
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 3px;
}

.editor-inline-ai-accept:hover {
  background: rgba(166, 227, 161, 0.1);
}

.editor-inline-ai-reject {
  color: var(--cw-error);
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 3px;
}

.editor-inline-ai-reject:hover {
  background: rgba(243, 139, 168, 0.1);
}
```

**Interaction:**
- AI suggestions appear as ghost text (dimmed) after typing pauses (300ms debounce)
- **Tab**: Accept suggestion
- **Esc**: Dismiss suggestion
- **Ctrl+→**: Accept word-by-word
- Visual indicator in gutter: small sparkle icon when AI is active

### 4.4 Diff View

```css
/* Diff editor (side-by-side) */
.editor-diff {
  display: flex;
  height: 100%;
}

.editor-diff-pane {
  flex: 1;
  min-width: 0;
}

.editor-diff-gutter {
  width: 40px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
}

/* Diff line indicators */
.editor-diff-added {
  background: rgba(166, 227, 161, 0.08);
  border-left: 3px solid var(--cw-success);
}

.editor-diff-removed {
  background: rgba(243, 139, 168, 0.08);
  border-left: 3px solid var(--cw-error);
}

.editor-diff-modified {
  background: rgba(249, 226, 175, 0.06);
  border-left: 3px solid var(--cw-warning);
}

/* Inline diff widget */
.editor-inline-diff {
  position: absolute;
  background: var(--cw-glass);
  backdrop-filter: blur(20px);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  padding: 8px;
  max-width: 400px;
  max-height: 200px;
  overflow: auto;
  box-shadow: var(--cw-shadow-lg);
  z-index: 200;
}
```

### 4.5 Split Editor

```css
/* Split view container */
.editor-split-container {
  display: flex;
  height: 100%;
}

.editor-split-container.vertical {
  flex-direction: column;
}

.editor-split-pane {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}

/* Split divider */
.editor-split-divider {
  width: 1px;
  background: var(--cw-border);
  position: relative;
  cursor: col-resize;
  flex-shrink: 0;
  transition: background var(--cw-duration-fast);
}

.editor-split-divider:hover {
  background: var(--cw-accent);
  width: 3px;
  margin: 0 -1px;
}

.editor-split-divider.horizontal {
  width: 100%;
  height: 1px;
  cursor: row-resize;
}

.editor-split-divider.horizontal:hover {
  height: 3px;
  margin: -1px 0;
}
```

---

## 5. File Tree

### 5.1 Icons System

Replace text-based icons with a proper SVG icon set mapped by file extension.

```typescript
// File icon mapping (uses codicons or custom SVGs)
const FILE_ICON_MAP: Record<string, { icon: string; color: string }> = {
  // TypeScript
  '.ts':  { icon: 'file-typescript', color: '#3178c6' },
  '.tsx': { icon: 'file-typescript-jsx', color: '#3178c6' },
  // JavaScript
  '.js':  { icon: 'file-javascript', color: '#f7df1e' },
  '.jsx': { icon: 'file-javascript-jsx', color: '#f7df1e' },
  // Web
  '.html': { icon: 'file-html', color: '#e34c26' },
  '.css':  { icon: 'file-css', color: '#1572b6' },
  '.scss': { icon: 'file-css-sass', color: '#cc6699' },
  '.less': { icon: 'file-css-less', color: '#1d365d' },
  // Data
  '.json': { icon: 'file-json', color: '#a8b9cc' },
  '.yaml': { icon: 'file-yaml', color: '#cb171e' },
  '.yml':  { icon: 'file-yaml', color: '#cb171e' },
  '.toml': { icon: 'file-toml', color: '#9c4121' },
  '.xml':  { icon: 'file-xml', color: '#f16529' },
  // Backend
  '.py':  { icon: 'file-python', color: '#3776ab' },
  '.rs':  { icon: 'file-rust', color: '#dea584' },
  '.go':  { icon: 'file-go', color: '#00add8' },
  '.java': { icon: 'file-java', color: '#ed8b00' },
  '.rb':  { icon: 'file-ruby', color: '#cc342d' },
  '.php': { icon: 'file-php', color: '#777bb4' },
  // Systems
  '.c':   { icon: 'file-c', color: '#555555' },
  '.cpp': { icon: 'file-cpp', color: '#555555' },
  '.h':   { icon: 'file-header', color: '#555555' },
  // Shell
  '.sh':  { icon: 'file-shell', color: '#4eaa25' },
  '.bash': { icon: 'file-shell', color: '#4eaa25' },
  '.zsh': { icon: 'file-shell', color: '#4eaa25' },
  // Docs
  '.md':  { icon: 'file-markdown', color: '#519aba' },
  '.txt': { icon: 'file-text', color: '#889696' },
  '.pdf': { icon: 'file-pdf', color: '#f38ba8' },
  // Config
  '.env': { icon: 'file-env', color: '#f9e2af' },
  '.gitignore': { icon: 'file-git', color: '#f38ba8' },
  '.dockerignore': { icon: 'file-docker', color: '#2496ed' },
  // Images
  '.png':  { icon: 'file-image', color: '#a6e3a1' },
  '.jpg':  { icon: 'file-image', color: '#a6e3a1' },
  '.svg':  { icon: 'file-svg', color: '#ffb13b' },
  '.gif':  { icon: 'file-image', color: '#a6e3a1' },
  // Default
  '_default': { icon: 'file', color: '#889696' },
}

// Folder icon
const FOLDER_ICON = {
  closed: 'folder',
  open: 'folder-open',
  color: '#889696',
}
```

### 5.2 Git Status Indicators

```css
/* Git status badge on file row */
.ft-git-badge {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border-radius: 3px;
  font-size: 9px;
  font-weight: 700;
  font-family: 'JetBrains Mono', monospace;
  flex-shrink: 0;
  margin-left: auto;
}

/* Git status colors */
.ft-git-badge.modified {
  color: #f9e2af;
  background: rgba(249, 226, 175, 0.1);
}

.ft-git-badge.added {
  color: #a6e3a1;
  background: rgba(166, 227, 161, 0.1);
}

.ft-git-badge.deleted {
  color: #f38ba8;
  background: rgba(243, 139, 168, 0.1);
}

.ft-git-badge.untracked {
  color: #89b4fa;
  background: rgba(137, 180, 250, 0.1);
}

.ft-git-badge.conflict {
  color: #fab387;
  background: rgba(250, 179, 135, 0.1);
}

.ft-git-badge.ignored {
  color: var(--cw-text-faint);
}

/* File name styling based on git status */
.ft-node.git-modified .ft-label {
  color: #f9e2af;
}

.ft-node.git-added .ft-label {
  color: #a6e3a1;
}

.ft-node.git-deleted .ft-label {
  color: #f38ba8;
  text-decoration: line-through;
}

.ft-node.git-untracked .ft-label {
  color: #89b4fa;
  font-style: italic;
}
```

### 5.3 File Tree Node Layout

```css
/* File tree container */
.file-tree {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--cw-panel);
  backdrop-filter: blur(20px) saturate(120%);
  overflow: hidden;
}

/* Header */
.ft-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sp-2) var(--sp-3);
  height: 36px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--cw-border);
}

.ft-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--cw-text-dim);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

/* Tree node */
.ft-node {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  padding: 3px var(--sp-2);
  padding-right: var(--sp-3);
  cursor: pointer;
  font-size: 13px;
  color: var(--cw-text);
  white-space: nowrap;
  transition: background var(--cw-duration-fast);
  user-select: none;
  position: relative;
  height: 26px;
}

.ft-node:hover {
  background: var(--cw-hover);
}

.ft-node.selected {
  background: var(--cw-sel);
}

/* Selection highlight bar */
.ft-node.selected::before {
  content: '';
  position: absolute;
  left: 0;
  top: 2px;
  bottom: 2px;
  width: 2px;
  background: var(--cw-accent);
  border-radius: 0 2px 2px 0;
}

/* Indent guide lines */
.ft-indent-guide {
  position: absolute;
  left: calc(var(--depth) * 16px + 8px);
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--cw-border);
  opacity: 0;
  transition: opacity var(--cw-duration-fast);
}

.ft-node:hover .ft-indent-guide {
  opacity: 1;
}

/* File icon */
.ft-icon {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.ft-icon svg {
  width: 14px;
  height: 14px;
}

/* File label */
.ft-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

/* Chevron */
.ft-chevron {
  width: 16px;
  height: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: transform var(--cw-duration-fast) var(--cw-ease);
  color: var(--cw-text-faint);
}

.ft-chevron.expanded {
  transform: rotate(90deg);
}

/* Context menu */
.ft-context-menu {
  position: fixed;
  background: var(--cw-glass);
  backdrop-filter: blur(40px) saturate(140%);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-md);
  padding: 4px;
  z-index: 500;
  min-width: 200px;
  box-shadow: var(--cw-shadow-lg);
}

/* Context menu item with icon */
.ft-menu-item {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: 6px var(--sp-3);
  border-radius: var(--cw-r-sm);
  font-size: 12.5px;
  color: var(--cw-text);
  cursor: pointer;
  transition: background var(--cw-duration-fast);
}

.ft-menu-item:hover {
  background: var(--cw-hover);
}

.ft-menu-item-icon {
  width: 14px;
  height: 14px;
  color: var(--cw-text-dim);
}

.ft-menu-item-shortcut {
  margin-left: auto;
  color: var(--cw-text-faint);
  font-size: 11px;
  font-family: 'JetBrains Mono', monospace;
}

.ft-menu-separator {
  height: 1px;
  background: var(--cw-border);
  margin: 4px 0;
}

/* Inline rename input */
.ft-rename-input {
  flex: 1;
  min-width: 0;
  height: 20px;
  padding: 0 4px;
  background: var(--cw-ink);
  border: 1px solid var(--cw-accent);
  border-radius: 3px;
  color: var(--cw-text);
  font: inherit;
  font-size: 13px;
  outline: none;
}
```

### 5.4 File Tree Interactions

| Action | Input | Description |
|--------|-------|-------------|
| Open file | Click | Open in editor |
| Toggle directory | Click chevron or folder | Expand/collapse |
| Multi-select | Ctrl+Click | Select multiple files |
| Range select | Shift+Click | Select range of files |
| Rename | F2 or Enter on selected | Inline rename input |
| Delete | Delete key | Confirm dialog |
| New file | Ctrl+N (in tree focus) | Inline input at cursor |
| New folder | Ctrl+Shift+N | Inline input at cursor |
| Copy path | Ctrl+Shift+C | Copy absolute path |
| Copy relative path | Ctrl+Alt+C | Copy relative path |
| Reveal in OS | Ctrl+Shift+R | Open in file manager |
| Collapse all | Ctrl+Shift+A | Collapse all directories |
| Search in tree | Ctrl+F (when tree focused) | Filter files |
| Drag file | Drag & drop | Move file to new location |
| Git actions | Right-click → Git | Stage, unstage, discard |

### 5.5 Search & Filter

```css
/* Search input */
.ft-search {
  margin: 0 var(--sp-3) var(--sp-2);
  height: 28px;
  padding: 0 var(--sp-3);
  padding-left: 28px;
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  color: var(--cw-text);
  font-size: 12px;
  outline: none;
  transition: border-color var(--cw-duration-fast), box-shadow var(--cw-duration-fast);
  width: calc(100% - var(--sp-6));
}

.ft-search:focus {
  border-color: var(--cw-accent);
  box-shadow: 0 0 0 2px var(--cw-glow);
}

/* Search icon inside input */
.ft-search-wrap {
  position: relative;
}

.ft-search-wrap::before {
  content: '';
  position: absolute;
  left: 8px;
  top: 50%;
  transform: translateY(-50%);
  width: 14px;
  height: 14px;
  color: var(--cw-text-faint);
  pointer-events: none;
}

/* Filter results count */
.ft-search-count {
  font-size: 10px;
  color: var(--cw-text-faint);
  padding: 0 var(--sp-3);
  margin-bottom: var(--sp-1);
}
```

### 5.6 File Nesting

Configure files to nest under their base file (e.g., `Component.tsx` contains `Component.spec.ts`, `Component.module.css`).

```typescript
const FILE_NESTING_PATTERNS = [
  // Test files nest under source
  { pattern: /^(.+)\.(spec|test)\.(ts|tsx|js|jsx)$/, parent: '$1.ts' },
  { pattern: /^(.+)\.(spec|test)\.(ts|tsx|js|jsx)$/, parent: '$1.tsx' },
  // Style files nest under component
  { pattern: /^(.+)\.module\.(css|scss|less)$/, parent: '$1.tsx' },
  { pattern: /^(.+)\.styles\.(css|scss|less)$/, parent: '$1.tsx' },
  // D.ts files nest under source
  { pattern: /^(.+)\.d\.ts$/, parent: '$1.ts' },
  // Config variants
  { pattern: /^(.+)\.config\.(js|ts|mjs|cjs)$/, parent: '$1' },
]
```

---

## 6. Terminal

### 6.1 Split Panes

```css
/* Terminal panel container */
.terminal-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--cw-ink);
  overflow: hidden;
}

/* Tab bar */
.terminal-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 var(--sp-2);
  height: 32px;
  background: var(--cw-panel);
  backdrop-filter: blur(20px);
  border-bottom: 1px solid var(--cw-border);
  flex-shrink: 0;
}

.terminal-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 var(--sp-3);
  height: 24px;
  border-radius: var(--cw-r-sm);
  cursor: pointer;
  font-size: 11.5px;
  color: var(--cw-text-dim);
  transition: all var(--cw-duration-fast);
  user-select: none;
}

.terminal-tab:hover {
  background: var(--cw-hover);
  color: var(--cw-text);
}

.terminal-tab.active {
  background: var(--cw-sel);
  color: var(--cw-accent);
}

/* Terminal split container */
.terminal-splits {
  flex: 1;
  display: flex;
  overflow: hidden;
}

.terminal-splits.horizontal {
  flex-direction: row;
}

.terminal-splits.vertical {
  flex-direction: column;
}

/* Individual terminal pane */
.terminal-pane {
  flex: 1;
  min-width: 200px;
  min-height: 100px;
  position: relative;
  overflow: hidden;
}

.terminal-pane.active {
  z-index: 1;
}

/* Split handle between terminals */
.terminal-split-handle {
  flex-shrink: 0;
  background: transparent;
  transition: background var(--cw-duration-fast);
  position: relative;
}

.terminal-split-handle.vertical {
  width: 100%;
  height: 4px;
  cursor: row-resize;
}

.terminal-split-handle.horizontal {
  width: 4px;
  height: 100%;
  cursor: col-resize;
}

.terminal-split-handle:hover {
  background: rgba(95, 191, 199, 0.15);
}

.terminal-split-handle::after {
  content: '';
  position: absolute;
  background: var(--cw-accent);
  border-radius: 1px;
  opacity: 0;
  transition: opacity var(--cw-duration-fast);
}

.terminal-split-handle.vertical::after {
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  width: 32px;
  height: 1px;
}

.terminal-split-handle.horizontal::after {
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  width: 1px;
  height: 32px;
}

.terminal-split-handle:hover::after {
  opacity: 1;
}

/* Terminal container (xterm target) */
.terminal-container {
  flex: 1;
  padding: var(--sp-1) var(--sp-2);
  overflow: hidden;
}

/* Split action buttons */
.terminal-split-actions {
  position: absolute;
  top: var(--sp-1);
  right: var(--sp-1);
  display: flex;
  gap: 2px;
  opacity: 0;
  transition: opacity var(--cw-duration-fast);
}

.terminal-pane:hover .terminal-split-actions {
  opacity: 1;
}

.terminal-split-btn {
  width: 20px;
  height: 20px;
  border-radius: var(--cw-r-xs);
  background: var(--cw-glass);
  border: 1px solid var(--cw-border);
  color: var(--cw-text-dim);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  transition: all var(--cw-duration-fast);
}

.terminal-split-btn:hover {
  background: var(--cw-hover);
  color: var(--cw-text);
}
```

### 6.2 Command History Panel

```css
/* Command history drawer (slides up from terminal) */
.terminal-history {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 200px;
  background: var(--cw-glass);
  backdrop-filter: blur(20px);
  border-top: 1px solid var(--cw-border);
  border-radius: var(--cw-r-md) var(--cw-r-md) 0 0;
  z-index: 10;
  display: flex;
  flex-direction: column;
  transform: translateY(100%);
  transition: transform var(--cw-duration-slow) var(--cw-ease);
}

.terminal-history.open {
  transform: translateY(0);
}

.terminal-history-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sp-2) var(--sp-3);
  border-bottom: 1px solid var(--cw-border);
  flex-shrink: 0;
}

.terminal-history-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--cw-text-dim);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.terminal-history-list {
  flex: 1;
  overflow-y: auto;
  padding: var(--sp-2);
}

.terminal-history-item {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-1) var(--sp-2);
  border-radius: var(--cw-r-sm);
  font-family: 'JetBrains Mono', monospace;
  font-size: 12px;
  color: var(--cw-text);
  cursor: pointer;
  transition: background var(--cw-duration-fast);
}

.terminal-history-item:hover {
  background: var(--cw-hover);
}

.terminal-history-item-time {
  font-size: 10px;
  color: var(--cw-text-faint);
  flex-shrink: 0;
}

.terminal-history-item-cmd {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.terminal-history-item-status {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.terminal-history-item-status.success {
  background: var(--cw-success);
}

.terminal-history-item-status.error {
  background: var(--cw-error);
}
```

### 6.3 AI-Powered Suggestions

```css
/* Command suggestion popup */
.terminal-suggestion {
  position: absolute;
  bottom: 100%;
  left: var(--sp-2);
  right: var(--sp-2);
  margin-bottom: var(--sp-1);
  background: var(--cw-glass);
  backdrop-filter: blur(20px);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-md);
  padding: var(--sp-2);
  box-shadow: var(--cw-shadow-lg);
  z-index: 20;
  display: none;
}

.terminal-suggestion.visible {
  display: block;
  animation: cw-slide-up var(--cw-duration-normal) var(--cw-ease-spring);
}

@keyframes cw-slide-up {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.terminal-suggestion-header {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin-bottom: var(--sp-2);
}

.terminal-suggestion-label {
  font-size: 10px;
  font-weight: 600;
  color: var(--cw-accent);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.terminal-suggestion-cmd {
  font-family: 'JetBrains Mono', monospace;
  font-size: 13px;
  color: var(--cw-text);
  padding: var(--sp-2);
  background: rgba(4, 11, 15, 0.5);
  border-radius: var(--cw-r-sm);
  margin-bottom: var(--sp-1);
}

.terminal-suggestion-desc {
  font-size: 11px;
  color: var(--cw-text-dim);
  line-height: 1.4;
}

/* Tab to accept suggestion */
.terminal-suggestion-accept {
  font-size: 10px;
  color: var(--cw-text-faint);
  margin-top: var(--sp-1);
}

.terminal-suggestion-accept kbd {
  background: var(--cw-hover);
  border: 1px solid var(--cw-border);
  border-radius: 3px;
  padding: 1px 4px;
  font-family: 'JetBrains Mono', monospace;
  font-size: 10px;
}
```

**AI Suggestion Features:**
- After typing 3+ characters, show context-aware command suggestions
- Suggestions based on: project type, recent commands, git status, file changes
- **Tab**: Accept suggestion
- **Esc**: Dismiss
- **↑/↓**: Navigate suggestions
- Suggestions appear as dimmed ghost text in terminal (like shell-autosuggest)

---

## 7. Agent Panel

### 7.1 Chat Surface

```css
/* Agent panel root */
.agent-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--cw-panel);
  backdrop-filter: blur(20px) saturate(120%);
  overflow: hidden;
}

/* Panel header */
.agent-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sp-2) var(--sp-3);
  height: 36px;
  border-bottom: 1px solid var(--cw-border);
  flex-shrink: 0;
}

.agent-header-title {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  font-size: 11px;
  font-weight: 600;
  color: var(--cw-text-dim);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.agent-header-actions {
  display: flex;
  gap: var(--sp-1);
}

.agent-header-btn {
  width: 24px;
  height: 24px;
  border-radius: var(--cw-r-xs);
  background: transparent;
  border: none;
  color: var(--cw-text-faint);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  transition: all var(--cw-duration-fast);
}

.agent-header-btn:hover {
  background: var(--cw-hover);
  color: var(--cw-text);
}

/* Model selector */
.agent-model-select {
  font-size: 11px;
  padding: 2px 6px;
  background: var(--cw-hover);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-xs);
  color: var(--cw-text);
  cursor: pointer;
}

/* Timeline (scrollable message list) */
.agent-timeline {
  flex: 1;
  overflow-y: auto;
  padding: var(--sp-3);
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  scroll-behavior: smooth;
}

/* Message bubble */
.agent-message {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  max-width: 100%;
}

.agent-message-header {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  font-size: 11px;
}

.agent-message-avatar {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
}

.agent-message-avatar.user {
  background: rgba(137, 180, 250, 0.15);
  color: #89b4fa;
}

.agent-message-avatar.assistant {
  background: rgba(95, 191, 199, 0.15);
  color: var(--cw-accent);
}

.agent-message-role {
  font-weight: 600;
  color: var(--cw-text-dim);
}

.agent-message-time {
  color: var(--cw-text-faint);
}

/* Message content */
.agent-message-content {
  font-size: 13px;
  line-height: 1.6;
  color: var(--cw-text);
  padding-left: 28px;
}

.agent-message-content code {
  font-family: 'JetBrains Mono', monospace;
  font-size: 12px;
  background: rgba(4, 11, 15, 0.5);
  padding: 2px 5px;
  border-radius: 3px;
  color: var(--cw-accent);
}

.agent-message-content pre {
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  padding: var(--sp-3);
  overflow-x: auto;
  margin: var(--sp-2) 0;
}

.agent-message-content pre code {
  background: none;
  padding: 0;
  color: var(--cw-text);
}

/* Tool call display */
.agent-tool-call {
  background: rgba(4, 11, 15, 0.4);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  padding: var(--sp-2) var(--sp-3);
  margin: var(--sp-2) 0;
  margin-left: 28px;
}

.agent-tool-call-header {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  font-size: 12px;
  margin-bottom: var(--sp-1);
}

.agent-tool-call-name {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11.5px;
  color: var(--cw-accent);
  font-weight: 600;
}

.agent-tool-call-status {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.agent-tool-call-status.running {
  background: var(--cw-accent);
  animation: cw-pulse 1s ease-in-out infinite;
}

.agent-tool-call-status.done {
  background: var(--cw-success);
}

.agent-tool-call-status.error {
  background: var(--cw-error);
}

.agent-tool-call-output {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  color: var(--cw-text-dim);
  white-space: pre-wrap;
  max-height: 150px;
  overflow-y: auto;
  padding: var(--sp-2);
  background: rgba(4, 11, 15, 0.3);
  border-radius: var(--cw-r-xs);
}

/* Diff display in agent */
.agent-diff {
  margin: var(--sp-2) 0;
  margin-left: 28px;
  background: rgba(4, 11, 15, 0.4);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  overflow: hidden;
}

.agent-diff-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sp-2) var(--sp-3);
  background: rgba(4, 11, 15, 0.3);
  border-bottom: 1px solid var(--cw-border);
  font-size: 12px;
}

.agent-diff-file {
  font-family: 'JetBrains Mono', monospace;
  color: var(--cw-text);
}

.agent-diff-actions {
  display: flex;
  gap: var(--sp-1);
}

.agent-diff-apply {
  padding: 2px 8px;
  border-radius: var(--cw-r-xs);
  background: rgba(166, 227, 161, 0.1);
  border: 1px solid rgba(166, 227, 161, 0.2);
  color: var(--cw-success);
  font-size: 11px;
  cursor: pointer;
}

.agent-diff-discard {
  padding: 2px 8px;
  border-radius: var(--cw-r-xs);
  background: rgba(243, 139, 168, 0.1);
  border: 1px solid rgba(243, 139, 168, 0.2);
  color: var(--cw-error);
  font-size: 11px;
  cursor: pointer;
}

/* Context window indicator */
.agent-context-bar {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border-top: 1px solid var(--cw-border);
  flex-shrink: 0;
}

.agent-context-bar-label {
  font-size: 10px;
  color: var(--cw-text-faint);
}

.agent-context-bar-meter {
  flex: 1;
  height: 3px;
  background: var(--cw-border);
  border-radius: 2px;
  overflow: hidden;
}

.agent-context-bar-fill {
  height: 100%;
  background: var(--cw-accent);
  border-radius: 2px;
  transition: width var(--cw-duration-normal);
}

.agent-context-bar-fill.warning {
  background: var(--cw-warning);
}

.agent-context-bar-fill.critical {
  background: var(--cw-error);
}
```

### 7.2 Composer Area

```css
/* Input area */
.agent-composer {
  border-top: 1px solid var(--cw-border);
  padding: var(--sp-3);
  flex-shrink: 0;
  background: rgba(4, 11, 15, 0.3);
}

/* Context chips */
.agent-context-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-1);
  margin-bottom: var(--sp-2);
}

.agent-context-chip {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  background: var(--cw-hover);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-xs);
  font-size: 11px;
  color: var(--cw-text);
  cursor: default;
}

.agent-context-chip-remove {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: transparent;
  border: none;
  color: var(--cw-text-faint);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  font-size: 10px;
}

.agent-context-chip-remove:hover {
  background: rgba(243, 139, 168, 0.15);
  color: var(--cw-error);
}

/* Text input */
.agent-input-wrap {
  display: flex;
  gap: var(--sp-2);
  align-items: flex-end;
}

.agent-input {
  flex: 1;
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-md);
  color: var(--cw-text);
  font: inherit;
  font-size: 13px;
  padding: var(--sp-3);
  resize: none;
  outline: none;
  min-height: 40px;
  max-height: 160px;
  line-height: 1.5;
  transition: border-color var(--cw-duration-fast), box-shadow var(--cw-duration-fast);
}

.agent-input:focus {
  border-color: var(--cw-accent);
  box-shadow: 0 0 0 2px var(--cw-glow);
}

.agent-input::placeholder {
  color: var(--cw-text-faint);
}

/* Send button */
.agent-send {
  width: 40px;
  height: 40px;
  background: var(--cw-accent);
  border: none;
  border-radius: var(--cw-r-md);
  color: var(--cw-ink);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: all var(--cw-duration-fast);
}

.agent-send:hover:not(:disabled) {
  box-shadow: 0 0 16px var(--cw-glow);
  transform: scale(1.05);
}

.agent-send:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

/* Quick action chips */
.agent-quick-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
  margin-top: var(--sp-2);
}

.agent-quick-chip {
  padding: 4px 10px;
  background: var(--cw-hover);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  font-size: 11.5px;
  color: var(--cw-text-dim);
  cursor: pointer;
  transition: all var(--cw-duration-fast);
}

.agent-quick-chip:hover {
  background: var(--cw-sel);
  border-color: var(--cw-accent);
  color: var(--cw-text);
}
```

### 7.3 Agent Panel Interactions

| Action | Input | Description |
|--------|-------|-------------|
| Send message | Enter | Send draft |
| New line in draft | Shift+Enter | Insert newline |
| Voice input | Mic button or Ctrl+M | Toggle dictation |
| Add file context | Click file in tree | Auto-adds to context chips |
| Remove context | Click X on chip | Remove from context |
| Copy message | Click copy icon on message | Copy text to clipboard |
| Re-run task | Click retry on failed task | Re-submit last prompt |
| Clear conversation | Header → Clear | Reset conversation |
| Model selector | Header dropdown | Switch AI model |
| Context window | Bottom bar | Shows token usage |

---

## 8. Inspector Panel

### 8.1 Inspector Layout

```css
/* Inspector panel root */
.inspector-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--cw-panel);
  backdrop-filter: blur(20px) saturate(120%);
  overflow: hidden;
}

/* Toolbar */
.inspector-toolbar {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  height: 36px;
  border-bottom: 1px solid var(--cw-border);
  flex-shrink: 0;
}

.inspector-url-input {
  flex: 1;
  height: 24px;
  padding: 0 var(--sp-2);
  padding-left: 24px;
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  color: var(--cw-text);
  font-family: 'JetBrains Mono', monospace;
  font-size: 11.5px;
  outline: none;
}

.inspector-url-input:focus {
  border-color: var(--cw-accent);
}

/* Pick mode button */
.inspector-pick-btn {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  padding: 4px 8px;
  background: var(--cw-hover);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  font-size: 11.5px;
  color: var(--cw-text-dim);
  cursor: pointer;
  transition: all var(--cw-duration-fast);
}

.inspector-pick-btn.active {
  background: rgba(95, 191, 199, 0.15);
  border-color: var(--cw-accent);
  color: var(--cw-accent);
  animation: cw-pulse 1.5s ease-in-out infinite;
}

/* Preview area */
.inspector-preview {
  flex: 1;
  position: relative;
  overflow: hidden;
  background: #fff;
}

.inspector-preview iframe {
  width: 100%;
  height: 100%;
  border: none;
}

/* Element overlay during pick */
.inspector-pick-overlay {
  position: absolute;
  inset: 0;
  background: rgba(95, 191, 199, 0.05);
  border: 2px dashed var(--cw-accent);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  color: var(--cw-accent);
  pointer-events: none;
}

/* Detail panel (below preview) */
.inspector-detail {
  border-top: 1px solid var(--cw-border);
  max-height: 50%;
  overflow-y: auto;
  flex-shrink: 0;
}

/* Element info header */
.inspector-element-header {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border-bottom: 1px solid var(--cw-border);
}

.inspector-element-tag {
  font-family: 'JetBrains Mono', monospace;
  font-size: 12px;
  color: var(--cw-accent);
  font-weight: 600;
}

.inspector-element-classes {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  color: var(--cw-warning);
}

/* Properties grid */
.inspector-props {
  padding: var(--sp-2) var(--sp-3);
}

.inspector-prop-row {
  display: flex;
  align-items: center;
  padding: 3px 0;
  font-size: 12px;
}

.inspector-prop-key {
  width: 120px;
  flex-shrink: 0;
  color: var(--cw-text-dim);
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
}

.inspector-prop-value {
  flex: 1;
  color: var(--cw-text);
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
}

/* CSS preview section */
.inspector-css {
  padding: var(--sp-2) var(--sp-3);
  border-top: 1px solid var(--cw-border);
}

.inspector-css-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--cw-text-dim);
  margin-bottom: var(--sp-2);
}

.inspector-css-rule {
  display: flex;
  gap: var(--sp-2);
  padding: 2px 0;
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
}

.inspector-css-property {
  color: #89b4fa;
}

.inspector-css-value {
  color: #a6e3a1;
}

/* AI fix section */
.inspector-ai-fix {
  padding: var(--sp-2) var(--sp-3);
  border-top: 1px solid var(--cw-border);
  display: flex;
  gap: var(--sp-2);
}

.inspector-ai-input {
  flex: 1;
  height: 28px;
  padding: 0 var(--sp-2);
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  color: var(--cw-text);
  font-size: 12px;
  outline: none;
}

.inspector-ai-send {
  padding: 0 var(--sp-3);
  background: var(--cw-accent);
  border: none;
  border-radius: var(--cw-r-sm);
  color: var(--cw-ink);
  font-size: 12px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: var(--sp-1);
}
```

### 8.2 Inspector Features

1. **Element Picker**: Click to select any element in preview. Shows computed styles, selector path, source file guess.
2. **CSS Preview**: Shows applied CSS rules with property/value pairs. Hover highlights element in preview.
3. **AI Fix**: Type natural language → agent suggests CSS changes → preview before applying.
4. **Responsive Preview**: Toggle between desktop/tablet/mobile viewport sizes.
5. **Accessibility Audit**: One-click WCAG check with severity indicators.
6. **Box Model Visualizer**: Visual representation of margin/border/padding.

---

## 9. Pipeline Panel

### 9.1 Pipeline Builder

```css
/* Pipeline panel root */
.pipeline-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--cw-panel);
  backdrop-filter: blur(20px) saturate(120%);
  overflow: hidden;
}

/* Pipeline selector */
.pipeline-selector {
  padding: var(--sp-3);
  border-bottom: 1px solid var(--cw-border);
  flex-shrink: 0;
}

.pipeline-selector-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--cw-text-dim);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin-bottom: var(--sp-2);
}

.pipeline-selector-dropdown {
  width: 100%;
  height: 32px;
  padding: 0 var(--sp-3);
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  color: var(--cw-text);
  font-size: 12.5px;
  outline: none;
}

/* Pipeline brief */
.pipeline-brief {
  padding: 0 var(--sp-3);
  margin-bottom: var(--sp-3);
}

.pipeline-brief-textarea {
  width: 100%;
  min-height: 60px;
  padding: var(--sp-2) var(--sp-3);
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  color: var(--cw-text);
  font: inherit;
  font-size: 12.5px;
  resize: vertical;
  outline: none;
}

.pipeline-brief-textarea:focus {
  border-color: var(--cw-accent);
}

/* Launch button */
.pipeline-launch {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--sp-2);
  padding: var(--sp-3);
}

.pipeline-launch-btn {
  width: 100%;
  height: 36px;
  background: var(--cw-accent);
  border: none;
  border-radius: var(--cw-r-sm);
  color: var(--cw-ink);
  font-weight: 600;
  font-size: 13px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--sp-2);
  transition: all var(--cw-duration-fast);
}

.pipeline-launch-btn:hover:not(:disabled) {
  box-shadow: 0 0 20px var(--cw-glow);
}

.pipeline-launch-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

/* Runs list */
.pipeline-runs {
  flex: 1;
  overflow-y: auto;
  padding: var(--sp-3);
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}

/* Pipeline run card */
.pipeline-run-card {
  background: rgba(4, 11, 15, 0.3);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-md);
  overflow: hidden;
}

.pipeline-run-header {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-3);
  border-bottom: 1px solid var(--cw-border);
}

.pipeline-run-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.pipeline-run-status-dot.idle { background: var(--cw-text-faint); }
.pipeline-run-status-dot.running {
  background: var(--cw-accent);
  animation: cw-pulse 1s ease-in-out infinite;
}
.pipeline-run-status-dot.done { background: var(--cw-success); }
.pipeline-run-status-dot.failed { background: var(--cw-error); }

.pipeline-run-title {
  flex: 1;
  font-size: 13px;
  font-weight: 600;
  color: var(--cw-text);
}

.pipeline-run-badge {
  font-size: 10px;
  padding: 2px 6px;
  border-radius: var(--cw-r-xs);
  font-weight: 600;
}

.pipeline-run-badge.running {
  background: rgba(95, 191, 199, 0.1);
  color: var(--cw-accent);
}

.pipeline-run-badge.done {
  background: rgba(166, 227, 161, 0.1);
  color: var(--cw-success);
}

.pipeline-run-badge.failed {
  background: rgba(243, 139, 168, 0.1);
  color: var(--cw-error);
}

/* Pipeline stages */
.pipeline-stages {
  padding: var(--sp-2) var(--sp-3);
  list-style: none;
  margin: 0;
}

.pipeline-stage {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-1) 0;
  font-size: 12.5px;
}

.pipeline-stage-icon {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 10px;
}

.pipeline-stage-icon.pending {
  background: rgba(74, 86, 86, 0.3);
  color: var(--cw-text-faint);
}

.pipeline-stage-icon.running {
  background: rgba(95, 191, 199, 0.15);
  color: var(--cw-accent);
  animation: cw-pulse 1s ease-in-out infinite;
}

.pipeline-stage-icon.done {
  background: rgba(166, 227, 161, 0.15);
  color: var(--cw-success);
}

.pipeline-stage-icon.failed {
  background: rgba(243, 139, 168, 0.15);
  color: var(--cw-error);
}

.pipeline-stage-name {
  flex: 1;
  color: var(--cw-text);
}

.pipeline-stage-message {
  font-size: 11px;
  color: var(--cw-text-dim);
  font-style: italic;
}

/* Progress bar */
.pipeline-progress {
  height: 2px;
  background: var(--cw-border);
  flex-shrink: 0;
}

.pipeline-progress-fill {
  height: 100%;
  background: var(--cw-accent);
  transition: width var(--cw-duration-slow);
}

.pipeline-progress-fill.done {
  background: var(--cw-success);
}

.pipeline-progress-fill.failed {
  background: var(--cw-error);
}
```

### 9.2 Visual Pipeline Builder (Future)

Drag-and-drop stage configuration:
- Available stages: `scaffold`, `database`, `auth`, `api`, `ui`, `tests`, `deploy`
- Drag stages to reorder
- Toggle stages on/off
- Configure stage parameters
- Save as custom pipeline template

---

## 10. Status Bar

### 10.1 Status Bar Layout

```css
/* Status bar root */
.cw-statusbar {
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 var(--sp-3);
  background: var(--cw-panel);
  backdrop-filter: blur(20px);
  border-top: 1px solid var(--cw-border);
  flex-shrink: 0;
  font-size: 11.5px;
  color: var(--cw-text-dim);
  z-index: 100;
}

/* Left section */
.cw-statusbar-left {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
}

/* Center section */
.cw-statusbar-center {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}

/* Right section */
.cw-statusbar-right {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
}

/* Status bar item */
.cw-sb-item {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 4px;
  height: 100%;
  cursor: default;
  white-space: nowrap;
  transition: background var(--cw-duration-fast);
  border-radius: var(--cw-r-xs);
}

.cw-sb-item:hover {
  background: var(--cw-hover);
}

/* Clickable items (buttons) */
.cw-sb-btn {
  cursor: pointer;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11.5px;
  padding: 0 4px;
  height: 100%;
  display: flex;
  align-items: center;
  gap: 4px;
  border-radius: var(--cw-r-xs);
  transition: background var(--cw-duration-fast);
}

.cw-sb-btn:hover {
  background: var(--cw-hover);
  color: var(--cw-text);
}

/* ── Left items ── */

/* Workspace indicator */
.cw-sb-workspace {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--cw-accent);
  font-weight: 600;
}

.cw-sb-workspace-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--cw-accent);
}

/* Project name */
.cw-sb-project {
  color: var(--cw-text);
  font-weight: 500;
}

/* Git branch */
.cw-sb-git {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--cw-accent-2);
}

.cw-sb-git-icon {
  width: 12px;
  height: 12px;
}

/* Git sync status */
.cw-sb-git-sync {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.cw-sb-git-sync.synced { background: var(--cw-success); }
.cw-sb-git-sync.ahead { background: var(--cw-warning); }
.cw-sb-git-sync.conflict { background: var(--cw-error); }

/* ── Right items ── */

/* Language indicator */
.cw-sb-language {
  color: var(--cw-text-dim);
}

/* Errors/Warnings count */
.cw-sb-diagnostics {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}

.cw-sb-diagnostics-error {
  display: flex;
  align-items: center;
  gap: 2px;
  color: var(--cw-error);
}

.cw-sb-diagnostics-warning {
  display: flex;
  align-items: center;
  gap: 2px;
  color: var(--cw-warning);
}

.cw-sb-diagnostics-info {
  display: flex;
  align-items: center;
  gap: 2px;
  color: #89b4fa;
}

/* Cursor position */
.cw-sb-cursor {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  color: var(--cw-text-dim);
}

/* Encoding */
.cw-sb-encoding {
  color: var(--cw-text-faint);
}

/* Indentation */
.cw-sb-indent {
  color: var(--cw-text-faint);
}

/* Line endings */
.cw-sb-lineending {
  color: var(--cw-text-faint);
}

/* Token usage */
.cw-sb-tokens {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--cw-text-faint);
}

/* Focus mode button */
.cw-sb-focus {
  cursor: pointer;
}

.cw-sb-focus.active {
  color: var(--cw-accent);
}

/* Layout switcher */
.cw-sb-layout {
  cursor: pointer;
}

/* Remote indicator (SSH, WSL) */
.cw-sb-remote {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 6px;
  height: 18px;
  background: rgba(137, 180, 250, 0.1);
  border-radius: var(--cw-r-xs);
  color: #89b4fa;
  font-size: 10px;
  font-weight: 600;
}

/* Connection status indicator */
.cw-sb-connection {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.cw-sb-connection.connected { background: var(--cw-success); }
.cw-sb-connection.disconnected { background: var(--cw-error); }
.cw-sb-connection.connecting {
  background: var(--cw-warning);
  animation: cw-pulse 1s ease-in-out infinite;
}
```

### 10.2 Status Bar Items

| Section | Item | Source | Click Action |
|---------|------|--------|--------------|
| Left | Workspace indicator | Static | — |
| Left | Project name | `projectStore.name` | — |
| Left | Git branch | Git IPC | Switch branch |
| Left | Git sync status | Git IPC | Sync menu |
| Center | Layout name | `layoutStore.arrangementId` | Open layout picker |
| Center | Focus mode | `layoutStore.focusMode` | Toggle focus |
| Right | Language | `editorStore.activeFile.language` | Switch language mode |
| Right | Errors count | Monaco markers | Show problems panel |
| Right | Warnings count | Monaco markers | Show problems panel |
| Right | Cursor position | `editorStore.cursor` | Go to line |
| Right | Encoding | File metadata | Change encoding |
| Right | Indentation | Editor settings | Change indent |
| Right | Line endings | File metadata | Change line ending |
| Right | Token usage | `useUsage()` | Usage details |

---

## 11. Layout Picker

### 11.1 Layout Picker Design

```css
/* Overlay */
.layout-picker-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.75);
  backdrop-filter: blur(12px);
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  animation: cw-fade-in var(--cw-duration-normal) var(--cw-ease);
}

@keyframes cw-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

/* Modal */
.layout-picker {
  background: var(--cw-panel);
  backdrop-filter: blur(40px) saturate(140%);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-xl);
  padding: var(--sp-8);
  max-width: 820px;
  width: 92%;
  max-height: 85vh;
  overflow-y: auto;
  box-shadow:
    0 30px 80px rgba(0, 0, 0, 0.65),
    inset 0 1px 0 rgba(255, 255, 255, 0.04);
  animation: cw-scale-in var(--cw-duration-slow) var(--cw-ease-spring);
}

@keyframes cw-scale-in {
  from {
    opacity: 0;
    transform: scale(0.95) translateY(10px);
  }
  to {
    opacity: 1;
    transform: scale(1) translateY(0);
  }
}

/* Header */
.lp-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--sp-2);
}

.lp-title {
  font-size: 22px;
  font-weight: 700;
  color: var(--cw-text);
  margin: 0;
}

.lp-close-btn {
  width: 32px;
  height: 32px;
  border-radius: var(--cw-r-sm);
  background: transparent;
  border: 1px solid transparent;
  color: var(--cw-text-dim);
  font-size: 20px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all var(--cw-duration-fast);
}

.lp-close-btn:hover {
  background: var(--cw-hover);
  color: var(--cw-text);
}

.lp-subtitle {
  font-size: 13px;
  color: var(--cw-text-dim);
  margin: 0 0 var(--sp-6);
}

/* Layout grid */
.lp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: var(--sp-3);
}

/* Layout card */
.lp-card {
  background: var(--cw-card);
  border: 1px solid var(--cw-card-border);
  border-radius: var(--cw-r-lg);
  padding: var(--sp-4);
  cursor: pointer;
  transition: all var(--cw-duration-normal) var(--cw-ease);
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  font: inherit;
  color: var(--cw-text);
}

.lp-card:hover {
  border-color: var(--cw-accent);
  background: var(--cw-card-hi);
  box-shadow:
    0 8px 24px rgba(0, 0, 0, 0.3),
    inset 0 1px 0 rgba(95, 191, 199, 0.06);
  transform: translateY(-2px);
}

.lp-card.active {
  border-color: var(--cw-accent);
  box-shadow: 0 0 0 2px var(--cw-glow);
}

/* Preview diagram */
.lp-preview {
  display: flex;
  gap: 3px;
  height: 80px;
  border-radius: var(--cw-r-sm);
  overflow: hidden;
  background: rgba(4, 11, 15, 0.3);
}

.lp-preview-zone {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border-radius: var(--cw-r-xs);
  font-size: 9px;
  font-weight: 600;
  transition: background var(--cw-duration-fast);
}

.lp-preview-zone.files {
  background: rgba(95, 191, 199, 0.06);
  color: var(--cw-text-dim);
}

.lp-preview-zone.editor {
  background: rgba(95, 191, 199, 0.1);
  color: var(--cw-accent);
}

.lp-preview-zone.agent {
  background: rgba(95, 191, 199, 0.08);
  color: var(--cw-accent-2);
}

.lp-preview-zone.inspector {
  background: rgba(137, 180, 250, 0.08);
  color: #89b4fa;
}

.lp-preview-zone.pipeline {
  background: rgba(166, 227, 161, 0.08);
  color: var(--cw-success);
}

.lp-preview-icon {
  font-size: 18px;
}

.lp-preview-label {
  font-size: 9px;
}

/* Card info */
.lp-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.lp-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--cw-text);
}

.lp-desc {
  font-size: 11.5px;
  color: var(--cw-text-dim);
  line-height: 1.4;
}

/* Custom layout section */
.lp-custom {
  margin-top: var(--sp-6);
  padding-top: var(--sp-4);
  border-top: 1px solid var(--cw-border);
}

.lp-custom-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--cw-text-dim);
  margin-bottom: var(--sp-3);
}

.lp-custom-actions {
  display: flex;
  gap: var(--sp-2);
}

.lp-custom-btn {
  padding: var(--sp-2) var(--sp-3);
  background: var(--cw-hover);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-sm);
  font-size: 12px;
  color: var(--cw-text-dim);
  cursor: pointer;
  transition: all var(--cw-duration-fast);
}

.lp-custom-btn:hover {
  background: var(--cw-sel);
  color: var(--cw-text);
}

/* Skip/default button */
.lp-skip {
  margin-top: var(--sp-5);
  width: 100%;
  background: none;
  border: 1px solid var(--cw-border);
  color: var(--cw-text-dim);
  border-radius: var(--cw-r-sm);
  padding: var(--sp-3);
  font: inherit;
  cursor: pointer;
  transition: all var(--cw-duration-fast);
}

.lp-skip:hover {
  color: var(--cw-text);
  border-color: var(--cw-text-dim);
}

/* Search in layout picker */
.lp-search {
  margin-bottom: var(--sp-4);
}

.lp-search-input {
  width: 100%;
  height: 36px;
  padding: 0 var(--sp-4);
  padding-left: 36px;
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-md);
  color: var(--cw-text);
  font-size: 13px;
  outline: none;
}

.lp-search-input:focus {
  border-color: var(--cw-accent);
  box-shadow: 0 0 0 2px var(--cw-glow);
}
```

---

## 12. Focus Mode

### 12.1 Three Focus Levels

```typescript
type FocusLevel = 'full' | 'editor-only' | 'zen'
```

**Level 1 — Full Focus (F11):**
- Hides sidebar (file tree)
- Hides right panel (agent/inspector/pipeline)
- Shows editor + terminal + status bar
- Tab bar remains visible
- Breadcrumb remains visible

**Level 2 — Editor Only (F11 again):**
- Hides terminal
- Hides tab bar (shows only active tab)
- Shows editor + status bar + breadcrumb
- Minimal distractions

**Level 3 — Zen (F11 again):**
- Hides status bar
- Hides breadcrumb
- Hides tab bar completely
- Just the editor content, centered
- Line numbers optional
- Font size slightly larger (15px)
- Fade in/out on cursor movement
- Press F11 again to exit zen → back to full layout

### 12.2 Focus Mode CSS

```css
/* Focus mode: full */
.code-workspace.focus-full .cw-zone-left,
.code-workspace.focus-full .cw-zone-right {
  display: none;
}

.code-workspace.focus-full .cw-zone-center {
  grid-column: 1 / -1;
}

/* Focus mode: editor-only */
.code-workspace.focus-editor-only .cw-zone-left,
.code-workspace.focus-editor-only .cw-zone-right,
.code-workspace.focus-editor-only .terminal-panel {
  display: none;
}

.code-workspace.focus-editor-only .editor-tabs {
  display: none;
}

.code-workspace.focus-editor-only .editor-breadcrumb {
  display: none;
}

/* Focus mode: zen */
.code-workspace.focus-zen .cw-zone-left,
.code-workspace.focus-zen .cw-zone-right,
.code-workspace.focus-zen .terminal-panel,
.code-workspace.focus-zen .editor-tabs,
.code-workspace.focus-zen .editor-breadcrumb,
.code-workspace.focus-zen .cw-statusbar {
  display: none;
}

.code-workspace.focus-zen .editor-area {
  max-width: 800px;
  margin: 0 auto;
  padding: 0 var(--sp-8);
}

/* Zen mode ambient animation */
.code-workspace.focus-zen {
  animation: cw-zen-enter var(--cw-duration-slow) var(--cw-ease);
}

@keyframes cw-zen-enter {
  from { opacity: 0.8; }
  to { opacity: 1; }
}

/* Cursor fade effect in zen mode */
.code-workspace.focus-zen .monaco-editor .cursor {
  animation: cw-cursor-zen 2s ease-in-out infinite;
}

@keyframes cw-cursor-zen {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.6; }
}
```

---

## 13. Keyboard Shortcuts

### 13.1 Command Palette

```css
/* Command palette overlay */
.command-palette-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  z-index: 2000;
  display: flex;
  justify-content: center;
  padding-top: 120px;
  animation: cw-fade-in var(--cw-duration-fast);
}

/* Command palette modal */
.command-palette {
  width: 560px;
  max-height: 420px;
  background: var(--cw-glass);
  backdrop-filter: blur(40px) saturate(140%);
  border: 1px solid var(--cw-border);
  border-radius: var(--cw-r-lg);
  overflow: hidden;
  box-shadow:
    0 24px 64px rgba(0, 0, 0, 0.5),
    inset 0 1px 0 rgba(255, 255, 255, 0.04);
  animation: cw-scale-in var(--cw-duration-normal) var(--cw-ease-spring);
  display: flex;
  flex-direction: column;
}

/* Search input */
.command-palette-input {
  width: 100%;
  height: 48px;
  padding: 0 var(--sp-4);
  padding-left: 40px;
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--cw-border);
  color: var(--cw-text);
  font-size: 15px;
  outline: none;
}

.command-palette-input::placeholder {
  color: var(--cw-text-faint);
}

/* Results list */
.command-palette-results {
  flex: 1;
  overflow-y: auto;
  padding: var(--sp-2);
}

.command-palette-item {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-3);
  border-radius: var(--cw-r-sm);
  cursor: pointer;
  transition: background var(--cw-duration-fast);
}

.command-palette-item:hover,
.command-palette-item.selected {
  background: var(--cw-hover);
}

.command-palette-item-icon {
  width: 16px;
  height: 16px;
  color: var(--cw-text-dim);
  flex-shrink: 0;
}

.command-palette-item-label {
  flex: 1;
  font-size: 13px;
  color: var(--cw-text);
}

.command-palette-item-shortcut {
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  color: var(--cw-text-faint);
  display: flex;
  gap: 4px;
}

.command-palette-item-shortcut kbd {
  background: var(--cw-hover);
  border: 1px solid var(--cw-border);
  border-radius: 3px;
  padding: 1px 5px;
  font-size: 10px;
}

/* Group headers */
.command-palette-group {
  font-size: 10px;
  font-weight: 600;
  color: var(--cw-text-faint);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  padding: var(--sp-2) var(--sp-3) var(--sp-1);
}
```

### 13.2 Complete Shortcut Map

| Category | Shortcut | Action | Command ID |
|----------|----------|--------|------------|
| **Global** | `Ctrl+Shift+P` | Open command palette | `workbench.action.showCommands` |
| | `Ctrl+P` | Quick open file | `workbench.action.quickOpen` |
| | `Ctrl+Shift+N` | New file | `explorer.newFile` |
| | `Ctrl+Shift+E` | Toggle file tree | `explorer.toggleVisibility` |
| | `Ctrl+L` | Open layout picker | `codexa.layoutPicker` |
| | `F11` | Cycle focus mode | `codexa.focusMode` |
| | `Ctrl+`` ` | Toggle terminal | `terminal.toggle` |
| | `Ctrl+Shift+`` ` | New terminal | `terminal.new` |
| | `Ctrl+,` | Open settings | `workbench.action.openSettings` |
| **Editor** | `Ctrl+S` | Save file | `workbench.action.files.save` |
| | `Ctrl+Shift+S` | Save all files | `workbench.action.files.saveAll` |
| | `Ctrl+W` | Close editor | `workbench.action.closeActiveEditor` |
| | `Ctrl+Shift+T` | Reopen closed editor | `workbench.action.reopenClosedEditor` |
| | `Ctrl+Tab` | Next editor | `workbench.action.nextEditor` |
| | `Ctrl+Shift+Tab` | Previous editor | `workbench.action.previousEditor` |
| | `Ctrl+1..9` | Go to editor at position | `workbench.action.openEditorAtIndex` |
| | `Ctrl+\` | Split editor | `workbench.action.splitEditor` |
| | `Ctrl+B` | Toggle sidebar | `workbench.action.toggleSidebarVisibility` |
| | `Ctrl+=` | Zoom in | `workbench.action.zoomIn` |
| | `Ctrl+-` | Zoom out | `workbench.action.zoomOut` |
| | `Ctrl+0` | Reset zoom | `workbench.action.resetZoom` |
| | `Ctrl+G` | Go to line | `workbench.action.gotoLine` |
| | `Ctrl+Shift+F` | Find in files | `workbench.action.findInFiles` |
| | `Ctrl+H` | Replace in files | `workbench.action.startReplace` |
| | `Alt+↑` | Move line up | `editor.action.moveLinesUpAction` |
| | `Alt+↓` | Move line down | `editor.action.moveLinesDownAction` |
| | `Shift+Alt+↑` | Copy line up | `editor.action.copyLinesUpAction` |
| | `Shift+Alt+↓` | Copy line down | `editor.action.copyLinesDownAction` |
| | `Ctrl+/` | Toggle line comment | `editor.action.commentLine` |
| | `Shift+Alt+A` | Toggle block comment | `editor.action.blockComment` |
| | `Ctrl+D` | Add selection to next find match | `editor.action.addSelectionToNextFindMatch` |
| | `Ctrl+Shift+L` | Select all occurrences | `editor.action.selectHighlights` |
| | `Alt+Click` | Add cursor | `editor.action.insertCursor` |
| | `Ctrl+Alt+↑` | Add cursor above | `editor.action.insertCursorAbove` |
| | `Ctrl+Alt+↓` | Add cursor below | `editor.action.insertCursorBelow` |
| **File Tree** | `Enter` | Open file / toggle directory | `explorer.open` |
| | `F2` | Rename | `explorer.rename` |
| | `Delete` | Delete | `explorer.delete` |
| | `Ctrl+Enter` | Open to the side | `explorer.openToSide` |
| | `Ctrl+Shift+C` | Copy path | `explorer.copyPath` |
| | `Ctrl+Alt+C` | Copy relative path | `explorer.copyRelativePath` |
| | `Ctrl+Shift+R` | Reveal in OS | `explorer.revealInOS` |
| | `Ctrl+F` | Focus search | `explorer.focusFiles` |
| | `Home` | Go to first item | `list.focusFirst` |
| | `End` | Go to last item | `list.focusLast` |
| **Terminal** | `Ctrl+Shift+`` ` | New terminal | `terminal.new` |
| | `Ctrl+Shift+C` | Copy selection | `terminal.copySelection` |
| | `Ctrl+Shift+V` | Paste into terminal | `terminal.paste` |
| | `Ctrl+↑` | Scroll up | `terminal.scrollUp` |
| | `Ctrl+↓` | Scroll down | `terminal.scrollDown` |
| | `Ctrl+Shift+L` | Clear terminal | `terminal.clear` |
| | `Ctrl+Shift+F` | Search in terminal | `terminal.search` |
| | `Alt+←` | Previous terminal | `terminal.prevSession` |
| | `Alt+→` | Next terminal | `terminal.nextSession` |
| | `Ctrl+Shift+X` | Split terminal | `terminal.split` |
| | `Ctrl+↑` (when suggestions visible) | Accept AI suggestion | `terminal.acceptSuggestion` |
| **Agent** | `Ctrl+Enter` | Send message | `agent.send` |
| | `Ctrl+Shift+Enter` | Send with file context | `agent.sendWithContext` |
| | `Ctrl+M` | Toggle voice input | `agent.toggleVoice` |
| | `Ctrl+K` | Clear conversation | `agent.clear` |
| **Inspector** | `Ctrl+Shift+I` | Toggle inspector | `inspector.toggle` |
| | `Esc` | Exit pick mode | `inspector.exitPick` |
| **Pipeline** | `Ctrl+Shift+P` (when pipeline focused) | Start pipeline | `pipeline.start` |
| | `Escape` | Cancel pipeline | `pipeline.cancel` |

---

## 14. Theme Integration

### 14.1 Syntax Theme System

Map Codexa's spatial palette to Monaco editor token colors for seamless visual integration.

```typescript
// themes/codexa-dark.ts — Monaco theme definition
const codexaTheme: editor.IStandaloneThemeData = {
  base: 'vs-dark',
  inherit: true,
  rules: [
    // Comments
    { token: 'comment', foreground: '4a5656', fontStyle: 'italic' },
    { token: 'comment.block', foreground: '4a5656', fontStyle: 'italic' },

    // Strings
    { token: 'string', foreground: 'a6e3a1' },
    { token: 'string.escape', foreground: '94e2d5' },

    // Numbers
    { token: 'number', foreground: 'fab387' },
    { token: 'number.float', foreground: 'fab387' },

    // Keywords
    { token: 'keyword', foreground: 'cba6f7' },
    { token: 'keyword.control', foreground: 'cba6f7' },
    { token: 'keyword.operator', foreground: '89dceb' },

    // Types
    { token: 'type', foreground: 'f9e2af' },
    { token: 'type.identifier', foreground: 'f9e2af' },

    // Functions
    { token: 'entity.name.function', foreground: '89b4fa' },
    { token: 'support.function', foreground: '89b4fa' },

    // Variables
    { token: 'variable', foreground: 'cdd6f4' },
    { token: 'variable.parameter', foreground: 'f38ba8' },

    // Constants
    { token: 'constant', foreground: 'fab387' },
    { token: 'constant.language', foreground: 'fab387' },

    // Operators
    { token: 'keyword.operator.assignment', foreground: '89dceb' },
    { token: 'keyword.operator.comparison', foreground: '89dceb' },
    { token: 'keyword.operator.arithmetic', foreground: '89dceb' },

    // Punctuation
    { token: 'delimiter', foreground: '9399b2' },
    { token: 'delimiter.bracket', foreground: '9399b2' },
    { token: 'delimiter.parenthesis', foreground: '9399b2' },

    // Tags (HTML/JSX)
    { token: 'tag', foreground: 'f38ba8' },
    { token: 'tag.attribute.name', foreground: 'f9e2af' },

    // Decorators/Annotations
    { token: 'annotation', foreground: 'f9e2af' },
    { token: 'metatag', foreground: 'f9e2af' },

    // Regex
    { token: 'regexp', foreground: 'f5c2e7' },

    // Diff
    { token: 'diff.inserted', foreground: 'a6e3a1' },
    { token: 'diff.deleted', foreground: 'f38ba8' },
    { token: 'diff.changed', foreground: 'f9e2af' },
  ],
  colors: {
    // Editor background
    'editor.background': '#040b0f',
    'editor.foreground': '#cdd6f4',

    // Line numbers
    'editorLineNumber.foreground': '#4a5656',
    'editorLineNumber.activeForeground': '#c8d4d4',

    // Cursor
    'editorCursor.foreground': '#5fbfc7',

    // Selection
    'editor.selectionBackground': '#5fbfc720',
    'editor.selectionHighlightBackground': '#5fbfc710',

    // Word highlight
    'editor.wordHighlightBackground': '#5fbfc715',
    'editor.wordHighlightStrongBackground': '#5fbfc725',

    // Find matches
    'editor.findMatchBackground': '#f9e2af40',
    'editor.findMatchHighlightBackground': '#f9e2af20',

    // Indent guides
    'editorIndentGuide.background': '#5fbfc708',
    'editorIndentGuide.activeBackground': '#5fbfc715',

    // Bracket match
    'editorBracketMatch.background': '#5fbfc720',
    'editorBracketMatch.border': '#5fbfc740',

    // Bracket pair colorization
    'editorBracketHighlight.foreground1': '#5fbfc7',
    'editorBracketHighlight.foreground2': '#cba6f7',
    'editorBracketHighlight.foreground3': '#f9e2af',

    // Gutter
    'editorGutter.background': '#040b0f',

    // Minimap
    'minimap.background': '#040b0f',
    'minimapSlider.background': '#5fbfc710',
    'minimapSlider.hoverBackground': '#5fbfc718',
    'minimapSlider.activeBackground': '#5fbfc725',

    // Scrollbar
    'scrollbarSlider.background': '#5fbfc712',
    'scrollbarSlider.hoverBackground': '#5fbfc720',
    'scrollbarSlider.activeBackground': '#5fbfc730',

    // Whitespace
    'editorWhitespace.foreground': '#4a565630',

    // Ruler
    'editorRuler.foreground': '#5fbfc710',

    // Error/Warning squiggles
    'editorError.foreground': '#f38ba8',
    'editorWarning.foreground': '#f9e2af',
    'editorInfo.foreground': '#89b4fa',

    // Current line
    'editor.lineHighlightBackground': '#5fbfc708',

    // Widget (suggestions, hover)
    'editorWidget.background': '#0e1416',
    'editorWidget.border': '#5fbfc715',
    'editorWidget.foreground': '#c8d4d4',

    // Suggest widget
    'editorSuggestWidget.background': '#0e1416',
    'editorSuggestWidget.border': '#5fbfc715',
    'editorSuggestWidget.foreground': '#c8d4d4',
    'editorSuggestWidget.highlightForeground': '#5fbfc7',
    'editorSuggestWidget.selectedBackground': '#5fbfc715',

    // Hover widget
    'editorHoverWidget.background': '#0e1416',
    'editorHoverWidget.border': '#5fbfc715',

    // Parameters hint
    'editorHoverWidget.highlightForeground': '#5fbfc7',

    // Diff editor
    'diffEditor.insertedTextBackground': '#a6e3a112',
    'diffEditor.removedTextBackground': '#f38ba812',

    // Breadcrumb
    'breadcrumb.foreground': '#889696',
    'breadcrumb.focusForeground': '#c8d4d4',
    'breadcrumb.activeSelectionForeground': '#5fbfc7',
    'breadcrumbPicker.background': '#0e1416',
  },
}
```

### 14.2 Theme Switching

```typescript
// Theme registry
interface ThemeConfig {
  id: string
  name: string
  type: 'dark' | 'light' | 'high-contrast'
  monacoTheme: editor.IStandaloneThemeData
  terminalTheme: ITerminalOptions['theme']
  cssVariables: Record<string, string>
}

const THEMES: ThemeConfig[] = [
  {
    id: 'codexa-dark',
    name: 'Codexa Dark',
    type: 'dark',
    monacoTheme: codexaTheme,
    terminalTheme: {
      background: '#040b0f',
      foreground: '#cdd6f4',
      cursor: '#5fbfc7',
      selectionBackground: 'rgba(95, 191, 199, 0.12)',
      black: '#1a1a1a',
      red: '#f38ba8',
      green: '#a6e3a1',
      yellow: '#f9e2af',
      blue: '#89b4fa',
      magenta: '#cba6f7',
      cyan: '#94e2d5',
      white: '#bac2de',
    },
    cssVariables: {
      '--cw-void': '#000000',
      '--cw-ink': '#040b0f',
      '--cw-accent': '#5fbfc7',
    },
  },
  {
    id: 'codexa-light',
    name: 'Codexa Light',
    type: 'light',
    // ... light theme definition
  },
  {
    id: 'codexa-hc',
    name: 'Codexa High Contrast',
    type: 'high-contrast',
    // ... high contrast theme definition
  },
]
```

### 14.3 Theme Application

```typescript
function applyTheme(theme: ThemeConfig) {
  // 1. Register and set Monaco theme
  monaco.editor.defineTheme(theme.id, theme.monacoTheme)
  monaco.editor.setTheme(theme.id)

  // 2. Apply terminal theme to all active terminals
  for (const session of terminalSessions) {
    session.term.options.theme = theme.terminalTheme
  }

  // 3. Apply CSS variables to document root
  const root = document.documentElement
  for (const [key, value] of Object.entries(theme.cssVariables)) {
    root.style.setProperty(key, value)
  }

  // 4. Persist preference
  localStorage.setItem('codexa-theme', theme.id)
}
```

---

## Appendix A: File Structure

```
src/renderer/main/workspaces/code/
├── CodeWorkspace.tsx              ── Root component (rewrite)
├── stores/
│   ├── layoutStore.ts            ── Grid-based layout store
│   ├── editorStore.ts            ── Editor state (enhanced)
│   └── projectStore.ts           ── Project state (keep)
├── Layout/
│   ├── LayoutEngine.tsx          ── CSS Grid layout manager
│   ├── ResizeHandle.tsx          ── Animated resize handles
│   ├── SnapIndicator.tsx         ── Snap zone visual indicators
│   └── ZonePanel.tsx             ── Generic zone container
├── Editor/
│   ├── EditorPane.tsx            ── Monaco wrapper (enhanced)
│   ├── EditorTabs.tsx            ── Tab bar (drag-reorder)
│   ├── EditorBreadcrumb.tsx      ── Breadcrumb navigation
│   ├── EditorSplit.tsx           ── Split view support
│   ├── InlineAI.tsx              ── Ghost text / inline suggestions
│   └── DiffView.tsx              ── Side-by-side diff
├── FileTree/
│   ├── FileTree.tsx              ── File tree (virtualized)
│   ├── FileTreeNode.tsx          ── Individual node
│   ├── FileIcons.tsx             ── SVG icon mapper
│   ├── GitIndicators.tsx         ── Git status badges
│   ├── FileSearch.tsx            ── Search/filter
│   └── ContextMenu.tsx           ── Right-click menu
├── Terminal/
│   ├── TerminalPanel.tsx         ── Terminal container (enhanced)
│   ├── TerminalTabs.tsx          ── Session tabs
│   ├── TerminalSplit.tsx         ── Split pane support
│   ├── TerminalHistory.tsx       ── Command history drawer
│   └── TerminalSuggestion.tsx    ── AI command suggestions
├── Agent/
│   ├── AgentPanel.tsx            ── Chat surface (enhanced)
│   ├── AgentTimeline.tsx         ── Message list
│   ├── AgentMessage.tsx          ── Individual message
│   ├── AgentComposer.tsx         ── Input area
│   ├── AgentContextChips.tsx     ── Context file chips
│   └── AgentModelSelect.tsx      ── Model selector
├── Inspector/
│   ├── InspectorPanel.tsx        ── Inspector container
│   ├── ElementPicker.tsx         ── Pick mode logic
│   ├── PropertiesView.tsx        ── Computed styles
│   └── CSSPreview.tsx            ── CSS rule display
├── Pipeline/
│   ├── PipelinePanel.tsx         ── Pipeline container
│   ├── PipelineSelector.tsx      ── Pipeline dropdown
│   ├── PipelineRunCard.tsx       ── Run status card
│   └── PipelineStages.tsx        ── Stage progress display
├── StatusBar/
│   └── StatusBar.tsx             ── Status bar (enhanced)
├── LayoutPicker/
│   └── LayoutPicker.tsx          ── Layout picker modal
├── CommandPalette/
│   └── CommandPalette.tsx        ── Command palette overlay
├── FocusMode/
│   └── FocusMode.tsx             ── Focus mode manager
├── Theme/
│   ├── codexa-dark.ts            ── Dark theme definition
│   ├── codexa-light.ts           ── Light theme definition
│   └── ThemeManager.ts           ── Theme application logic
├── Icons/
│   ├── FileIcons.tsx             ── File type SVG icons
│   ├── PanelIcons.tsx            ── Panel action icons
│   └── StatusBarIcons.tsx        ── Status bar icons
└── code.css                      ── Component styles (modular)
```

## Appendix B: Migration Plan

| Phase | Scope | Files Changed | Est. Effort |
|-------|-------|---------------|-------------|
| **1** | Layout system rewrite | `CodeWorkspace.tsx`, `layoutStore.ts`, new `Layout/` dir | 3 days |
| **2** | Editor enhancements | `EditorTabs.tsx`, `EditorPane.tsx`, new `Editor/` components | 3 days |
| **3** | File tree overhaul | `FileTree.tsx`, new `FileTree/` components, `FileIcons.tsx` | 2 days |
| **4** | Terminal splits + AI | `TerminalPanel.tsx`, new `Terminal/` components | 2 days |
| **5** | Agent panel polish | `AgentPanel.tsx`, new `Agent/` components | 2 days |
| **6** | Inspector + Pipeline | `InspectorPanel.tsx`, `PipelinePanel.tsx` | 2 days |
| **7** | Status bar + command palette | `StatusBar.tsx`, new `CommandPalette/` | 1 day |
| **8** | Theme system | `Theme/` dir, Monaco/terminal theme integration | 2 days |
| **9** | Focus mode + shortcuts | `FocusMode.tsx`, keyboard binding system | 1 day |
| **10** | CSS modularization + polish | All CSS files, animation system | 2 days |
| **Total** | | | **~20 days** |

## Appendix C: CSS Variable Quick Reference

```css
:root {
  /* Spatial palette */
  --cw-void:         #000000;
  --cw-ink:          #040b0f;
  --cw-panel:        rgba(18, 26, 28, 0.55);
  --cw-panel-solid:  #0e1416;
  --cw-surface:      rgba(28, 38, 40, 0.45);
  --cw-glass:        rgba(18, 26, 28, 0.7);

  /* Text */
  --cw-text:         #c8d4d4;
  --cw-text-dim:     #889696;
  --cw-text-faint:   #4a5656;

  /* Interactive */
  --cw-border:       rgba(95, 191, 199, 0.08);
  --cw-hover:        rgba(95, 191, 199, 0.05);
  --cw-sel:          rgba(95, 191, 199, 0.09);

  /* Accent */
  --cw-accent:       #5fbfc7;
  --cw-accent-2:     #818cf8;
  --cw-accent-soft:  rgba(95, 191, 199, 0.14);
  --cw-glow:         rgba(95, 191, 199, 0.14);

  /* Status */
  --cw-success:      #a6e3a1;
  --cw-warning:      #f9e2af;
  --cw-error:        #f38ba8;

  /* Cards */
  --cw-card:         rgba(18, 26, 28, 0.5);
  --cw-card-hi:      rgba(28, 38, 40, 0.55);
  --cw-card-border:  rgba(95, 191, 199, 0.07);

  /* Radii */
  --cw-r-xs:         4px;
  --cw-r-sm:         6px;
  --cw-r-md:         8px;
  --cw-r-lg:         12px;
  --cw-r-xl:         16px;

  /* Spacing */
  --sp-1: 4px;  --sp-2: 8px;  --sp-3: 12px;
  --sp-4: 16px; --sp-5: 20px; --sp-6: 24px;
  --sp-8: 32px; --sp-10: 40px; --sp-12: 48px;

  /* Shadows */
  --cw-shadow-sm:    0 1px 3px rgba(0,0,0,0.3);
  --cw-shadow-md:    0 4px 12px rgba(0,0,0,0.35);
  --cw-shadow-lg:    0 8px 28px rgba(0,0,0,0.4);
  --cw-shadow-xl:    0 16px 48px rgba(0,0,0,0.5);
  --cw-shadow-glow:  0 0 20px var(--cw-glow);

  /* Animation */
  --cw-ease:         cubic-bezier(0.16, 1, 0.3, 1);
  --cw-ease-spring:  cubic-bezier(0.34, 1.56, 0.64, 1);
  --cw-dur-fast:     120ms;
  --cw-dur-normal:   200ms;
  --cw-dur-slow:     350ms;
}
```

---

*End of Design Specification — 05-code-workspace.md*
