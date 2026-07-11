# Design System Audit & 2026 Upgrade Plan

> **Scope:** Full audit of the implemented design system across every workspace layout
> (Dashboard, Code Workspace, Browser, Telegram, WhatsApp, Dynamic Island) plus the
> shared component library (Composer, MessageList, Sidebar, Modal, Toast, Tooltip,
> Button, CommandPalette, ContextMeter/Gauge).
> **Method:** Read the 10 `.design/*.md` specs, then read the *actual* shipped code —
> `src/renderer/theme.css`, `src/renderer/main/lib/motion.ts`, and the real view/component
> `.tsx`/`.css` files — and diffed intent vs. implementation.
> **Date:** 2026 · **Status:** Actionable, implementation-ready.

---

## 1. Executive Summary

The token *foundation* is genuinely strong. `theme.css` implements the `09-theme-tokens.md`
spec faithfully: a single `--cdx-*` namespace, a 4px spacing scale, a named type scale, a
radius scale, layered glass (`L0`–`L3`), a duration/easing set, a z-index scale, scrollbar
and focus tokens, plus a complete light-theme override block. `motion.ts` codifies the four
springs and three tweened transitions from the spec. This is well above the bar for most
Electron apps.

The problems are **drift and coverage**, not architecture:

1. **Palette drift.** `theme.css` ships a *neutral, Cursor-style* palette (accent reads as
   white, `#ededf0`). But nearly every component CSS file carries **stale hardcoded fallbacks
   from an older blue/GitHub palette** — `var(--cdx-accent-500, #3b82f6)`, `#60a5fa`,
   `#0f1117`, `#161b22`, `#e6edf3`, `#b1bac4`, `#8b949e`, `#21262d`. These fallbacks never
   match the real tokens, so any token-resolution hiccup would flash the *wrong* brand color,
   and they make the codebase lie about its own palette.
2. **Missing tokens that components already reference.** Components use
   `--cdx-state-error-soft`, `--cdx-state-warning`-`soft`, and `--cdx-bg-inset` — **none of
   which exist** in `theme.css` (only the `*-muted` variants do). Every one silently falls
   back to a hardcoded rgba.
3. **No component-tier tokens.** `09-theme-tokens.md` §10 specifies button/input/card/badge/
   tooltip token sets. None were implemented, so each component re-derives spacing, radius,
   and color inline, and the `Composer` send button hardcodes `#ffffff`/`#0d1117`.
4. **Weak focus rings.** Several inputs use `box-shadow: 0 0 0 1–2px var(--cdx-interactive-selected)`
   (α ≈ 0.12) or `--cdx-border-default` — well under the WCAG 2.2 **3:1** focus-appearance bar.
5. **Motion is only half-governed.** The CSS `prefers-reduced-motion` kill-switch exists, but
   **Framer Motion JS animations are not gated** by it, and component CSS is littered with raw
   `120ms`/`0.4s`/`600ms` durations instead of the duration tokens.
6. **Layout & primitive inconsistency across workspaces.** Four different search-input styles,
   three different view-header patterns, and per-view status pills mean the workspaces don't
   feel like one product up close.

None of this is a rewrite. It's ~1 focused token pass in `theme.css`, a find-and-replace of
stale fallbacks, and three small shared primitives (Input, ViewHeader, StatusPill). The rest
of this document gives ready-to-paste values.

---

## 2. Current Token Inventory (what actually ships)

Catalogued directly from `src/renderer/theme.css`.

### Color — neutral base + accents
- **Neutral scale** `--cdx-slate-0..950`: `#0a0a0a → #fafafa` (Cursor-style, no blue tint).
- **Accent (primary) `--cdx-accent-50..900`:** collapses to **white/near-white**
  (`--cdx-accent-500: #ededf0`). Primary reads as monochrome by design.
- **Secondary** violet `--cdx-violet-400..700` (`#a78bfa/#8b5cf6`).
- **Tertiary/warning** amber `--cdx-amber-400..700` (`#f59e0b`).
- **Runtime accent:** `--cdx-accent` + `--cdx-accent-soft: rgba(255,255,255,0.08)`.
- **Workspace accents:** `--cdx-ws-assistant/code/telegram` (neutral), `--cdx-ws-whatsapp: #25d366`.

### Semantic layers
- **Background:** `--cdx-bg-void/base/surface/raised/elevated/overlay/scrim`.
- **Glass:** four levels `--cdx-glass-l0..l3` (bg + blur `12/20/30/40px` + saturate + border);
  plus loose `--cdx-glass-bg/blur/saturate`.
- **Border:** `subtle(0.06) / default(0.10) / strong(0.18) / accent(0.28) / interactive(0.40)`.
- **Text:** `primary/secondary/tertiary/muted/faint/accent/on-accent/inverse`.
- **Interactive:** `hover(0.06) / active(0.10) / selected(0.12) / disabled(0.4) / focus-ring(0.3)`.
- **State:** `success / warning / error / info`, each with a `-muted` wash + `-text` variant.

### Scales
- **Type:** `--cdx-text-display(36) … micro(10)` + `--cdx-leading-tight/normal/relaxed/loose`;
  fonts `--cdx-font-sans (Geist/Inter)`, `--cdx-font-mono (Geist Mono)`, `--cdx-font-display`.
- **Spacing (4px base):** `--cdx-space-0 … space-16 (64px)` incl. half-steps `0-5/1-5/2-5/3-5`.
- **Radius:** `xs(4) sm(6) md(8) lg(12) xl(16) 2xl(20) full(9999)` + component aliases
  (`-window/-panel/-card/-button/-input/-badge/-avatar/-tooltip`).
- **Shadow:** `xs … 2xl` + `float`/`float-hover`; glow `accent/success/error/warning`; inset trio.
- **Motion:** durations `instant(50) fast(100) normal(150) moderate(250) slow(350) slower(500)
  slowest(700)`; easings `default / in / out / in-out / spring / smooth`.
- **Z-index:** `base … max(9999)` (base/raised/dropdown/sticky/overlay/modal/popover/toast/tooltip).
- **Scrollbar & focus:** `--cdx-scrollbar-*`, `--cdx-focus-ring-width/offset/color/style`.

### Motion presets (`motion.ts`)
`SPRING_SNAPPY {400,30}`, `SPRING_SMOOTH {260,28}`, `SPRING_GENTLE {180,24}`,
`SPRING_BOUNCY {500,20}`; `TRANSITION_FAST/NORMAL/SLOW`; variants `fadeUp/fadeIn/scaleIn/
listStagger/listItem/popIn`.

**Verdict:** the token layer is ~90% of a modern system. The gaps below are about *closing
the last 10% and forcing components to actually consume it.*

---

## 3. Gap Analysis (by category)

### (a) Missing design tokens
| Referenced by components | Exists in theme.css? | Fix |
|---|---|---|
| `--cdx-state-error-soft` (Composer, BrowserView, CodeWorkspace) | ❌ only `-muted` | add `*-soft` aliases |
| `--cdx-state-warning-soft` / `-success-soft` / `-info-soft` | ❌ | add `*-soft` aliases |
| `--cdx-bg-inset` (Dashboard `cdx-wsusage__bar`) | ❌ | add token |
| Component tokens (button/input/card/badge/tooltip) — spec §10 | ❌ | add tier |
| `--cdx-accent-secondary` (violet used raw) | ❌ (only `--cdx-violet-*`) | alias |
| Motion **spring as CSS var** (only in TS) | ❌ | add `--cdx-spring-*` for CSS transitions |
| Semantic **status-dot** color set for workspaces | partial | formalize |
| Skeleton/shimmer token (`04-settings` proposes it) | ❌ | add gradient + duration |

### (b) Inconsistent spacing / color / typography usage
- **Stale blue fallbacks everywhere.** `var(--cdx-accent-500, #3b82f6)`, `#60a5fa`, `#0f1117`,
  `#161b22`, `#e6edf3`, `#b1bac4`, `#8b949e`, `#21262d` appear in Composer, CodeWorkspace,
  BrowserView, ContextMeter/Gauge, Settings, MessageList. They contradict the shipped neutral
  palette. **Remove the fallback literals** (or replace with correct neutral values).
- **Raw px instead of tokens.** `font-size: 11.5px / 12px / 12.5px / 13px`, `padding: 8px 10px`,
  `gap: 6px`, `height: 30px` recur in Composer, BrowserView, WhatsApp, Settings — bypassing
  `--cdx-text-*` and `--cdx-space-*`.
- **Send button off-system.** `Composer.css .cdx-composer__send` hardcodes `#ffffff` bg /
  `#0d1117` fg / `0 1px 6px rgba(0,0,0,.35)` shadow instead of accent + shadow tokens.
- **Titlebar** close-hover uses `#fff` literal.
- **Radius drift.** Composer uses `--cdx-radius-xl(16)` for the shell but the `Modal`,
  `CommandPalette` also use `xl`; fleet/panel cards use `md/lg` — fine, but the send button and
  chips mix `full` and `md` inconsistently within one toolbar.

### (c) Missing states
- **Loading:** only the Monaco editor (`Loader2`) and WhatsApp pairing show a spinner. Dashboard
  fleet/sessions/usage, Telegram list, WhatsApp contact list, and Settings render **no skeleton**
  while data loads → layout pop-in. Spec (`04-settings §3`) already designed a shimmer skeleton;
  it was never built.
- **Empty:** ✅ Strong — Dashboard onboarding, Code "No project"/"Select a file", Telegram/
  WhatsApp empties all exist and are on-brand.
- **Error:** partial — MessageList row error, Toast error, global ErrorBoundary exist. But
  **per-view fetch failures are silent** (e.g., `listSessions()`/`getFileTree()` reject → toast
  only, no inline error/retry surface).
- **Focus:** global `:focus-visible` exists, but input focus rings are too faint (see (d)).
- **Hover/disabled:** ✅ broadly consistent (`--cdx-interactive-hover`, `--cdx-interactive-disabled`).

### (d) Accessibility gaps
- **Focus-ring contrast fails WCAG 2.2 SC 2.4.11 (AA, 3:1).** Inputs use
  `box-shadow: 0 0 0 2px var(--cdx-interactive-selected)` (α≈0.12) and Composer uses
  `0 0 0 1px var(--cdx-border-default)` — both far below a 3:1 indicator. Needs a dedicated,
  high-contrast focus token.
- **Reduced motion only covers CSS.** `theme.css` has the `@media (prefers-reduced-motion:
  reduce)` kill-switch (good for CSS keyframes/transitions), but **Framer Motion springs**
  (`motion.ts`, WhatsApp message enter, CommandPalette/Modal pop-in) run regardless. JS motion
  must read the preference.
- **Touch/click targets.** Several 22–24px icon buttons (`cdx-fleet-card__stop` 22px, toast
  close 22px, tab close 18–22px) are under the 24×24 CSS-px minimum recommended for pointer
  targets.
- **Color-only status.** Telegram/WhatsApp status is conveyed by color alone via inline
  `style={{ color }}`; add an icon/label pairing (WhatsApp already pairs a dot+label — extend to
  all).
- **ARIA is otherwise solid** — `role`/`aria-*` present on Sidebar, tabs, toasts, modal,
  command palette, live regions on streams. Keep it.

> Note: full WCAG conformance still requires manual testing with assistive technologies and
> expert review; the above are code-visible gaps only.

### (e) Animation gaps
- **Durations hardcoded** (`120ms`, `0.4s`, `600ms`, `300ms`, `0.12s`) instead of
  `var(--cdx-duration-*)` → inconsistent rhythm across views.
- **No spring available to CSS** — only JS. CSS `transition`s use tweens, so morph-y elements
  (Composer grow, sidebar collapse, usage bars) feel different from JS-animated ones.
- **Missing enter/exit on lists.** Sidebar sessions, Dashboard fleet cards, Telegram sessions
  mount/unmount with no `AnimatePresence` (only WhatsApp messages animate in). `listStagger`/
  `listItem` exist in `motion.ts` but are under-used.
- **Layout animation unused.** No `layout`/`layoutId` anywhere — workspace tab switches, panel
  collapses, and the "browser split" appearing/disappearing pop instead of morphing.
- **Potential jank:** `width`/`max-height` transitions (Composer, sidebar) animate layout
  properties; prefer `transform`/`clip-path` where possible.

### (f) Layout inconsistencies between workspaces
- **Grid vs. flex mix.** Dashboard = CSS grid `minmax(0,1fr) clamp(288px,24vw,360px)`; Code =
  fixed 3-column; Telegram/WhatsApp = bespoke flex. No shared layout primitive.
- **Outer padding differs.** Dashboard `var(--cdx-space-5) var(--cdx-space-6)`; other views set
  their own; no `--cdx-view-padding`.
- **Headers differ.** `.cdx-tg__header`, `.cdx-wa__head`, `.cdx-code__editor-head` are three
  unrelated implementations of the same "title + subtitle + status/actions" idea.
- **Search/inputs differ.** `.cdx-search` (Dashboard), `.cdx-wa__search`, `.cdx-sidebar__search`,
  `.cdx-browser__url`, Settings inputs — five styles for one concept.
- **`.cdx-panel` reused** by Dashboard + Telegram (good) but not WhatsApp/Code → visual mismatch.

---

## 4. Cross-Workspace Inconsistencies (concrete list)

| Concern | Dashboard | Code | Browser | Telegram | WhatsApp | Should be |
|---|---|---|---|---|---|---|
| Search input | `.cdx-search__input` | — | `.cdx-browser__url` | — | `.cdx-wa__search-input` | one `<Input>` primitive |
| View header | (none) | `.cdx-code__editor-head` | `.cdx-browser__chrome` | `.cdx-tg__header` | `.cdx-wa__head` | one `<ViewHeader>` |
| Status pill | fleet dot | — | — | `.cdx-tg__status--x` | inline `style` color | one `<StatusPill>` |
| Card surface | `.cdx-panel` | bespoke | — | `.cdx-panel` | `.cdx-wa__*` | `.cdx-panel` everywhere |
| Focus ring | `0 0 0 2px selected` | Monaco default | `0 0 0 3px accent-soft` | — | native | `--cdx-focus-ring` token |
| Send/submit | Composer white pill | Composer | — | Composer | Composer | tokenized Button |
| List enter anim | none | none | — | none | Framer | `listStagger`/`layout` |

The single highest-leverage fix is **three shared primitives** (`Input`, `ViewHeader`,
`StatusPill`) plus routing all card surfaces through `.cdx-panel`.

---

## 5. Recommended Design Patterns (with sources)

Each recommendation is cross-referenced against ≥2 sources. *Content rephrased for licensing compliance.*

### 5.1 Two-layer semantic token architecture (primitive → semantic → component)
Keep raw scales (`slate/accent/violet/amber`) as **primitives**, expose **semantic** tokens
(`bg`, `text`, `border`, `state`), and add a **component** tier (`--cdx-btn-*`, `--cdx-input-*`).
shadcn's model — semantic tokens like background/foreground/primary that components consume so
you re-theme by overriding tokens, never rewriting component classes — is the target, and the
"two-layer" split (brand identity vs. light/dark mode) keeps theming independent.
- https://ui.shadcn.com/docs/theming.md
- https://vercel.com/academy/shadcn-ui/exploring-globals-css
- https://shadcnblocks.com/docs/figma/theme-system

### 5.2 Radix-style 12-step scales for status/accent differentiation
Because the primary accent is intentionally monochrome, lean on Radix's step semantics for any
*colored* scale (violet/amber/state): steps 3–5 map to normal/hover/pressed backgrounds, 9–10 to
solid fills, 11–12 to low/high-contrast text. This gives predictable hover/active/selected fills
without hand-mixing alphas.
- https://www.radix-ui.com/docs/colors/palette-composition/understanding-the-scale
- https://www.radix-ui.com/themes/docs/theme/color

### 5.3 8px/4px spacing rhythm (already present — enforce it)
The 4px base with 8px primary rhythm matches Atlassian's system (base unit 8px, tokens are
multiples) and the common modular-scale guidance. The scale exists; the fix is *consumption*
(kill raw px).
- https://atlassian.design/foundations/spacing/
- https://ithy.com/article/implement-spacing-tokens-css-figma-ogrz90ss

### 5.4 Geist-style type tokens (size + line-height + tracking + weight bundled)
Vercel's Geist bundles font-size, line-height, letter-spacing, and weight into each type token
so a text role is a single decision. Add `--cdx-type-*` composite tokens (or utility classes)
rather than the current size-only tokens.
- https://vercel.com/geist/typography
- https://vercel.com/geist/introduction

### 5.5 Desktop motion: 150–200ms, ease-out for entrances
Material's guidance is that desktop animations should be faster/simpler than mobile — ~150–200ms.
ease-out (fast start, calm landing) makes UI feel more responsive; "slow where the user decides,
fast where the system responds." This validates the existing `--cdx-duration-normal(150)` +
`--cdx-ease-out` as the default pairing.
- https://material.io/archive/guidelines/motion/duration-easing.html
- https://skills.smoothui.dev/docs/motion
- https://animations.dev/learn/animation-theory/the-easing-blueprint

### 5.6 Framer Motion: animate transform/opacity, use layout/layoutId + AnimatePresence
Animate only compositor-friendly props (`x/y/scale/rotate/opacity`); use `layout`/`layoutId` for
FLIP/shared-element morphs (great for tab switches and the browser-split reveal) and
`AnimatePresence` for exit animations. Restraint is what reads as premium.
- https://www.framer.com/motion/layout-animations/
- https://motion.dev/docs/react-animate-presence

### 5.7 Focus rings that pass WCAG 2.2 (SC 2.4.11, 3:1) + `:focus-visible`
Focus indicators need ≥3:1 contrast against adjacent colors and a minimum area; use
`:focus-visible` so pointer users don't see rings but keyboard users do. Replace the faint
0.12-alpha shadows with a dedicated ~2px, high-contrast ring token.
- https://webaim.org/blog/wcag-2-2-overview-and-feedback/
- https://testparty.ai/blog/wcag-focus-appearance-minimum
- https://www.w3tweaks.com/css/css-focus-visible-explained/

### 5.8 Reduced motion must also gate JS animation
`prefers-reduced-motion: reduce` reflects a real OS setting (macOS "Reduce Motion", Windows
"Animation effects off"). The goal is to *reduce/replace*, not delete — swap springs for quick
opacity fades. CSS alone doesn't stop Framer Motion; read the preference in JS.
- https://www.w3.org/WAI/WCAG22/Techniques/css/C39
- https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-motion
- https://www.joshwcomeau.com/react/prefers-reduced-motion/

### 5.9 Glassmorphism: keep it, but budget it
Frosted glass reads as premium (Apple's 2025 "Liquid Glass" direction) but needs a contrasted
backdrop to be legible and `backdrop-filter` is GPU-expensive at scale. Cap blur layers, ensure
text sits on a sufficiently opaque fill, and disable or downgrade blur under reduced-transparency
or on low-power paths. The app's four-level glass system is already well-structured — just don't
stack L2/L3 on scrolling lists.
- https://playground.halfaccessible.com/blog/glassmorphism-design-trend-implementation-guide
- https://www.setproduct.com/blog/liquid-glass-vs-glassmorphism
- https://kreativagroup.com/post/glassmorphism-web-design-what-b2b-brands-should-know

### 5.10 Migrate color definitions to OKLCH (with hex fallback)
OKLCH gives perceptually-uniform lightness (equal L looks equally bright across hues), simpler
accessible contrast reasoning, and wider-gamut (P3) output. Use the cascading-fallback pattern:
declare hex first, then OKLCH, so old engines keep working. Ideal for generating the violet/amber
status ramps consistently.
- https://accessibility.build/guides/oklch-apca-color-systems
- https://runebook.dev/en/docs/css/color_value/oklab
- https://medium.com/@alekswebnet/defining-colors-in-modern-css-why-its-time-to-switch-to-oklch-c6b972d98520

---

## 6. Concrete Token / CSS Additions (paste into `theme.css` `:root`)

### 6.1 Fill the missing `*-soft` and inset tokens (fixes silent fallbacks)
```css
:root {
  /* Soft state washes (components already reference these) */
  --cdx-state-success-soft: rgba(34, 197, 94, 0.16);
  --cdx-state-warning-soft: rgba(245, 158, 11, 0.16);
  --cdx-state-error-soft:   rgba(239, 68, 68, 0.16);
  --cdx-state-info-soft:    rgba(59, 130, 246, 0.16);

  /* Inset/recessed surface used by meters & progress tracks */
  --cdx-bg-inset: rgba(255, 255, 255, 0.06);

  /* Alias so components can stop reaching into --cdx-violet-* directly */
  --cdx-accent-secondary: var(--cdx-violet-500);
  --cdx-accent-secondary-soft: rgba(139, 92, 246, 0.16);
}

:root[data-theme='light'] {
  --cdx-state-success-soft: rgba(22, 163, 74, 0.12);
  --cdx-state-warning-soft: rgba(217, 119, 6, 0.12);
  --cdx-state-error-soft:   rgba(220, 38, 38, 0.12);
  --cdx-state-info-soft:    rgba(37, 99, 235, 0.12);
  --cdx-bg-inset: rgba(0, 0, 0, 0.05);
  --cdx-accent-secondary-soft: rgba(139, 92, 246, 0.12);
}
```

### 6.2 High-contrast focus ring (WCAG 2.2 SC 2.4.11)
```css
:root {
  /* A visible, 3:1-capable ring. On the near-black UI, near-white passes easily. */
  --cdx-focus-ring: 0 0 0 2px var(--cdx-bg-void), 0 0 0 4px var(--cdx-slate-800);
  --cdx-focus-ring-inset: inset 0 0 0 2px var(--cdx-slate-800);
  --cdx-focus-ring-color: var(--cdx-slate-800); /* was rgba(255,255,255,0.3) → too faint */
}
:root[data-theme='light'] {
  --cdx-focus-ring: 0 0 0 2px var(--cdx-bg-void), 0 0 0 4px var(--cdx-slate-300);
  --cdx-focus-ring-color: #111827;
}
```
Then replace faint input rings, e.g. in `Dashboard.css`/`Composer.css`:
```css
.cdx-search__input:focus,
.cdx-composer:focus-within {
  border-color: var(--cdx-border-strong);
  box-shadow: var(--cdx-focus-ring);
}
```

### 6.3 Component-tier tokens (implements `09-theme-tokens.md §10`)
```css
:root {
  /* Button */
  --cdx-btn-height-xs: 24px; --cdx-btn-height-sm: 28px; --cdx-btn-height-md: 32px;
  --cdx-btn-height-lg: 36px; --cdx-btn-height-xl: 40px;
  --cdx-btn-radius: var(--cdx-radius-sm);
  --cdx-btn-solid-bg: var(--cdx-accent-500);
  --cdx-btn-solid-fg: var(--cdx-text-on-accent);
  --cdx-btn-solid-shadow: 0 1px 6px rgba(0, 0, 0, 0.35);
  --cdx-btn-ghost-fg: var(--cdx-text-secondary);
  --cdx-btn-ghost-bg-hover: var(--cdx-interactive-hover);

  /* Input */
  --cdx-input-bg: var(--cdx-bg-base);
  --cdx-input-border: var(--cdx-border-subtle);
  --cdx-input-border-hover: var(--cdx-border-strong);
  --cdx-input-radius: var(--cdx-radius-md);
  --cdx-input-padding: var(--cdx-space-2) var(--cdx-space-3);
  --cdx-input-height-sm: 28px; --cdx-input-height-md: 32px; --cdx-input-height-lg: 36px;

  /* Card / panel */
  --cdx-card-bg: var(--cdx-glass-l1-bg);
  --cdx-card-border: var(--cdx-border-subtle);
  --cdx-card-radius: var(--cdx-radius-lg);
  --cdx-card-padding: var(--cdx-space-4);
  --cdx-card-shadow: var(--cdx-shadow-float);

  /* View shell (kills per-view padding drift) */
  --cdx-view-padding-y: var(--cdx-space-5);
  --cdx-view-padding-x: var(--cdx-space-6);
  --cdx-view-gap: var(--cdx-space-4);
  --cdx-view-rail: clamp(288px, 24vw, 360px);
}
```
Then the `Composer` send button becomes on-system:
```css
.cdx-composer__send {
  background: var(--cdx-btn-solid-bg);
  color: var(--cdx-btn-solid-fg);
  box-shadow: var(--cdx-btn-solid-shadow);
  border-radius: var(--cdx-radius-full);
}
```

### 6.4 Composite type tokens (Geist-style bundles)
```css
:root {
  --cdx-type-h1:      700 var(--cdx-text-h1)/1.2 var(--cdx-font-display);
  --cdx-type-h3:      600 var(--cdx-text-h3)/1.3 var(--cdx-font-sans);
  --cdx-type-body:    400 var(--cdx-text-body)/1.55 var(--cdx-font-sans);
  --cdx-type-body-sm: 400 var(--cdx-text-body-sm)/1.5 var(--cdx-font-sans);
  --cdx-type-caption: 400 var(--cdx-text-caption)/1.4 var(--cdx-font-sans);
  --cdx-type-mono:    400 var(--cdx-text-code)/1.5 var(--cdx-font-mono);
  --cdx-tracking-tight: -0.01em;
  --cdx-tracking-overline: 0.06em;
}
/* usage: font: var(--cdx-type-body); */
```

### 6.5 Skeleton / shimmer (for loading states)
```css
:root {
  --cdx-skeleton-bg: linear-gradient(90deg,
    var(--cdx-bg-surface) 25%, var(--cdx-bg-elevated) 37%, var(--cdx-bg-surface) 63%);
  --cdx-skeleton-size: 400% 100%;
  --cdx-skeleton-duration: 1.3s;
}
@keyframes cdx-shimmer { 0% { background-position: 100% 0; } 100% { background-position: 0 0; } }
.cdx-skeleton {
  background: var(--cdx-skeleton-bg);
  background-size: var(--cdx-skeleton-size);
  animation: cdx-shimmer var(--cdx-skeleton-duration) ease-in-out infinite;
  border-radius: var(--cdx-radius-sm);
}
@media (prefers-reduced-motion: reduce) { .cdx-skeleton { animation: none; } }
```

### 6.6 Kill the stale blue fallbacks (find-and-replace policy)
Search component CSS for `, #` inside `var(...)` and delete the literal, e.g.:
```
var(--cdx-accent-500, #3b82f6)  →  var(--cdx-accent-500)
var(--cdx-text-secondary, #b1bac4) → var(--cdx-text-secondary)
var(--cdx-bg-base, #0f1117) → var(--cdx-bg-base)
```
Rationale: the fallbacks are a *different* (blue) palette than what ships and will never render
correctly; keeping them hides token regressions.

---

## 7. Animation System Recommendations

### 7.1 Expose springs + standard transitions to CSS
```css
:root {
  /* Spring-like CSS easings (mirror motion.ts intent for CSS-only elements) */
  --cdx-spring-snappy: cubic-bezier(0.22, 1, 0.36, 1);   /* ease-out-expo, default */
  --cdx-spring-bounce: cubic-bezier(0.34, 1.56, 0.64, 1);/* overshoot */
  /* Canonical transitions */
  --cdx-tr-hover:  background var(--cdx-duration-fast) var(--cdx-ease-out),
                   color var(--cdx-duration-fast) var(--cdx-ease-out);
  --cdx-tr-panel:  transform var(--cdx-duration-moderate) var(--cdx-spring-snappy),
                   opacity var(--cdx-duration-moderate) var(--cdx-ease-out);
  --cdx-tr-morph:  all var(--cdx-duration-slow) var(--cdx-spring-snappy);
}
```
Replace raw durations (`120ms`, `0.4s`, `600ms`) with `var(--cdx-duration-*)`.

### 7.2 Recommended durations & curves (desktop)
| Interaction | Duration | Easing | Notes |
|---|---|---|---|
| Hover/color | 100ms (`fast`) | `ease-out` | snappy feedback |
| Press → release | press can linger; release 150–200ms | `ease-out` | system responds fast |
| Enter (fade/scale) | 150–250ms | `ease-out` / spring-snappy | Material desktop range |
| Exit | 100–150ms | `ease-in` | leave faster than enter |
| Panel/tab morph | 250–350ms | spring-snappy | use Framer `layout` |
| Progress/usage bar | 300–600ms | `ease-out` | already used — tokenize it |

### 7.3 Gate Framer Motion by reduced-motion (JS)
```tsx
// lib/motion.ts — add:
import { useReducedMotion } from 'framer-motion'
export function useMotionSafe<T>(full: T, reduced: T): T {
  return useReducedMotion() ? reduced : full
}
// or expose reduced variants that only fade:
export const fadeUpSafe = (reduce: boolean): Variants =>
  reduce ? { hidden: { opacity: 0 }, visible: { opacity: 1, transition: TRANSITION_FAST } }
         : fadeUp
```
Wrap `MotionConfig` at the app root: `<MotionConfig reducedMotion="user">…</MotionConfig>` so all
Framer components respect the OS setting automatically.

### 7.4 Adopt layout animation where things currently pop
- **Workspace tab switch** (Sidebar `.cdx-ws-tab.active::after`): use `layoutId="ws-underline"`
  to slide the indicator between tabs.
- **Browser split reveal** (`.cdx-dash--browser`): animate width with `layout` instead of a hard
  grid-template swap.
- **Session/fleet lists**: wrap in `AnimatePresence` + `variants={listStagger/listItem}` (already
  defined, currently unused).

### 7.5 Performance guardrails
- Animate `transform`/`opacity`; avoid animating `width`/`height`/`max-height` on frequently
  updated lists (Composer grow is acceptable; sidebar collapse should prefer `transform`).
- Don't stack `L2/L3` glass on scroll containers (`backdrop-filter` repaint cost). Keep scrolling
  lists on `L0`/opaque surfaces.

---

## 8. Prioritized Action List

### P0 — correctness & a11y (ship first, ~½ day)
1. Add missing tokens: `*-soft` state washes, `--cdx-bg-inset`, `--cdx-accent-secondary(-soft)` (§6.1).
2. Add `--cdx-focus-ring` and replace the faint 0.12-alpha input rings across Dashboard, Composer,
   BrowserView, Settings (§6.2, §5.7).
3. Wrap app in `<MotionConfig reducedMotion="user">` and add reduced variants (§7.3).
4. Bump sub-24px icon buttons (fleet stop, toast/tab close) to a 24×24 min hit area.

### P1 — consistency (~1–2 days)
5. Delete all stale `, #hex` literal fallbacks in component CSS (§6.6).
6. Add the component-tier tokens (§6.3) and route the Composer send button + Button through them.
7. Build three shared primitives — `<Input>`, `<ViewHeader>`, `<StatusPill>` — and adopt them in
   Dashboard, Code, Browser, Telegram, WhatsApp (§4).
8. Replace raw px/durations with `--cdx-space-*` / `--cdx-text-*` / `--cdx-duration-*`.

### P2 — polish & delight (~2–3 days)
9. Add `.cdx-skeleton` loaders to Dashboard panels, session/contact lists, and Settings (§6.5).
10. Add per-view error+retry surface for failed fetches (sessions, file tree, contacts) (§3c).
11. Introduce `layout`/`layoutId` for the workspace-tab underline and browser split; wire
    `listStagger`/`listItem` into session/fleet lists (§7.4).
12. Add composite `--cdx-type-*` tokens and migrate headings/body to them (§6.4).

### P3 — forward-looking (optional)
13. Migrate color primitives to OKLCH with hex fallback; generate violet/amber/state ramps
    perceptually (§5.10).
14. Add a reduced-transparency / low-power path that swaps `L2/L3` glass for opaque surfaces (§5.9).
15. Expand light-theme QA (the override block exists but is largely untested against real views).

---

*Sources are inline per recommendation in §5–§7. External content was rephrased for compliance
with licensing restrictions; verbatim quoting was kept under source limits.*
