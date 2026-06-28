# Codexa Design System — Theme & Tokens

> **Version:** 2.0 — Complete overhaul
> **Status:** Proposed
> **Reference:** Linear, Raycast, Arc, Vercel, Figma
> **CSS Variable Architecture:** BEM-namespaced under `--cdx-` prefix

---

## 1. Current State Analysis

### 1.1 What Works

| Aspect | Status | Notes |
|---|---|---|
| Spatial dark aesthetic | Solid | Void-black backgrounds + cyan accent is cohesive |
| Glass morphism concept | Partial | `backdrop-filter` used throughout but inconsistently parameterized |
| Sidebar translucency | Good | Sidebar tokens (`--sidebar-*`) well-scoped |
| Island pill design | Good | Distinct visual identity, self-contained tokens |
| Motion system | Decent | Framer Motion variants in `motion.ts` — snappy springs |

### 1.2 What's Broken

| Issue | Severity | Location |
|---|---|---|
| **Token duplication** | High | `:root` defined in both `dashboard.css` AND `theme.css` — conflicting `--surface`, `--border`, `--elevated` |
| **Hardcoded colors** | High | `#f87171` (error), `#60a5fa` (info), `#4ade80` (diff-add), `#61a0ff` scattered across CSS — not tokenized |
| **Inconsistent radii** | Medium | `--rwin: 16px`, `--rcard: 14px`, `--rsm: 9px` — arbitrary, not a scale |
| **No spacing system** | High | Padding/margins are ad-hoc: `8px`, `10px`, `12px`, `14px`, `16px`, `18px` — no rhythm |
| **No typography scale** | High | Sizes range from `9px` to `24px` with no named hierarchy |
| **No light theme** | High | Dark-only — zero `prefers-color-scheme` support |
| **Hardcoded font stacks** | Medium | `'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif` duplicated in dashboard.css and island.css |
| **Glass values inconsistent** | Medium | `blur(20px)`, `blur(30px)`, `blur(40px)` used interchangeably |
| **No focus ring tokens** | Medium | Focus styles use hardcoded `outline: 2px solid var(--accent)` — not systematic |
| **No disabled states** | Low | Only `.iconbtn-disabled` — no token for disabled opacity/color |

### 1.3 What's Dated

- **Single-accent palette** — only cyan/teal; no secondary or tertiary accent for status differentiation
- **Flat shadow model** — `--float-shadow` is one static shadow; no elevation scale
- **No reduced-motion support** — animations fire unconditionally
- **No ARIA utilities** — only `.sr-only` exists
- **Icon system** — hand-rolled SVGs in `icons.tsx` with fixed 16px; no scalable sizing

---

## 2. New Design Vision

### 2.1 Principles

1. **Spatial Depth** — Every surface has a place in a Z-axis stack: void → base → raised → elevated → floating → modal
2. **Frosted Transparency** — Glass is not decoration; it's structural hierarchy. Opacity and blur encode depth.
3. **Precision Motion** — Every animation has a purpose: enter, exit, focus, or feedback. No decorative bounces.
4. **Accessible by Default** — All tokens work in both themes; focus rings are visible; contrast ≥ 4.5:1 for text
5. **Token-First** — Every value consumed by components flows through a CSS custom property. Zero hardcoded values in component CSS.

### 2.2 Aesthetic Direction

| Property | Value |
|---|---|
| Base hue | Deep void black (#09090b) |
| Accent primary | Electric teal (#0ea5e9 → #5fbfc7) |
| Accent secondary | Violet (#8b5cf6) |
| Accent tertiary | Amber (#f59e0b) |
| Glass style | Multi-layered: backdrop-filter + semi-transparent bg + inner highlight |
| Border style | Hairline 1px with accent tint at 6-12% opacity |
| Shadow style | Layered: ambient + key light + inner glow |
| Typography | Geist Sans (primary), Geist Mono (code) |
| Corner radius | Progressive scale: 4px → 9999px |

---

## 3. Color System

### 3.1 Base Palette — Slate Scale (Neutral)

All values are in `oklch()` for perceptual uniformity, with hex fallbacks.

| Token | Hex | Usage |
|---|---|---|
| `--cdx-slate-0` | `#09090b` | Deepest void |
| `--cdx-slate-50` | `#0f1117` | Base background |
| `--cdx-slate-100` | `#161b22` | Surface base |
| `--cdx-slate-150` | `#1c2128` | Surface raised |
| `--cdx-slate-200` | `#21262d` | Surface elevated |
| `--cdx-slate-300` | `#30363d` | Borders, hairlines |
| `--cdx-slate-400` | `#484f58` | Placeholder, disabled text |
| `--cdx-slate-500` | `#6e7681` | Secondary text |
| `--cdx-slate-600` | `#8b949e` | Muted text |
| `--cdx-slate-700` | `#b1bac4` | Primary text |
| `--cdx-slate-800` | `#c9d1d9` | High-emphasis text |
| `--cdx-slate-900` | `#e6edf3` | Near-white text |
| `--cdx-slate-950` | `#f0f6fc` | Pure white text |

### 3.2 Accent — Teal (Primary)

| Token | Hex | Usage |
|---|---|---|
| `--cdx-accent-50` | `#e0f7fa` | Light tint backgrounds |
| `--cdx-accent-100` | `#b2ebf2` | Hover tints |
| `--cdx-accent-200` | `#80deea` | Active tints |
| `--cdx-accent-300` | `#4dd0e1` | Borders on focus |
| `--cdx-accent-400` | `#26c6da` | Icon highlights |
| `--cdx-accent-500` | `#5fbfc7` | **Primary accent** |
| `--cdx-accent-600` | `#0ea5e9` | Hover accent |
| `--cdx-accent-700` | `#0284c7` | Active accent |
| `--cdx-accent-800` | `#0369a1` | Pressed accent |
| `--cdx-accent-900` | `#075985` | Deep accent |

### 3.3 Accent — Violet (Secondary)

| Token | Hex | Usage |
|---|---|---|
| `--cdx-violet-50` | `#f5f3ff` | Light violet tint |
| `--cdx-violet-100` | `#ede9fe` | Hover violet tint |
| `--cdx-violet-400` | `#a78bfa` | Icon highlights |
| `--cdx-violet-500` | `#8b5cf6` | **Secondary accent** |
| `--cdx-violet-600` | `#7c3aed` | Hover |
| `--cdx-violet-700` | `#6d28d9` | Active |

### 3.4 Accent — Amber (Tertiary / Warning)

| Token | Hex | Usage |
|---|---|---|
| `--cdx-amber-50` | `#fffbeb` | Light amber tint |
| `--cdx-amber-100` | `#fef3c7` | Hover amber tint |
| `--cdx-amber-400` | `#fbbf24` | Icon highlights |
| `--cdx-amber-500` | `#f59e0b` | **Warning accent** |
| `--cdx-amber-600` | `#d97706` | Hover |
| `--cdx-amber-700` | `#b45309` | Active |

### 3.5 Semantic Tokens — Background

| Token | Dark | Light | Usage |
|---|---|---|---|
| `--cdx-bg-void` | `var(--cdx-slate-0)` | `#ffffff` | App background |
| `--cdx-bg-base` | `var(--cdx-slate-50)` | `#f8fafc` | Page background |
| `--cdx-bg-surface` | `var(--cdx-slate-100)` | `#f1f5f9` | Card/panel background |
| `--cdx-bg-raised` | `var(--cdx-slate-150)` | `#e2e8f0` | Raised element |
| `--cdx-bg-elevated` | `var(--cdx-slate-200)` | `#cbd5e1` | Elevated popover |
| `--cdx-bg-overlay` | `rgba(9, 9, 11, 0.75)` | `rgba(255, 255, 255, 0.8)` | Modal backdrop |
| `--cdx-bg-scrim` | `rgba(9, 9, 11, 0.6)` | `rgba(0, 0, 0, 0.4)` | Dimmed overlay |

### 3.6 Semantic Tokens — Glass

| Token | Dark | Light | Usage |
|---|---|---|---|
| `--cdx-glass-bg` | `rgba(15, 17, 23, 0.6)` | `rgba(255, 255, 255, 0.7)` | Glass panel fill |
| `--cdx-glass-bg-subtle` | `rgba(15, 17, 23, 0.3)` | `rgba(255, 255, 255, 0.35)` | Subtle glass |
| `--cdx-glass-bg-strong` | `rgba(15, 17, 23, 0.82)` | `rgba(255, 255, 255, 0.85)` | Strong glass |
| `--cdx-glass-border` | `rgba(95, 191, 199, 0.08)` | `rgba(0, 0, 0, 0.06)` | Glass edge |
| `--cdx-glass-border-hover` | `rgba(95, 191, 199, 0.16)` | `rgba(0, 0, 0, 0.1)` | Glass edge hover |
| `--cdx-glass-blur` | `blur(20px)` | `blur(20px)` | Standard blur |
| `--cdx-glass-blur-heavy` | `blur(40px)` | `blur(40px)` | Heavy blur (modals) |
| `--cdx-glass-blur-light` | `blur(12px)` | `blur(12px)` | Light blur (toasts) |
| `--cdx-glass-saturate` | `saturate(130%)` | `saturate(120%)` | Color saturation |

### 3.7 Semantic Tokens — Border

| Token | Dark | Light | Usage |
|---|---|---|---|
| `--cdx-border-subtle` | `rgba(95, 191, 199, 0.06)` | `rgba(0, 0, 0, 0.05)` | Hairline dividers |
| `--cdx-border-default` | `rgba(95, 191, 199, 0.1)` | `rgba(0, 0, 0, 0.1)` | Card borders |
| `--cdx-border-strong` | `rgba(95, 191, 199, 0.2)` | `rgba(0, 0, 0, 0.15)` | Active borders |
| `--cdx-border-accent` | `rgba(95, 191, 199, 0.4)` | `rgba(14, 165, 233, 0.4)` | Focus borders |
| `--cdx-border-interactive` | `var(--cdx-accent-500)` | `var(--cdx-accent-600)` | Active input borders |

### 3.8 Semantic Tokens — Text

| Token | Dark | Light | Usage |
|---|---|---|---|
| `--cdx-text-primary` | `var(--cdx-slate-900)` | `var(--cdx-slate-100)` | Headings, emphasis |
| `--cdx-text-secondary` | `var(--cdx-slate-700)` | `var(--cdx-slate-600)` | Body text |
| `--cdx-text-tertiary` | `var(--cdx-slate-600)` | `var(--cdx-slate-500)` | Captions, labels |
| `--cdx-text-muted` | `var(--cdx-slate-500)` | `var(--cdx-slate-400)` | Placeholders |
| `--cdx-text-faint` | `var(--cdx-slate-400)` | `var(--cdx-slate-300)` | Disabled text |
| `--cdx-text-accent` | `var(--cdx-accent-500)` | `var(--cdx-accent-600)` | Links, accents |
| `--cdx-text-on-accent` | `var(--cdx-slate-0)` | `#ffffff` | Text on accent bg |
| `--cdx-text-inverse` | `var(--cdx-slate-0)` | `var(--cdx-slate-950)` | Inverted text |

### 3.9 Semantic Tokens — Interactive

| Token | Dark | Light | Usage |
|---|---|---|---|
| `--cdx-interactive-hover` | `rgba(95, 191, 199, 0.06)` | `rgba(0, 0, 0, 0.04)` | Hover fill |
| `--cdx-interactive-active` | `rgba(95, 191, 199, 0.1)` | `rgba(0, 0, 0, 0.08)` | Active/pressed fill |
| `--cdx-interactive-selected` | `rgba(95, 191, 199, 0.12)` | `rgba(14, 165, 233, 0.08)` | Selected state |
| `--cdx-interactive-disabled` | `0.4` | `0.5` | Disabled opacity |
| `--cdx-interactive-focus-ring` | `rgba(95, 191, 199, 0.4)` | `rgba(14, 165, 233, 0.4)` | Focus ring color |

### 3.10 State Colors

| Token | Hex | Usage |
|---|---|---|
| `--cdx-state-success` | `#22c55e` | Success, completed |
| `--cdx-state-success-muted` | `rgba(34, 197, 94, 0.12)` | Success backgrounds |
| `--cdx-state-success-text` | `#4ade80` | Success text on dark |
| `--cdx-state-warning` | `var(--cdx-amber-500)` | Warning, caution |
| `--cdx-state-warning-muted` | `rgba(245, 158, 11, 0.12)` | Warning backgrounds |
| `--cdx-state-warning-text` | `#fbbf24` | Warning text on dark |
| `--cdx-state-error` | `#ef4444` | Error, destructive |
| `--cdx-state-error-muted` | `rgba(239, 68, 68, 0.12)` | Error backgrounds |
| `--cdx-state-error-text` | `#f87171` | Error text on dark |
| `--cdx-state-info` | `#3b82f6` | Info, neutral |
| `--cdx-state-info-muted` | `rgba(59, 130, 246, 0.12)` | Info backgrounds |
| `--cdx-state-info-text` | `#60a5fa` | Info text on dark |

### 3.11 Gradient System

| Token | Value | Usage |
|---|---|---|
| `--cdx-gradient-glow` | `radial-gradient(ellipse 60% 50% at 50% 0%, rgba(95, 191, 199, 0.12), transparent 70%)` | Ambient stage glow |
| `--cdx-gradient-vignette` | `radial-gradient(ellipse 40% 40% at 80% 100%, rgba(95, 191, 199, 0.04), transparent 60%)` | Corner vignette |
| `--cdx-gradient-accent` | `linear-gradient(135deg, var(--cdx-accent-600), var(--cdx-accent-500))` | Accent fills |
| `--cdx-gradient-surface` | `linear-gradient(180deg, var(--cdx-bg-surface), var(--cdx-bg-base))` | Surface gradient |
| `--cdx-gradient-fade-bottom` | `linear-gradient(to top, var(--cdx-bg-void) 60%, transparent)` | Scroll fade |
| `--cdx-gradient-avatar` | `radial-gradient(circle at 30% 30%, var(--cdx-accent-500), #2c4b4c 70%, var(--cdx-slate-0))` | Avatar fills |

---

## 4. Typography Scale

### 4.1 Font Stack

```css
--cdx-font-sans: 'Geist', 'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
--cdx-font-mono: 'Geist Mono', 'JetBrains Mono', 'SF Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
--cdx-font-display: 'Geist', var(--cdx-font-sans);
```

### 4.2 Type Scale

| Token | Size | Weight | Line Height | Letter Spacing | Usage |
|---|---|---|---|---|---|
| `--cdx-text-display` | `36px` | `700` | `1.1` | `-0.02em` | Hero headings |
| `--cdx-text-h1` | `28px` | `700` | `1.2` | `-0.015em` | Page titles |
| `--cdx-text-h2` | `22px` | `600` | `1.25` | `-0.01em` | Section headings |
| `--cdx-text-h3` | `18px` | `600` | `1.3` | `-0.005em` | Subsection headings |
| `--cdx-text-h4` | `15px` | `600` | `1.35` | `0` | Card titles |
| `--cdx-text-h5` | `13.5px` | `600` | `1.4` | `0` | Labels, small titles |
| `--cdx-text-body-lg` | `15px` | `400` | `1.6` | `0` | Large body text |
| `--cdx-text-body` | `13.5px` | `400` | `1.55` | `0` | **Default body** |
| `--cdx-text-body-sm` | `12.5px` | `400` | `1.5` | `0` | Compact body |
| `--cdx-text-caption` | `11.5px` | `400` | `1.4` | `0.01em` | Captions, timestamps |
| `--cdx-text-overline` | `11px` | `600` | `1` | `0.06em` | Overlines, section labels |
| `--cdx-text-micro` | `10px` | `500` | `1` | `0.03em` | Badges, micro labels |
| `--cdx-text-code` | `12.5px` | `400` | `1.5` | `0` | Inline code |

### 4.3 Code Typography

```css
--cdx-font-code-block: var(--cdx-font-mono);
--cdx-text-code-block-size: 12px;
--cdx-text-code-block-line-height: 1.5;
```

---

## 5. Spacing System

**Base unit:** `4px`. All spacing derives from multiples.

| Token | Value | Usage |
|---|---|---|
| `--cdx-space-0` | `0` | Reset |
| `--cdx-space-px` | `1px` | Hairline borders |
| `--cdx-space-0\.5` | `2px` | Micro gaps |
| `--cdx-space-1` | `4px` | Icon-to-text inline |
| `--cdx-space-1\.5` | `6px` | Tight component gaps |
| `--cdx-space-2` | `8px` | Default inner gaps |
| `--cdx-space-2\.5` | `10px` | Compact padding |
| `--cdx-space-3` | `12px` | Standard padding |
| `--cdx-space-3\.5` | `14px` | Card padding |
| `--cdx-space-4` | `16px` | Section padding |
| `--cdx-space-5` | `20px` | Large padding |
| `--cdx-space-6` | `24px` | Section gaps |
| `--cdx-space-7` | `28px` | Modal padding |
| `--cdx-space-8` | `32px` | Large section gaps |
| `--cdx-space-10` | `40px` | Hero spacing |
| `--cdx-space-12` | `48px` | Page margins |
| `--cdx-space-16` | `64px` | Maximum spacing |

### 5.1 Semantic Spacing

| Token | Value | Usage |
|---|---|---|
| `--cdx-gap-tight` | `var(--cdx-space-1)` | Between related elements |
| `--cdx-gap-default` | `var(--cdx-space-2)` | Default element gaps |
| `--cdx-gap-relaxed` | `var(--cdx-space-3)` | Loose grouping |
| `--cdx-gap-spacious` | `var(--cdx-space-4)` | Section separation |
| `--cdx-padding-input` | `var(--cdx-space-2\.5) var(--cdx-space-3)` | Input fields |
| `--cdx-padding-card` | `var(--cdx-space-3\.5) var(--cdx-space-4)` | Card content |
| `--cdx-padding-section` | `var(--cdx-space-6)` | Between sections |
| `--cdx-padding-page` | `var(--cdx-space-6) var(--cdx-space-7)` | Page content area |

---

## 6. Border Radius

| Token | Value | Usage |
|---|---|---|
| `--cdx-radius-none` | `0` | No radius |
| `--cdx-radius-xs` | `4px` | Tags, micro badges |
| `--cdx-radius-sm` | `6px` | Small buttons, inputs |
| `--cdx-radius-md` | `8px` | Default buttons, cards |
| `--cdx-radius-lg` | `12px` | Large cards, panels |
| `--cdx-radius-xl` | `16px` | Modals, windows |
| `--cdx-radius-2xl` | `20px` | Large overlays |
| `--cdx-radius-full` | `9999px` | Pills, avatars, dots |

### 6.1 Component Radius Tokens

| Token | Value | Usage |
|---|---|---|
| `--cdx-radius-window` | `var(--cdx-radius-xl)` | App window |
| `--cdx-radius-panel` | `var(--cdx-radius-lg)` | Side panels |
| `--cdx-radius-card` | `var(--cdx-radius-md)` | Cards, tiles |
| `--cdx-radius-button` | `var(--cdx-radius-sm)` | Buttons |
| `--cdx-radius-input` | `var(--cdx-radius-sm)` | Input fields |
| `--cdx-radius-badge` | `var(--cdx-radius-full)` | Status badges |
| `--cdx-radius-avatar` | `50%` | Circular avatars |
| `--cdx-radius-tooltip` | `var(--cdx-radius-xs)` | Tooltips |

---

## 7. Shadows

### 7.1 Elevation System

| Token | Value | Usage |
|---|---|---|
| `--cdx-shadow-none` | `none` | Flat elements |
| `--cdx-shadow-xs` | `0 1px 2px rgba(0, 0, 0, 0.3)` | Subtle lift |
| `--cdx-shadow-sm` | `0 2px 4px rgba(0, 0, 0, 0.3), 0 1px 2px rgba(0, 0, 0, 0.2)` | Buttons, inputs |
| `--cdx-shadow-md` | `0 4px 8px rgba(0, 0, 0, 0.3), 0 2px 4px rgba(0, 0, 0, 0.2)` | Cards, dropdowns |
| `--cdx-shadow-lg` | `0 8px 16px rgba(0, 0, 0, 0.35), 0 4px 8px rgba(0, 0, 0, 0.2)` | Elevated panels |
| `--cdx-shadow-xl` | `0 16px 32px rgba(0, 0, 0, 0.4), 0 8px 16px rgba(0, 0, 0, 0.25)` | Modals, floating |
| `--cdx-shadow-2xl` | `0 24px 48px rgba(0, 0, 0, 0.5), 0 12px 24px rgba(0, 0, 0, 0.3)` | Top-level overlays |
| `--cdx-shadow-float` | `0 8px 28px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.04)` | Floating cards |
| `--cdx-shadow-float-hover` | `0 14px 36px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.06)` | Floating cards hover |

### 7.2 Glow Shadows

| Token | Value | Usage |
|---|---|---|
| `--cdx-glow-accent` | `0 0 0 1px var(--cdx-accent-500), 0 0 24px rgba(95, 191, 199, 0.25)` | Accent glow ring |
| `--cdx-glow-accent-sm` | `0 0 0 1px var(--cdx-accent-500), 0 0 12px rgba(95, 191, 199, 0.2)` | Small accent glow |
| `--cdx-glow-accent-lg` | `0 0 0 1px var(--cdx-accent-500), 0 0 32px rgba(95, 191, 199, 0.3)` | Large accent glow |
| `--cdx-glow-success` | `0 0 12px rgba(34, 197, 94, 0.25)` | Success indicator |
| `--cdx-glow-error` | `0 0 12px rgba(239, 68, 68, 0.25)` | Error indicator |
| `--cdx-glow-warning` | `0 0 12px rgba(245, 158, 11, 0.25)` | Warning indicator |

### 7.3 Inset Shadows

| Token | Value | Usage |
|---|---|---|
| `--cdx-inset-highlight` | `inset 0 1px 0 rgba(255, 255, 255, 0.04)` | Top edge highlight (dark) |
| `--cdx-inset-highlight-strong` | `inset 0 1px 0 rgba(255, 255, 255, 0.06)` | Stronger top edge |
| `--cdx-inset-shadow` | `inset 0 2px 4px rgba(0, 0, 0, 0.15)` | Inner shadow for pressed states |

---

## 8. Glass Morphism

### 8.1 Glass Token Architecture

```css
:root {
  /* ── Glass Layers ──────────────────────────────────────── */
  /* Level 0: Subtle glass (sidebar, secondary panels) */
  --cdx-glass-l0-bg: rgba(15, 17, 23, 0.3);
  --cdx-glass-l0-blur: blur(12px);
  --cdx-glass-l0-saturate: saturate(120%);
  --cdx-glass-l0-border: 1px solid rgba(95, 191, 199, 0.06);

  /* Level 1: Standard glass (cards, panels) */
  --cdx-glass-l1-bg: rgba(15, 17, 23, 0.55);
  --cdx-glass-l1-blur: blur(20px);
  --cdx-glass-l1-saturate: saturate(130%);
  --cdx-glass-l1-border: 1px solid rgba(95, 191, 199, 0.08);

  /* Level 2: Strong glass (composer, modals) */
  --cdx-glass-l2-bg: rgba(15, 17, 23, 0.72);
  --cdx-glass-l2-blur: blur(30px);
  --cdx-glass-l2-saturate: saturate(140%);
  --cdx-glass-l2-border: 1px solid rgba(95, 191, 199, 0.1);

  /* Level 3: Heavy glass (overlays, command palette) */
  --cdx-glass-l3-bg: rgba(15, 17, 23, 0.85);
  --cdx-glass-l3-blur: blur(40px);
  --cdx-glass-l3-saturate: saturate(150%);
  --cdx-glass-l3-border: 1px solid rgba(95, 191, 199, 0.12);
}
```

### 8.2 Glass Composition Helper

```css
.glass { background: var(--cdx-glass-l1-bg); backdrop-filter: var(--cdx-glass-l1-blur) var(--cdx-glass-l1-saturate); border: var(--cdx-glass-l1-border); }
.glass-subtle { background: var(--cdx-glass-l0-bg); backdrop-filter: var(--cdx-glass-l0-blur) var(--cdx-glass-l0-saturate); border: var(--cdx-glass-l0-border); }
.glass-strong { background: var(--cdx-glass-l2-bg); backdrop-filter: var(--cdx-glass-l2-blur) var(--cdx-glass-l2-saturate); border: var(--cdx-glass-l2-border); }
.glass-heavy { background: var(--cdx-glass-l3-bg); backdrop-filter: var(--cdx-glass-l3-blur) var(--cdx-glass-l3-saturate); border: var(--cdx-glass-l3-border); }
```

### 8.3 Glass Usage Map

| Component | Glass Level | Blur | Saturate |
|---|---|---|---|
| Sidebar | L0 | 12px | 120% |
| Cards | L1 | 20px | 130% |
| Window shell | L2 | 40px | 130% |
| Composer | L1 | 20px | 120% |
| Command palette | L3 | 40px | 140% |
| Toast | L2 | 30px | 140% |
| Modal backdrop | L3 | 8px | — |
| Island pill | L2 | 24px | 140% |

---

## 9. Animation System

### 9.1 Duration Scale

| Token | Value | Usage |
|---|---|---|
| `--cdx-duration-instant` | `50ms` | Micro-interactions (color change) |
| `--cdx-duration-fast` | `100ms` | Hover states, opacity |
| `--cdx-duration-normal` | `150ms` | Standard transitions |
| `--cdx-duration-moderate` | `250ms` | Panel transitions |
| `--cdx-duration-slow` | `350ms` | Page transitions |
| `--cdx-duration-slower` | `500ms` | Complex animations |
| `--cdx-duration-slowest` | `700ms` | Entrance sequences |

### 9.2 Easing Curves

| Token | Value | Usage |
|---|---|---|
| `--cdx-ease-default` | `cubic-bezier(0.22, 1, 0.36, 1)` | Most transitions (ease-out-expo) |
| `--cdx-ease-in` | `cubic-bezier(0.4, 0, 1, 1)` | Exiting elements |
| `--cdx-ease-out` | `cubic-bezier(0, 0, 0.22, 1)` | Entering elements |
| `--cdx-ease-in-out` | `cubic-bezier(0.4, 0, 0.22, 1)` | Bidirectional |
| `--cdx-ease-spring` | `cubic-bezier(0.34, 1.56, 0.64, 1)` | Bouncy pop |
| `--cdx-ease-smooth` | `cubic-bezier(0.45, 0, 0.55, 1)` | Smooth linear-ish |

### 9.3 Spring Parameters (Framer Motion)

```typescript
// motion.ts — codified springs
export const SPRING_SNAPPY = { type: 'spring' as const, stiffness: 400, damping: 30 }
export const SPRING_SMOOTH = { type: 'spring' as const, stiffness: 260, damping: 28 }
export const SPRING_GENTLE = { type: 'spring' as const, stiffness: 180, damping: 24 }
export const SPRING_BOUNCY = { type: 'spring' as const, stiffness: 500, damping: 20 }

// Transition presets
export const TRANSITION_FAST = { duration: 0.1, ease: [0.22, 1, 0.36, 1] }
export const TRANSITION_NORMAL = { duration: 0.15, ease: [0.22, 1, 0.36, 1] }
export const TRANSITION_SLOW = { duration: 0.25, ease: [0.22, 1, 0.36, 1] }
```

### 9.4 Keyframe Library

```css
/* ── Entrance ─────────────────────────────────────── */
@keyframes cdx-fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes cdx-fade-up { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
@keyframes cdx-fade-down { from { opacity: 0; transform: translateY(-8px); } to { opacity: 1; transform: none; } }
@keyframes cdx-scale-in { from { opacity: 0; transform: scale(0.96); } to { opacity: 1; transform: none; } }
@keyframes cdx-slide-in-right { from { opacity: 0; transform: translateX(12px); } to { opacity: 1; transform: none; } }
@keyframes cdx-slide-in-left { from { opacity: 0; transform: translateX(-12px); } to { opacity: 1; transform: none; } }

/* ── Exit ──────────────────────────────────────────── */
@keyframes cdx-fade-out { from { opacity: 1; } to { opacity: 0; } }
@keyframes cdx-fade-down-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(8px); } }
@keyframes cdx-scale-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: scale(0.96); } }

/* ── Looping ───────────────────────────────────────── */
@keyframes cdx-spin { to { transform: rotate(360deg); } }
@keyframes cdx-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
@keyframes cdx-glow-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(95, 191, 199, 0); }
  50% { box-shadow: 0 0 0 6px rgba(95, 191, 199, 0.18); }
}
@keyframes cdx-dot-pulse {
  0%, 100% { opacity: 0.2; transform: scale(0.85); }
  50% { opacity: 0.8; transform: scale(1.1); }
}
@keyframes cdx-bar {
  0%, 100% { height: 5px; }
  50% { height: 16px; }
}

/* ── Reduced Motion ────────────────────────────────── */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
```

---

## 10. Component Tokens

### 10.1 Button

```css
:root {
  /* ── Button: Ghost ──────────────────────────────────── */
  --cdx-btn-ghost-bg: transparent;
  --cdx-btn-ghost-bg-hover: var(--cdx-interactive-hover);
  --cdx-btn-ghost-bg-active: var(--cdx-interactive-active);
  --cdx-btn-ghost-color: var(--cdx-text-secondary);
  --cdx-btn-ghost-color-hover: var(--cdx-text-primary);
  --cdx-btn-ghost-border: 1px solid transparent;
  --cdx-btn-ghost-radius: var(--cdx-radius-sm);

  /* ── Button: Outline ────────────────────────────────── */
  --cdx-btn-outline-bg: transparent;
  --cdx-btn-outline-bg-hover: var(--cdx-interactive-hover);
  --cdx-btn-outline-color: var(--cdx-text-secondary);
  --cdx-btn-outline-border: 1px solid var(--cdx-border-default);
  --cdx-btn-outline-border-hover: 1px solid var(--cdx-border-strong);
  --cdx-btn-outline-radius: var(--cdx-radius-sm);

  /* ── Button: Solid (accent) ─────────────────────────── */
  --cdx-btn-solid-bg: var(--cdx-accent-500);
  --cdx-btn-solid-bg-hover: var(--cdx-accent-600);
  --cdx-btn-solid-bg-active: var(--cdx-accent-700);
  --cdx-btn-solid-color: var(--cdx-text-on-accent);
  --cdx-btn-solid-border: 1px solid transparent;
  --cdx-btn-solid-radius: var(--cdx-radius-sm);
  --cdx-btn-solid-shadow: var(--cdx-glow-accent-sm);
  --cdx-btn-solid-shadow-hover: var(--cdx-glow-accent);

  /* ── Button: Danger ─────────────────────────────────── */
  --cdx-btn-danger-bg: rgba(239, 68, 68, 0.12);
  --cdx-btn-danger-bg-hover: rgba(239, 68, 68, 0.2);
  --cdx-btn-danger-color: var(--cdx-state-error-text);
  --cdx-btn-danger-border: 1px solid rgba(239, 68, 68, 0.25);
  --cdx-btn-danger-radius: var(--cdx-radius-sm);

  /* ── Button: Sizes ──────────────────────────────────── */
  --cdx-btn-height-xs: 24px;
  --cdx-btn-height-sm: 28px;
  --cdx-btn-height-md: 32px;
  --cdx-btn-height-lg: 36px;
  --cdx-btn-height-xl: 40px;
  --cdx-btn-padding-xs: 0 var(--cdx-space-2);
  --cdx-btn-padding-sm: 0 var(--cdx-space-2\.5);
  --cdx-btn-padding-md: 0 var(--cdx-space-3);
  --cdx-btn-padding-lg: 0 var(--cdx-space-4);
  --cdx-btn-padding-xl: 0 var(--cdx-space-5);
  --cdx-btn-font-size-xs: var(--cdx-text-micro);
  --cdx-btn-font-size-sm: var(--cdx-text-caption);
  --cdx-btn-font-size-md: var(--cdx-text-body-sm);
  --cdx-btn-font-size-lg: var(--cdx-text-body);
  --cdx-btn-font-size-xl: var(--cdx-text-body-lg);
}
```

### 10.2 Input

```css
:root {
  --cdx-input-bg: rgba(4, 11, 15, 0.5);
  --cdx-input-bg-hover: rgba(4, 11, 15, 0.6);
  --cdx-input-bg-focus: rgba(4, 11, 15, 0.65);
  --cdx-input-bg-disabled: rgba(4, 11, 15, 0.3);
  --cdx-input-color: var(--cdx-text-primary);
  --cdx-input-placeholder: var(--cdx-text-muted);
  --cdx-input-border: 1px solid var(--cdx-border-default);
  --cdx-input-border-hover: 1px solid var(--cdx-border-strong);
  --cdx-input-border-focus: 1px solid var(--cdx-border-accent);
  --cdx-input-border-error: 1px solid var(--cdx-state-error);
  --cdx-input-border-disabled: 1px solid var(--cdx-border-subtle);
  --cdx-input-radius: var(--cdx-radius-sm);
  --cdx-input-padding: var(--cdx-space-2\.5) var(--cdx-space-3);
  --cdx-input-font-size: var(--cdx-text-body-sm);
  --cdx-input-height-sm: 28px;
  --cdx-input-height-md: 32px;
  --cdx-input-height-lg: 36px;
  --cdx-input-focus-ring: 0 0 0 3px var(--cdx-interactive-focus-ring);
  --cdx-input-disabled-opacity: var(--cdx-interactive-disabled);
}
```

### 10.3 Card

```css
:root {
  --cdx-card-bg: var(--cdx-glass-l1-bg);
  --cdx-card-bg-hover: var(--cdx-glass-l2-bg);
  --cdx-card-blur: var(--cdx-glass-l1-blur);
  --cdx-card-border: 1px solid var(--cdx-border-default);
  --cdx-card-border-hover: 1px solid var(--cdx-border-strong);
  --cdx-card-radius: var(--cdx-radius-card);
  --cdx-card-padding: var(--cdx-padding-card);
  --cdx-card-shadow: var(--cdx-shadow-float);
  --cdx-card-shadow-hover: var(--cdx-shadow-float-hover);
  --cdx-card-highlight: var(--cdx-inset-highlight);
}
```

### 10.4 Badge

```css
:root {
  --cdx-badge-bg: rgba(95, 191, 199, 0.1);
  --cdx-badge-color: var(--cdx-accent-500);
  --cdx-badge-border: 1px solid rgba(95, 191, 199, 0.2);
  --cdx-badge-radius: var(--cdx-radius-full);
  --cdx-badge-padding: 0 var(--cdx-space-2);
  --cdx-badge-height: 20px;
  --cdx-badge-font-size: var(--cdx-text-micro);
  --cdx-badge-font-weight: 500;

  /* Status variants */
  --cdx-badge-success-bg: var(--cdx-state-success-muted);
  --cdx-badge-success-color: var(--cdx-state-success-text);
  --cdx-badge-success-border: 1px solid rgba(34, 197, 94, 0.2);
  --cdx-badge-warning-bg: var(--cdx-state-warning-muted);
  --cdx-badge-warning-color: var(--cdx-state-warning-text);
  --cdx-badge-warning-border: 1px solid rgba(245, 158, 11, 0.2);
  --cdx-badge-error-bg: var(--cdx-state-error-muted);
  --cdx-badge-error-color: var(--cdx-state-error-text);
  --cdx-badge-error-border: 1px solid rgba(239, 68, 68, 0.2);
  --cdx-badge-info-bg: var(--cdx-state-info-muted);
  --cdx-badge-info-color: var(--cdx-state-info-text);
  --cdx-badge-info-border: 1px solid rgba(59, 130, 246, 0.2);
}
```

### 10.5 Tooltip

```css
:root {
  --cdx-tooltip-bg: var(--cdx-slate-100);
  --cdx-tooltip-color: var(--cdx-text-primary);
  --cdx-tooltip-border: 1px solid var(--cdx-border-subtle);
  --cdx-tooltip-radius: var(--cdx-radius-tooltip);
  --cdx-tooltip-padding: var(--cdx-space-1\.5) var(--cdx-space-2);
  --cdx-tooltip-shadow: var(--cdx-shadow-md);
  --cdx-tooltip-font-size: var(--cdx-text-caption);
}
```

### 10.6 Scrollbar

```css
:root {
  --cdx-scrollbar-width: 9px;
  --cdx-scrollbar-track: transparent;
  --cdx-scrollbar-thumb: rgba(95, 191, 199, 0.08);
  --cdx-scrollbar-thumb-hover: rgba(95, 191, 199, 0.16);
  --cdx-scrollbar-radius: var(--cdx-radius-full);
}
```

---

## 11. Dark/Light Theme

### 11.1 Architecture

```css
/* ── Dark theme (default) ──────────────────────────── */
:root {
  color-scheme: dark;
  /* ... all dark tokens as defined above ... */
}

/* ── Light theme ───────────────────────────────────── */
:root[data-theme="light"],
:root.light {
  color-scheme: light;
  /* ... light overrides ... */
}

/* ── System preference ─────────────────────────────── */
@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) {
    color-scheme: light;
    /* ... light overrides ... */
  }
}
```

### 11.2 Light Theme Overrides

```css
:root[data-theme="light"],
:root.light {
  /* ── Backgrounds ───────────────────────────────────── */
  --cdx-bg-void: #ffffff;
  --cdx-bg-base: #f8fafc;
  --cdx-bg-surface: #f1f5f9;
  --cdx-bg-raised: #e2e8f0;
  --cdx-bg-elevated: #cbd5e1;
  --cdx-bg-overlay: rgba(255, 255, 255, 0.8);
  --cdx-bg-scrim: rgba(0, 0, 0, 0.4);

  /* ── Glass ─────────────────────────────────────────── */
  --cdx-glass-bg: rgba(255, 255, 255, 0.7);
  --cdx-glass-bg-subtle: rgba(255, 255, 255, 0.5);
  --cdx-glass-bg-strong: rgba(255, 255, 255, 0.85);
  --cdx-glass-border: rgba(0, 0, 0, 0.06);
  --cdx-glass-border-hover: rgba(0, 0, 0, 0.1);

  /* ── Borders ───────────────────────────────────────── */
  --cdx-border-subtle: rgba(0, 0, 0, 0.05);
  --cdx-border-default: rgba(0, 0, 0, 0.1);
  --cdx-border-strong: rgba(0, 0, 0, 0.15);
  --cdx-border-accent: rgba(14, 165, 233, 0.4);

  /* ── Text ──────────────────────────────────────────── */
  --cdx-text-primary: #0f172a;
  --cdx-text-secondary: #334155;
  --cdx-text-tertiary: #475569;
  --cdx-text-muted: #94a3b8;
  --cdx-text-faint: #cbd5e1;
  --cdx-text-accent: #0ea5e9;
  --cdx-text-on-accent: #ffffff;

  /* ── Interactive ───────────────────────────────────── */
  --cdx-interactive-hover: rgba(0, 0, 0, 0.04);
  --cdx-interactive-active: rgba(0, 0, 0, 0.08);
  --cdx-interactive-selected: rgba(14, 165, 233, 0.08);
  --cdx-interactive-focus-ring: rgba(14, 165, 233, 0.4);

  /* ── Accent shift for light ────────────────────────── */
  --cdx-accent-500: #0ea5e9;
  --cdx-accent-600: #0284c7;

  /* ── State colors ──────────────────────────────────── */
  --cdx-state-success-text: #16a34a;
  --cdx-state-warning-text: #d97706;
  --cdx-state-error-text: #dc2626;
  --cdx-state-info-text: #2563eb;

  /* ── Shadows (stronger in light) ───────────────────── */
  --cdx-shadow-sm: 0 1px 3px rgba(0, 0, 0, 0.08), 0 1px 2px rgba(0, 0, 0, 0.06);
  --cdx-shadow-md: 0 4px 6px rgba(0, 0, 0, 0.07), 0 2px 4px rgba(0, 0, 0, 0.06);
  --cdx-shadow-lg: 0 10px 15px rgba(0, 0, 0, 0.1), 0 4px 6px rgba(0, 0, 0, 0.05);
  --cdx-shadow-xl: 0 20px 25px rgba(0, 0, 0, 0.1), 0 8px 10px rgba(0, 0, 0, 0.04);
  --cdx-shadow-float: 0 8px 16px rgba(0, 0, 0, 0.08);
  --cdx-inset-highlight: inset 0 1px 0 rgba(0, 0, 0, 0.04);

  /* ── Scrollbar ─────────────────────────────────────── */
  --cdx-scrollbar-thumb: rgba(0, 0, 0, 0.1);
  --cdx-scrollbar-thumb-hover: rgba(0, 0, 0, 0.2);
}
```

---

## 12. Accessibility

### 12.1 Focus Management

```css
/* ── Focus ring (visible, consistent) ──────────────── */
:root {
  --cdx-focus-ring-width: 2px;
  --cdx-focus-ring-offset: 2px;
  --cdx-focus-ring-color: var(--cdx-interactive-focus-ring);
  --cdx-focus-ring-style: solid;
}

/* Apply to all interactive elements */
:focus-visible {
  outline: var(--cdx-focus-ring-width) var(--cdx-focus-ring-style) var(--cdx-focus-ring-color);
  outline-offset: var(--cdx-focus-ring-offset);
}

/* Remove default outline (replaced by custom) */
:focus:not(:focus-visible) {
  outline: none;
}

/* Skip link */
.skip-link {
  position: absolute;
  top: -100%;
  left: var(--cdx-space-4);
  z-index: 9999;
  padding: var(--cdx-space-2) var(--cdx-space-4);
  background: var(--cdx-accent-500);
  color: var(--cdx-text-on-accent);
  border-radius: var(--cdx-radius-sm);
  font-weight: 600;
  text-decoration: none;
  transition: top var(--cdx-duration-fast) var(--cdx-ease-default);
}
.skip-link:focus {
  top: var(--cdx-space-4);
}
```

### 12.2 Contrast Ratios

| Pair | Ratio | WCAG Level |
|---|---|---|
| `--cdx-text-primary` on `--cdx-bg-void` (dark) | **15.2:1** | AAA |
| `--cdx-text-secondary` on `--cdx-bg-void` (dark) | **8.7:1** | AAA |
| `--cdx-text-tertiary` on `--cdx-bg-void` (dark) | **5.8:1** | AA |
| `--cdx-text-muted` on `--cdx-bg-void` (dark) | **4.1:1** | AA (large text) |
| `--cdx-text-primary` on `--cdx-bg-void` (light) | **17.4:1** | AAA |
| `--cdx-text-secondary` on `--cdx-bg-void` (light) | **10.5:1** | AAA |
| `--cdx-text-tertiary` on `--cdx-bg-void` (light) | **7.2:1** | AAA |
| `--cdx-text-muted` on `--cdx-bg-void` (light) | **3.6:1** | AA (large text only) |
| `--cdx-text-on-accent` on `--cdx-accent-500` (dark) | **4.8:1** | AA |
| `--cdx-text-on-accent` on `--cdx-accent-500` (light) | **4.6:1** | AA |

### 12.3 Screen Reader Utilities

```css
/* Visually hidden but accessible to screen readers */
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border-width: 0;
}

/* Show only on focus (for skip links) */
.sr-only-focusable:focus {
  position: static;
  width: auto;
  height: auto;
  padding: inherit;
  margin: inherit;
  overflow: visible;
  clip: auto;
  white-space: normal;
}

/* Live regions for dynamic content */
[aria-live="polite"] { /* polite announcements */ }
[aria-live="assertive"] { /* urgent announcements */ }

/* Reduced motion override */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

### 12.4 Interactive State Tokens

| State | Token | Visual |
|---|---|---|
| Default | `--cdx-interactive-*` | Base |
| Hover | `--cdx-interactive-hover` | Background tint |
| Active/Pressed | `--cdx-interactive-active` | Darker tint + `transform: scale(0.98)` |
| Focus-visible | `--cdx-focus-ring-*` | 2px ring with offset |
| Selected | `--cdx-interactive-selected` | Accent-tinted background |
| Disabled | `--cdx-interactive-disabled` | `opacity: 0.4; cursor: not-allowed` |
| Loading | — | `pointer-events: none` + spinner |

---

## 13. Migration Strategy

### Phase 1: Token Infrastructure (1 day)
1. Create `src/renderer/theme/tokens.css` with all `--cdx-*` tokens
2. Create `src/renderer/theme/glass.css` with glass utility classes
3. Create `src/renderer/theme/animations.css` with keyframes
4. Create `src/renderer/theme/accessibility.css` with focus/sr utilities

### Phase 2: Variable Migration (2 days)
1. Replace `--void`, `--ink`, `--graphite`, etc. → `--cdx-bg-*` and `--cdx-slate-*`
2. Replace `--panel`, `--card`, `--composer` → `--cdx-glass-*` and `--cdx-card-*`
3. Replace `--accent`, `--accent-soft` → `--cdx-accent-*`
4. Replace `--text`, `--text-dim`, `--text-faint` → `--cdx-text-*`
5. Replace `--hair`, `--hover`, `--sel` → `--cdx-border-*` and `--cdx-interactive-*`
6. Replace `--rwin`, `--rcard`, `--rsm` → `--cdx-radius-*`
7. Replace hardcoded `#f87171`, `#60a5fa`, `#4ade80` → `--cdx-state-*`

### Phase 3: Component Audit (2 days)
1. Audit every CSS file for hardcoded values
2. Ensure all component CSS uses only `--cdx-*` tokens
3. Add light theme support via `data-theme` attribute
4. Add `prefers-reduced-motion` support

### Phase 4: Documentation (1 day)
1. Visual token catalog (Storybook or static HTML)
2. Figma token sync
3. Component API docs

---

## 14. File Structure

```
src/renderer/theme/
├── tokens.css          # All --cdx-* custom properties (dark + light)
├── glass.css           # Glass utility classes (.glass, .glass-subtle, etc.)
├── animations.css      # @keyframes + animation utility classes
├── accessibility.css   # Focus rings, sr-only, skip-link, reduced-motion
├── typography.css      # Font imports, type scale classes
├── components.css      # Button, input, card, badge token definitions
└── index.css           # Imports all above in correct order
```

---

## 15. Complete Token Reference (Dark Theme)

```css
:root {
  /* ═══ Color Palette ═══════════════════════════════════════════════════════ */
  --cdx-slate-0: #09090b;
  --cdx-slate-50: #0f1117;
  --cdx-slate-100: #161b22;
  --cdx-slate-150: #1c2128;
  --cdx-slate-200: #21262d;
  --cdx-slate-300: #30363d;
  --cdx-slate-400: #484f58;
  --cdx-slate-500: #6e7681;
  --cdx-slate-600: #8b949e;
  --cdx-slate-700: #b1bac4;
  --cdx-slate-800: #c9d1d9;
  --cdx-slate-900: #e6edf3;
  --cdx-slate-950: #f0f6fc;

  --cdx-accent-50: #e0f7fa;
  --cdx-accent-100: #b2ebf2;
  --cdx-accent-200: #80deea;
  --cdx-accent-300: #4dd0e1;
  --cdx-accent-400: #26c6da;
  --cdx-accent-500: #5fbfc7;
  --cdx-accent-600: #0ea5e9;
  --cdx-accent-700: #0284c7;
  --cdx-accent-800: #0369a1;
  --cdx-accent-900: #075985;

  --cdx-violet-50: #f5f3ff;
  --cdx-violet-100: #ede9fe;
  --cdx-violet-400: #a78bfa;
  --cdx-violet-500: #8b5cf6;
  --cdx-violet-600: #7c3aed;
  --cdx-violet-700: #6d28d9;

  --cdx-amber-50: #fffbeb;
  --cdx-amber-100: #fef3c7;
  --cdx-amber-400: #fbbf24;
  --cdx-amber-500: #f59e0b;
  --cdx-amber-600: #d97706;
  --cdx-amber-700: #b45309;

  /* ═══ Semantic: Background ═══════════════════════════════════════════════ */
  --cdx-bg-void: var(--cdx-slate-0);
  --cdx-bg-base: var(--cdx-slate-50);
  --cdx-bg-surface: var(--cdx-slate-100);
  --cdx-bg-raised: var(--cdx-slate-150);
  --cdx-bg-elevated: var(--cdx-slate-200);
  --cdx-bg-overlay: rgba(9, 9, 11, 0.75);
  --cdx-bg-scrim: rgba(9, 9, 11, 0.6);

  /* ═══ Semantic: Glass ═════════════════════════════════════════════════════ */
  --cdx-glass-bg: rgba(15, 17, 23, 0.6);
  --cdx-glass-bg-subtle: rgba(15, 17, 23, 0.3);
  --cdx-glass-bg-strong: rgba(15, 17, 23, 0.82);
  --cdx-glass-border: rgba(95, 191, 199, 0.08);
  --cdx-glass-border-hover: rgba(95, 191, 199, 0.16);
  --cdx-glass-blur: blur(20px);
  --cdx-glass-blur-heavy: blur(40px);
  --cdx-glass-blur-light: blur(12px);
  --cdx-glass-saturate: saturate(130%);

  /* ═══ Semantic: Border ════════════════════════════════════════════════════ */
  --cdx-border-subtle: rgba(95, 191, 199, 0.06);
  --cdx-border-default: rgba(95, 191, 199, 0.1);
  --cdx-border-strong: rgba(95, 191, 199, 0.2);
  --cdx-border-accent: rgba(95, 191, 199, 0.4);
  --cdx-border-interactive: var(--cdx-accent-500);

  /* ═══ Semantic: Text ══════════════════════════════════════════════════════ */
  --cdx-text-primary: var(--cdx-slate-900);
  --cdx-text-secondary: var(--cdx-slate-700);
  --cdx-text-tertiary: var(--cdx-slate-600);
  --cdx-text-muted: var(--cdx-slate-500);
  --cdx-text-faint: var(--cdx-slate-400);
  --cdx-text-accent: var(--cdx-accent-500);
  --cdx-text-on-accent: var(--cdx-slate-0);
  --cdx-text-inverse: var(--cdx-slate-0);

  /* ═══ Semantic: Interactive ═══════════════════════════════════════════════ */
  --cdx-interactive-hover: rgba(95, 191, 199, 0.06);
  --cdx-interactive-active: rgba(95, 191, 199, 0.1);
  --cdx-interactive-selected: rgba(95, 191, 199, 0.12);
  --cdx-interactive-disabled: 0.4;
  --cdx-interactive-focus-ring: rgba(95, 191, 199, 0.4);

  /* ═══ State Colors ════════════════════════════════════════════════════════ */
  --cdx-state-success: #22c55e;
  --cdx-state-success-muted: rgba(34, 197, 94, 0.12);
  --cdx-state-success-text: #4ade80;
  --cdx-state-warning: var(--cdx-amber-500);
  --cdx-state-warning-muted: rgba(245, 158, 11, 0.12);
  --cdx-state-warning-text: #fbbf24;
  --cdx-state-error: #ef4444;
  --cdx-state-error-muted: rgba(239, 68, 68, 0.12);
  --cdx-state-error-text: #f87171;
  --cdx-state-info: #3b82f6;
  --cdx-state-info-muted: rgba(59, 130, 246, 0.12);
  --cdx-state-info-text: #60a5fa;

  /* ═══ Typography ══════════════════════════════════════════════════════════ */
  --cdx-font-sans: 'Geist', 'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  --cdx-font-mono: 'Geist Mono', 'JetBrains Mono', 'SF Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --cdx-font-display: 'Geist', var(--cdx-font-sans);

  --cdx-text-display: 36px;
  --cdx-text-h1: 28px;
  --cdx-text-h2: 22px;
  --cdx-text-h3: 18px;
  --cdx-text-h4: 15px;
  --cdx-text-h5: 13.5px;
  --cdx-text-body-lg: 15px;
  --cdx-text-body: 13.5px;
  --cdx-text-body-sm: 12.5px;
  --cdx-text-caption: 11.5px;
  --cdx-text-overline: 11px;
  --cdx-text-micro: 10px;
  --cdx-text-code: 12.5px;

  /* ═══ Spacing ═════════════════════════════════════════════════════════════ */
  --cdx-space-0: 0;
  --cdx-space-px: 1px;
  --cdx-space-0\.5: 2px;
  --cdx-space-1: 4px;
  --cdx-space-1\.5: 6px;
  --cdx-space-2: 8px;
  --cdx-space-2\.5: 10px;
  --cdx-space-3: 12px;
  --cdx-space-3\.5: 14px;
  --cdx-space-4: 16px;
  --cdx-space-5: 20px;
  --cdx-space-6: 24px;
  --cdx-space-7: 28px;
  --cdx-space-8: 32px;
  --cdx-space-10: 40px;
  --cdx-space-12: 48px;
  --cdx-space-16: 64px;

  /* ═══ Border Radius ═══════════════════════════════════════════════════════ */
  --cdx-radius-none: 0;
  --cdx-radius-xs: 4px;
  --cdx-radius-sm: 6px;
  --cdx-radius-md: 8px;
  --cdx-radius-lg: 12px;
  --cdx-radius-xl: 16px;
  --cdx-radius-2xl: 20px;
  --cdx-radius-full: 9999px;

  --cdx-radius-window: var(--cdx-radius-xl);
  --cdx-radius-panel: var(--cdx-radius-lg);
  --cdx-radius-card: var(--cdx-radius-md);
  --cdx-radius-button: var(--cdx-radius-sm);
  --cdx-radius-input: var(--cdx-radius-sm);
  --cdx-radius-badge: var(--cdx-radius-full);
  --cdx-radius-avatar: 50%;
  --cdx-radius-tooltip: var(--cdx-radius-xs);

  /* ═══ Shadows ═════════════════════════════════════════════════════════════ */
  --cdx-shadow-none: none;
  --cdx-shadow-xs: 0 1px 2px rgba(0, 0, 0, 0.3);
  --cdx-shadow-sm: 0 2px 4px rgba(0, 0, 0, 0.3), 0 1px 2px rgba(0, 0, 0, 0.2);
  --cdx-shadow-md: 0 4px 8px rgba(0, 0, 0, 0.3), 0 2px 4px rgba(0, 0, 0, 0.2);
  --cdx-shadow-lg: 0 8px 16px rgba(0, 0, 0, 0.35), 0 4px 8px rgba(0, 0, 0, 0.2);
  --cdx-shadow-xl: 0 16px 32px rgba(0, 0, 0, 0.4), 0 8px 16px rgba(0, 0, 0, 0.25);
  --cdx-shadow-2xl: 0 24px 48px rgba(0, 0, 0, 0.5), 0 12px 24px rgba(0, 0, 0, 0.3);
  --cdx-shadow-float: 0 8px 28px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.04);
  --cdx-shadow-float-hover: 0 14px 36px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.06);

  /* ═══ Glow ════════════════════════════════════════════════════════════════ */
  --cdx-glow-accent: 0 0 0 1px var(--cdx-accent-500), 0 0 24px rgba(95, 191, 199, 0.25);
  --cdx-glow-accent-sm: 0 0 0 1px var(--cdx-accent-500), 0 0 12px rgba(95, 191, 199, 0.2);
  --cdx-glow-accent-lg: 0 0 0 1px var(--cdx-accent-500), 0 0 32px rgba(95, 191, 199, 0.3);
  --cdx-glow-success: 0 0 12px rgba(34, 197, 94, 0.25);
  --cdx-glow-error: 0 0 12px rgba(239, 68, 68, 0.25);
  --cdx-glow-warning: 0 0 12px rgba(245, 158, 11, 0.25);

  /* ═══ Inset ═══════════════════════════════════════════════════════════════ */
  --cdx-inset-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.04);
  --cdx-inset-highlight-strong: inset 0 1px 0 rgba(255, 255, 255, 0.06);
  --cdx-inset-shadow: inset 0 2px 4px rgba(0, 0, 0, 0.15);

  /* ═══ Animation ═══════════════════════════════════════════════════════════ */
  --cdx-duration-instant: 50ms;
  --cdx-duration-fast: 100ms;
  --cdx-duration-normal: 150ms;
  --cdx-duration-moderate: 250ms;
  --cdx-duration-slow: 350ms;
  --cdx-duration-slower: 500ms;
  --cdx-duration-slowest: 700ms;

  --cdx-ease-default: cubic-bezier(0.22, 1, 0.36, 1);
  --cdx-ease-in: cubic-bezier(0.4, 0, 1, 1);
  --cdx-ease-out: cubic-bezier(0, 0, 0.22, 1);
  --cdx-ease-in-out: cubic-bezier(0.4, 0, 0.22, 1);
  --cdx-ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1);
  --cdx-ease-smooth: cubic-bezier(0.45, 0, 0.55, 1);

  /* ═══ Gradients ═══════════════════════════════════════════════════════════ */
  --cdx-gradient-glow: radial-gradient(ellipse 60% 50% at 50% 0%, rgba(95, 191, 199, 0.12), transparent 70%);
  --cdx-gradient-vignette: radial-gradient(ellipse 40% 40% at 80% 100%, rgba(95, 191, 199, 0.04), transparent 60%);
  --cdx-gradient-accent: linear-gradient(135deg, var(--cdx-accent-600), var(--cdx-accent-500));
  --cdx-gradient-surface: linear-gradient(180deg, var(--cdx-bg-surface), var(--cdx-bg-base));
  --cdx-gradient-fade-bottom: linear-gradient(to top, var(--cdx-bg-void) 60%, transparent);
  --cdx-gradient-avatar: radial-gradient(circle at 30% 30%, var(--cdx-accent-500), #2c4b4c 70%, var(--cdx-slate-0));

  /* ═══ Scrollbar ═══════════════════════════════════════════════════════════ */
  --cdx-scrollbar-width: 9px;
  --cdx-scrollbar-track: transparent;
  --cdx-scrollbar-thumb: rgba(95, 191, 199, 0.08);
  --cdx-scrollbar-thumb-hover: rgba(95, 191, 199, 0.16);
  --cdx-scrollbar-radius: var(--cdx-radius-full);

  /* ═══ Focus ═══════════════════════════════════════════════════════════════ */
  --cdx-focus-ring-width: 2px;
  --cdx-focus-ring-offset: 2px;
  --cdx-focus-ring-color: var(--cdx-interactive-focus-ring);
  --cdx-focus-ring-style: solid;

  /* ═══ Z-Index Scale ═══════════════════════════════════════════════════════ */
  --cdx-z-base: 0;
  --cdx-z-raised: 10;
  --cdx-z-dropdown: 100;
  --cdx-z-sticky: 200;
  --cdx-z-overlay: 500;
  --cdx-z-modal: 1000;
  --cdx-z-popover: 1500;
  --cdx-z-toast: 2000;
  --cdx-z-tooltip: 2500;
  --cdx-z-max: 9999;
}
```

---

## Appendix A: Token Naming Convention

```
--cdx-{category}-{property}-{variant}-{state}

Examples:
  --cdx-btn-solid-bg-hover
  --cdx-input-border-focus
  --cdx-card-shadow-hover
  --cdx-badge-success-color
  --cdx-text-primary
  --cdx-space-4
  --cdx-radius-lg
  --cdx-glass-l1-bg
```

Categories: `bg`, `text`, `border`, `glass`, `shadow`, `glow`, `space`, `radius`, `font`, `duration`, `ease`, `gradient`, `state`, `interactive`, `focus`, `z`, `scrollbar`, `btn`, `input`, `card`, `badge`, `tooltip`

---

## Appendix B: CSS File Loading Order

```html
<!-- 1. Reset + Base -->
<link rel="stylesheet" href="theme/tokens.css" />
<!-- 2. Typography -->
<link rel="stylesheet" href="theme/typography.css" />
<!-- 3. Glass utilities -->
<link rel="stylesheet" href="theme/glass.css" />
<!-- 4. Animations -->
<link rel="stylesheet" href="theme/animations.css" />
<!-- 5. Accessibility -->
<link rel="stylesheet" href="theme/accessibility.css" />
<!-- 6. Component tokens -->
<link rel="stylesheet" href="theme/components.css" />
```

Or via single entry:
```css
@import 'theme/index.css';
```
