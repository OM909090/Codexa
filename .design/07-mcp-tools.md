# MCP Ecosystem — Design System Specification

> Codexa MCP Marketplace, Settings, Tool Approval, and Health Dashboard

---

## 1. Current State Analysis

### 1.1 What Works

- **Backend architecture is solid.** `MCPRegistry`, `MCPClient`, and `MCPDiscovery` form a clean separation of concerns. Config persistence via `mcp-servers.json` with atomic writes is production-ready.
- **Discovery pipeline works.** Catalog ranking + DuckDuckGo web fallback is clever and avoids API key requirements. Package validation via `npm view` before install is a good safety gate.
- **Progressive setup flow.** Two-stage install (validate → approve → connect → verify) with sub-agent event streaming is architecturally sound.
- **Event-driven live updates.** `onMcpStateChanged` and `onAgentEvent` subscriptions keep the UI reactive without polling.
- **Transport fallback.** `MCPClient` tries Streamable HTTP before SSE — correct modern behavior.

### 1.2 What's Broken / Problematic

| Issue | Location | Severity |
|-------|----------|----------|
| Edit requires remove + re-add | `McpSettings.tsx:64-77` | High — loses connection state, causes flicker |
| No dedicated update endpoint | `MCPRegistry.ts` | High — `update()` exists but UI doesn't use it |
| Binding race condition | `McpMarketplace.tsx:74-75` | Medium — `bindingRef` assumes single concurrent setup |
| Web search parsing is fragile | `MCPDiscovery.ts:112` | Medium — regex on raw HTML, no structured data |
| No health metrics collected | `MCPClient.ts` | Medium — no latency, error rate, or uptime tracking |
| Tool approval modal is inline | `McpMarketplace.tsx:403-436` | Low — buried in card, easy to miss |

### 1.3 What's Dated

- **No visual richness.** No screenshots, icons, star ratings, or install counts. Cards are flat text blocks.
- **No category browsing.** Only search. Users must know what they want.
- **No featured/trending section.** Cold-start problem for new users.
- **Settings is a bare list.** No per-server tool explorer, no config validation feedback, no health dashboard.
- **Tool call badges in chat.** Not implemented — tool invocations are invisible to the user.
- **Discovery progress is a single text line.** No step-by-step visual pipeline.

---

## 2. Design Vision

**"An app-store-grade experience for AI tooling."**

The MCP ecosystem UI should feel like a premium Linux app center (GNOME Software / Flathub) crossed with Vercel's integration marketplace. Every surface communicates trust: verified badges, health scores, rich previews, and granular control.

### 2.1 Design Principles

1. **Trust through transparency.** Every server shows its source, health, risk level, and what tools it exposes — before the user installs.
2. **Progressive disclosure.** Summary → detail → advanced config. Never overwhelm.
3. **Instant feedback.** Every action (install, connect, approve) has immediate visual response with animated state transitions.
4. **Keyboard-first.** Every flow completable via `Enter`/`Escape`/`Tab`/arrow keys. Visible shortcuts on all modals.
5. **Spatial consistency.** Reuse the Codexa spatial palette (`--void`, `--graphite`, `--cyan-glow`, glass surfaces, `--rcard: 14px`, `--rsm: 9px`).

### 2.2 New Component Inventory

| Component | File | Purpose |
|-----------|------|---------|
| `McpMarketplace.tsx` | Renderer | Full marketplace browsing experience |
| `McpMarketplaceCard.tsx` | Renderer | Individual server card (reusable) |
| `McpServerDetail.tsx` | Renderer | Full detail page / slide-over panel |
| `McpSettings.tsx` | Renderer | Server management dashboard |
| `McpServerRow.tsx` | Renderer | Individual server in settings list |
| `McpConfigEditor.tsx` | Renderer | JSON/YAML config editor with validation |
| `McpToolApprovalModal.tsx` | Renderer | Tool approval confirmation dialog |
| `McpToolBadge.tsx` | Renderer | Inline tool call status in chat |
| `McpDiscoveryFlow.tsx` | Renderer | Auto-discovery progress pipeline |
| `McpHealthDashboard.tsx` | Renderer | Connection health & metrics |
| `mcp-marketplace.css` | Styles | All marketplace + settings styles |

---

## 3. MCP Marketplace — Discovery Experience

### 3.1 Layout Structure

```
┌──────────────────────────────────────────────────────────────────┐
│  HEADER BAR                                                     │
│  ┌──────────────────────────────────────────────────────────┐    │
│  │  [Logo] MCP Marketplace          [Search............] [⚡]│    │
│  └──────────────────────────────────────────────────────────┘    │
│                                                                  │
│  ┌─ TABS ─────────────────────────────────────────────────────┐  │
│  │  [Featured]  [Browse]  [Installed]  [Health]               │  │
│  └────────────────────────────────────────────────────────────┘  │
│                                                                  │
│  ┌─ FEATURED ROW (horizontal scroll) ─────────────────────────┐  │
│  │  ┌─────────┐ ┌─────────┐ ┌─────────┐ ┌─────────┐         │  │
│  │  │  Card   │ │  Card   │ │  Card   │ │  Card   │  →      │  │
│  │  │  280px  │ │  280px  │ │  280px  │ │  280px  │         │  │
│  │  └─────────┘ └─────────┘ └─────────┘ └─────────┘         │  │
│  └────────────────────────────────────────────────────────────┘  │
│                                                                  │
│  ┌─ CATEGORIES ──────────────────────────────────────────────┐  │
│  │  [All] [Productivity] [Dev Tools] [Creative] [Database]   │  │
│  │  [Communication] [System] [Search & Web]                   │  │
│  └────────────────────────────────────────────────────────────┘  │
│                                                                  │
│  ┌─ RESULTS GRID ────────────────────────────────────────────┐  │
│  │  ┌──────────────────┐ ┌──────────────────┐               │  │
│  │  │   Server Card    │ │   Server Card    │               │  │
│  │  │   (screenshot)   │ │   (screenshot)   │               │  │
│  │  │   name + badge   │ │   name + badge   │               │  │
│  │  │   description    │ │   description    │               │  │
│  │  │   meta row       │ │   meta row       │               │  │
│  │  │   [Install]      │ │   [Install]      │               │  │
│  │  └──────────────────┘ └──────────────────┘               │  │
│  │  ┌──────────────────┐ ┌──────────────────┐               │  │
│  │  │   Server Card    │ │   Server Card    │               │  │
│  │  └──────────────────┘ └──────────────────┘               │  │
│  └────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────┘
```

### 3.2 Header Bar

**Spec:**
- Height: `56px`
- Background: `var(--panel-solid)` with `backdrop-filter: blur(20px) saturate(130%)`
- Border-bottom: `1px solid var(--hair)`
- Position: `sticky; top: 0; z-index: 100`

**Search input:**
- Height: `40px`
- Background: `var(--card)`
- Border: `1px solid var(--hair)`
- Border-radius: `var(--rsm)` = `9px`
- Focus ring: `0 0 0 3px var(--accent-soft)`
- Placeholder: "Search MCP servers…"
- Width: `flex: 1` (fills available space)
- Left icon: `Search` from lucide-react, `size={16}`, `color: var(--text-dim)`
- Right action button: `⚡` (quick connect) — `32×32px`, `border-radius: var(--rsm)`

**Tab bar:**
- Height: `44px`
- Tabs: `Featured | Browse | Installed | Health`
- Active tab: `color: var(--accent)`, `border-bottom: 2px solid var(--accent)`
- Inactive: `color: var(--text-dim)`, `border-bottom: 2px solid transparent`
- Tab padding: `0 16px`
- Font: `13px`, `font-weight: 500`

### 3.3 Featured Row

**Container:**
- `display: flex; gap: 12px; overflow-x: auto; scroll-snap-type: x mandatory`
- Padding: `0 20px` (horizontal), `16px 0` (vertical)
- Hide scrollbar: `scrollbar-width: none; &::-webkit-scrollbar { display: none }`

**Featured card:**
- Min-width: `280px`
- Height: `180px`
- Background: `var(--card)` with glass effect
- Border: `1px solid var(--card-border)`
- Border-radius: `var(--rcard)` = `14px`
- Box-shadow: `var(--float-shadow)`
- Scroll-snap-align: `start`
- `transition: transform 0.2s ease, box-shadow 0.2s ease`
- Hover: `transform: translateY(-2px); box-shadow: 0 12px 36px rgba(0,0,0,0.4)`

**Featured card internal layout:**
```
┌─────────────────────────────────────┐
│ [gradient overlay on screenshot]    │  ← 80px height, border-radius top
│ ┌─────────────────────────────────┐ │
│ │ [icon] Server Name    [verified]│ │  ← 12px font, bold
│ │ Short description text...       │ │  ← 11px, var(--text-dim), 2 lines max
│ │                                 │ │
│ │ ⬇ 12.4k  ★ 4.8  🔧 14 tools  │ │  ← meta row, 10px font
│ └─────────────────────────────────┘ │
└─────────────────────────────────────┘
```

**Gradient overlay:**
- Background: `linear-gradient(180deg, transparent 30%, var(--card) 100%)`
- Position: `absolute; bottom: 0; left: 0; right: 0; height: 100px`

### 3.4 Category Chips

**Container:** `display: flex; gap: 8px; flex-wrap: wrap; padding: 0 20px`

**Chip:**
- Height: `32px`
- Padding: `0 14px`
- Background: `var(--card)`
- Border: `1px solid var(--hair)`
- Border-radius: `999px` (pill)
- Font: `12px`, `font-weight: 500`
- Color: `var(--text-dim)`
- Active: `background: var(--accent-soft); color: var(--accent); border-color: var(--accent)`
- Hover (inactive): `border-color: var(--accent); color: var(--text)`
- Transition: `all 0.15s ease`

**Categories (hardcoded + dynamic):**
```typescript
const CATEGORIES = [
  { id: 'all', label: 'All', icon: Grid3x3 },
  { id: 'productivity', label: 'Productivity', icon: Zap },
  { id: 'devtools', label: 'Dev Tools', icon: Code2 },
  { id: 'creative', label: 'Creative', icon: Palette },
  { id: 'database', label: 'Database', icon: Database },
  { id: 'communication', label: 'Communication', icon: MessageSquare },
  { id: 'system', label: 'System', icon: Terminal },
  { id: 'search', label: 'Search & Web', icon: Globe },
]
```

### 3.5 Server Card (Grid View)

**Card container:**
- `display: grid; grid-template-rows: auto 1fr auto`
- Background: `var(--card)`
- Border: `1px solid var(--card-border)`
- Border-radius: `var(--rcard)` = `14px`
- Box-shadow: `var(--float-shadow)`
- Overflow: `hidden`
- Transition: `transform 0.2s ease, box-shadow 0.2s ease, border-color 0.2s ease`
- Hover: `transform: translateY(-3px); box-shadow: 0 14px 40px rgba(0,0,0,0.45); border-color: var(--accent)`

**Screenshot area (top):**
- Height: `120px`
- Background: `var(--graphite)`
- Position: `relative`
- Overflow: `hidden`
- Child `<img>`: `width: 100%; height: 100%; object-fit: cover`
- Fallback (no screenshot): centered icon `size={32}`, `color: var(--text-faint)`, `opacity: 0.5`

**Content area:**
- Padding: `12px 14px`
- Display: `flex; flex-direction: column; gap: 8px`

**Server name row:**
- Display: `flex; align-items: center; gap: 8px`
- Name: `font-size: 13px; font-weight: 600; color: var(--text)`
- Badge (verified): `font-size: 10px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); text-transform: uppercase; letter-spacing: 0.4px`
- Badge (web): `background: rgba(245, 158, 11, 0.16); color: #f59e0b`

**Description:**
- `font-size: 12px; line-height: 1.5; color: var(--text-dim)`
- `display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden` (2-line clamp)

**Meta row (bottom of content):**
- Display: `flex; align-items: center; gap: 12px`
- Each meta item: `display: flex; align-items: center; gap: 4px`
- Icon: `size={12}; color: var(--text-faint)`
- Value: `font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums`

**Card footer:**
- Padding: `0 14px 12px`
- Display: `flex; justify-content: space-between; align-items: center`

**Install button:**
- Height: `32px`
- Padding: `0 16px`
- Background: `var(--accent)`
- Color: `var(--ink)`
- Border: `none`
- Border-radius: `var(--rsm)` = `9px`
- Font: `12px`, `font-weight: 600`
- Icon: `Download size={13}` (before text)
- Hover: `filter: brightness(1.08)`
- Installed state: `background: var(--accent-soft); color: var(--accent)` with `Check size={13}`
- Transition: `all 0.15s ease`

### 3.6 Search & Filtering

**Search behavior:**
- Debounced input: `300ms` delay before triggering search
- Minimum query: `2` characters
- Results update in-place with `AnimatePresence` + `layout` animation

**Filter state:**
```typescript
interface MarketplaceFilters {
  query: string
  category: string        // 'all' | category id
  sortBy: 'relevance' | 'installs' | 'rating' | 'newest'
  source: 'all' | 'catalog' | 'web'
}
```

**Sort dropdown:**
- Position: top-right of results grid
- Options: Relevance, Most Installed, Highest Rated, Newest
- Style: `select` element, `height: 32px`, `background: var(--card)`, `border: 1px solid var(--hair)`

### 3.7 Server Detail Slide-Over

When a card is clicked, a slide-over panel opens from the right.

**Panel spec:**
- Width: `480px` (or `90vw` on narrow windows)
- Background: `var(--panel-solid)`
- Border-left: `1px solid var(--hair)`
- Box-shadow: `-8px 0 32px rgba(0,0,0,0.3)`
- Position: `fixed; top: 0; right: 0; bottom: 0; z-index: 200`
- Animation: `translateX(100%) → translateX(0)` via framer-motion, `duration: 0.3s, ease: [0.22, 1, 0.36, 1]`
- Backdrop: `position: fixed; inset: 0; background: rgba(0,0,0,0.4); z-index: 199`

**Panel internal layout:**
```
┌────────────────────────────────────┐
│ [×] Close                    [⋯]  │  ← 48px header
├────────────────────────────────────┤
│ ┌────────────────────────────────┐ │
│ │        Screenshot / Hero       │ │  ← 200px height
│ └────────────────────────────────┘ │
│                                    │
│ [icon] Server Name    [Verified]   │  ← 16px bold
│ v1.2.3 · Last updated 3 days ago  │  ← 11px dim
│                                    │
│ Description paragraph...           │  ← 13px, 3-4 lines
│                                    │
│ ┌─ STATS ROW ───────────────────┐ │
│ │ ⬇ 12.4k installs             │ │
│ │ ★ 4.8 rating (245 reviews)   │ │
│ │ 🔧 14 tools                   │ │
│ │ ⏱ ~200ms avg latency         │ │
│ └───────────────────────────────┘ │
│                                    │
│ ┌─ TOOLS LIST ──────────────────┐ │
│ │ Tool: mcp__server__read_file  │ │
│ │   Read files from filesystem  │ │
│ │   Risk: ● Low                 │ │
│ │                               │ │
│ │ Tool: mcp__server__write_file │ │
│ │   Write files to filesystem   │ │
│ │   Risk: ●● Medium             │ │
│ └───────────────────────────────┘ │
│                                    │
│ ┌─ CONFIGURATION ───────────────┐ │
│ │ Command: [npx           ]     │ │
│ │ Args:    [-y              ]   │ │
│ │          [@modelcontext/...]   │ │
│ │ Env:     [KEY: value      ]   │ │
│ │ Transport: [stdio ▾]          │ │
│ └───────────────────────────────┘ │
│                                    │
│ ┌─ SETUP HINT ──────────────────┐ │
│ │ ⚠ This server requires...     │ │  ← amber warning box
│ └───────────────────────────────┘ │
│                                    │
│ ┌──────────────┐ ┌──────────────┐ │
│ │  [Install]   │ │  [Configure] │ │  ← action buttons
│ └──────────────┘ └──────────────┘ │
└────────────────────────────────────┘
```

**Tools list item:**
- Padding: `10px 0`
- Border-bottom: `1px solid var(--hair)`
- Tool name: `font-size: 12px; font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; color: var(--accent)`
- Description: `font-size: 12px; color: var(--text-dim); margin-top: 4px`
- Risk indicator: inline badge
  - Low: `background: rgba(34, 197, 94, 0.12); color: #22c55e`
  - Medium: `background: rgba(245, 158, 11, 0.12); color: #f59e0b`
  - High: `background: rgba(248, 113, 113, 0.12); color: #f87171`

**Config editor:**
- Use `<textarea>` with monospace font for args/env
- Validation: green border on valid, red on invalid
- Label: `font-size: 11px; font-weight: 600; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.5px`

---

## 4. MCP Settings — Server Management Dashboard

### 4.1 Layout

The Settings tab is a two-column layout:

```
┌──────────────────────────────────────────────────────────────────┐
│  MCP Server Management                                    [+]   │
├──────────────────────────────┬───────────────────────────────────┤
│                              │                                   │
│  ┌─ SERVER LIST ───────────┐ │  ┌─ SERVER DETAIL ─────────────┐ │
│  │ ┌──────────────────────┐│ │  │                             │ │
│  │ │ 🟢 GitHub     On  ⋯ ││ │  │  Server: GitHub             │ │
│  │ ├──────────────────────┤│ │  │  Status: Connected          │ │
│  │ │ 🟡 Figma      Off ⋯ ││ │  │  Tools: 12 available        │ │
│  │ ├──────────────────────┤│ │  │                             │ │
│  │ │ 🔴 Blender    Off ⋯ ││ │  │  ┌─ TOOLS ───────────────┐ │ │
│  │ ├──────────────────────┤│ │  │  │ create_object   [Low]  │ │ │
│  │ │ ⚪ Filesystem Off ⋯ ││ │  │  │ read_object     [Low]  │ │ │
│  │ ├──────────────────────┤│ │  │  │ render_scene    [Med]  │ │ │
│  │ │ 🟢 PostgreSQL On  ⋯ ││ │  │  │ set_material    [Low]  │ │ │
│  │ └──────────────────────┘│ │  │  │ ... 8 more             │ │ │
│  │                          │ │  │  └────────────────────────┘ │ │
│  │ Filter: [All ▾]          │ │  │                             │ │
│  │ Search: [........]       │ │  │  ┌─ HEALTH ───────────────┐ │ │
│  │                          │ │  │  │ Status: ● Connected    │ │ │
│  │ Stats: 3 on · 2 off     │ │  │  │ Uptime: 99.2%          │ │ │
│  │                          │ │  │  │ Latency: 145ms avg     │ │ │
│  └──────────────────────────┘ │  │  │ Errors: 0 (last 24h)   │ │ │
│                               │  │  │ Last ping: 2s ago       │ │ │
│                               │  │  └────────────────────────┘ │ │
│                               │  │                             │ │
│                               │  │  ┌─ CONFIG ───────────────┐ │ │
│                               │  │  │ Command: npx            │ │ │
│                               │  │  │ Args: -y @model/...     │ │ │
│                               │  │  │ Transport: stdio        │ │ │
│                               │  │  │ [Edit] [Reconnect]      │ │ │
│                               │  │  └────────────────────────┘ │ │
│                               │  │                             │ │
│                               │  │  [Disconnect]  [Remove]     │ │
│                               │  └─────────────────────────────┘ │
└──────────────────────────────┴───────────────────────────────────┘
```

### 4.2 Server List (Left Panel)

**Container:**
- Width: `320px`
- Background: `var(--card)`
- Border-right: `1px solid var(--hair)`
- Border-radius: `var(--rcard) 0 0 var(--rcard)`
- Overflow-y: `auto`

**List header:**
- Height: `48px`
- Padding: `0 14px`
- Display: `flex; align-items: center; justify-content: space-between`
- Title: `font-size: 13px; font-weight: 600`
- Add button: `28×28px`, `border-radius: var(--rsm)`, `background: var(--accent-soft); color: var(--accent)`

**Filter bar:**
- Height: `40px`
- Padding: `0 14px`
- Display: `flex; gap: 8px`
- Dropdown: `height: 28px; font-size: 11px`
- Search: `height: 28px; font-size: 11px; flex: 1`

**Server row:**
- Height: `52px`
- Padding: `0 14px`
- Display: `flex; align-items: center; gap: 10px`
- Border-bottom: `1px solid var(--hair)`
- Background: transparent
- Hover: `background: var(--hover)`
- Selected: `background: var(--sel); border-left: 3px solid var(--accent)`

**Status dot:**
- Width: `10px; height: 10px; border-radius: 50%`
- Connected: `background: #22c55e; box-shadow: 0 0 6px rgba(34, 197, 94, 0.4)`
- Connecting: `background: #f59e0b; animation: pulse 1.5s ease infinite`
- Error: `background: #f87171`
- Disconnected: `background: var(--text-faint)`

**Pulse animation:**
```css
@keyframes mcp-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.6; transform: scale(0.85); }
}
```

**Server name:** `font-size: 13px; font-weight: 500; color: var(--text)`
**Status text:** `font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums`

**Context menu (⋯ button):**
- Trigger: `28×28px` button with `MoreHorizontal size={14}`
- Menu: `position: absolute; background: var(--panel-solid); border: 1px solid var(--hair); border-radius: var(--rsm); box-shadow: var(--float-shadow); min-width: 160px; z-index: 50`
- Items: `padding: 8px 12px; font-size: 12px; cursor: pointer`
- Hover: `background: var(--hover)`
- Options: `Edit | Connect/Disconnect | Enable/Disable | Remove`

### 4.3 Server Detail (Right Panel)

**Container:**
- `flex: 1`
- Background: `var(--panel-solid)`
- Padding: `20px`
- Overflow-y: `auto`

**Section spacing:** `margin-bottom: 20px`
**Section title:** `font-size: 11px; font-weight: 600; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 10px`

**Health card:**
- Background: `var(--card)`
- Border: `1px solid var(--hair)`
- Border-radius: `var(--rsm)`
- Padding: `14px`
- Display: `grid; grid-template-columns: 1fr 1fr; gap: 12px`

**Health metric:**
- Label: `font-size: 11px; color: var(--text-dim)`
- Value: `font-size: 18px; font-weight: 600; color: var(--text); font-variant-numeric: tabular-nums`
- Trend indicator: `↑` green or `↓` red, `font-size: 11px`

**Tool list item:**
- Padding: `10px 12px`
- Border: `1px solid var(--hair)`
- Border-radius: `var(--rsm)`
- Background: `var(--card)`
- Margin-bottom: `6px`
- Hover: `border-color: var(--accent)`
- Transition: `border-color 0.15s ease`

**Tool name:** `font-size: 12px; font-family: ui-monospace; color: var(--accent)`
**Tool description:** `font-size: 11px; color: var(--text-dim); margin-top: 4px`
**Risk badge:** inline, positioned right of name

### 4.4 Add Server Modal

**Modal overlay:**
- `position: fixed; inset: 0; background: rgba(0,0,0,0.5); z-index: 300; display: flex; align-items: center; justify-content: center`
- Backdrop blur: `blur(4px)`

**Modal container:**
- Width: `480px`
- Max-height: `80vh`
- Background: `var(--panel-solid)`
- Border: `1px solid var(--hair)`
- Border-radius: `var(--rcard)`
- Box-shadow: `0 24px 80px rgba(0,0,0,0.5)`
- Padding: `24px`
- Animation: scale from `0.95` + opacity from `0`, `duration: 0.2s`

**Modal header:**
- Display: `flex; align-items: center; justify-content: space-between`
- Title: `font-size: 16px; font-weight: 600`
- Close button: `28×28px`, `border-radius: var(--rsm)`

**Form fields:**
- Each field: `margin-bottom: 16px`
- Label: `font-size: 11px; font-weight: 600; color: var(--text-dim); text-transform: uppercase; margin-bottom: 6px`
- Input: standard Codexa input style
- Validation message: `font-size: 11px; margin-top: 4px` (red for error, green for valid)

**Transport selector:**
- Segmented control: `display: flex; border: 1px solid var(--hair); border-radius: var(--rsm); overflow: hidden`
- Option: `flex: 1; padding: 8px; text-align: center; font-size: 12px; cursor: pointer`
- Active: `background: var(--accent-soft); color: var(--accent)`
- Inactive: `background: transparent; color: var(--text-dim)`

---

## 5. Tool Approval Modal

### 5.1 Trigger

When the agent invokes an MCP tool for the first time (or when `alwaysApprove` is not set), a modal appears.

### 5.2 Modal Spec

**Container:**
- Width: `440px`
- Background: `var(--panel-solid)`
- Border: `1px solid var(--hair)`
- Border-radius: `var(--rcard)`
- Box-shadow: `0 24px 80px rgba(0,0,0,0.5), 0 0 0 1px var(--accent-soft)`
- Padding: `0` (header has its own padding)

**Layout:**
```
┌──────────────────────────────────────────────┐
│  🔒 Tool Approval                    [×]    │  ← 48px header
├──────────────────────────────────────────────┤
│                                              │
│  ┌─ TOOL IDENTITY ─────────────────────────┐│
│  │  [Server Icon]                           ││
│  │  Tool: mcp__github__create_issue         ││  ← monospace, accent
│  │  Server: GitHub (Verified)               ││
│  │  Description: Create a new GitHub issue  ││
│  └──────────────────────────────────────────┘│
│                                              │
│  ┌─ RISK LEVEL ────────────────────────────┐│
│  │  ●●● High Risk                          ││  ← red badge
│  │  This tool can modify external resources ││
│  └──────────────────────────────────────────┘│
│                                              │
│  ┌─ INPUT PREVIEW ─────────────────────────┐│
│  │  {                                       ││
│  │    "title": "Bug: login fails",          ││  ← code block
│  │    "body": "Steps to reproduce...",      ││
│  │    "labels": ["bug"]                     ││
│  │  }                                       ││
│  └──────────────────────────────────────────┘│
│                                              │
│  ☐ Always approve tools from GitHub server   │  ← checkbox
│                                              │
│  ┌──────────────────────────────────────┐    │
│  │  [Allow Once]    [Deny]    [Always]  │    │  ← action bar
│  └──────────────────────────────────────┘    │
│                                              │
│  Press Enter to allow · Esc to deny          │  ← keyboard hints
└──────────────────────────────────────────────┘
```

### 5.3 Risk Level System

| Level | Color | Badge Style | Criteria |
|-------|-------|-------------|----------|
| Low | `#22c55e` | `● Low` | Read-only operations, no side effects |
| Medium | `#f59e0b` | `●● Medium` | Write operations within local scope |
| High | `#f87171` | `●●● High` | External API calls, deletions, payments |

**Risk badge:**
- `display: inline-flex; align-items: center; gap: 6px`
- `padding: 4px 10px; border-radius: 999px`
- `font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.3px`
- Low: `background: rgba(34, 197, 94, 0.1); color: #22c55e`
- Medium: `background: rgba(245, 158, 11, 0.1); color: #f59e0b`
- High: `background: rgba(248, 113, 113, 0.1); color: #f87171`

### 5.4 Input Preview

- Background: `rgba(4, 11, 15, 0.6)`
- Border: `1px solid var(--hair)`
- Border-radius: `var(--rsm)`
- Padding: `12px`
- Font: `11.5px ui-monospace, "SF Mono", Menlo, Consolas, monospace`
- Color: `var(--text)`
- Max-height: `160px; overflow-y: auto`
- Syntax highlighting: keys in `var(--accent)`, strings in `#a5d6a7`, numbers in `#f9a825`

### 5.5 Action Buttons

**Allow Once:**
- Height: `36px; padding: 0 20px`
- Background: `var(--accent)`
- Color: `var(--ink)`
- Font: `13px; font-weight: 600`
- Border-radius: `var(--rsm)`
- Hover: `filter: brightness(1.08)`

**Deny:**
- Height: `36px; padding: 0 20px`
- Background: transparent
- Border: `1px solid var(--hair)`
- Color: `var(--text-dim)`
- Font: `13px; font-weight: 500`
- Border-radius: `var(--rsm)`
- Hover: `border-color: #f87171; color: #f87171`

**Always:**
- Height: `36px; padding: 0 20px`
- Background: `rgba(34, 197, 94, 0.12)`
- Border: `1px solid rgba(34, 197, 94, 0.3)`
- Color: `#22c55e`
- Font: `13px; font-weight: 600`
- Border-radius: `var(--rsm)`
- Hover: `background: rgba(34, 197, 94, 0.2)`

### 5.6 Keyboard Shortcuts

| Key | Action |
|-----|--------|
| `Enter` | Allow Once (default focused) |
| `Escape` | Deny |
| `Shift+Enter` | Always approve |
| `Tab` | Cycle through buttons |

### 5.7 Always-Approve Checkbox

- Style: custom checkbox using `::before` pseudo-element
- Size: `16×16px`
- Checked state: `background: var(--accent); border-color: var(--accent)`
- Label: `font-size: 12px; color: var(--text-dim)`
- Stored per-server in `MCPRegistry` as `alwaysApproveTools: boolean`

---

## 6. Tool Call Badges — Inline Chat Status

### 6.1 Purpose

When the agent invokes an MCP tool during a conversation, show a compact inline badge in the chat stream indicating the tool was called, its status, and a brief result summary.

### 6.2 Badge Layout

```
┌──────────────────────────────────────────────┐
│  🔧 mcp__github__create_issue         ✓     │
│  Created issue #412 in repo/owner            │
│  ⏱ 1.2s                                      │
└──────────────────────────────────────────────┘
```

### 6.3 Badge Spec

**Container:**
- `display: flex; flex-direction: column; gap: 4px`
- `background: var(--card)`
- `border: 1px solid var(--hair)`
- `border-left: 3px solid var(--accent)`
- `border-radius: var(--rsm)`
- `padding: 8px 12px`
- `margin: 4px 0`
- `max-width: 480px`

**Header row:**
- `display: flex; align-items: center; gap: 8px`
- Tool icon: `Wrench size={12}; color: var(--accent)`
- Tool name: `font-size: 12px; font-family: ui-monospace; color: var(--accent)`
- Status icon (right-aligned via `margin-left: auto`):
  - Running: `Loader2 size={12}; color: var(--text-dim); animation: spin 0.9s linear infinite`
  - Success: `Check size={12}; color: #22c55e`
  - Error: `X size={12}; color: #f87171`

**Result text:**
- `font-size: 11px; color: var(--text-dim); line-height: 1.4`
- Truncate after 2 lines: `-webkit-line-clamp: 2`

**Duration:**
- `font-size: 10px; color: var(--text-faint); font-variant-numeric: tabular-nums`

### 6.4 Expandable Detail

On click, the badge expands to show:
- Full input JSON (syntax highlighted)
- Full output JSON (syntax highlighted)
- Timestamp
- Server name + connection status

**Expanded state:**
- `max-height: 300px; overflow-y: auto`
- Code blocks: same style as input preview in approval modal

### 6.5 Animation

- Entry: `opacity: 0; translateY(8px)` → `opacity: 1; translateY(0)`, `duration: 0.2s`
- Running → Success transition: status icon color fades from `var(--text-dim)` to `#22c55e` with a brief scale pulse (`scale: 1.2 → 1`)

---

## 7. MCP Discovery — Auto-Discovery Flow

### 7.1 Flow Visualization

When the user triggers discovery (via marketplace search or agent request), show a dedicated progress component.

**Layout:**
```
┌──────────────────────────────────────────────────────────┐
│  🔍 Discovering MCP Server                    [Cancel]   │
├──────────────────────────────────────────────────────────┤
│                                                          │
│  Step 1: Searching catalog                    ✓ Done    │
│  ─────────────────────────────────────────────────────── │
│  Step 2: Validating package                    ● Running │
│  ─────────────────────────────────────────────────────── │
│  Step 3: Installing dependencies               ○ Pending │
│  ─────────────────────────────────────────────────────── │
│  Step 4: Connecting to server                  ○ Pending │
│  ─────────────────────────────────────────────────────── │
│  Step 5: Verifying tools                       ○ Pending │
│                                                          │
│  ┌─ LOG ───────────────────────────────────────────────┐ │
│  │  12:34:01  Searching catalog for "github"           │ │
│  │  12:34:02  Found: @modelcontextprotocol/server-github│ │
│  │  12:34:03  Running npm view @modelcontextprotocol/.. │ │
│  │  12:34:04  Package exists — awaiting approval        │ │
│  └──────────────────────────────────────────────────────┘ │
│                                                          │
│  ┌──────────────────────────────────────────────────────┐│
│  │              [ Approve Install ]                     ││
│  └──────────────────────────────────────────────────────┘│
└──────────────────────────────────────────────────────────┘
```

### 7.2 Step Indicator

**Step container:**
- `display: flex; flex-direction: column; gap: 0`
- Each step: `display: flex; align-items: center; gap: 12px; padding: 12px 16px`

**Step connector:**
- Width: `2px; height: 20px; margin-left: 21px` (centered under icon)
- Color: `var(--hair)` (pending), `var(--accent)` (completed)

**Step icon:**
- Width/Height: `24px; border-radius: 50%`
- Pending: `background: var(--card); border: 2px solid var(--hair)`
- Running: `background: var(--accent-soft); border: 2px solid var(--accent); animation: pulse 1.5s ease infinite`
- Done: `background: #22c55e; border: 2px solid #22c55e`
- Failed: `background: #f87171; border: 2px solid #f87171`

**Step label:**
- Name: `font-size: 13px; font-weight: 500; color: var(--text)`
- Status text: `font-size: 11px; color: var(--text-dim)` (right-aligned)

### 7.3 Log Panel

**Container:**
- `background: rgba(4, 11, 15, 0.6)`
- `border: 1px solid var(--hair)`
- `border-radius: var(--rsm)`
- `padding: 12px`
- `max-height: 160px; overflow-y: auto`
- `font-family: ui-monospace; font-size: 11px`

**Log entry:**
- Timestamp: `color: var(--text-faint)`
- Message: `color: var(--text-dim)`
- Error: `color: #f87171`
- Success: `color: #22c55e`

### 7.4 Progress Bar (Alternative)

For compact contexts (e.g., notification toast), use a linear progress bar:

- Height: `4px; border-radius: 999px; background: var(--hair)`
- Fill: `height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--accent), #8fffd2)`
- Animation: `background-size: 200% 100%; animation: shimmer 1.5s ease infinite`
- Indeterminate: `width: 30%; animation: indeterminate 1.5s ease infinite`

```css
@keyframes mcp-indeterminate {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(400%); }
}
```

---

## 8. Server Health Dashboard

### 8.1 Overview

The Health tab shows a grid of health cards for all installed servers.

**Layout:**
```
┌──────────────────────────────────────────────────────────┐
│  Server Health                                   [Refresh]│
├──────────────────────────────────────────────────────────┤
│                                                          │
│  Summary Bar                                             │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐   │
│  │ 3 Online │ │ 1 Error  │ │ 145ms    │ │ 99.2%    │   │
│  │          │ │          │ │ avg      │ │ uptime   │   │
│  └──────────┘ └──────────┘ └──────────┘ └──────────┘   │
│                                                          │
│  ┌─ SERVER CARDS ──────────────────────────────────────┐ │
│  │ ┌──────────────────┐ ┌──────────────────┐          │ │
│  │ │ GitHub           │ │ PostgreSQL       │          │ │
│  │ │ ● Connected      │ │ ● Connected      │          │ │
│  │ │                  │ │                  │          │ │
│  │ │ Uptime: 99.8%   │ │ Uptime: 98.1%   │          │ │
│  │ │ Latency: 142ms  │ │ Latency: 89ms   │          │ │
│  │ │ Errors: 0 (24h) │ │ Errors: 2 (24h) │          │ │
│  │ │ Tools: 12       │ │ Tools: 8        │          │ │
│  │ │                  │ │                  │          │ │
│  │ │ [sparkline]      │ │ [sparkline]      │          │ │
│  │ │                  │ │                  │          │ │
│  │ │ [Reconnect]      │ │ [Reconnect]      │          │ │
│  │ └──────────────────┘ └──────────────────┘          │ │
│  │ ┌──────────────────┐ ┌──────────────────┐          │ │
│  │ │ Figma            │ │ Blender          │          │ │
│  │ │ ● Error          │ │ ○ Disconnected   │          │ │
│  │ │                  │ │                  │          │ │
│  │ │ Last error:      │ │                  │          │ │
│  │ │ Connection timed │ │ [Connect]        │          │ │
│  │ │ out after 8s     │ │                  │          │ │
│  │ │                  │ │                  │          │ │
│  │ │ [Reconnect]      │ │                  │          │ │
│  │ └──────────────────┘ └──────────────────┘          │ │
│  └──────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────┘
```

### 8.2 Summary Bar

**Container:**
- `display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px`
- `margin-bottom: 20px`

**Summary card:**
- Background: `var(--card)`
- Border: `1px solid var(--hair)`
- Border-radius: `var(--rsm)`
- Padding: `14px`
- Value: `font-size: 24px; font-weight: 700; color: var(--text); font-variant-numeric: tabular-nums`
- Label: `font-size: 11px; color: var(--text-dim); margin-top: 4px`

**Color coding:**
- Online count: `color: #22c55e`
- Error count: `color: #f87171` (0 = `var(--text-dim)`)
- Latency: `color: var(--accent)` (< 200ms), `#f59e0b` (200-500ms), `#f87171` (> 500ms)
- Uptime: `color: #22c55e` (> 99%), `#f59e0b` (95-99%), `#f87171` (< 95%)

### 8.3 Health Card

**Card:**
- Background: `var(--card)`
- Border: `1px solid var(--hair)`
- Border-radius: `var(--rcard)`
- Padding: `16px`
- Width: `calc(50% - 6px)` (2-column grid)
- Transition: `border-color 0.15s ease`
- Connected: `border-left: 3px solid #22c55e`
- Error: `border-left: 3px solid #f87171`
- Disconnected: `border-left: 3px solid var(--text-faint)`

**Header row:**
- Display: `flex; align-items: center; gap: 10px`
- Server icon: `24×24px; border-radius: var(--rsm); background: var(--card-hi); display: flex; align-items: center; justify-content: center`
- Name: `font-size: 14px; font-weight: 600`
- Status badge: positioned right via `margin-left: auto`

**Status badge:**
- Connected: `background: rgba(34, 197, 94, 0.1); color: #22c55e; border: 1px solid rgba(34, 197, 94, 0.2)`
- Error: `background: rgba(248, 113, 113, 0.1); color: #f87171; border: 1px solid rgba(248, 113, 113, 0.2)`
- Disconnected: `background: var(--card-hi); color: var(--text-dim); border: 1px solid var(--hair)`
- All: `padding: 3px 10px; border-radius: 999px; font-size: 11px; font-weight: 500`

**Metrics grid:**
- `display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 14px`

**Metric item:**
- Label: `font-size: 11px; color: var(--text-dim)`
- Value: `font-size: 16px; font-weight: 600; color: var(--text); font-variant-numeric: tabular-nums; margin-top: 2px`

### 8.4 Sparkline (Latency History)

**Container:**
- Height: `40px; width: 100%`
- Background: `rgba(4, 11, 15, 0.3)`
- Border-radius: `var(--rsm)`
- Margin-top: `12px`

**Line:**
- Stroke: `var(--accent)`
- Stroke-width: `1.5`
- Fill: `url(#sparkline-gradient)` — `linear-gradient(180deg, var(--accent-soft), transparent)`

**Implementation:** SVG `<polyline>` with `points` computed from last 30 data points. Each point: `x = (i / 29) * width`, `y = height - (value / maxValue) * height`.

### 8.5 Error Log

On error state, expand to show last 5 errors:

```typescript
interface HealthError {
  timestamp: number     // Unix ms
  message: string
  code?: string         // e.g., 'ECONNREFUSED', 'TIMEOUT'
}
```

**Error item:**
- `display: flex; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--hair)`
- Timestamp: `font-size: 10px; color: var(--text-faint); font-family: ui-monospace`
- Message: `font-size: 11px; color: #f87171`

### 8.6 Auto-Refresh

- Health data polls every `30` seconds via `MCPClient.getAllStates()` + custom health metrics
- Visual indicator: rotating refresh icon in header
- Manual refresh button: `RefreshCw size={14}`, `animation: spin 0.9s linear infinite` while fetching

---

## 9. State Management

### 9.1 Marketplace State

```typescript
interface MarketplaceState {
  // Browsing
  filters: MarketplaceFilters
  featured: MarketplaceServer[]
  results: DiscoveredServer[]
  categories: Category[]

  // Setup flow
  setupProgress: Record<string, SetupProgress>
  settingUp: Record<string, boolean>
  pendingConfirm: Record<string, PendingConfirm>
  awaitingInstall: Record<string, DiscoveredServer>

  // Installed
  installed: MCPServerEntry[]

  // UI
  selectedServer: string | null    // detail panel
  detailOpen: boolean
  searchQuery: string
  isSearching: boolean
  error: string | null
}
```

### 9.2 Settings State

```typescript
interface McpSettingsState {
  servers: MCPServerEntry[]
  selectedId: string | null
  editingId: string | null
  draft: { command: string; args: string; env: Record<string, string> }
  filter: 'all' | 'connected' | 'disconnected' | 'error'
  search: string
  healthMetrics: Record<string, ServerHealthMetrics>
}

interface ServerHealthMetrics {
  uptime: number           // percentage (0-100)
  avgLatency: number       // ms
  errorCount: number       // last 24h
  lastPing: number         // Unix ms
  latencyHistory: number[] // last 30 readings
  errors: HealthError[]
}
```

### 9.3 Store Implementation

Use React context + `useReducer` for each panel. No external state library needed — the data flow is simple and bounded.

```typescript
// Example: marketplace reducer
type MarketplaceAction =
  | { type: 'SET_FILTERS'; payload: Partial<MarketplaceFilters> }
  | { type: 'SET_RESULTS'; payload: DiscoveredServer[] }
  | { type: 'SET_FEATURED'; payload: MarketplaceServer[] }
  | { type: 'START_SETUP'; payload: string }
  | { type: 'UPDATE_PROGRESS'; payload: { id: string; progress: SetupProgress } }
  | { type: 'SET_PENDING_CONFIRM'; payload: { id: string; confirm: PendingConfirm } }
  | { type: 'RESOLVE_CONFIRM'; payload: string }
  | { type: 'SET_INSTALLED'; payload: MCPServerEntry[] }
  | { type: 'SELECT_SERVER'; payload: string | null }
  | { type: 'SET_ERROR'; payload: string | null }
```

---

## 10. Animation & Motion

### 10.1 Shared Transition Presets

```typescript
// motion.ts — shared spring/tween configs
export const SPRING = { type: 'spring', stiffness: 300, damping: 30 }
export const SPRING_GENTLE = { type: 'spring', stiffness: 200, damping: 25 }
export const TWEEN_FAST = { duration: 0.15, ease: 'easeOut' }
export const TWEEN_MED = { duration: 0.25, ease: [0.22, 1, 0.36, 1] }

export const listStagger = {
  hidden: { opacity: 0 },
  show: {
    opacity: 1,
    transition: { staggerChildren: 0.04 }
  }
}

export const listItem = {
  hidden: { opacity: 0, y: 12 },
  show: { opacity: 1, y: 0, transition: SPRING }
}

export const slideInRight = {
  hidden: { x: '100%', opacity: 0 },
  show: { x: 0, opacity: 1, transition: TWEEN_MED },
  exit: { x: '100%', opacity: 0, transition: { duration: 0.2 } }
}

export const modalIn = {
  hidden: { scale: 0.95, opacity: 0 },
  show: { scale: 1, opacity: 1, transition: TWEEN_MED },
  exit: { scale: 0.95, opacity: 0, transition: { duration: 0.15 } }
}
```

### 10.2 Key Animations

| Element | Trigger | Animation |
|---------|---------|-----------|
| Server card | Mount | `listItem` stagger |
| Detail panel | Open | `slideInRight` |
| Approval modal | Open | `modalIn` + backdrop fade |
| Status dot (connecting) | Active | `pulse 1.5s ease infinite` |
| Setup progress | Step complete | Height `0 → auto` + opacity fade |
| Tool badge | Mount | `opacity: 0; y: 8px → 0` |
| Sparkline | Data update | `transition: d 0.4s ease` (SVG path) |
| Health card | Status change | `border-left-color 0.3s ease` |

---

## 11. Responsive Behavior

### 11.1 Breakpoints

| Breakpoint | Layout |
|------------|--------|
| `> 1200px` | Full two-column settings, 3-column card grid |
| `900–1200px` | Two-column settings, 2-column card grid |
| `600–900px` | Single-column settings (stacked), 2-column cards |
| `< 600px` | Single-column everything, detail as modal overlay |

### 11.2 Marketplace Grid

```css
.mcpm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 14px;
  padding: 0 20px;
}
```

### 11.3 Settings Panel

```css
@media (max-width: 900px) {
  .mcp-settings-layout {
    flex-direction: column;
  }
  .mcp-settings-list {
    width: 100%;
    max-height: 40vh;
    border-right: none;
    border-bottom: 1px solid var(--hair);
  }
}
```

---

## 12. Accessibility

### 12.1 ARIA Patterns

| Component | Role | Key Attributes |
|-----------|------|----------------|
| Marketplace grid | `role="list"` | Cards: `role="listitem"` |
| Category chips | `role="tablist"` | Active: `aria-selected="true"` |
| Server detail | `role="dialog"` | `aria-modal="true"`, `aria-label="Server details"` |
| Approval modal | `role="alertdialog"` | `aria-modal="true"`, `aria-describedby="approval-desc"` |
| Status dots | Standalone | `aria-label` with status text |
| Tool badges | `role="status"` | `aria-live="polite"` for state changes |
| Health dashboard | `role="region"` | `aria-label="Server health"` |

### 12.2 Focus Management

- Modal open: focus trapped inside, first focusable element receives focus
- Modal close: focus returns to trigger element
- Detail panel open: focus moves to close button
- Search: auto-focus on mount
- Keyboard navigation: `Tab` through cards, `Enter` to open, `Escape` to close

### 12.3 Color Contrast

All text meets WCAG AA (4.5:1 minimum):
- `var(--text)` (#c8d4d4) on `var(--panel-solid)` (#0e1416): **11.2:1** ✓
- `var(--text-dim)` (#889696) on `var(--panel-solid)`: **5.1:1** ✓
- `var(--text-faint)` (#4a5656) on `var(--panel-solid)`: **2.8:1** — decorative only, not used for essential info

---

## 13. File Structure

```
src/renderer/main/
├── mcp/
│   ├── McpMarketplace.tsx        # Marketplace container (tabs, search, grid)
│   ├── McpMarketplaceCard.tsx     # Reusable server card
│   ├── McpServerDetail.tsx        # Slide-over detail panel
│   ├── McpSettings.tsx            # Settings dashboard (list + detail)
│   ├── McpServerRow.tsx           # Server row in settings list
│   ├── McpConfigEditor.tsx        # Config editor with validation
│   ├── McpToolApprovalModal.tsx   # Tool approval confirmation
│   ├── McpToolBadge.tsx           # Inline tool call badge in chat
│   ├── McpDiscoveryFlow.tsx       # Discovery progress pipeline
│   ├── McpHealthDashboard.tsx     # Health overview + per-server cards
│   ├── McpHealthCard.tsx          # Individual health card
│   ├── mcp-marketplace.css        # All MCP ecosystem styles
│   └── motion.ts                  # Shared animation presets
```

---

## 14. Migration Path

### Phase 1: Foundation
- Create `src/renderer/main/mcp/` directory
- Move + refactor `mcp-marketplace.css` into the new file
- Extract `McpMarketplaceCard`, `McpServerRow` as reusable components

### Phase 2: Marketplace
- Implement featured row + category chips
- Build server detail slide-over
- Add search debounce + filter state

### Phase 3: Settings
- Two-column layout with server detail
- Per-server tool list display
- Config editor with validation

### Phase 4: Approval + Badges
- Tool approval modal
- Inline tool call badges in chat
- Keyboard shortcut system

### Phase 5: Health
- Health metrics collection in `MCPClient`
- Health dashboard + sparklines
- Auto-refresh polling

### Phase 6: Discovery
- Step-by-step discovery pipeline UI
- Log panel
- Progress bar variants

---

## 15. CSS Design Tokens Reference

All values reference the existing Codexa spatial palette. No new tokens needed.

```css
/* Surfaces */
--void:              #000000
--ink:               #040b0f
--graphite:          #121a1c
--slate:             #2d3434
--panel-solid:       #0e1416
--card:              rgba(18, 26, 28, 0.5)
--card-hi:           rgba(28, 38, 40, 0.55)

/* Accent */
--accent:            #5fbfc7  (cyan-glow)
--accent-soft:       rgba(95, 191, 199, 0.14)

/* Text */
--text:              #c8d4d4
--text-dim:          #889696
--text-faint:        #4a5656

/* Borders */
--hair:              rgba(95, 191, 199, 0.08)
--card-border:       rgba(95, 191, 199, 0.07)
--hover:             rgba(95, 191, 199, 0.05)
--sel:               rgba(95, 191, 199, 0.09)

/* Radii */
--rwin:              16px
--rcard:             14px
--rsm:               9px

/* Shadows */
--float-shadow:      0 8px 28px rgba(0,0,0,0.35), inset 0 1px 0 rgba(255,255,255,0.04)

/* Semantic */
--success:           #22c55e
--warning:           #f59e0b
--danger:            #f87171
```
